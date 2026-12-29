// --- Multi-Turn Paper Ideation Studio & Context-Aware Academic Writing/Figure Micro-Guides ---
let ideationUiState = {
  loaded: false,
  busy: false,
  blueprintOpen: false,
  stages: [],
  targetJournal: null,
  state: {
    schemaVersion: 1,
    updatedAt: 0,
    stage: 1,
    language: "en",
    sessionId: "",
    blueprint: {
      researchTopic: "",
      bottleneck: "",
      selectedDirection: "",
      candidateDirections: [],
      priorAssumption: "",
      bitFlip: "",
      onePing: "",
      titleCandidates: [],
      selectedTitle: "",
      contributions: [],
      decisiveAblation: "",
      riskAndFallback: "",
      backboneFigures: [],
      outlineSections: [],
    },
    messages: [],
  },
};

let academicGuideCatalog = {
  loaded: false,
  cards: [],
  activeCardId: "sec-introduction",
  filterKind: "all",
};

const DEFAULT_IDEATION_STAGES = [
  {
    stage: 1,
    shortLabel: "① 选题",
    title: "灵感锚定与可行性×价值筛选",
    framework: "Uri Alon 帕累托前沿 + Heilmeier Q2",
    goal: "明确研究领域、现有方案失效条件与可用数据算力，对比 2–3 个切入方向。",
  },
  {
    stage: 2,
    shortLabel: "② 翻转",
    title: "隐含假设翻转 (Bit-Flip) 与唯一洞察",
    framework: "Stanford CS197 Bit-Flip + SPJ One Ping",
    goal: "锁定前人默认旧假设、本文翻转机制、一句话核心洞察与候选标题。",
  },
  {
    stage: 3,
    shortLabel: "③ 贡献",
    title: "可证伪贡献与决定性消融设计",
    framework: "DARPA Heilmeier Q8 + 前向引用贡献法",
    goal: "拟定 3–4 条可证伪贡献，设计剥离混杂因素的决定性消融与风险备选。",
  },
  {
    stage: 4,
    shortLabel: "④ 图表",
    title: "核心图表骨架先行（先定图再写字）",
    framework: "George Whitesides 图表先行法",
    goal: "锁定支撑全文主线的 4–5 张核心图/三线表及其一句话核心结论。",
  },
  {
    stage: 5,
    shortLabel: "⑤ 大纲",
    title: "C-C-C 逐节大纲定稿与 LaTeX 落盘",
    framework: "Mensh & Kording C-C-C + Swales CARS",
    goal: "确认完整章节与段落角色大纲，一键导出 Markdown 或生成模块化 LaTeX 工程。",
  },
];

function countLockedBlueprintSlots(bp) {
  if (!bp) return 0;
  let n = 0;
  if ((bp.researchTopic || bp.selectedDirection || "").trim()) n++;
  if ((bp.priorAssumption || bp.bitFlip || "").trim()) n++;
  if ((bp.onePing || "").trim()) n++;
  if (Array.isArray(bp.contributions) && bp.contributions.length > 0) n++;
  if (Array.isArray(bp.backboneFigures) && bp.backboneFigures.length > 0) n++;
  if (Array.isArray(bp.outlineSections) && bp.outlineSections.length > 0) n++;
  return n;
}

