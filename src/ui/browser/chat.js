// --- Multi-Agent Chat, Grouped Session Manager & Context Deduplication ---
let aiState = {
  installed: [],
  sessions: [],
  boundSessionIds: [],
  routingPolicy: { mode: "auto", tierAgents: { flash: "auto", balanced: "auto", deep: "auto" } },
  rolePool: [],
  selectedAgent: "all",
  activeSessionId: "",
  entries: [],
  runState: "idle",
  pollTimer: null,
  lastCtxSigBySession: {},
};

function formatTok(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 1000000) return (num / 1000000).toFixed(1) + "M";
  if (num >= 1000) return (num / 1000).toFixed(1) + "k";
  return String(num);
}

function setAiStateBadge(st) {
  aiState.runState = st || "idle";
  const isWorking = st === "working" || st === "running" || st === "sending";
  const dotCls = isWorking ? "working" : st === "done" ? "done" : "";
  const label = isWorking ? "思考中..." : st === "done" ? "就绪" : "空闲";
  $("aiStateBadge").innerHTML = '<span class="state-dot ' + dotCls + '"></span>' + escapeHtml(label);
}

function toggleAiPane(forceVal) {
  const cur = getEffectivePaneVisibility().showAi;
  promoteAutoLayoutToCustom();
  layout.showAi = typeof forceVal === "boolean" ? forceVal : !cur;
  applyLayout();
}
$("toggleAiBtn").onclick = () => toggleAiPane();
$("hideAiBtn").onclick = () => toggleAiPane(false);
$("aiFabBtn").onclick = () => toggleAiPane(true);

$("floatAiBtn").onclick = () => {
  promoteAutoLayoutToCustom();
  layout.aiFloating = !layout.aiFloating;
  if (!layout.aiFloating) layout.aiMaximized = false;
  layout.showAi = true;
  applyLayout();
  updateLineNumbers();
  showToast(
    layout.aiFloating
      ? "已切换为自由浮动助手窗（拖动标题栏可移动，拖拽四边或四角可放大缩放）"
      : "已将助手窗口停靠回右侧默认边栏",
    "ok",
    2600,
  );
};

$("maxAiFloatBtn").onclick = () => {
  if (!layout.aiFloating) layout.aiFloating = true;
  layout.aiMaximized = !layout.aiMaximized;
  applyLayout();
};

