// --- Editorial Full-Paper Review, Batch Stashed Annotations & Per-Figure Visual Annotations ---
let stagedAnnotations = [];
let figureAnnotationsMap = {}; // { [figureRelPath]: Array<{ id, index, shape, xPct, yPct, wPct, hPct, note }> }
let figureGlobalNotesMap = {}; // { [figureRelPath]: string }

let fullReviewState = {
  mode: "chat",
  reviewJournal: null,
  reviewContext: null,
  coverageNote: "",
  round: 1,
  requirement: "",
  summary: "",
  sessionId: "",
  agent: "",
  items: [],
  appliedHistory: [],
  qaLog: [],
  activeTaskId: "",
  pendingBatchCtx: null,
};

// A one-shot override is not a workspace preference. Never restore it on reload.
function takeFullContextOverride() {
  const checkbox = $("frForceFullCheck");
  const force = checkbox.checked;
  checkbox.checked = false;
  return force || undefined;
}

function reviewContextNote(context) {
  if (!context) return "";
  const { mode, sentChars, totalChars, removedFiles } = context;
  if (![sentChars, totalChars].every((n) => Number.isSafeInteger(n) && n >= 0)) return "";
  const count = sentChars.toLocaleString("zh-CN");
  const total = totalChars.toLocaleString("zh-CN");
  let receipt;
  if (mode === "file")
    receipt = "Agent 已返回全部分节回执 · 稿件 " + total + " 字符 · 文件读取用量未计入估算";
  else if (mode === "reuse") receipt = "沿用会话中的原稿 · 本轮未重发正文";
  else if (mode === "delta") receipt = "仅发送改动 · 正文 " + count + " / " + total + " 字符";
  else if (mode === "full")
    receipt =
      sentChars === totalChars
        ? "发送全文 · 正文 " + count + " 字符"
        : "已发送正文 " + count + " / " + total + " 字符";
  else return "";
  if (context.fallback) receipt = "已回退至源码分块 · " + receipt;
  if (Number.isSafeInteger(removedFiles) && removedFiles > 0)
    receipt += " · 移除 " + removedFiles + " 个文件";
  return (
    '<div class="fr-context-note" title="仅统计本轮发送的源稿正文字符，不含指令、写作指南和会话历史。">' +
    escapeHtml(receipt) +
    "</div>"
  );
}

function reviewJournalId() {
  return cfgState.targetJournal?.id || "";
}

function reviewJournalChanged() {
  return !!fullReviewState.reviewJournal && fullReviewState.reviewJournal.id !== reviewJournalId();
}

function renderReviewJournal() {
  const journal = cfgState.targetJournal;
  const name = $("frTargetName");
  name.textContent = journal?.shortName || journal?.name || "通用审阅";
  name.title = journal
    ? journal.name + " · 按当前投稿目标审阅贡献、论证与行文"
    : "设置目标期刊后，审阅将参考期刊定位与写作要求。";
  $("frTargetBtn").textContent = journal ? "更换期刊" : "设置期刊";
  const notice = $("frTargetNotice");
  notice.hidden = !reviewJournalChanged();
  notice.textContent = notice.hidden
    ? ""
    : "下方结果基于「" +
      fullReviewState.reviewJournal.shortName +
      "」。请重新开始全文审阅，再按新目标追问或迭代。";
}

function hasCurrentReviewContext() {
  if (!reviewJournalChanged()) return true;
  showToast($("frTargetNotice").textContent, "warn", 4800);
  $("frStartBtn").focus();
  return false;
}

$("frTargetBtn").onclick = () => openConfigCenterModal("journal");

function annotationPageLabel(ann) {
  if (!Number.isInteger(ann.page) || ann.page < 1) return "";
  const last = ann.pageRects?.at?.(-1)?.page;
  return "P" + ann.page + (Number.isInteger(last) && last > ann.page ? "–" + last : "");
}

function renderBatchAnnotationBasket() {
  const widget = $("batchAnnotWidget");
  if (!widget) return;
  const count = stagedAnnotations.length;
  if (count === 0) {
    widget.style.display = "none";
    $("batchAnnotDrawer").classList.remove("open");
    $("batchAnnotList").replaceChildren();
    return;
  }
  widget.style.display = "flex";
  $("batchPillCount").textContent = "待改批注篮 (" + count + " 处)";
  $("batchGenerateAllBtn").textContent = "✦ 统一生成修改建议 (" + count + ") →";
  $("batchDrawerTitle").textContent = "已暂存的论文修改批注（共 " + count + " 处 · 攒齐后统一生成）";

  const listBox = $("batchAnnotList");
  listBox.innerHTML = stagedAnnotations
    .map(
      (ann, idx) =>
        '<div class="batch-annot-row" data-jump-ann="' +
        escapeHtml(ann.id) +
        '">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<div data-jump-lbl="' +
        escapeHtml(ann.id) +
        '" title="点击在 PDF 预览中定位闪烁此处高亮批注" style="font-weight:700;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;">' +
        "#" +
        (idx + 1) +
        " " +
        (annotationPageLabel(ann)
          ? '<span class="fr-cat-pill" style="background:rgba(245,158,11,0.2);color:#f59e0b;">' +
            annotationPageLabel(ann) +
            " ↗</span> "
          : "") +
        "「" +
        escapeHtml((ann.selectedText || "").slice(0, 44)) +
        ((ann.selectedText || "").length > 44 ? "…" : "") +
        "」" +
        "</div>" +
        '<button type="button" class="mini-btn danger" data-del-ann="' +
        escapeHtml(ann.id) +
        '" title="移除此条批注">✕</button>' +
        "</div>" +
        '<input data-edit-ann="' +
        escapeHtml(ann.id) +
        '" value="' +
        escapeHtml(ann.authorNote || "") +
        '" placeholder="修改批注意见..." style="width:100%;padding:5px 8px;font-size:12px;" />' +
        "</div>",
    )
    .join("");

  listBox.querySelectorAll("[data-jump-lbl]").forEach((lbl) => {
    lbl.onclick = () => scrollToPdfAnnotationHighlight(lbl.dataset.jumpLbl);
  });

  listBox.querySelectorAll("[data-del-ann]").forEach((btn) => {
    btn.onclick = () => {
      stagedAnnotations = stagedAnnotations.filter((x) => x.id !== btn.dataset.delAnn);
      renderBatchAnnotationBasket();
      renderFullReviewList();
      scheduleSnapshotSave();
    };
  });

  listBox.querySelectorAll("[data-edit-ann]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const hit = stagedAnnotations.find((x) => x.id === inp.dataset.editAnn);
      if (hit) {
        hit.authorNote = inp.value;
        scheduleSnapshotSave();
      }
    });
  });
}