function renderIdeationStudio() {
  const panel = $("aiIdeationPanel");
  if (!panel) return;
  const st = ideationUiState.state || {};
  const bp = st.blueprint || {};
  const curStage = Number(st.stage) || 1;
  const stages = ideationUiState.stages?.length ? ideationUiState.stages : DEFAULT_IDEATION_STAGES;

  if ($("idLangSelect")) $("idLangSelect").value = st.language === "zh" ? "zh" : "en";
  renderInlineRoleBar("inlineRoleIdeation", "chat", "构思导师");

  const lockedCount = countLockedBlueprintSlots(bp);
  const bpToggle = $("idBlueprintToggleBtn");
  if (bpToggle) {
    bpToggle.textContent = "蓝图 (" + lockedCount + "/6) " + (ideationUiState.blueprintOpen ? "▴" : "▾");
    bpToggle.classList.toggle("toggle-on", ideationUiState.blueprintOpen);
    bpToggle.setAttribute("aria-expanded", String(ideationUiState.blueprintOpen));
  }
  const drawer = $("idBlueprintDrawer");
  if (drawer) drawer.hidden = !ideationUiState.blueprintOpen;

  // Render 5-step progress pills
  const stageBar = $("idStageBar");
  if (stageBar) {
    stageBar.innerHTML = stages
      .map((s) => {
        const isCur = s.stage === curStage;
        const isDone =
          (s.stage === 1 && Boolean(bp.researchTopic || bp.selectedDirection)) ||
          (s.stage === 2 && Boolean(bp.bitFlip || bp.onePing)) ||
          (s.stage === 3 && Array.isArray(bp.contributions) && bp.contributions.length > 0) ||
          (s.stage === 4 && Array.isArray(bp.backboneFigures) && bp.backboneFigures.length > 0) ||
          (s.stage === 5 && Array.isArray(bp.outlineSections) && bp.outlineSections.length > 0);
        return (
          '<button type="button" class="id-stage-pill' +
          (isCur ? " is-active" : "") +
          (isDone ? " is-done" : "") +
          '" data-id-stage="' +
          s.stage +
          '" title="' +
          escapeHtml(s.title + " · " + s.framework) +
          '" aria-pressed="' +
          String(isCur) +
          '">' +
          escapeHtml(s.shortLabel.replace(/\s+.*/, "")) +
          (isDone ? " ✓" : "") +
          "</button>"
        );
      })
      .join("");
    stageBar.querySelectorAll("button[data-id-stage]").forEach((b) => {
      b.onclick = () => void switchIdeationStage(Number(b.dataset.idStage));
    });
  }

  const meta = stages.find((s) => s.stage === curStage) || stages[0];
  const metaBanner = $("idStageGoalBox");
  if (metaBanner && meta) {
    const venueTag = cfgState.targetJournal
      ? "目标：" + (cfgState.targetJournal.shortName || cfgState.targetJournal.name)
      : "通用高水平学术规范";
    metaBanner.innerHTML =
      '<div class="id-goal-top"><strong>第 ' +
      meta.stage +
      "/5 步 · " +
      escapeHtml(meta.title) +
      '</strong><span class="fr-cat-pill">' +
      escapeHtml(venueTag) +
      "</span></div>" +
      '<div class="id-goal-sub">' +
      escapeHtml(meta.goal) +
      "</div>";
  }

  // Sync Blueprint Editor Fields
  if ($("idBpTopicInput")) $("idBpTopicInput").value = bp.selectedDirection || bp.researchTopic || "";
  if ($("idBpTitleInput")) $("idBpTitleInput").value = bp.selectedTitle || bp.titleCandidates?.[0] || "";
  if ($("idBpOldBitInput")) $("idBpOldBitInput").value = bp.priorAssumption || bp.bottleneck || "";
  if ($("idBpFlipInput")) $("idBpFlipInput").value = bp.bitFlip || "";
  if ($("idBpOnePingInput")) $("idBpOnePingInput").value = bp.onePing || "";
  if ($("idBpAblationInput")) $("idBpAblationInput").value = bp.decisiveAblation || "";

  const titleChipsBox = $("idBpTitleChips");
  if (titleChipsBox) {
    const cands = Array.isArray(bp.titleCandidates) ? bp.titleCandidates : [];
    titleChipsBox.innerHTML = cands
      .map(
        (t) =>
          '<button type="button" class="chip-btn' +
          (t === bp.selectedTitle ? " toggle-on" : "") +
          '" data-pick-title="' +
          escapeHtml(t) +
          '">' +
          escapeHtml(t) +
          "</button>",
      )
      .join("");
    titleChipsBox.querySelectorAll("button[data-pick-title]").forEach((btn) => {
      btn.onclick = () => {
        $("idBpTitleInput").value = btn.dataset.pickTitle;
        void saveIdeationBlueprintEdits(true);
      };
    });
  }

  const summaryBox = $("idBpSummaryLists");
  if (summaryBox) {
    const contribs = Array.isArray(bp.contributions) ? bp.contributions : [];
    const figs = Array.isArray(bp.backboneFigures) ? bp.backboneFigures : [];
    const secs = Array.isArray(bp.outlineSections) ? bp.outlineSections : [];
    const parts = [];
    if (contribs.length) {
      parts.push(
        '<div class="id-bp-block"><strong>可证伪贡献 (' +
          contribs.length +
          ")</strong>" +
          contribs
            .map(
              (c, idx) =>
                '<div class="id-bp-item">' +
                (idx + 1) +
                ". " +
                escapeHtml(c.claim) +
                ' <span class="id-ref-chip">\\' +
                "ref{" +
                escapeHtml(c.sectionRef || "sec:method") +
                "}</span></div>",
            )
            .join("") +
          "</div>",
      );
    }
    if (figs.length) {
      parts.push(
        '<div class="id-bp-block"><strong>核心图表骨架 (' +
          figs.length +
          ")</strong>" +
          figs
            .map(
              (f) =>
                '<div class="id-bp-item"><span class="id-ref-chip">' +
                escapeHtml(f.label) +
                "</span> <b>" +
                escapeHtml(f.visualType) +
                "</b>：" +
                escapeHtml(f.takeaway) +
                "</div>",
            )
            .join("") +
          "</div>",
      );
    }
    if (secs.length) {
      parts.push(
        '<div class="id-bp-block"><strong>逐节大纲 (' +
          secs.length +
          " 节)</strong>" +
          secs
            .map(
              (s) =>
                '<div class="id-bp-item"><code>' +
                escapeHtml(s.file) +
                "</code> · <b>" +
                escapeHtml(s.title) +
                "</b> (" +
                (s.moves?.length || 0) +
                " 段)</div>",
            )
            .join("") +
          "</div>",
      );
    }
    summaryBox.innerHTML =
      parts.join("") ||
      '<div class="empty-hint" style="padding:4px 0;">随着多轮对话推进，AI 导师提炼的贡献清单、核心图表与章节大纲会自动在此汇总，也可随时手动微调。</div>';
  }

  renderIdeationMessagesFeed();
}