// Free drag & 8-direction resize for floating AI assistant window
(() => {
  const pane = $("aiPane");
  const hdr = $("aiPaneHeader");
  let dragCtx = null;
  let resizeCtx = null;

  hdr.addEventListener("dblclick", (e) => {
    if (!pane.classList.contains("is-floating") || e.target.closest("button, select, input")) return;
    layout.aiMaximized = !layout.aiMaximized;
    applyLayout();
  });

  hdr.addEventListener("pointerdown", (e) => {
    if (
      e.button !== 0 ||
      !pane.classList.contains("is-floating") ||
      e.target.closest("button, select, input, a")
    )
      return;
    if (layout.aiMaximized) {
      const r = pane.getBoundingClientRect();
      const ratioX = (e.clientX - r.left) / Math.max(1, r.width);
      layout.aiMaximized = false;
      const w = Math.max(360, Math.min(window.innerWidth - 24, Number(layout.aiFloatW) || 780));
      layout.aiFloatX = Math.round(e.clientX - w * ratioX);
      layout.aiFloatY = Math.max(8, Math.round(e.clientY - 20));
      applyLayout();
    }
    const rect = pane.getBoundingClientRect();
    dragCtx = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origL: rect.left,
      origT: rect.top,
      w: rect.width,
    };
    hdr.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  hdr.addEventListener("pointermove", (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.id) return;
    const nextL = Math.max(
      8 - dragCtx.w + 140,
      Math.min(window.innerWidth - 100, dragCtx.origL + (e.clientX - dragCtx.startX)),
    );
    const nextT = Math.max(
      8,
      Math.min(window.innerHeight - 64, dragCtx.origT + (e.clientY - dragCtx.startY)),
    );
    layout.aiFloatX = Math.round(nextL);
    layout.aiFloatY = Math.round(nextT);
    pane.style.left = layout.aiFloatX + "px";
    pane.style.top = layout.aiFloatY + "px";
  });

  const endDrag = (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.id) return;
    if (hdr.hasPointerCapture(e.pointerId)) hdr.releasePointerCapture(e.pointerId);
    dragCtx = null;
    saveLayout();
  };
  hdr.addEventListener("pointerup", endDrag);
  hdr.addEventListener("pointercancel", endDrag);

  pane.querySelectorAll(".ai-resize-handle").forEach((handle) => {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !pane.classList.contains("is-floating") || layout.aiMaximized) return;
      const rect = pane.getBoundingClientRect();
      resizeCtx = {
        id: e.pointerId,
        dir: handle.dataset.dir || "se",
        startX: e.clientX,
        startY: e.clientY,
        origL: rect.left,
        origT: rect.top,
        origW: rect.width,
        origH: rect.height,
      };
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });

    handle.addEventListener("pointermove", (e) => {
      if (!resizeCtx || e.pointerId !== resizeCtx.id) return;
      const dx = e.clientX - resizeCtx.startX;
      const dy = e.clientY - resizeCtx.startY;
      const minW = 360;
      const minH = 360;
      const maxW = Math.max(minW, window.innerWidth - 16);
      const maxH = Math.max(minH, window.innerHeight - 16);
      let l = resizeCtx.origL;
      let t = resizeCtx.origT;
      let w = resizeCtx.origW;
      let h = resizeCtx.origH;
      if (resizeCtx.dir.includes("e")) {
        w = Math.max(minW, Math.min(maxW, resizeCtx.origW + dx));
      }
      if (resizeCtx.dir.includes("s")) {
        h = Math.max(minH, Math.min(maxH, resizeCtx.origH + dy));
      }
      if (resizeCtx.dir.includes("w")) {
        const nextW = Math.max(minW, Math.min(maxW, resizeCtx.origW - dx));
        l = resizeCtx.origL + (resizeCtx.origW - nextW);
        w = nextW;
      }
      if (resizeCtx.dir.includes("n")) {
        const nextH = Math.max(minH, Math.min(maxH, resizeCtx.origH - dy));
        t = Math.max(8, resizeCtx.origT + (resizeCtx.origH - nextH));
        h = nextH;
      }
      layout.aiFloatX = Math.round(l);
      layout.aiFloatY = Math.round(t);
      layout.aiFloatW = Math.round(w);
      layout.aiFloatH = Math.round(h);
      pane.style.left = layout.aiFloatX + "px";
      pane.style.top = layout.aiFloatY + "px";
      pane.style.width = layout.aiFloatW + "px";
      pane.style.height = layout.aiFloatH + "px";
    });

    const endResize = (e) => {
      if (!resizeCtx || e.pointerId !== resizeCtx.id) return;
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      resizeCtx = null;
      saveLayout();
    };
    handle.addEventListener("pointerup", endResize);
    handle.addEventListener("pointercancel", endResize);
  });

  window.addEventListener("resize", () => {
    if (layout.aiFloating) applyLayout();
  });
})();

function updateBindSessionBtnState() {
  const btn = $("bindSessionBtn");
  if (!btn) return;
  const sid = aiState.activeSessionId;
  if (!sid) {
    btn.disabled = true;
    btn.textContent = "绑定论文";
    btn.classList.remove("toggle-on");
    return;
  }
  btn.disabled = false;
  const isBound = (aiState.boundSessionIds || []).includes(sid);
  btn.textContent = isBound ? "已绑定论文" : "绑定论文";
  btn.classList.toggle("toggle-on", isBound);
}