$("batchToggleDrawerBtn").onclick = () => {
  $("batchAnnotDrawer").classList.toggle("open");
};
$("batchDrawerCloseBtn").onclick = () => {
  $("batchAnnotDrawer").classList.remove("open");
};
$("batchClearAllBtn").onclick = () => {
  stagedAnnotations = [];
  renderBatchAnnotationBasket();
  renderFullReviewList();
  scheduleSnapshotSave();
  showToast("已清空待改批注篮", "ok", 1600);
};

async function triggerBatchAnnotationGenerate() {
  const originalReview = fullReviewState;
  if (!(await guardDraft()) || originalReview !== fullReviewState) return;
  if (!stagedAnnotations.length) {
    showToast("请先在 PDF 或 Markdown 预览中划选文字添加修改批注", "warn");
    return;
  }
  $("batchAnnotDrawer").classList.remove("open");
  if (!layout.showAi) toggleAiPane(true);
  switchAiSubTab("review");

  setAiStateBadge("working");
  setStatus("正在统一生成批注修改方案...");

  try {
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const sessToUse = $("frInheritSessCheck").checked ? aiState.activeSessionId || undefined : "auto";

    const submitted = stagedAnnotations.map((a) => ({ ...a }));
    const res = await fetch("/api/ai/batch-annotate-suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        annotations: submitted.map(({ id, selectedText, pdfFile, page, activeTex, authorNote }) => ({
          id,
          selectedText,
          pdfFile,
          page,
          activeTex,
          authorNote,
        })),
        journalId: reviewJournalId(),
        modelSpec: getEffectiveRoleSpec("batch_annotate"),
        sessionId: sessToUse,
        agent: chosenAgent,
        async: true,
      }),
    });
    const data = await res.json();
    if (originalReview !== fullReviewState) return;
    if (!res.ok || data.error) throw new Error(data.error || "批量批注生成请求失败");

    // Snapshot notes map so completed cards show each item's original author note!
    fullReviewState.pendingBatchCtx = {
      sourceAnnotations: submitted,
    };
    refreshSchedulerOverview(false);
    watchBackgroundReviewTask(data.taskId, "batch-annotate-suggest");
    scheduleSnapshotSave();
  } catch (err) {
    if (originalReview !== fullReviewState) return;
    setStatus("生成失败", "err");
    setAiStateBadge("done");
    showToast("批量生成修改建议失败：" + String(err), "err", 4200);
  }
}

$("batchGenerateAllBtn").onclick = triggerBatchAnnotationGenerate;

let snapshotSaveTimer = null;
let reviewTaskPollTimer = null;

function captureWorkspaceSnapshot() {
  if (!state.workspace) return null;
  return {
    workspaceId: state.workspace.id,
    activeFile: state.activeFile || "",
    activeScope: state.activeScope || "paper",
    activePdf: state.activePdf || "",
    activeImage: state.activeImage || "",
    previewMode: state.previewMode || "pdf",
    cmpMode: state.cmpMode || "pdf",
    cmpPdf: state.cmpPdf || "",
    cmpMd: state.cmpMd || "",
    activeSessionId: aiState.activeSessionId || "",
    selectedAgent: aiState.selectedAgent || "all",
    aiSubTab: fullReviewState.mode || "chat",
    activeReviewTaskId: fullReviewState.activeTaskId || "",
    stagedAnnotations: stagedAnnotations,
    figureAnnotations: figureAnnotationsMap,
    figureGlobalNotes: figureGlobalNotesMap,
    fullReviewState: {
      reviewJournal: fullReviewState.reviewJournal,
      reviewContext: fullReviewState.reviewContext,
      coverageNote: fullReviewState.coverageNote,
      reviewMode: $("frReviewMode").value,
      scopeMode: $("frScopeSelect").value,
      round: fullReviewState.round,
      requirement: fullReviewState.requirement,
      summary: fullReviewState.summary,
      sessionId: fullReviewState.sessionId,
      agent: fullReviewState.agent,
      items: fullReviewState.items,
      appliedHistory: fullReviewState.appliedHistory,
      qaLog: fullReviewState.qaLog,
      pendingBatchCtx: fullReviewState.pendingBatchCtx,
    },
  };
}

function scheduleSnapshotSave() {
  if (!state.workspace) return;
  if (snapshotSaveTimer) clearTimeout(snapshotSaveTimer);
  snapshotSaveTimer = setTimeout(async () => {
    const snap = captureWorkspaceSnapshot();
    if (!snap) return;
    try {
      const res = await fetch("/api/workspaces/snapshot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: snap.workspaceId, snapshot: snap }),
      });
      if (!res.ok) throw Error((await res.json()).error);
    } catch (e) {
      showToast("快照未保存。" + e.message, "err");
    }
  }, 550);
}