function renderIdeationMessagesFeed(scrollToBottom = true) {
  const feed = $("idChatFeed");
  if (!feed) return;
  const msgs = ideationUiState.state?.messages || [];
  if (!msgs.length) {
    feed.innerHTML =
      '<div class="id-welcome-card">' +
      "<strong>💡 在动笔写第一行 LaTeX 前，先用多轮对话把论文灵魂打磨锋利</strong>" +
      "<p>融合 <b>Uri Alon 选题法</b>、<b>Stanford CS197 假设翻转 (Bit-Flip)</b>、<b>DARPA Heilmeier 终考</b>、<b>Whitesides 图表先行</b> 与 <b>Mensh &amp; Kording C-C-C 大纲法</b>，5 轮对话即可锁定方向并生成可编译骨架：</p>" +
      '<div class="id-starter-cards">' +
      '<button type="button" class="id-starter-btn" data-id-kick="我想从零构思一篇新论文。目前我关注的研究领域与初步痛点是：现有主流方法在真实复杂/低资源条件下容易失效，请帮我对比 2-3 个高价值且可落地的切入方向。">' +
      "<strong>🌱 从痛点探索切入方向</strong><span>只有初步领域想法，帮我拆解 2–3 个可行×高价值方向</span></button>" +
      '<button type="button" class="id-starter-btn" data-id-kick="我已经完成了核心算法/初步实验，想开始动笔写论文。请通过多轮提问帮我提炼 Bit-Flip 假设翻转、一句话核心洞察 (One Ping)、核心图表骨架与逐节写作大纲。">' +
      "<strong>📊 已有方法/结果，提炼故事线与大纲</strong><span>把实验与模型转化为审稿人一眼认可的论证闭环</span></button>" +
      '<button type="button" class="id-starter-btn" data-id-kick="请结合当前目标期刊/顶会的审稿偏好，帮我规划一篇结构紧凑的方法论文：从核心问题、无混杂消融设计到 4-5 张主图与三线表布局。">' +
      "<strong>🎯 按目标刊会定制篇幅与图表骨架</strong><span>先定核心图表与可证伪贡献，再落盘模块化 .tex</span></button>" +
      "</div></div>";
    feed.querySelectorAll("button[data-id-kick]").forEach((btn) => {
      btn.onclick = () => {
        const inp = $("idInput");
        inp.value = btn.dataset.idKick;
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      };
    });
    return;
  }

  const htmlBlocks = msgs.map((m, idx) => {
    const isLastAssistant = m.role === "assistant" && idx === msgs.length - 1;
    if (m.role === "user") {
      return (
        '<div class="chat-msg user"><div class="msg-role">你 · 第 ' +
        (m.stage || 1) +
        "/5 步</div><div>" +
        escapeHtml(m.text).replace(/\n/g, "<br/>") +
        "</div></div>"
      );
    }
    const roleTag =
      "构思导师 · 第 " + (m.stage || 1) + "/5 步" + (m.modelLabel ? " (" + m.modelLabel + ")" : "");
    const chips =
      isLastAssistant && Array.isArray(m.suggestedReplies) && m.suggestedReplies.length
        ? '<div class="id-suggest-chips">' +
          m.suggestedReplies
            .map(
              (rep) =>
                '<button type="button" class="chip-btn id-reply-chip" data-id-reply="' +
                escapeHtml(rep) +
                '">↵ ' +
                escapeHtml(rep) +
                "</button>",
            )
            .join("") +
          "</div>"
        : "";
    return (
      '<div class="chat-msg assistant"><div class="msg-role">' +
      escapeHtml(roleTag) +
      "</div><div>" +
      renderMarkdown(m.text) +
      "</div>" +
      chips +
      "</div>"
    );
  });

  if (ideationUiState.busy) {
    htmlBlocks.push(
      '<div class="chat-msg assistant">' +
        renderSkeletonBlock("构思导师正在推敲研究方向并同步更新结构化蓝图...") +
        "</div>",
    );
  }

  feed.innerHTML = htmlBlocks.join("");
  feed.querySelectorAll("button[data-id-reply]").forEach((btn) => {
    btn.onclick = () => {
      if (ideationUiState.busy) return;
      $("idInput").value = btn.dataset.idReply;
      void sendIdeationTurn();
    };
  });
  if (scrollToBottom) feed.scrollTop = feed.scrollHeight;
}