function renderAiSelectors() {
  const agentSel = $("aiAgentSelect");
  const prevAgent = aiState.selectedAgent;
  agentSel.innerHTML = '<option value="all">所有 Agent</option>';
  const seenAgents = new Set();
  for (const a of aiState.installed) {
    seenAgents.add(a.id);
    const opt = document.createElement("option");
    opt.value = a.id;
    opt.textContent = a.name + (a.default ? " (默认)" : "");
    if (a.id === prevAgent) opt.selected = true;
    agentSel.appendChild(opt);
  }
  for (const s of aiState.sessions) {
    if (s.agent && !seenAgents.has(s.agent)) {
      seenAgents.add(s.agent);
      const opt = document.createElement("option");
      opt.value = s.agent;
      opt.textContent = s.agent;
      if (s.agent === prevAgent) opt.selected = true;
      agentSel.appendChild(opt);
    }
  }

  const filtered = aiState.sessions.filter((s) =>
    aiState.selectedAgent === "all" ? true : s.agent === aiState.selectedAgent,
  );

  const sessSel = $("aiSessionSelect");
  sessSel.innerHTML = "";
  if (!filtered.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "暂无可继承的会话";
    sessSel.appendChild(opt);
    aiState.activeSessionId = "";
    updateBindSessionBtnState();
    return;
  }

  if (!filtered.some((s) => s.orcaSessionId === aiState.activeSessionId)) {
    aiState.activeSessionId =
      filtered.find((s) => s.group === "workspace" && s.sendable)?.orcaSessionId || "";
    aiState.entries = [];
    scheduleAiPoll(false);
  }
  if (!aiState.activeSessionId) {
    const empty = new Option("选择已有会话", "", true, true);
    sessSel.appendChild(empty);
  }
  const groups = [
    { key: "workspace", label: "当前论文关联会话" },
    { key: "external", label: "本机可继承对话" },
    { key: "pool", label: "工作台省流角色池" },
    { key: "terminal", label: "终端只读会话" },
  ];

  for (const g of groups) {
    const items = filtered.filter((s) => (s.group || "external") === g.key);
    if (!items.length) continue;
    const optGroup = document.createElement("optgroup");
    optGroup.label = g.label;
    for (const s of items) {
      const opt = document.createElement("option");
      opt.value = s.orcaSessionId;
      const title = s.title || s.workspace || s.orcaSessionId.slice(0, 8);
      const tags = [];
      if (s.roleTag) tags.push(s.roleTag);
      if (s.busy) tags.push("运行中");
      if (s.estimatedContextTokens > 0) tags.push("~" + formatTok(s.estimatedContextTokens) + " tok");
      const suffix = tags.length ? " · " + tags.join(" / ") : "";
      opt.textContent = "[" + s.agent + "] " + title + suffix;
      if (s.orcaSessionId === aiState.activeSessionId) opt.selected = true;
      optGroup.appendChild(opt);
    }
    sessSel.appendChild(optGroup);
  }
  updateBindSessionBtnState();
}