async function applyWorkspaceSnapshot(snap, activeTasks) {
  if (reviewTaskPollTimer) {
    clearInterval(reviewTaskPollTimer);
    reviewTaskPollTimer = null;
  }

  // Reset stagedAnnotations, figureAnnotationsMap & fullReviewState before applying incoming workspace's state
  stagedAnnotations = snap && Array.isArray(snap.stagedAnnotations) ? snap.stagedAnnotations : [];
  figureAnnotationsMap =
    snap && snap.figureAnnotations && typeof snap.figureAnnotations === "object"
      ? snap.figureAnnotations
      : {};
  figureGlobalNotesMap =
    snap && snap.figureGlobalNotes && typeof snap.figureGlobalNotes === "object"
      ? snap.figureGlobalNotes
      : {};
  renderBatchAnnotationBasket();

  fullReviewState = {
    mode: snap && snap.aiSubTab ? snap.aiSubTab : "chat",
    reviewJournal: null,
    reviewContext: null,
    coverageNote: "",
    round: 1,
    requirement: "",
    summary: "",
    sessionId: "",
    agent: "",
    items: [],
    appliedHistory: [],
    qaLog: [],
    activeTaskId: snap && snap.activeReviewTaskId ? snap.activeReviewTaskId : "",
    pendingBatchCtx: null,
  };

  const mode = snap?.fullReviewState?.reviewMode;
  $("frReviewMode").value = ["file", "chunks"].includes(mode) ? mode : "auto";
  $("frScopeSelect").value = snap?.fullReviewState?.scopeMode === "all" ? "all" : "main";
  $("frForceFullCheck").checked = false;
  $("frInheritSessCheck").checked = false;
  $("frStartBtn").disabled = false;
  $("frStartBtn").textContent = "开始全文审阅";
  $("frPromptInput").value = $("frPromptInput").defaultValue;
  $("frFollowupInput").value = "";
  $("frAskFollowupBtn").disabled = false;
  $("frIterGlobalBtn").disabled = false;
  if (snap && snap.fullReviewState && typeof snap.fullReviewState === "object") {
    const fr = snap.fullReviewState;
    if (typeof fr.reviewJournal?.id === "string" && typeof fr.reviewJournal?.shortName === "string")
      fullReviewState.reviewJournal = fr.reviewJournal;
    fullReviewState.reviewContext = fr.reviewContext || null;
    if (typeof fr.coverageNote === "string") fullReviewState.coverageNote = fr.coverageNote;
    fullReviewState.round = fr.round || 1;
    fullReviewState.requirement = fr.requirement || "";
    fullReviewState.summary = fr.summary || "";
    fullReviewState.sessionId = fr.sessionId || "";
    fullReviewState.agent = fr.agent || "";
    fullReviewState.items = Array.isArray(fr.items) ? fr.items : [];
    fullReviewState.appliedHistory = Array.isArray(fr.appliedHistory) ? fr.appliedHistory : [];
    fullReviewState.qaLog = Array.isArray(fr.qaLog) ? fr.qaLog : [];
    fullReviewState.pendingBatchCtx = fr.pendingBatchCtx || null;
    if (fullReviewState.requirement) {
      $("frPromptInput").value = fullReviewState.requirement;
    }
  }

  switchAiSubTab(fullReviewState.mode, false);
  renderFrQaBox();
  renderFullReviewList();

  if (snap) {
    if (snap.selectedAgent) aiState.selectedAgent = snap.selectedAgent;
    if (snap.activeSessionId) {
      aiState.restoredSession = snap.activeSessionId;
    }
    if (snap.activeFile) {
      const fileList =
        snap.activeScope === "code"
          ? state.codeFiles
          : [...state.texFiles, ...state.bibFiles, ...state.mdFiles, ...state.assetFiles];
      if (fileList.includes(snap.activeFile)) {
        await openFile(snap.activeFile, snap.activeScope || "paper");
      }
    }
    if (snap.activePdf && state.pdfFiles.includes(snap.activePdf)) {
      openPdf(snap.activePdf, snap.previewMode === "pdf");
    }
    if (snap.activeImage && getPreviewableFigureFiles().includes(snap.activeImage)) {
      await openFigurePreview(snap.activeImage, "paper", snap.previewMode === "img");
    }
    if (snap.previewMode === "md") {
      setPreviewMode("md");
    } else if (snap.previewMode === "img" && state.activeImage) {
      setPreviewMode("img");
    }
  }

  // Reconnect to any in-flight or newly completed background Full Review / Batch Annotation task for this workspace!
  const runningReview = (activeTasks || []).find(
    (t) =>
      (t.kind === "full-review" ||
        t.kind === "review-batch-iterate" ||
        t.kind === "batch-annotate-suggest") &&
      (t.status === "running" || t.status === "queued" || t.id === fullReviewState.activeTaskId),
  );
  if (runningReview || fullReviewState.activeTaskId) {
    watchBackgroundReviewTask(
      runningReview?.id || fullReviewState.activeTaskId,
      runningReview?.kind || "full-review",
    );
  }
}

function switchAiSubTab(mode, persist = true) {
  fullReviewState.mode = mode;
  $("aiTabChat").classList.toggle("active", mode === "chat");
  $("aiTabReview").classList.toggle("active", mode === "review");
  $("aiTabIllustrator").classList.toggle("active", mode === "illustrator");
  $("aiChatPanel").style.display = mode === "chat" ? "flex" : "none";
  $("aiFullReviewPanel").style.display = mode === "review" ? "flex" : "none";
  $("aiIllustratorPanel").style.display = mode === "illustrator" ? "flex" : "none";
  if (mode === "illustrator") refreshIllustratorStatus(false, false);
  if (mode === "review") renderReviewJournal();
  if (persist) scheduleSnapshotSave();
}
$("aiTabChat").onclick = () => switchAiSubTab("chat");
$("aiTabReview").onclick = () => switchAiSubTab("review");
$("aiTabIllustrator").onclick = () => switchAiSubTab("illustrator");
$("jumpFullReviewBtn").onclick = () => switchAiSubTab("review");
$("frScopeSelect").onchange = scheduleSnapshotSave;
$("frReviewMode").onchange = scheduleSnapshotSave;

document.querySelectorAll(".fr-preset").forEach((btn) => {
  btn.onclick = () => {
    $("frPromptInput").value = btn.dataset.req || "";
    $("frPromptInput").focus();
  };
});

function updateFullReviewStats() {
  const activeItems = fullReviewState.items;
  const total = activeItems.length;
  const agreedCount = activeItems.filter((x) => x.decision === "agree").length;
  const annotatedCount = activeItems.filter(
    (x) => x.decision === "note" && (x.pendingFeedback || "").trim().length > 0,
  ).length;
  const historyCount = fullReviewState.appliedHistory.length;
  const globalFollowup = $("frFollowupInput") ? $("frFollowupInput").value.trim() : "";

  $("frToolbar").style.display = total > 0 || historyCount > 0 ? "flex" : "none";
  $("frStatsText").textContent =
    "第 " +
    fullReviewState.round +
    " 轮 · 待审 " +
    total +
    " | 同意 " +
    agreedCount +
    " · 批注 " +
    annotatedCount +
    (historyCount > 0 ? " · 已落地 " + historyCount : "");

  const submitBtn = $("frApplySelectedBtn");
  if (agreedCount === 0 && annotatedCount === 0 && !globalFollowup) {
    submitBtn.disabled = true;
    submitBtn.textContent =
      total > 0
        ? "请先同意、批注或补充要求"
        : fullReviewState.summary || historyCount
          ? "本轮已完成，可补充要求继续审阅"
          : "等待审阅建议";
  } else {
    submitBtn.disabled = false;
    const parts = [];
    if (agreedCount > 0) parts.push("写入 " + agreedCount + " 项同意");
    if (annotatedCount > 0) parts.push("迭代 " + annotatedCount + " 项批注");
    if (globalFollowup) parts.push("按底部新要求迭代");
    submitBtn.textContent = "提交本轮审批（" + parts.join(" · ") + "）";
  }
}

async function jumpToTexSnippet(relFile, snippet, line = 0) {
  if (!relFile) return;
  if (!(await openFile(relFile, "paper"))) return;
  if (state.activeFile !== relFile || state.activeScope !== "paper") return;
  selectPane("editorPane");
  if (!layout.showEditor) {
    layout.showEditor = true;
    applyLayout();
  }
  const ed = $("editor");
  const normVal = ed.value;
  const cleanSnip = (snippet || "").trim();
  if (!cleanSnip && !line) return;
  let length = cleanSnip.length;
  let idx = cleanSnip ? normVal.indexOf(cleanSnip) : -1;
  if (Number.isInteger(line) && line > 0) {
    const lines = normVal.split("\n");
    const start = line === 1 ? 0 : lines.slice(0, line - 1).join("\n").length + 1;
    if (lines[line - 1] !== undefined) {
      idx = start + Math.max(0, lines[line - 1].indexOf(cleanSnip));
      if (!cleanSnip) length = lines[line - 1].length;
    } else if (!cleanSnip) {
      showToast("文件行数已发生变化，请重新编译核对", "warn");
      return;
    }
  }
  if (idx < 0) idx = normVal.indexOf(cleanSnip.split(/\s+/).slice(0, 5).join(" "));
  if (idx >= 0) {
    ed.focus();
    ed.setSelectionRange(idx, Math.min(normVal.length, idx + length));
    const lineNum = normVal.slice(0, idx).split("\n").length;
    updateLineNumbers();
    requestAnimationFrame(() => {
      ed.scrollTop = offsets[Math.max(0, lineNum - 4)] || 0;
      paintLineNumbers();
    });
  }
}