async function loadIdeationStateFromServer(force = false) {
  if (ideationUiState.loaded && !force) {
    renderIdeationStudio();
    return;
  }
  try {
    const res = await fetch("/api/ideation/state");
    const data = await res.json();
    if (!res.ok || !data.ok) return;
    ideationUiState.loaded = true;
    ideationUiState.state = data.state || ideationUiState.state;
    if (Array.isArray(data.stages) && data.stages.length) ideationUiState.stages = data.stages;
    ideationUiState.targetJournal = data.targetJournal || null;
    renderIdeationStudio();
  } catch {}
}

async function switchIdeationStage(nextStage) {
  if (!nextStage || nextStage < 1 || nextStage > 5) return;
  ideationUiState.state.stage = nextStage;
  renderIdeationStudio();
  try {
    const res = await fetch("/api/ideation/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stage: nextStage,
        language: $("idLangSelect")?.value || ideationUiState.state.language || "en",
      }),
    });
    const data = await res.json();
    if (res.ok && data.ok && data.state) {
      ideationUiState.state = data.state;
      renderIdeationStudio();
    }
  } catch {}
}

async function saveIdeationBlueprintEdits(silent = false) {
  const topicVal = $("idBpTopicInput")?.value.trim() || "";
  const existingTopic = ideationUiState.state?.blueprint?.researchTopic || "";
  const patch = {
    researchTopic: existingTopic || topicVal,
    selectedDirection: topicVal,
    selectedTitle: $("idBpTitleInput")?.value.trim() || "",
    priorAssumption: $("idBpOldBitInput")?.value.trim() || "",
    bitFlip: $("idBpFlipInput")?.value.trim() || "",
    onePing: $("idBpOnePingInput")?.value.trim() || "",
    decisiveAblation: $("idBpAblationInput")?.value.trim() || "",
  };
  try {
    const res = await fetch("/api/ideation/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        language: $("idLangSelect")?.value || "en",
        blueprintPatch: patch,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "保存蓝图失败");
    ideationUiState.state = data.state;
    renderIdeationStudio();
    if (!silent) showToast("已保存论文构思蓝图", "ok", 2000);
  } catch (err) {
    showToast("保存蓝图失败：" + (err.message || String(err)), "err");
  }
}