function renderAiFeed(scrollToBottom = true) {
  const feed = $("aiFeed");
  if (!aiState.activeSessionId) {
    const offlineHint =
      !aiState.installed?.length && !aiState.sessions?.length
        ? "当前未检测到活跃的 Orca 运行时，本地离线编写、制表与 LaTeX 编译仍完全可用；启动 Orca 后点右上角刷新即可连接 AI。"
        : "选择已有的 Orca 会话，或点击「新会话」开始。";
    feed.innerHTML =
      '<div class="empty-hint"><strong>开始论文对话</strong>' + escapeHtml(offlineHint) + "</div>";
    return;
  }
  if (!aiState.entries.length) {
    feed.innerHTML = '<div class="empty-hint">会话已连接，在下方输入指令即可开始协作。</div>';
    return;
  }

  const curSess = aiState.sessions.find((s) => s.orcaSessionId === aiState.activeSessionId);
  const agentLabel = curSess ? curSess.agent : "Agent";

  const blocks = [];
  let toolBatch = [];
  const flushTools = () => {
    if (!toolBatch.length) return;
    const last = toolBatch[toolBatch.length - 1];
    const names = [...new Set(toolBatch.map((t) => t.name || "tool"))].slice(0, 4).join(", ");
    const label =
      last.state === "running"
        ? "◌ 正在执行工具 " + (last.name || "tool") + "..."
        : "✓ 已调用 " + toolBatch.length + " 次工具 (" + names + ")";
    blocks.push('<div class="tool-trace">' + escapeHtml(label) + "</div>");
    toolBatch = [];
  };

  for (const e of aiState.entries) {
    if (e.kind === "tool") {
      toolBatch.push(e);
      continue;
    }
    const txt = (e.text || "").trim();
    if (!txt) continue;
    flushTools();

    if (e.role === "system") {
      blocks.push('<div class="tool-trace">' + escapeHtml(txt) + "</div>");
    } else if (e.role === "user") {
      blocks.push(
        '<div class="chat-msg user"><div class="msg-role">你</div><div>' +
          escapeHtml(txt).replace(/\n/g, "<br/>") +
          "</div></div>",
      );
    } else {
      blocks.push(
        '<div class="chat-msg assistant"><div class="msg-role">' +
          escapeHtml(agentLabel) +
          "</div><div>" +
          renderMarkdown(txt) +
          "</div></div>",
      );
    }
  }
  flushTools();

  feed.innerHTML = blocks.join("") || '<div class="empty-hint">最近窗口内暂无文本消息。</div>';
  if (scrollToBottom) feed.scrollTop = feed.scrollHeight;
}

function scheduleAiPoll(enable) {
  if (aiState.pollTimer) {
    clearInterval(aiState.pollTimer);
    aiState.pollTimer = null;
  }
  if (enable) {
    aiState.pollTimer = setInterval(() => {
      readActiveAiSession(false, true);
    }, 2200);
  }
}

async function readActiveAiSession(scrollToBottom = true, fromPoll = false) {
  if (!aiState.activeSessionId) {
    renderAiFeed(false);
    return;
  }
  try {
    const sessionId = aiState.activeSessionId;
    const prevState = aiState.runState;
    const prevCount = aiState.entries.length;
    const res = await fetch(
      "/api/agents/read?sessionId=" + encodeURIComponent(aiState.activeSessionId) + "&limit=100",
    );
    if (!res.ok) return;
    const data = await res.json();
    if (sessionId !== aiState.activeSessionId) return;
    aiState.entries = data.entries || [];
    setAiStateBadge(data.state || "done");

    const changed = aiState.entries.length !== prevCount || (fromPoll && data.state !== prevState);
    if (!fromPoll || changed) renderAiFeed(scrollToBottom || changed);

    const stillWorking = data.state === "working" || data.state === "running";
    if (stillWorking && !aiState.pollTimer) {
      scheduleAiPoll(true);
    } else if (!stillWorking && aiState.pollTimer) {
      scheduleAiPoll(false);
      await loadInfo(false);
      if (state.activeFile && !state.isDirty) {
        await openFile(state.activeFile, state.activeScope);
      }
    }
  } catch {}
}