function renderFullReviewList() {
  renderReviewJournal();
  const box = $("frList");
  box.innerHTML = "";

  // If user has stashed PDF/Markdown annotations waiting to be generated, show an actionable card at the top!
  if (stagedAnnotations.length > 0) {
    const stashCard = document.createElement("div");
    stashCard.style.cssText =
      "padding:10px 12px;border-radius:10px;background:var(--accent-soft);border:1px solid rgba(91,140,255,0.4);display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:4px;";
    stashCard.innerHTML =
      '<div style="font-size:calc(var(--ui-font) - 1px);">' +
      '<b style="color:var(--text);">待改批注篮中有 ' +
      stagedAnnotations.length +
      " 处划词批注尚未生成方案</b>" +
      '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">可在预览中继续划选添加，或现在统一生成修改建议进行审阅</div>' +
      "</div>" +
      '<button type="button" class="mini-btn primary" id="frInlineRunBatchBtn" style="flex-shrink:0;">统一生成 (' +
      stagedAnnotations.length +
      ") →</button>";
    box.appendChild(stashCard);
    stashCard.querySelector("#frInlineRunBatchBtn").onclick = triggerBatchAnnotationGenerate;
  }

  if (fullReviewState.summary) {
    const sumDiv = document.createElement("div");
    sumDiv.className = "fr-summary";
    sumDiv.innerHTML =
      '<div style="font-weight:700;margin-bottom:3px;">第 ' +
      fullReviewState.round +
      " 轮审阅总评" +
      (fullReviewState.reviewJournal ? " · " + escapeHtml(fullReviewState.reviewJournal.shortName) : "") +
      (fullReviewState.agent ? " · " + escapeHtml(fullReviewState.agent) : "") +
      "</div>" +
      (fullReviewState.reviewJournal?.guideCount > 0
        ? '<div class="guide-source">已附写作指南（' +
          Number(fullReviewState.reviewJournal.guideCount) +
          " 篇样本）</div>"
        : "") +
      "<div>" +
      escapeHtml(fullReviewState.summary) +
      "</div>" +
      reviewContextNote(fullReviewState.reviewContext) +
      (fullReviewState.coverageNote
        ? '<details class="fr-coverage"><summary>审阅范围与行号</summary><div>' +
          escapeHtml(fullReviewState.coverageNote) +
          "</div></details>"
        : "");
    box.appendChild(sumDiv);
  }

  if (!fullReviewState.items.length && !fullReviewState.appliedHistory.length) {
    if (!fullReviewState.summary && !stagedAnnotations.length) {
      box.innerHTML = '<div class="empty-hint">暂无审阅条目，点击上方「开始全文审阅」生成。</div>';
    }
    updateFullReviewStats();
    renderPdfAnnotationHighlights();
    return;
  }

  renderPdfAnnotationHighlights();

  if (!fullReviewState.items.length && fullReviewState.appliedHistory.length > 0) {
    const doneBanner = document.createElement("div");
    doneBanner.style.cssText =
      "padding:13px;border-radius:10px;background:var(--ok-soft);border:1px solid var(--ok);color:var(--ok);font-weight:600;";
    doneBanner.textContent =
      "✓ 所有修改项均已处理完毕，累计已将 " +
      fullReviewState.appliedHistory.length +
      " 处修订写入原文并更新 PDF。";
    box.appendChild(doneBanner);
  }

  fullReviewState.items.forEach((item, idx) => {
    const card = document.createElement("div");
    const updateCardClasses = () => {
      card.className =
        "fr-item" +
        (item.decision === "agree" ? " checked" : "") +
        (item.decision === "note" ? " annotated" : "");
    };
    updateCardClasses();

    card.innerHTML =
      '<div class="fr-item-top">' +
      '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
      '<span style="font-weight:700;color:var(--text);">#' +
      (idx + 1) +
      "</span>" +
      '<span class="fr-cat-pill">' +
      escapeHtml(item.category || "优化") +
      "</span>" +
      (item.round > 1
        ? '<span class="fr-cat-pill" style="color:var(--warn);">R' + item.round + "</span>"
        : "") +
      '<button type="button" class="fr-file-link" title="在编辑器定位该句源码">' +
      escapeHtml(item.targetTexFile) +
      " ↗</button>" +
      "</div>" +
      '<div class="fr-decision-seg">' +
      '<button type="button" data-dec="agree" class="' +
      (item.decision === "agree" ? "act-agree" : "") +
      '">✓ 同意</button>' +
      '<button type="button" data-dec="note" class="' +
      (item.decision === "note" ? "act-note" : "") +
      '">✎ 批注</button>' +
      '<button type="button" data-dec="skip" class="' +
      (item.decision === "skip" ? "act-skip" : "") +
      '">跳过</button>' +
      "</div>" +
      "</div>" +
      (item.lastAuthorNote
        ? '<div style="font-size:calc(var(--ui-font) - 1.5px);color:var(--warn);">' +
          (item.round > 1 ? "上一轮批注：" : "我的批注：") +
          escapeHtml(item.lastAuthorNote) +
          "</div>"
        : "") +
      (item.authorReply
        ? '<div class="fr-reply-banner"><b>Agent 调整：</b>' + escapeHtml(item.authorReply) + "</div>"
        : "") +
      '<div class="fr-issue">' +
      escapeHtml(item.issue || "") +
      "</div>" +
      '<div class="inline-diff-box fr-diff-preview" title="点击可展开手动微调源码">' +
      renderWordDiffHtml(item.originalLatex, item.proposedLatex) +
      "</div>" +
      '<div style="display:flex;justify-content:flex-end;margin-top:-3px;">' +
      '<button type="button" class="link-btn fr-toggle-edit">微调 LaTeX 源码</button>' +
      "</div>" +
      '<div class="fr-edit-box">' +
      '<textarea class="fr-prop-ta" spellcheck="false">' +
      escapeHtml(item.proposedLatex || "") +
      "</textarea>" +
      "</div>" +
      '<div class="fr-feedback-drawer' +
      (item.decision === "note" ? " open" : "") +
      '">' +
      '<textarea class="fr-fb-ta" placeholder="输入您的不同看法或修改方向（提交本轮审批时将集中进入下一轮迭代）...">' +
      escapeHtml(item.pendingFeedback || "") +
      "</textarea>" +
      "</div>";

    const segBtns = card.querySelectorAll(".fr-decision-seg button");
    const fbDrawer = card.querySelector(".fr-feedback-drawer");
    const fbTa = card.querySelector(".fr-fb-ta");
    const editBox = card.querySelector(".fr-edit-box");
    const toggleEditBtn = card.querySelector(".fr-toggle-edit");
    const diffPreview = card.querySelector(".fr-diff-preview");
    const propTa = card.querySelector(".fr-prop-ta");

    const setDecision = (dec, focusNote = false) => {
      item.decision = dec;
      segBtns.forEach((b) => {
        const d = b.dataset.dec;
        b.className = d === dec ? (d === "agree" ? "act-agree" : d === "note" ? "act-note" : "act-skip") : "";
      });
      fbDrawer.classList.toggle("open", dec === "note");
      updateCardClasses();
      updateFullReviewStats();
      scheduleSnapshotSave();
      if (dec === "note" && focusNote) fbTa.focus();
    };

    segBtns.forEach((b) => {
      b.onclick = () => setDecision(b.dataset.dec, true);
    });

    card.querySelector(".fr-file-link").onclick = () =>
      jumpToTexSnippet(item.targetTexFile, item.originalLatex);

    const toggleCodeEdit = () => {
      const open = !editBox.classList.contains("open");
      editBox.classList.toggle("open", open);
      toggleEditBtn.textContent = open ? "收起源码框" : "微调 LaTeX 源码";
      if (open) propTa.focus();
    };
    toggleEditBtn.onclick = toggleCodeEdit;
    diffPreview.onclick = toggleCodeEdit;

    propTa.addEventListener("input", () => {
      item.proposedLatex = propTa.value;
      diffPreview.innerHTML = renderWordDiffHtml(item.originalLatex, item.proposedLatex);
      if (item.decision !== "agree") setDecision("agree", false);
      scheduleSnapshotSave();
    });

    fbTa.addEventListener("input", () => {
      item.pendingFeedback = fbTa.value;
      if (item.pendingFeedback.trim() && item.decision !== "note") {
        setDecision("note", false);
      }
      updateFullReviewStats();
      scheduleSnapshotSave();
    });

    box.appendChild(card);
  });

  if (fullReviewState.appliedHistory.length > 0) {
    const details = document.createElement("details");
    details.style.cssText =
      "margin-top:4px;padding:9px 11px;border:1px solid var(--border);border-radius:10px;background:var(--panel);font-size:calc(var(--ui-font) - 1.5px);color:var(--muted);";
    details.innerHTML =
      '<summary style="cursor:pointer;color:var(--ok);font-weight:600;">已同意并写入原文的修订记录 (' +
      fullReviewState.appliedHistory.length +
      ")</summary>" +
      '<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;">' +
      fullReviewState.appliedHistory
        .map(
          (h) =>
            '<div style="padding:7px 9px;background:var(--bg-elev);border-radius:7px;">' +
            '<div style="color:var(--text);font-weight:600;">✓ [' +
            escapeHtml(h.targetTexFile) +
            "] " +
            escapeHtml(h.category || "") +
            "</div>" +
            '<div style="font-family:Consolas,monospace;color:var(--text-2);margin-top:3px;">' +
            escapeHtml(h.proposedLatex) +
            "</div>" +
            "</div>",
        )
        .join("") +
      "</div>";
    box.appendChild(details);
  }

  updateFullReviewStats();
}