async function sendIdeationTurn() {
  if (ideationUiState.busy) return;
  const input = $("idInput");
  const message = (input?.value || "").trim();
  if (!message) {
    showToast("请先输入你的研究想法、痛点或对上一轮问题的回应", "warn", 2400);
    input?.focus();
    return;
  }
  ideationUiState.busy = true;
  if ($("idSendBtn")) $("idSendBtn").disabled = true;
  input.value = "";

  // Optimistic local echo
  const prevMsgs = [...(ideationUiState.state.messages || [])];
  ideationUiState.state.messages = [
    ...prevMsgs,
    {
      id: "pending-u",
      role: "user",
      text: message,
      stage: ideationUiState.state.stage || 1,
      createdAt: Date.now(),
    },
  ];
  renderIdeationMessagesFeed(true);
  setAiStateBadge("working");

  try {
    const mode = $("idModeSelect")?.value === "offline" ? "offline" : "auto";
    const language = $("idLangSelect")?.value === "zh" ? "zh" : "en";
    const res = await fetch("/api/ideation/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        stage: ideationUiState.state.stage || 1,
        language,
        mode,
        allowOfflineFallback: true,
        modelSpec: getEffectiveRoleSpec("chat"),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "构思对话未完成");
    ideationUiState.state = data.state;
    if (
      countLockedBlueprintSlots(data.state?.blueprint) > 0 &&
      !ideationUiState.blueprintOpen &&
      data.state?.stage >= 4
    ) {
      ideationUiState.blueprintOpen = true;
    }
    renderIdeationStudio();
    refreshSchedulerOverview(false);
  } catch (err) {
    ideationUiState.state.messages = prevMsgs;
    input.value = message;
    renderIdeationMessagesFeed(false);
    showToast("构思请求失败：" + (err.message || String(err)), "err", 4200);
  } finally {
    ideationUiState.busy = false;
    if ($("idSendBtn")) $("idSendBtn").disabled = false;
    setAiStateBadge("done");
    renderIdeationMessagesFeed(true);
  }
}