async function loadAgentsAndSessions(force = false) {
  try {
    const res = await fetch("/api/agents" + (force ? "?force=1" : ""));
    if (!res.ok) return;
    const data = await res.json();
    aiState.installed = data.installed || [];
    aiState.sessions = data.sessions || [];
    if (aiState.restoredSession) {
      aiState.activeSessionId =
        aiState.sessions.find((s) => s.orcaSessionId === aiState.restoredSession && s.group === "workspace")
          ?.orcaSessionId || "";
      aiState.restoredSession = "";
    }
    aiState.boundSessionIds = data.boundSessionIds || [];
    if (data.modelsCatalog) cfgState.modelsCatalog = data.modelsCatalog;
    if (data.taskRoleMetas) cfgState.taskRoleMetas = data.taskRoleMetas;
    if (data.globalSettings) cfgState.globalSettings = data.globalSettings;
    if (data.paperConfig) cfgState.paperConfig = data.paperConfig;
    if (data.routingPolicy) aiState.routingPolicy = data.routingPolicy;
    if (data.rolePool) aiState.rolePool = data.rolePool;
    renderAiSelectors();
    renderAllInlineRoleBars();
    if (aiState.activeSessionId) {
      await readActiveAiSession(true, false);
    } else {
      renderAiFeed(false);
    }
  } catch (err) {
    $("aiFeed").innerHTML =
      '<div class="empty-hint">连接 Orca 运行时失败：' + escapeHtml(String(err)) + "</div>";
  }
}

function buildContextualPrompt(rawText, forSessionId) {
  if (!$("aiAttachCtx").checked || !state.workspace) return rawText;
  const sig = [
    state.workspace.paperDir,
    state.workspace.codeDir || "",
    state.activeScope + ":" + (state.activeFile || ""),
  ].join("|");
  // Deduplicate identical workspace/file context across consecutive turns in the same session to save tokens
  if (forSessionId && aiState.lastCtxSigBySession[forSessionId] === sig) {
    return rawText;
  }
  if (forSessionId) {
    aiState.lastCtxSigBySession[forSessionId] = sig;
  }
  const parts = [rawText, "", "---", "[Paper Assistant Workbench Context]"];
  parts.push("Paper Dir: " + state.workspace.paperDir);
  if (state.workspace.codeDir) parts.push("Linked Code Dir: " + state.workspace.codeDir);
  if (state.activeFile) {
    const base = state.activeScope === "code" ? state.workspace.codeDir || "" : state.workspace.paperDir;
    parts.push("Active File (" + state.activeScope + "): " + base + "/" + state.activeFile);
  }
  return parts.join("\n");
}

async function dispatchPromptToAiPane(displayPrompt, fullPrompt) {
  selectPane("aiPane");
  if (!layout.showAi) toggleAiPane(true);
  $("aiSendBtn").disabled = true;
  try {
    if (!aiState.activeSessionId) {
      const chosenAgent =
        aiState.selectedAgent !== "all"
          ? aiState.selectedAgent
          : (aiState.installed.find((a) => a.default) || aiState.installed[0] || { id: "codex" }).id;
      setAiStateBadge("sending");
      const launchRes = await fetch("/api/agents/launch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: chosenAgent, prompt: fullPrompt }),
      });
      const launchData = await launchRes.json();
      if (!launchRes.ok || !launchData.ok) throw new Error(launchData.error || "新建会话失败");
      if (launchData.sessionId) {
        aiState.activeSessionId = launchData.sessionId;
      }
      await loadAgentsAndSessions();
      scheduleAiPoll(true);
      return;
    }

    aiState.entries.push({ kind: "message", role: "user", text: displayPrompt });
    renderAiFeed(true);
    setAiStateBadge("working");

    const res = await fetch("/api/agents/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: aiState.activeSessionId, text: fullPrompt }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "发送失败");
    scheduleAiPoll(true);
  } catch (err) {
    showToast("发送失败：" + String(err), "err");
    setAiStateBadge("error");
  } finally {
    $("aiSendBtn").disabled = false;
  }
}

async function sendAiPrompt() {
  const raw = $("aiInput").value.trim();
  if (!raw) return;
  const curSess = aiState.sessions.find((s) => s.orcaSessionId === aiState.activeSessionId);
  if (curSess && curSess.kind === "terminal") {
    showToast("当前选中为终端只读会话，请切换聊天会话或点「+ 新会话」", "warn");
    return;
  }
  const fullText = buildContextualPrompt(raw, aiState.activeSessionId);
  $("aiInput").value = "";
  await dispatchPromptToAiPane(raw, fullText);
}