$("frSelectAllBtn").onclick = () => {
  fullReviewState.items.forEach((it) => {
    it.decision = "agree";
  });
  renderFullReviewList();
};
$("frSelectNoneBtn").onclick = () => {
  fullReviewState.items.forEach((it) => {
    it.decision = "skip";
  });
  renderFullReviewList();
};

function resolveReviewEntryTex() {
  return pickDefaultEntryTex();
}

function renderRunningReviewBanner(taskId, labelText) {
  $("frToolbar").style.display = "none";
  $("frList").innerHTML =
    '<div style="padding:10px 6px;">' +
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px;padding:9px 11px;border-radius:9px;background:var(--accent-soft);border:1px solid rgba(91,140,255,0.3);">' +
    '<span style="font-size:calc(var(--ui-font) - 1px);color:var(--text);font-weight:600;">◌ ' +
    escapeHtml(labelText) +
    "</span>" +
    '<button type="button" id="cancelReviewTaskBtn" class="mini-btn danger">取消任务</button>' +
    "</div>" +
    renderSkeletonBlock(
      "后台调度器正在执行（您可随时切换去改代码、看对话或切换其他论文，结果会自动保存）...",
    ) +
    '<div style="margin-top:12px;">' +
    renderSkeletonBlock("") +
    "</div>" +
    "</div>";
  const cancelBtn = $("cancelReviewTaskBtn");
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      await fetch("/api/tasks/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ taskId }),
      });
      if (reviewTaskPollTimer) {
        clearInterval(reviewTaskPollTimer);
        reviewTaskPollTimer = null;
      }
      fullReviewState.activeTaskId = "";
      $("frStartBtn").disabled = false;
      $("frStartBtn").textContent = "开始全文审阅";
      setAiStateBadge("done");
      renderFullReviewList();
      refreshSchedulerOverview(false);
      scheduleSnapshotSave();
      showToast("已取消全文审阅任务", "warn");
    };
  }
}