async function exportIdeationOutlineToMarkdown() {
  if (!(await guardDraft())) return;
  const btn = $("idExportMdBtn");
  if (btn) btn.disabled = true;
  try {
    if (ideationUiState.blueprintOpen) await saveIdeationBlueprintEdits(true);
    const res = await fetch("/api/ideation/export-outline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ writeRootCopy: true }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "导出构思大纲失败");
    await loadInfo(false);
    if (data.rootRelPath) {
      await openFile(data.rootRelPath, "paper");
    }
    showToast("已导出论文构思与逐节大纲至 " + (data.rootRelPath || data.internalRelPath), "ok", 2800);
  } catch (err) {
    showToast("导出大纲失败：" + (err.message || String(err)), "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function previewAndScaffoldIdeationLatex() {
  if (!(await guardDraft())) return;
  const btn = $("idScaffoldTexBtn");
  if (btn) btn.disabled = true;
  try {
    if (ideationUiState.blueprintOpen) await saveIdeationBlueprintEdits(true);
    const prevRes = await fetch("/api/ideation/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ previewOnly: true }),
    });
    const prevData = await prevRes.json();
    if (!prevRes.ok || !prevData.ok) throw Error(prevData.error || "生成骨架预演失败");

    const files = prevData.files || [];
    const conflicts = prevData.conflicts || [];
    const mainPreview = files.find((f) => f.relPath === "main.tex")?.content || "";
    const secsPreview = files
      .filter((f) => f.relPath !== "main.tex")
      .map(
        (f) => "=== " + f.relPath + (f.exists ? " [将备份原文件后覆盖]" : " [新建]") + " ===\n" + f.content,
      )
      .join("\n\n");

    const confirmed = await reviewDialog({
      title: "预览并生成模块化 LaTeX 论文骨架（共 " + files.length + " 个文件）",
      note:
        (conflicts.length
          ? "检测到已有同名文件（" +
            conflicts.join("、") +
            "）：确认后系统会自动在 tmp/backups 备份旧稿再写入。"
          : "将在当前论文目录创建 main.tex 与模块化章节 sections/*.tex。") +
        " 所有实验指标均保留真实占位符，绝不编造虚假数据。",
      panes: [
        ["main.tex 主稿预览", mainPreview],
        ["sections/*.tex 模块化章节与图表骨架", secsPreview],
      ],
      accept: conflicts.length ? "备份旧文件并生成骨架" : "确认生成并打开 main.tex",
      cancel: "返回继续微调",
    });
    if (!confirmed) return;

    const writeRes = await fetch("/api/ideation/scaffold", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ previewOnly: false, overwrite: conflicts.length > 0 }),
    });
    const writeData = await writeRes.json();
    if (!writeRes.ok || !writeData.ok) throw Error(writeData.error || "写入 LaTeX 骨架失败");

    if (writeData.recommendedEngine && $("engineSelect")) {
      $("engineSelect").value = writeData.recommendedEngine;
    }
    await loadInfo(false);
    await openFile("main.tex", "paper");
    showToast("已按构思蓝图生成模块化 LaTeX 论文骨架！按 Ctrl+Enter 即可直接编译预览 PDF", "ok", 3800);
  } catch (err) {
    showToast("生成 LaTeX 骨架未完成：" + (err.message || String(err)), "err", 4500);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function resetIdeationConversation() {
  const ok = await reviewDialog({
    title: "重置当前论文的构思对话与蓝图",
    note: "确定清空当前构思记录并重新从第 1 步开始构思吗？（已导出的 .md 或 .tex 稿件文件不受影响）",
    panes: [],
    accept: "确认重置",
    cancel: "保留当前构思",
  });
  if (!ok) return;
  try {
    const res = await fetch("/api/ideation/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reset: true,
        language: $("idLangSelect")?.value || "en",
      }),
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      ideationUiState.state = data.state;
      ideationUiState.blueprintOpen = false;
      renderIdeationStudio();
      showToast("已开启新一轮论文构思", "ok", 1800);
    }
  } catch (err) {
    showToast("重置失败：" + String(err), "err");
  }
}