function consumeCompletedReviewTask(taskObj) {
  const data = taskObj.result || {};
  fullReviewState.reviewJournal = data.reviewJournal || null;
  fullReviewState.reviewContext = data.reviewContext || null;
  fullReviewState.coverageNote = "";
  const entryTex = resolveReviewEntryTex();
  fullReviewState.activeTaskId = "";

  if (taskObj.kind === "full-review") {
    fullReviewState.round = 1;
    const ranges = (data.coverage || []).map((r) => r.file + " L" + r.firstLine + "–" + r.lastLine);
    const remaining = (data.remaining || []).map((r) => r.file + " L" + r.firstLine + "–" + r.lastLine);
    const scopeNote = {
      directory: "按目录清单",
      source: "按主稿引用递归解析",
      "recorder+source": "合并编译记录和主稿引用",
    }[data.source];
    // Keep scope and transfer receipts local. Only the model's own summary
    // belongs in a subsequent question and in the server's deduplication key.
    fullReviewState.summary = data.summary || "";
    fullReviewState.coverageNote = [
      scopeNote,
      ranges.length ? "已审阅 " + ranges.join("、") : "",
      remaining.length ? "未完成 " + remaining.join("、") : "",
    ]
      .filter(Boolean)
      .join("\n");
    fullReviewState.sessionId = data.sessionId || "";
    fullReviewState.agent = data.modelLabel || data.agent || "";
    fullReviewState.appliedHistory = [];
    fullReviewState.qaLog = [];
    renderFrQaBox();

    fullReviewState.items = (data.items || []).map((it, i) => ({
      id: it.id || "item-" + (i + 1),
      version: it.version,
      targetTexFile: it.targetTexFile || entryTex,
      category: it.category || "优化",
      issue: it.issue || "",
      originalLatex: it.originalLatex || "",
      proposedLatex: it.proposedLatex || "",
      decision: "skip",
      round: 1,
      lastAuthorNote: "",
      authorReply: "",
      pendingFeedback: "",
    }));
    showToast(
      (data.complete === false ? "部分审阅，请查看未完成范围" : "全文审阅完成") +
        " · " +
        fullReviewState.items.length +
        " 条建议",
      data.complete === false ? "warn" : "ok",
      3800,
    );
  } else if (taskObj.kind === "review-batch-iterate") {
    const ctx = fullReviewState.pendingBatchCtx || {
      nextRound: fullReviewState.round + 1,
      itemsForNextRound: [],
      failedAgreedRemaining: [],
      globalFollowup: "",
      newlyAppliedCount: 0,
    };
    const nextRound = ctx.nextRound || fullReviewState.round + 1;
    const noteMap = new Map(
      (ctx.itemsForNextRound || []).map((x) => [
        x.id,
        (x.pendingFeedback || "").trim() || ctx.globalFollowup || "",
      ]),
    );

    fullReviewState.round = nextRound;
    fullReviewState.summary = data.summary || "";
    if (data.sessionId) fullReviewState.sessionId = data.sessionId;
    if (data.agent || data.modelLabel) fullReviewState.agent = data.modelLabel || data.agent;

    const nextItems = (data.items || []).map((it, idx) => {
      const prevSrc = (ctx.itemsForNextRound || [])[idx];
      return {
        id: it.id || (prevSrc && prevSrc.id) || "r" + nextRound + "-" + (idx + 1),
        version: it.version,
        targetTexFile: it.targetTexFile || (prevSrc && prevSrc.targetTexFile) || entryTex,
        category: it.category || (prevSrc && prevSrc.category) || "迭代",
        issue: it.issue || "",
        originalLatex: it.originalLatex || (prevSrc && prevSrc.originalLatex) || "",
        proposedLatex: it.proposedLatex || "",
        decision: "skip",
        round: nextRound,
        lastAuthorNote:
          noteMap.get(it.id) || (prevSrc && prevSrc.pendingFeedback) || ctx.globalFollowup || "",
        authorReply: it.authorReply || "",
        pendingFeedback: "",
      };
    });

    fullReviewState.items = [...(ctx.failedAgreedRemaining || []), ...nextItems];
    fullReviewState.pendingBatchCtx = null;
    showToast("第 " + nextRound + " 轮迭代完成，得到 " + nextItems.length + " 项建议", "ok", 3500);
  } else if (taskObj.kind === "batch-annotate-suggest") {
    const srcAnns =
      (fullReviewState.pendingBatchCtx && fullReviewState.pendingBatchCtx.sourceAnnotations) ||
      stagedAnnotations;
    const annMap = new Map((srcAnns || []).map((a) => [a.id, a]));

    fullReviewState.round = 1;
    fullReviewState.qaLog = [];
    renderFrQaBox();
    fullReviewState.requirement = "按作者划词暂存的多处批注意见逐项精准改写";
    fullReviewState.summary =
      data.summary || "已为您暂存的 " + (data.items || []).length + " 处批注统一生成修改建议：";
    fullReviewState.sessionId = data.sessionId || "";
    fullReviewState.agent = data.modelLabel || data.agent || "";
    fullReviewState.appliedHistory = [];
    fullReviewState.pendingBatchCtx = null;

    fullReviewState.items = (data.items || []).map((it, idx) => {
      const matchedAnn = annMap.get(it.id) || (srcAnns && srcAnns[idx]) || null;
      return {
        id: it.id || "ann-item-" + (idx + 1),
        version: it.version,
        targetTexFile: it.targetTexFile || (matchedAnn && matchedAnn.activeTex) || entryTex,
        category: it.category || "批注改写",
        issue: it.issue || "",
        originalLatex: it.originalLatex || (matchedAnn && matchedAnn.selectedText) || "",
        pdfSelection: matchedAnn?.page ? matchedAnn : undefined,
        proposedLatex: it.proposedLatex || "",
        decision: "agree", // Pre-select "✓ 同意" for user's own requested annotations so user can visually review, untick/re-annotate any item, and click Batch Apply!
        round: 1,
        lastAuthorNote: matchedAnn ? matchedAnn.authorNote : "",
        authorReply: it.authorReply || "",
        pendingFeedback: "",
      };
    });

    // New selections or edited notes can arrive while the reviewed batch is in flight.
    // Consume only the exact entries acknowledged by this result.
    const completed = new Set(fullReviewState.items.map((it) => it.id));
    stagedAnnotations = stagedAnnotations.filter((ann) => {
      const sent = annMap.get(ann.id);
      return (
        !completed.has(ann.id) ||
        !sent ||
        sent.authorNote !== ann.authorNote ||
        sent.selectedText !== ann.selectedText
      );
    });
    renderBatchAnnotationBasket();

    const savedNote = data.savedTokens > 0 ? "（精准窗口省 " + formatTok(data.savedTokens) + " tok）" : "";
    showToast(
      "已统一生成 " +
        fullReviewState.items.length +
        " 处批注的修改方案，审阅确认后点底部按钮即可批量修改！" +
        savedNote,
      "ok",
      4000,
    );
  }

  $("frStartBtn").disabled = false;
  $("frStartBtn").textContent = "开始全文审阅";
  setAiStateBadge("done");
  setStatus("审阅就绪", "ok");
  renderFullReviewList();
  $("frList").scrollTop = 0;
  scheduleSnapshotSave();
  refreshSchedulerOverview(false);
}

function watchBackgroundReviewTask(taskId, kind) {
  fullReviewState.activeTaskId = taskId;
  $("frStartBtn").disabled = true;
  $("frStartBtn").textContent = "后台审阅中...";
  setAiStateBadge("working");
  renderRunningReviewBanner(
    taskId,
    kind === "batch-annotate-suggest"
      ? "正在为您暂存的多处批注统一生成修改方案..."
      : kind === "review-batch-iterate"
        ? "正在后台生成下一轮批注迭代方案..."
        : "全文审阅中，Orca 等待到期后会自动续等，无需重复提交。",
  );

  if (reviewTaskPollTimer) clearInterval(reviewTaskPollTimer);
  reviewTaskPollTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/tasks/detail?id=" + encodeURIComponent(taskId));
      if (fullReviewState.activeTaskId !== taskId) return;
      if (res.status === 404 || res.status === 409 || res.status === 403) {
        clearInterval(reviewTaskPollTimer);
        reviewTaskPollTimer = null;
        fullReviewState.activeTaskId = "";
        fullReviewState.pendingBatchCtx = null;
        $("frStartBtn").disabled = false;
        $("frStartBtn").textContent = "开始全文审阅";
        setAiStateBadge("done");
        renderFullReviewList();
        scheduleSnapshotSave();
        showToast("后台任务已清除或服务已重启，请重新提交。", "warn", 4500);
        return;
      }
      if (!res.ok) return;
      const data = await res.json();
      if (fullReviewState.activeTaskId !== taskId) return;
      const t = data.task;
      if (!t) return;
      // Guard against applying to wrong workspace if user switched away
      if (state.workspace && t.workspaceId !== state.workspace.id) {
        clearInterval(reviewTaskPollTimer);
        reviewTaskPollTimer = null;
        return;
      }
      if (t.status === "completed") {
        clearInterval(reviewTaskPollTimer);
        reviewTaskPollTimer = null;
        consumeCompletedReviewTask(t);
      } else if (t.status === "failed" || t.status === "cancelled") {
        clearInterval(reviewTaskPollTimer);
        reviewTaskPollTimer = null;
        fullReviewState.activeTaskId = "";
        $("frStartBtn").disabled = false;
        $("frStartBtn").textContent = "开始全文审阅";
        setAiStateBadge("done");
        if (t.status === "failed") {
          $("frList").innerHTML =
            '<div class="empty-hint" style="color:var(--err);">任务失败：' +
            escapeHtml(t.error || "未知错误") +
            "</div>";
          showToast("审阅失败：" + (t.error || ""), "err");
        } else {
          renderFullReviewList();
        }
        scheduleSnapshotSave();
        refreshSchedulerOverview(false);
      }
    } catch {}
  }, 1350);
}

$("frStartBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const review = fullReviewState;
  const reqText = $("frPromptInput").value.trim();
  if (!reqText) {
    $("frPromptInput").focus();
    return;
  }
  const entryTex = resolveReviewEntryTex();
  fullReviewState.requirement = reqText;

  $("frStartBtn").disabled = true;
  $("frStartBtn").textContent = "提交调度中...";
  setAiStateBadge("working");
  setStatus("全文审阅已入队...");

  try {
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const sessToUse = $("frInheritSessCheck").checked ? aiState.activeSessionId || undefined : "auto";

    const res = await fetch("/api/ai/full-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requirement: reqText,
        journalId: reviewJournalId(),
        forceFullContext: takeFullContextOverride(),
        reviewMode: $("frReviewMode").value,
        scopeMode: $("frScopeSelect").value,
        entryTex,
        sessionId: sessToUse,
        agent: chosenAgent,
        modelSpec: getEffectiveRoleSpec("full_review"),
        async: true,
      }),
    });
    const data = await res.json();
    if (review !== fullReviewState) return;
    if (!res.ok || data.error) throw new Error(data.error || "全文审阅请求失败");

    refreshSchedulerOverview(false);
    watchBackgroundReviewTask(data.taskId, "full-review");
    scheduleSnapshotSave();
  } catch (err) {
    if (review !== fullReviewState) return;
    $("frList").innerHTML =
      '<div class="empty-hint" style="color:var(--err);">全文审阅失败：' + escapeHtml(String(err)) + "</div>";
    setStatus("审阅失败", "err");
    showToast(String(err), "err");
    $("frStartBtn").disabled = false;
    $("frStartBtn").textContent = "开始全文审阅";
    setAiStateBadge("done");
  }
};

function renderFrQaBox() {
  const box = $("frQaBox");
  if (!fullReviewState.qaLog.length) {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  box.style.display = "flex";
  box.innerHTML = fullReviewState.qaLog
    .map((m) =>
      m.role === "user"
        ? '<div class="fr-qa-msg user">' + escapeHtml(m.text).replace(/\n/g, "<br/>") + "</div>"
        : '<div class="fr-qa-msg assistant">' +
          renderMarkdown(m.text) +
          reviewContextNote(m.reviewContext) +
          "</div>",
    )
    .join("");
  box.scrollTop = box.scrollHeight;
}

async function askReviewFollowupQuestion() {
  if (!(await guardDraft()) || !hasCurrentReviewContext()) return;
  if ($("frAskFollowupBtn").disabled) return;
  const review = fullReviewState;
  const qaLog = review.qaLog;
  const journalId = reviewJournalId();
  const q = $("frFollowupInput").value.trim();
  if (!q) {
    $("frFollowupInput").focus();
    return;
  }
  $("frFollowupInput").value = "";
  updateFullReviewStats();

  fullReviewState.qaLog.push({ role: "user", text: q });
  renderFrQaBox();

  $("frAskFollowupBtn").disabled = true;
  $("frIterGlobalBtn").disabled = true;
  setAiStateBadge("working");

  try {
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const sessToUse = $("frInheritSessCheck").checked
      ? aiState.activeSessionId || undefined
      : fullReviewState.sessionId || "auto";
    const itemsDigest = fullReviewState.items
      .map(
        (it, i) =>
          "#" +
          (i + 1) +
          " [" +
          it.targetTexFile +
          "] " +
          it.issue +
          " | " +
          it.originalLatex +
          " -> " +
          it.proposedLatex,
      )
      .join("\n");

    const res = await fetch("/api/ai/review-followup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question: q,
        journalId,
        forceFullContext: takeFullContextOverride(),
        reviewSummary: fullReviewState.summary,
        activeItemsSummary: itemsDigest,
        scopeMode: $("frScopeSelect").value,
        entryTex: resolveReviewEntryTex(),
        sessionId: sessToUse,
        agent: chosenAgent,
        modelSpec: getEffectiveRoleSpec("full_review"),
      }),
    });
    const data = await res.json();
    if (qaLog !== fullReviewState.qaLog) return;
    if (!res.ok || data.error) throw new Error(data.error || "追问请求失败");
    if (journalId !== reviewJournalId()) throw new Error("目标期刊已更换，请重新审阅。");

    if (data.reviewJournal && !fullReviewState.reviewJournal) {
      fullReviewState.reviewJournal = data.reviewJournal;
      renderReviewJournal();
    }
    if (data.sessionId) fullReviewState.sessionId = data.sessionId;
    qaLog.push({ role: "assistant", text: data.answer || "", reviewContext: data.reviewContext });
    renderFrQaBox();
    scheduleSnapshotSave();
  } catch (err) {
    if (qaLog !== fullReviewState.qaLog) return;
    qaLog.push({ role: "assistant", text: "**Error:** " + String(err) });
    renderFrQaBox();
    showToast("追问失败：" + String(err), "err");
  } finally {
    if (review === fullReviewState) {
      $("frAskFollowupBtn").disabled = false;
      $("frIterGlobalBtn").disabled = false;
      if (!review.activeTaskId) setAiStateBadge("done");
    }
  }
}