// --- Context-Aware Academic Writing & Scientific Figure Micro-Guides Modal/Drawer ---
function detectCurrentEditorSectionHint() {
  const ed = $("editor");
  const activeFile = state.activeFile || "";
  if (!ed || !ed.value) return activeFile;
  const cursor = ed.selectionStart || 0;
  const before = ed.value.slice(0, cursor);
  if (/\.md$/i.test(activeFile)) {
    const mdHeadings = [...before.matchAll(/^#{1,4}\s+(.+)$/gm)];
    if (mdHeadings.length) return mdHeadings.at(-1)[1] + " " + activeFile;
    return activeFile;
  }
  const secMatches = [...before.matchAll(/\\(?:section|subsection)\*?(?:\[[^\]]*\])?\s*\{([^\n]*)\}/g)];
  if (secMatches.length) return secMatches.at(-1)[1] + " " + activeFile;
  if (/\\begin\{abstract\}/.test(before) && !/\\end\{abstract\}/.test(before)) return "abstract";
  return activeFile;
}

function matchLocalGuideCardId(hint) {
  const s = String(hint || "").toLowerCase();
  if (/abstract|摘要/.test(s)) return "sec-abstract";
  if (/related|literature|prior\s*work|相关|综述/.test(s)) return "sec-related-work";
  if (/intro|引言|绪论/.test(s)) return "sec-introduction";
  if (/background|背景/.test(s)) return "sec-related-work";
  if (/method|approach|algorithm|model|方法|模型|算法/.test(s)) return "sec-methods";
  if (/result|experiment|eval|ablation|实验|结果|消融/.test(s)) return "sec-results";
  if (/discussion|conclusion|limitation|讨论|结论|局限/.test(s)) return "sec-discussion-conclusion";
  if (/title|标题|关键词/.test(s)) return "sec-title-keywords";
  return "sec-introduction";
}

function updateContextualWritingGuidePill() {
  const btn = $("wqGuideBtn");
  if (!btn) return;
  const cardId = matchLocalGuideCardId(detectCurrentEditorSectionHint());
  const shortMap = {
    "sec-title-keywords": "标题要诀",
    "sec-abstract": "摘要五步法",
    "sec-introduction": "引言 CARS",
    "sec-related-work": "相关工作谱系",
    "sec-methods": "方法要诀",
    "sec-results": "结果要诀",
    "sec-discussion-conclusion": "讨论/局限要诀",
  };
  btn.querySelector("span")
    ? (btn.querySelector("span").textContent = shortMap[cardId] || "写作锦囊")
    : (btn.textContent = shortMap[cardId] || "写作锦囊");
  btn.dataset.matchedCard = cardId;
}

async function ensureAcademicGuidesLoaded() {
  if (academicGuideCatalog.loaded && academicGuideCatalog.cards.length) return;
  try {
    const res = await fetch("/api/guides");
    const data = await res.json();
    if (res.ok && data.ok && Array.isArray(data.cards)) {
      academicGuideCatalog.cards = data.cards;
      academicGuideCatalog.loaded = true;
    }
  } catch {}
}

function renderAcademicGuidesModalContent() {
  const navBox = $("guidesCardTabs");
  const bodyBox = $("guidesCardDetail");
  if (!navBox || !bodyBox) return;

  document.querySelectorAll("#guidesKindSeg button").forEach((b) => {
    b.classList.toggle("active", b.dataset.gkind === academicGuideCatalog.filterKind);
  });

  const visibleCards = academicGuideCatalog.cards.filter((c) =>
    academicGuideCatalog.filterKind === "all" ? true : c.kind === academicGuideCatalog.filterKind,
  );
  if (!visibleCards.length) {
    navBox.innerHTML = "";
    bodyBox.innerHTML = '<div class="empty-hint">正在加载学术写作与科研绘图精华要诀...</div>';
    return;
  }
  if (!visibleCards.some((c) => c.id === academicGuideCatalog.activeCardId)) {
    academicGuideCatalog.activeCardId = visibleCards[0].id;
  }

  navBox.innerHTML = visibleCards
    .map((c) => {
      const active = c.id === academicGuideCatalog.activeCardId;
      return (
        '<button type="button" class="guide-nav-pill' +
        (active ? " is-active" : "") +
        '" data-guide-id="' +
        escapeHtml(c.id) +
        '">' +
        '<span class="guide-kind-dot ' +
        escapeHtml(c.kind) +
        '"></span>' +
        escapeHtml(c.shortTag || c.titleZh) +
        "</button>"
      );
    })
    .join("");
  navBox.querySelectorAll("button[data-guide-id]").forEach((b) => {
    b.onclick = () => {
      academicGuideCatalog.activeCardId = b.dataset.guideId;
      renderAcademicGuidesModalContent();
    };
  });

  const card = visibleCards.find((c) => c.id === academicGuideCatalog.activeCardId) || visibleCards[0];
  bodyBox.innerHTML =
    '<div class="guide-detail-head">' +
    "<div><h4>" +
    escapeHtml(card.titleZh) +
    ' <small style="color:var(--muted);font-weight:500;">' +
    escapeHtml(card.titleEn) +
    "</small></h4>" +
    '<div class="guide-auth-row">权威来源：' +
    (card.authorities || []).map((a) => '<span class="fr-cat-pill">' + escapeHtml(a) + "</span>").join(" ") +
    "</div></div>" +
    '<button type="button" id="guideRunAiAuditBtn" class="primary mini-btn" data-icon="spark">按此要诀请 AI 诊断</button>' +
    "</div>" +
    '<div class="guide-core-rule"><strong>核心法则：</strong>' +
    escapeHtml(card.coreRule) +
    "</div>" +
    '<div class="guide-two-cols">' +
    '<div class="guide-col ok-col"><strong>✓ 必查高分清单 (Checklist)</strong><ul>' +
    (card.checklist || []).map((item) => "<li>" + escapeHtml(item) + "</li>").join("") +
    "</ul></div>" +
    '<div class="guide-col anti-col"><strong>✕ 常见拒稿反模式 (Anti-Patterns)</strong><ul>' +
    (card.antiPatterns || []).map((item) => "<li>" + escapeHtml(item) + "</li>").join("") +
    "</ul></div>" +
    "</div>";

  const auditBtn = $("guideRunAiAuditBtn");
  if (auditBtn) {
    auditBtn.onclick = () => {
      $("academicGuidesModal")?.classList.remove("open");
      if (!layout.showAi) toggleAiPane(true);
      switchAiSubTab("chat");
      const ed = $("editor");
      const sel =
        ed && ed.selectionEnd > ed.selectionStart
          ? ed.value.slice(ed.selectionStart, ed.selectionEnd).trim()
          : "";
      $("aiInput").value = card.aiAuditPrompt + (sel ? "\n\n待诊断选段：\n" + sel.slice(0, 2200) : "");
      $("aiInput").focus();
      showToast("已按「" + card.shortTag + "」要诀填入诊断指令（按 Enter 发送）", "ok", 2300);
    };
  }
}

async function openAcademicGuidesModal(preferredKind = "all", preferredCardId = "") {
  const modal = $("academicGuidesModal");
  if (!modal) return;
  academicGuideCatalog.filterKind = preferredKind;
  if (preferredCardId) {
    academicGuideCatalog.activeCardId = preferredCardId;
  } else if (preferredKind === "figure") {
    academicGuideCatalog.activeCardId = "fig-architecture-schematic";
  } else {
    academicGuideCatalog.activeCardId = matchLocalGuideCardId(detectCurrentEditorSectionHint());
  }
  modal.classList.add("open");
  await ensureAcademicGuidesLoaded();
  renderAcademicGuidesModalContent();
}

function resetIdeationStateForWorkspaceSwitch() {
  ideationUiState.loaded = false;
  ideationUiState.busy = false;
  ideationUiState.blueprintOpen = false;
  if (fullReviewState.mode === "ideation") {
    void loadIdeationStateFromServer(true);
  }
}

// Wire event listeners
if ($("idBlueprintToggleBtn")) {
  $("idBlueprintToggleBtn").onclick = () => {
    ideationUiState.blueprintOpen = !ideationUiState.blueprintOpen;
    renderIdeationStudio();
  };
}
if ($("idSaveBlueprintBtn")) {
  $("idSaveBlueprintBtn").onclick = () => void saveIdeationBlueprintEdits(false);
}
if ($("idLangSelect")) {
  $("idLangSelect").onchange = () => void saveIdeationBlueprintEdits(true);
}
if ($("idResetBtn")) {
  $("idResetBtn").onclick = () => void resetIdeationConversation();
}
if ($("idSendBtn")) {
  $("idSendBtn").onclick = () => void sendIdeationTurn();
}
if ($("idInput")) {
  $("idInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendIdeationTurn();
    }
  });
}
if ($("idExportMdBtn")) {
  $("idExportMdBtn").onclick = () => void exportIdeationOutlineToMarkdown();
}
if ($("idScaffoldTexBtn")) {
  $("idScaffoldTexBtn").onclick = () => void previewAndScaffoldIdeationLatex();
}
if ($("starterIdeationBtn")) {
  $("starterIdeationBtn").onclick = () => {
    if (typeof setWorkspaceTaskMode === "function") setWorkspaceTaskMode("ideation");
  };
}
if ($("wqGuideBtn")) {
  $("wqGuideBtn").onclick = () =>
    void openAcademicGuidesModal("section", $("wqGuideBtn").dataset.matchedCard || "");
}
if ($("ilFigureGuideBtn")) {
  $("ilFigureGuideBtn").onclick = () => void openAcademicGuidesModal("figure", "fig-architecture-schematic");
}
if ($("openGuidesQuickBtn")) {
  $("openGuidesQuickBtn").onclick = () => void openAcademicGuidesModal("all", "");
}
if ($("guidesCloseBtn")) {
  $("guidesCloseBtn").onclick = () => $("academicGuidesModal")?.classList.remove("open");
}
document.querySelectorAll("#guidesKindSeg button").forEach((b) => {
  b.onclick = () => {
    academicGuideCatalog.filterKind = b.dataset.gkind || "all";
    renderAcademicGuidesModalContent();
  };
});
$("editor")?.addEventListener("click", updateContextualWritingGuidePill);
$("editor")?.addEventListener("keyup", updateContextualWritingGuidePill);