$("frFollowupInput").addEventListener("input", updateFullReviewStats);
$("frAskFollowupBtn").onclick = askReviewFollowupQuestion;
$("frIterGlobalBtn").onclick = () => {
  const hasNotes = fullReviewState.items.some(
    (x) => x.decision === "note" && (x.pendingFeedback || "").trim(),
  );
  if (!$("frFollowupInput").value.trim() && !hasNotes) {
    $("frFollowupInput").focus();
    showToast("请先输入全局迭代指令，或在卡片中填写批注", "warn");
    return;
  }
  $("frApplySelectedBtn").click();
};
$("frFollowupInput").addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
    ev.preventDefault();
    $("frIterGlobalBtn").click();
  } else if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    askReviewFollowupQuestion();
  }
});

$("frApplySelectedBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const review = fullReviewState;
  const agreedItems = fullReviewState.items.filter((it) => it.decision === "agree");
  const annotatedItems = fullReviewState.items.filter(
    (it) => it.decision === "note" && (it.pendingFeedback || "").trim().length > 0,
  );
  const globalFollowup = $("frFollowupInput").value.trim();
  if (!agreedItems.length && !annotatedItems.length && !globalFollowup) return;
  if ((annotatedItems.length || globalFollowup) && !hasCurrentReviewContext()) return;
  const journalId = reviewJournalId();

  const btn = $("frApplySelectedBtn");
  btn.disabled = true;
  setAiStateBadge("working");

  try {
    let newlyAppliedCount = 0;
    let touchedFiles = [];
    const failedWriteIds = new Set();

    if (agreedItems.length > 0) {
      btn.textContent = "正在写入 " + agreedItems.length + " 项已同意修改...";
      const writePayload = agreedItems.map((it) => ({
        id: it.id,
        version: it.version,
        targetTexFile: it.targetTexFile,
        originalLatex: it.originalLatex,
        replacementLatex: it.proposedLatex,
      }));

      const wData = await writeSuggestions("/api/file/batch-replace", {
        items: writePayload,
        round: fullReviewState.round,
        highlightChange: Boolean($("frHighlightCheck")?.checked),
        autoGitCommit: gitState.autoCommitAi,
      });
      if (!wData || review !== fullReviewState) return;
      for (const item of fullReviewState.items) {
        const base = writePayload.find((other) => other.targetTexFile === item.targetTexFile);
        if (base?.version && item.version === base.version && wData.versions?.[item.targetTexFile])
          item.version = wData.versions[item.targetTexFile];
      }
      const appliedSet = new Set(wData.appliedIds || []);
      newlyAppliedCount = appliedSet.size;
      touchedFiles = wData.touchedFiles || [];
      for (const f of wData.failed || []) failedWriteIds.add(f.id);

      for (const it of agreedItems) {
        if (appliedSet.has(it.id)) fullReviewState.appliedHistory.push({ ...it });
      }

      await loadInfo(false);
      if (review !== fullReviewState) return;
      if (touchedFiles.length) await openFile(touchedFiles[0], "paper");
      if (review !== fullReviewState) return;

      const compileTex = pickDefaultEntryTex();
      if (compileTex) {
        btn.textContent = "同意项已写入，正在自动重编 PDF...";
        const cRes = await fetch("/api/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ texFile: compileTex, engine: $("engineSelect").value }),
        });
        const cData = await cRes.json();
        if (review !== fullReviewState) return;
        await loadInfo(false);
        if (review !== fullReviewState) return;
        if (cData.success) {
          const outPdf = compileTex.replace(/\.tex$/i, ".pdf");
          if (state.pdfFiles.includes(outPdf)) openPdf(outPdf, true);
        } else showToast("修改已保存，编译失败，当前预览仍是旧版。", "warn", 5500);
      }

      if ((wData.failed || []).length > 0) {
        showToast("有 " + wData.failed.length + " 项未匹配到原句，已保留在列表中", "warn", 4500);
      }
    }

    if (annotatedItems.length > 0 || globalFollowup.length > 0) {
      const nextRound = fullReviewState.round + 1;
      btn.textContent = "正在调度第 " + nextRound + " 轮增量迭代...";

      const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
      const sessToUse = $("frInheritSessCheck").checked
        ? aiState.activeSessionId || undefined
        : fullReviewState.sessionId || "auto";

      const itemsForNextRound =
        globalFollowup && annotatedItems.length === 0
          ? fullReviewState.items.filter((it) => it.decision !== "agree")
          : annotatedItems;

      const iterPayload = itemsForNextRound.map((it) => ({
        id: it.id,
        version: it.version,
        targetTexFile: it.targetTexFile,
        category: it.category,
        originalLatex: it.originalLatex,
        currentProposedLatex: it.proposedLatex,
        currentIssue: it.issue,
        authorFeedback: (it.pendingFeedback || "").trim() || globalFollowup,
      }));

      const failedAgreedRemaining = agreedItems.filter((x) => failedWriteIds.has(x.id));
      fullReviewState.pendingBatchCtx = {
        nextRound,
        itemsForNextRound,
        failedAgreedRemaining,
        globalFollowup,
        newlyAppliedCount,
      };

      const iRes = await fetch("/api/ai/review-batch-iterate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: iterPayload,
          journalId,
          forceFullContext: takeFullContextOverride(),
          modelSpec: getEffectiveRoleSpec("full_review"),
          round: nextRound,
          reviewRequirement: fullReviewState.requirement,
          globalFollowupPrompt: globalFollowup || undefined,
          scopeMode: $("frScopeSelect").value,
          entryTex: resolveReviewEntryTex(),
          sessionId: sessToUse,
          agent: chosenAgent,
          async: true,
        }),
      });
      const iData = await iRes.json();
      if (review !== fullReviewState) return;
      if (!iRes.ok || iData.error) throw new Error(iData.error || "批量迭代失败");

      $("frFollowupInput").value = "";
      refreshSchedulerOverview(false);
      watchBackgroundReviewTask(iData.taskId, "review-batch-iterate");
      scheduleSnapshotSave();
    } else {
      fullReviewState.items = agreedItems.filter((x) => failedWriteIds.has(x.id));
      renderFullReviewList();
      scheduleSnapshotSave();
      refreshSchedulerOverview(false);
      showToast("已将 " + newlyAppliedCount + " 项修改写入原文并更新 PDF", "ok");
    }
  } catch (err) {
    if (review !== fullReviewState) return;
    showToast("提交出错：" + String(err), "err", 4500);
    updateFullReviewStats();
    setAiStateBadge("done");
  }
};
