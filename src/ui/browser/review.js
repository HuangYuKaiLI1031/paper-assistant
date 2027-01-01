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
  lastBatchAppliedItems: [],
  lastWriteOutcome: null,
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
  setReviewComposerCollapsed(false, false);
  $("frStartBtn").focus();
  return false;
}

let focusedReviewIdx = 0;
const manuallyExpandedFoldSet = new Set();

function setReviewComposerCollapsed(collapsed, persist = true) {
  const c = Boolean(collapsed);
  layout.frComposerCollapsed = c;
  const comp = $("frComposer");
  const body = $("frComposerBody");
  const btn = $("frComposerToggleBtn");
  if (comp) comp.classList.toggle("is-collapsed", c);
  if (body) body.hidden = c;
  if (btn) {
    btn.setAttribute("aria-expanded", String(!c));
    btn.textContent = c ? "展开配置 ▾" : "收起配置 ▴";
    btn.classList.toggle("toggle-on", c);
  }
  if (persist) saveLayout();
}

if ($("frComposerToggleBtn")) {
  $("frComposerToggleBtn").onclick = () => {
    setReviewComposerCollapsed(!layout.frComposerCollapsed, true);
  };
}

function syncReviewViewModeButtons() {
  const diffBtn = $("frDiffStyleBtn");
  if (diffBtn) {
    const isSplit = (layout.frDiffStyle || "split") !== "inline";
    diffBtn.classList.toggle("toggle-on", isSplit);
    diffBtn.textContent = isSplit ? "对照视图" : "行内差异";
  }
  const foldBtn = $("frFoldDecidedBtn");
  if (foldBtn) {
    const folded = Boolean(layout.frFoldDecided);
    foldBtn.classList.toggle("toggle-on", folded);
    foldBtn.textContent = folded ? "已折同意" : "折叠已同意";
  }
}

if ($("frDiffStyleBtn")) {
  $("frDiffStyleBtn").onclick = () => {
    layout.frDiffStyle = (layout.frDiffStyle || "split") === "inline" ? "split" : "inline";
    saveLayout();
    syncReviewViewModeButtons();
    renderFullReviewList();
  };
}
if ($("frFoldDecidedBtn")) {
  $("frFoldDecidedBtn").onclick = () => {
    layout.frFoldDecided = !layout.frFoldDecided;
    manuallyExpandedFoldSet.clear();
    saveLayout();
    syncReviewViewModeButtons();
    renderFullReviewList();
  };
}

function focusAndScrollReviewCard(idx, alsoScrollPdf = true) {
  if (idx < 0 || idx >= fullReviewState.items.length) return;
  focusedReviewIdx = idx;
  const item = fullReviewState.items[idx];
  if (item && layout.frFoldDecided && item.decision === "agree") {
    manuallyExpandedFoldSet.add(item.id || String(idx));
    renderFullReviewList();
  }
  const box = $("frList");
  if (box) {
    box.querySelectorAll(".fr-item.focus-ring").forEach((el) => el.classList.remove("focus-ring"));
    const card = box.querySelector('[data-review-idx="' + idx + '"]');
    if (card) {
      card.classList.add("focus-ring");
      card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }
  renderQuickReviewNavigator();
  if (alsoScrollPdf) scrollToPdfReviewItem(idx);
}

function renderQuickReviewNavigator() {
  const nav = $("frQuickNavBar");
  const pillsBox = $("frQuickNavPills");
  if (!nav || !pillsBox) return;
  const items = fullReviewState.items || [];
  if (items.length <= 1) {
    nav.style.display = "none";
    pillsBox.innerHTML = "";
    return;
  }
  nav.style.display = "flex";
  if (focusedReviewIdx >= items.length) focusedReviewIdx = 0;
  pillsBox.innerHTML = items
    .map((it, idx) => {
      if (!matchesReviewQueueFilter(it)) return "";
      const hasNote = Boolean(
        it.decision === "note" || (it.pendingFeedback || "").trim() || (it.lastAuthorNote || "").trim(),
      );
      const cls =
        "fr-qpill" +
        (it.decision === "agree" ? " is-agreed" : hasNote ? " is-noted" : "") +
        (idx === focusedReviewIdx ? " is-focused" : "");
      return (
        '<button type="button" class="' +
        cls +
        '" data-qnav-idx="' +
        idx +
        '" title="R' +
        (idx + 1) +
        " · " +
        escapeHtml((it.category || "优化") + " — " + (it.issue || "").slice(0, 48)) +
        '">R' +
        (idx + 1) +
        "</button>"
      );
    })
    .join("");
  for (const b of pillsBox.querySelectorAll("button[data-qnav-idx]")) {
    b.onclick = () => focusAndScrollReviewCard(Number(b.dataset.qnavIdx), true);
  }
}

if ($("frPrevItemBtn")) {
  $("frPrevItemBtn").onclick = () => {
    const items = fullReviewState.items || [];
    if (!items.length) return;
    for (let step = 1; step <= items.length; step++) {
      const cand = (focusedReviewIdx - step + items.length) % items.length;
      if (matchesReviewQueueFilter(items[cand])) {
        focusAndScrollReviewCard(cand, true);
        return;
      }
    }
  };
}
if ($("frNextPendingBtn")) {
  $("frNextPendingBtn").onclick = () => {
    const items = fullReviewState.items || [];
    if (!items.length) return;
    for (let step = 1; step <= items.length; step++) {
      const cand = (focusedReviewIdx + step) % items.length;
      if (matchesReviewQueueFilter(items[cand]) && items[cand].decision !== "agree") {
        focusAndScrollReviewCard(cand, true);
        return;
      }
    }
    for (let step = 1; step <= items.length; step++) {
      const cand = (focusedReviewIdx + step) % items.length;
      if (matchesReviewQueueFilter(items[cand])) {
        focusAndScrollReviewCard(cand, true);
        return;
      }
    }
  };
}

$("frTargetBtn").onclick = () => openConfigCenterModal("journal");

function annotationPageLabel(ann) {
  if (!Number.isInteger(ann.page) || ann.page < 1) return "";
  const last = ann.pageRects?.at?.(-1)?.page;
  return "P" + ann.page + (Number.isInteger(last) && last > ann.page ? "–" + last : "");
}

const BATCH_WIDGET_POS_KEY = "pa.batchAnnotPos.v1";
const batchWidgetUi = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem(BATCH_WIDGET_POS_KEY) || "null");
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      return { x: saved.x, y: saved.y, minimized: false, lastCount: 0 };
    }
  } catch {}
  return { x: null, y: null, minimized: false, lastCount: 0 };
})();

function saveBatchWidgetPos() {
  try {
    if (Number.isFinite(batchWidgetUi.x) && Number.isFinite(batchWidgetUi.y)) {
      localStorage.setItem(
        BATCH_WIDGET_POS_KEY,
        JSON.stringify({ x: Math.round(batchWidgetUi.x), y: Math.round(batchWidgetUi.y) }),
      );
    } else {
      localStorage.removeItem(BATCH_WIDGET_POS_KEY);
    }
  } catch {}
}

function syncBatchToggleBtnLabel() {
  const drawer = $("batchAnnotDrawer");
  const btn = $("batchToggleDrawerBtn");
  if (!drawer || !btn) return;
  const isOpen = drawer.classList.contains("open");
  const opensDown = drawer.dataset.dir === "down";
  const arrow = isOpen ? (opensDown ? "▴" : "▾") : opensDown ? "▾" : "▴";
  btn.textContent = "查看 / 编辑 " + arrow;
}

function syncBatchDrawerPlacement() {
  const widget = $("batchAnnotWidget");
  const drawer = $("batchAnnotDrawer");
  if (!widget || !drawer || widget.style.display === "none") return;
  const wRect = widget.getBoundingClientRect();
  if (!wRect.width && !wRect.height) return;

  const spaceAbove = wRect.top - 12;
  const spaceBelow = window.innerHeight - wRect.bottom - 12;
  const openDown = spaceAbove < 260 && spaceBelow > spaceAbove;
  drawer.dataset.dir = openDown ? "down" : "up";
  if (openDown) {
    drawer.style.top = "calc(100% + 8px)";
    drawer.style.bottom = "auto";
  } else {
    drawer.style.bottom = "calc(100% + 8px)";
    drawer.style.top = "auto";
  }

  const drawerW = Math.min(540, Math.round(window.innerWidth * 0.92));
  let relLeft = Math.round((wRect.width - drawerW) / 2);
  const absLeft = wRect.left + relLeft;
  if (absLeft < 8) relLeft += 8 - absLeft;
  else if (absLeft + drawerW > window.innerWidth - 8) {
    relLeft -= absLeft + drawerW - (window.innerWidth - 8);
  }
  drawer.style.left = Math.round(relLeft) + "px";
  syncBatchToggleBtnLabel();
}

function applyBatchWidgetPosition() {
  const widget = $("batchAnnotWidget");
  if (!widget) return;
  if (!Number.isFinite(batchWidgetUi.x) || !Number.isFinite(batchWidgetUi.y)) {
    widget.classList.remove("has-custom-pos");
    widget.style.left = "";
    widget.style.top = "";
    syncBatchDrawerPlacement();
    return;
  }
  widget.classList.add("has-custom-pos");
  const rect = widget.getBoundingClientRect();
  const w = rect.width || 160;
  const h = rect.height || 40;
  const clampedX = Math.max(8, Math.min(Math.max(8, window.innerWidth - w - 8), batchWidgetUi.x));
  const clampedY = Math.max(8, Math.min(Math.max(8, window.innerHeight - h - 8), batchWidgetUi.y));
  batchWidgetUi.x = Math.round(clampedX);
  batchWidgetUi.y = Math.round(clampedY);
  widget.style.left = batchWidgetUi.x + "px";
  widget.style.top = batchWidgetUi.y + "px";
  syncBatchDrawerPlacement();
}

function setBatchAnnotMinimized(minimized) {
  const widget = $("batchAnnotWidget");
  const drawer = $("batchAnnotDrawer");
  if (!widget) return;
  const prevRect = widget.style.display !== "none" ? widget.getBoundingClientRect() : null;
  const hasCustom = Number.isFinite(batchWidgetUi.x) && Number.isFinite(batchWidgetUi.y);
  const wasRightHalf = prevRect ? prevRect.left + prevRect.width / 2 > window.innerWidth * 0.55 : false;

  batchWidgetUi.minimized = Boolean(minimized);
  widget.classList.toggle("is-minimized", batchWidgetUi.minimized);
  if (batchWidgetUi.minimized && drawer) {
    drawer.classList.remove("open");
  }
  if (hasCustom && prevRect && prevRect.width > 0) {
    const nextRect = widget.getBoundingClientRect();
    if (wasRightHalf && nextRect.width > 0) {
      batchWidgetUi.x = Math.round(prevRect.right - nextRect.width);
    }
  }
  applyBatchWidgetPosition();
}

function openBatchAnnotationDrawer(focusAnnId) {
  const drawer = $("batchAnnotDrawer");
  if (!drawer) return;
  if (batchWidgetUi.minimized) setBatchAnnotMinimized(false);
  drawer.classList.add("open");
  syncBatchDrawerPlacement();
  if (focusAnnId) {
    $("batchAnnotList")
      ?.querySelector('[data-edit-ann="' + CSS.escape(focusAnnId) + '"]')
      ?.focus();
  }
}

function renderBatchAnnotationBasket() {
  const widget = $("batchAnnotWidget");
  if (!widget) return;
  const count = stagedAnnotations.length;
  if (count === 0) {
    widget.style.display = "none";
    widget.classList.remove("is-minimized");
    batchWidgetUi.minimized = false;
    batchWidgetUi.lastCount = 0;
    $("batchAnnotDrawer").classList.remove("open");
    $("batchAnnotList").replaceChildren();
    return;
  }
  widget.style.display = "flex";
  widget.classList.toggle("is-minimized", batchWidgetUi.minimized);
  $("batchPillCount").textContent = "🟨 真人修改意见 (" + count + " 处)";
  if ($("batchMiniCount")) $("batchMiniCount").textContent = "🟨 " + count + " 处";
  $("batchGenerateAllBtn").textContent = "统一生成修改建议 (" + count + ") →";
  $("batchDrawerTitle").textContent =
    "已暂存的真人修改意见（共 " + count + " 处 · 黄色高亮 · 攒齐后统一生成）";
  batchWidgetUi.lastCount = count;
  applyBatchWidgetPosition();

  const listBox = $("batchAnnotList");
  listBox.innerHTML = stagedAnnotations
    .map(
      (ann, idx) =>
        '<div class="batch-annot-row human-note-row" data-jump-ann="' +
        escapeHtml(ann.id) +
        '">' +
        '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
        '<div data-jump-lbl="' +
        escapeHtml(ann.id) +
        '" title="点击在 PDF 预览中定位闪烁此处黄色高亮修改意见" style="font-weight:700;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;">' +
        '<span class="human-badge-inline">改' +
        (idx + 1) +
        "</span> " +
        (annotationPageLabel(ann)
          ? '<span class="fr-cat-pill" style="background:rgba(250,204,21,0.28);color:#b45309;">' +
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
        '" title="移除此条修改意见">✕</button>' +
        "</div>" +
        '<input data-edit-ann="' +
        escapeHtml(ann.id) +
        '" value="' +
        escapeHtml(ann.authorNote || "") +
        '" placeholder="填写你的修改意见..." style="width:100%;padding:5px 8px;font-size:12px;" />' +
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
  const drawer = $("batchAnnotDrawer");
  const nextOpen = !drawer.classList.contains("open");
  drawer.classList.toggle("open", nextOpen);
  syncBatchDrawerPlacement();
};
$("batchDrawerCloseBtn").onclick = () => {
  $("batchAnnotDrawer").classList.remove("open");
  syncBatchToggleBtnLabel();
};
if ($("batchMinimizeBtn")) {
  $("batchMinimizeBtn").onclick = (e) => {
    e.stopPropagation();
    setBatchAnnotMinimized(true);
  };
}
$("batchClearAllBtn").onclick = () => {
  stagedAnnotations = [];
  renderBatchAnnotationBasket();
  renderFullReviewList();
  scheduleSnapshotSave();
  showToast("已清空待改批注篮", "ok", 1600);
};

// Free drag-to-move, double-click reset to bottom-center, and minimized badge click-vs-drag
(() => {
  const widget = $("batchAnnotWidget");
  const miniBadge = $("batchMiniBadge");
  if (!widget) return;

  let dragState = null;
  let suppressMiniClick = false;

  const resetToDefaultPos = () => {
    batchWidgetUi.x = null;
    batchWidgetUi.y = null;
    saveBatchWidgetPos();
    applyBatchWidgetPosition();
  };

  $("batchDragHandle")?.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    resetToDefaultPos();
  });
  $("batchPillCount")?.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    resetToDefaultPos();
  });

  widget.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const onMini = Boolean(e.target.closest("#batchMiniBadge"));
    const onPill = Boolean(e.target.closest("#batchAnnotPill"));
    const onDrawerHdr = Boolean(e.target.closest("#batchDrawerHeader"));
    if (!onMini && !onPill && !onDrawerHdr) return;
    if (!onMini && e.target.closest("button, input, textarea, select, a")) return;

    const rect = widget.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      targetEl: onMini ? miniBadge : widget,
      onMini,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      origL: rect.left,
      origT: rect.top,
      width: rect.width,
      height: rect.height,
    };
    dragState.targetEl.setPointerCapture(e.pointerId);
    if (!onMini) e.preventDefault();
  });

  window.addEventListener("pointermove", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) < 5) return;
    dragState.moved = true;
    widget.classList.add("is-dragging", "has-custom-pos");

    const maxL = Math.max(8, window.innerWidth - dragState.width - 8);
    const maxT = Math.max(8, window.innerHeight - dragState.height - 8);
    batchWidgetUi.x = Math.round(Math.max(8, Math.min(maxL, dragState.origL + dx)));
    batchWidgetUi.y = Math.round(Math.max(8, Math.min(maxT, dragState.origT + dy)));
    widget.style.left = batchWidgetUi.x + "px";
    widget.style.top = batchWidgetUi.y + "px";
    syncBatchDrawerPlacement();
  });

  const endDrag = (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    try {
      if (dragState.targetEl.hasPointerCapture(e.pointerId)) {
        dragState.targetEl.releasePointerCapture(e.pointerId);
      }
    } catch {}
    const wasMoved = dragState.moved;
    const wasOnMini = dragState.onMini;
    dragState = null;
    widget.classList.remove("is-dragging");
    if (wasMoved) {
      saveBatchWidgetPos();
      if (wasOnMini) {
        suppressMiniClick = true;
        setTimeout(() => {
          suppressMiniClick = false;
        }, 80);
      }
    }
  };
  window.addEventListener("pointerup", endDrag);
  window.addEventListener("pointercancel", endDrag);

  if (miniBadge) {
    miniBadge.addEventListener("click", (e) => {
      e.stopPropagation();
      if (suppressMiniClick) {
        suppressMiniClick = false;
        return;
      }
      setBatchAnnotMinimized(false);
    });
  }

  window.addEventListener("resize", () => {
    if (widget.style.display !== "none") applyBatchWidgetPosition();
  });
})();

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
    lastBatchAppliedItems: [],
    lastWriteOutcome: null,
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
  if ($("aiTabIdeation")) $("aiTabIdeation").classList.toggle("active", mode === "ideation");
  $("aiTabChat").classList.toggle("active", mode === "chat");
  $("aiTabReview").classList.toggle("active", mode === "review");
  $("aiTabIllustrator").classList.toggle("active", mode === "illustrator");
  if ($("aiTabSubmission")) $("aiTabSubmission").classList.toggle("active", mode === "submission");
  if ($("aiIdeationPanel")) {
    $("aiIdeationPanel").style.display = mode === "ideation" ? "flex" : "none";
  }
  $("aiChatPanel").style.display = mode === "chat" ? "flex" : "none";
  $("aiFullReviewPanel").style.display = mode === "review" ? "flex" : "none";
  $("aiIllustratorPanel").style.display = mode === "illustrator" ? "flex" : "none";
  if ($("aiSubmissionPanel")) {
    $("aiSubmissionPanel").style.display = mode === "submission" ? "flex" : "none";
  }
  if (mode === "ideation" && typeof loadIdeationStateFromServer === "function") {
    void loadIdeationStateFromServer(false);
  }
  if (mode === "illustrator") refreshIllustratorStatus(false, false);
  if (mode === "submission") onOpenSubmissionTab();
  if (mode === "review") {
    renderReviewJournal();
    syncReviewViewModeButtons();
    if (!fullReviewState.items.length && !fullReviewState.summary && !fullReviewState.activeTaskId) {
      setReviewComposerCollapsed(false, false);
    } else {
      setReviewComposerCollapsed(Boolean(layout.frComposerCollapsed), false);
    }
    void refreshReviewScopePreview();
  }
  if (persist) scheduleSnapshotSave();
}
if ($("aiTabIdeation")) $("aiTabIdeation").onclick = () => switchAiSubTab("ideation");
$("aiTabChat").onclick = () => switchAiSubTab("chat");
$("aiTabReview").onclick = () => switchAiSubTab("review");
$("aiTabIllustrator").onclick = () => switchAiSubTab("illustrator");
if ($("aiTabSubmission")) $("aiTabSubmission").onclick = () => switchAiSubTab("submission");
$("jumpFullReviewBtn").onclick = () => switchAiSubTab("review");
$("frScopeSelect").onchange = () => {
  scheduleSnapshotSave();
  void refreshReviewScopePreview();
};
$("frReviewMode").onchange = scheduleSnapshotSave;

let lastScopePreviewData = null;
async function refreshReviewScopePreview() {
  const bar = $("frScopePreviewBar");
  if (!bar) return;
  if (!state.texFiles?.length) {
    bar.hidden = true;
    lastScopePreviewData = null;
    return;
  }
  const scopeMode = $("frScopeSelect").value;
  let entryTex = "";
  try {
    entryTex = resolveReviewEntryTex() || "";
  } catch {
    entryTex = "";
  }
  try {
    const res = await fetch(
      "/api/ai/review-scope-preview?scopeMode=" +
        encodeURIComponent(scopeMode) +
        "&entryTex=" +
        encodeURIComponent(entryTex),
    );
    const data = await res.json();
    if (!res.ok || !data.ok) {
      bar.hidden = false;
      $("frScopePreviewText").textContent = "⚠ 审阅范围待确认：" + (data.error || "请先选择主稿");
      lastScopePreviewData = null;
      return;
    }
    lastScopePreviewData = data;
    bar.hidden = false;
    const parts = [
      "将提供 " +
        (data.files || []).length +
        " 个文件（" +
        Number(data.totalChars || 0).toLocaleString("zh-CN") +
        " 字符）",
    ];
    if (data.excludedFiles?.length) {
      parts.push("已排除章节 " + data.excludedFiles.length + " 个");
    }
    if (data.redactedCommentCount > 0) {
      parts.push("已过滤注释 " + data.redactedCommentCount + " 处");
    }
    parts.push(data.scopeVerified ? "✓ 已由编译记录核实" : "⚠ 未经最新编译核实");
    $("frScopePreviewText").textContent = parts.join(" · ");
  } catch {
    bar.hidden = true;
  }
}

$("frInspectScopeBtn").onclick = async () => {
  await refreshReviewScopePreview();
  const d = lastScopePreviewData;
  if (!d) {
    showToast("当前暂无可预览的 TeX 审阅范围", "warn");
    return;
  }
  const summaryLines = [
    "审阅模式：" + (d.scopeMode === "all" ? "目录内全部 TeX 文稿" : "主稿及实际参与的引用章节"),
    "范围核实：" + d.verificationNote,
    "论文目录：" + (d.paperDir || "-"),
    d.codeDir ? "关联代码目录：" + d.codeDir + "（全文审阅不会读取或发送代码目录）" : "关联代码目录：未绑定",
    "自动脱敏：已剥离 % 私有注释与 comment 环境共 " +
      (d.redactedCommentCount || 0) +
      " 处（保留原始行号映射）",
    "",
    "【将提供的 TeX 文件 (" + (d.files || []).length + ")】",
    ...(d.files || []).map(
      (f) =>
        "• " +
        f.file +
        "（" +
        f.lines +
        " 行，" +
        f.chars +
        " 字符" +
        (f.redactedComments ? "，已剥离注释 " + f.redactedComments + " 处" : "") +
        "）",
    ),
  ];
  if (d.excludedFiles?.length) {
    summaryLines.push("", "【已按 \\includeonly 自动排除的章节】", ...d.excludedFiles.map((f) => "• " + f));
  }
  if (d.unreferencedFiles?.length) {
    summaryLines.push(
      "",
      "【目录内其他未参与本次审阅的 TeX 文件】",
      ...d.unreferencedFiles.map((f) => "• " + f),
    );
  }
  if (d.missing?.length) {
    summaryLines.push("", "【未找到的引用文件】", ...d.missing.map((f) => "• " + f));
  }
  await reviewDialog({
    title: "审阅发送范围与脱敏载荷预览",
    note: "默认已排除 \\includeonly 未启用的章节与私有 % 注释。勾选「保密模式」可禁止回执失败时自动改用分块重发。",
    panes: [
      ["文件、目录与过滤清单", summaryLines.join("\n")],
      ["脱敏后文本节选预览", d.samplePreview || "(空)"],
    ],
    accept: "已核对范围",
    cancel: "关闭",
  });
};

document.querySelectorAll(".fr-preset").forEach((btn) => {
  btn.onclick = () => {
    $("frPromptInput").value = btn.dataset.req || "";
    $("frPromptInput").focus();
  };
});

function detectClientFactWarnings(origStr, propStr) {
  const a = String(origStr || "");
  const b = String(propStr || "");
  if (!a || !b || a === b) return [];
  const reasons = [];
  const numUnitRe = /[+-]?\d+(?:\.\d+)?(?:\s*(?:%|\\?%|ms|s|us|ns|mm|cm|m|km|Hz|kHz|MHz|GHz|fps|dB))?/g;
  const numsA = a.match(numUnitRe) || [];
  const numsB = b.match(numUnitRe) || [];
  if (numsA.slice().sort().join("|") !== numsB.slice().sort().join("|")) {
    reasons.push("数值、正负号或单位变化");
  } else if (numsA.length >= 2 && numsA.join("|") !== numsB.join("|")) {
    reasons.push("主体与实验数值的顺序或归属变化");
  }
  const citeRefRe = /\\(?:[a-zA-Z]*cite\w*|ref|cref|Cref|eqref|autoref|label)\*?\s*\{[^{}]*\}/g;
  const macA = a.match(citeRefRe) || [];
  const macB = b.match(citeRefRe) || [];
  if (macA.slice().sort().join("|") !== macB.slice().sort().join("|")) {
    reasons.push("引文或交叉引用标签变化");
  } else if (macA.length >= 2 && macA.join("|") !== macB.join("|")) {
    reasons.push("命题与引文顺序变化");
  }
  const negRe = /\b(?:not|no|never|without|cannot|neither|nor)\b|没有|未|不|并非/gi;
  const negA = (a.match(negRe) || []).length;
  const negB = (b.match(negRe) || []).length;
  if (negA % 2 !== negB % 2 || negA > 0 !== negB > 0) {
    reasons.push("否定词或结论极性变化");
  }
  return reasons;
}

function ensureItemFactWarnings(item, recompute = false) {
  if (!recompute && Array.isArray(item.factWarnings)) return item.factWarnings;
  item.factWarnings = detectClientFactWarnings(item.originalLatex, item.proposedLatex);
  return item.factWarnings;
}

function isReviewFilterActive() {
  return Boolean(
    ($("frFilterRisk") && $("frFilterRisk").value !== "all") ||
    ($("frFilterFile") && $("frFilterFile").value !== "all") ||
    ($("frFilterReason") && $("frFilterReason").value !== "all") ||
    ($("frFilterKeyword") && $("frFilterKeyword").value.trim().length > 0),
  );
}

function matchesReviewQueueFilter(item) {
  const riskVal = $("frFilterRisk") ? $("frFilterRisk").value : "all";
  const fileVal = $("frFilterFile") ? $("frFilterFile").value : "all";
  const reasonVal = $("frFilterReason") ? $("frFilterReason").value : "all";
  const kw = $("frFilterKeyword") ? $("frFilterKeyword").value.trim().toLowerCase() : "";
  const warnings = ensureItemFactWarnings(item, false);
  if (riskVal === "risk" && (!warnings || warnings.length === 0)) return false;
  if (riskVal === "safe" && warnings && warnings.length > 0) return false;
  if (fileVal !== "all" && item.targetTexFile !== fileVal) return false;
  if (reasonVal !== "all" && (item.category || "优化") !== reasonVal) return false;
  if (kw) {
    const hay = [item.issue, item.category, item.targetTexFile, item.originalLatex, item.proposedLatex]
      .join(" ")
      .toLowerCase();
    if (!hay.includes(kw)) return false;
  }
  return true;
}

function syncReviewFilterOptions() {
  const fileSel = $("frFilterFile");
  const reasonSel = $("frFilterReason");
  if (!fileSel || !reasonSel) return;
  const prevFile = fileSel.value || "all";
  const prevReason = reasonSel.value || "all";
  const files = [...new Set(fullReviewState.items.map((x) => x.targetTexFile).filter(Boolean))];
  const cats = [...new Set(fullReviewState.items.map((x) => x.category || "优化").filter(Boolean))];
  fileSel.innerHTML =
    '<option value="all">全部章节 (' +
    files.length +
    ")</option>" +
    files.map((f) => '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + "</option>").join("");
  fileSel.value = files.includes(prevFile) ? prevFile : "all";
  reasonSel.innerHTML =
    '<option value="all">全部理由 (' +
    cats.length +
    ")</option>" +
    cats.map((c) => '<option value="' + escapeHtml(c) + '">' + escapeHtml(c) + "</option>").join("");
  reasonSel.value = cats.includes(prevReason) ? prevReason : "all";
}

function updateFullReviewStats() {
  const activeItems = fullReviewState.items;
  const total = activeItems.length;
  const visibleCount = activeItems.filter(matchesReviewQueueFilter).length;
  const agreedItems = activeItems.filter((x) => x.decision === "agree");
  const agreedCount = agreedItems.length;
  const annotatedCount = activeItems.filter(
    (x) => x.decision === "note" && (x.pendingFeedback || "").trim().length > 0,
  ).length;
  const riskAgreedCount = agreedItems.filter((x) => ensureItemFactWarnings(x).length > 0).length;
  const historyCount = fullReviewState.appliedHistory.length;
  const globalFollowup = $("frFollowupInput") ? $("frFollowupInput").value.trim() : "";

  $("frToolbar").style.display = total > 0 || historyCount > 0 ? "flex" : "none";
  if ($("frFilterBar")) $("frFilterBar").style.display = total > 0 ? "flex" : "none";
  if ($("frSelectAllBtn")) {
    $("frSelectAllBtn").textContent = isReviewFilterActive() ? "同意筛选 (" + visibleCount + ")" : "全部同意";
  }

  $("frStatsText").textContent =
    "第 " +
    fullReviewState.round +
    " 轮 · 待审 " +
    (isReviewFilterActive() ? visibleCount + "/" + total : total) +
    " | 同意 " +
    agreedCount +
    " · 修改意见 " +
    annotatedCount +
    (historyCount > 0 ? " · 已落地 " + historyCount : "");

  const targetBar = $("frWriteTargetBar");
  if (targetBar) {
    if (agreedCount > 0) {
      const byFile = new Map();
      for (const it of agreedItems) {
        const f = it.targetTexFile || "main.tex";
        byFile.set(f, (byFile.get(f) || 0) + 1);
      }
      const fileSummary = [...byFile.entries()].map(([f, n]) => f + " (" + n + " 处)").join("、");
      targetBar.hidden = false;
      targetBar.textContent =
        "拟写入目标文件：" +
        fileSummary +
        (riskAgreedCount > 0 ? " · 含 " + riskAgreedCount + " 项事实敏感变更" : "");
    } else {
      targetBar.hidden = true;
      targetBar.textContent = "";
    }
  }

  const previewBtn = $("frPreviewWriteBtn");
  const submitBtn = $("frApplySelectedBtn");
  const iterBtn = $("frIterGlobalBtn");
  if (iterBtn && !reviewIterateInFlight) {
    iterBtn.disabled = total === 0 && !globalFollowup;
  }
  if (agreedCount === 0) {
    if (previewBtn) previewBtn.disabled = true;
    submitBtn.disabled = true;
    submitBtn.textContent =
      annotatedCount > 0 || globalFollowup
        ? "请点上方「再生成」获取新候选（不写磁盘）"
        : total > 0
          ? "勾选「✓ 同意」后可预演或整批写入"
          : fullReviewState.summary || historyCount
            ? "本轮已写入完成"
            : "请先开始全文审阅";
  } else {
    if (previewBtn) previewBtn.disabled = reviewWriteInFlight;
    submitBtn.disabled = reviewWriteInFlight;
    submitBtn.textContent = "采纳并写入已同意的 " + agreedCount + " 项";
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
      ensureLineOffsetsExactUpTo(lineNum);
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
    stashCard.className = "human-stash-banner";
    stashCard.innerHTML =
      '<div style="font-size:calc(var(--ui-font) - 1px);">' +
      '<b style="color:var(--text);">🟨 待改列表中有 ' +
      stagedAnnotations.length +
      " 处真人黄色高亮修改意见尚未生成方案</b>" +
      '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">可在预览中继续选句点「修改」添加，或现在统一生成修改建议进行审阅</div>' +
      "</div>" +
      '<button type="button" class="mini-btn primary" id="frInlineRunBatchBtn" style="flex-shrink:0;">统一生成 (' +
      stagedAnnotations.length +
      ") →</button>";
    box.appendChild(stashCard);
    stashCard.querySelector("#frInlineRunBatchBtn").onclick = triggerBatchAnnotationGenerate;
  }

  if (fullReviewState.summary) {
    const sumDetails = document.createElement("details");
    sumDetails.className = "fr-summary";
    if (fullReviewState.items.length < 6) sumDetails.open = true;
    sumDetails.innerHTML =
      '<summary class="fr-summary-head"><span>第 ' +
      fullReviewState.round +
      " 轮审阅总评" +
      (fullReviewState.reviewJournal ? " · " + escapeHtml(fullReviewState.reviewJournal.shortName) : "") +
      (fullReviewState.agent ? " · " + escapeHtml(fullReviewState.agent) : "") +
      '</span><span class="fr-summary-hint">展开/收起</span></summary>' +
      '<div class="fr-summary-body">' +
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
        : "") +
      "</div>";
    box.appendChild(sumDetails);
  }

  if (!fullReviewState.items.length && !fullReviewState.appliedHistory.length) {
    if (!fullReviewState.summary && !stagedAnnotations.length) {
      box.innerHTML = '<div class="empty-hint">暂无审阅条目，点击上方「开始全文审阅」生成。</div>';
    }
    updateFullReviewStats();
    renderQuickReviewNavigator();
    renderPdfAnnotationHighlights();
    return;
  }

  renderPdfAnnotationHighlights();
  syncReviewFilterOptions();
  syncReviewViewModeButtons();
  renderQuickReviewNavigator();

  if (!fullReviewState.items.length && fullReviewState.appliedHistory.length > 0) {
    const outcome = fullReviewState.lastWriteOutcome;
    const isStale = Boolean(outcome?.previewStale || state.pipeline.previewStale);
    const isNonDeliverable = Boolean(!isStale && outcome && outcome.deliverable === false);
    const doneBanner = document.createElement("div");
    if (isStale) {
      doneBanner.style.cssText =
        "padding:12px 13px;border-radius:10px;background:rgba(245,158,11,0.12);border:1px solid var(--warn);color:var(--warn);font-weight:600;display:flex;flex-direction:column;gap:8px;";
      const gitLine =
        outcome?.gitStatus === "failed"
          ? '<div style="font-size:11.5px;color:var(--err);">Git 记录失败：' +
            escapeHtml(outcome.gitError || "提交失败") +
            "</div>"
          : outcome?.gitStatus === "committed" && outcome.gitHash
            ? '<div style="font-size:11.5px;color:var(--muted);">Git 已记录版本：' +
              escapeHtml(outcome.gitHash.slice(0, 7)) +
              "</div>"
            : "";
      doneBanner.innerHTML =
        "<div>⚠ 已写入 " +
        fullReviewState.appliedHistory.length +
        " 处修订，编译失败，当前 PDF 预览为旧版。</div>" +
        gitLine +
        '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
        '<button type="button" class="mini-btn" data-fr-act="error">查看首个错误</button>' +
        (state.pipeline.lastBatchBackupId
          ? '<button type="button" class="mini-btn danger" data-fr-act="undo">撤销本批</button>'
          : "") +
        '<button type="button" class="mini-btn primary" data-fr-act="retry">重试编译</button>' +
        "</div>";
      doneBanner.querySelector('[data-fr-act="error"]').onclick = jumpToFirstCompileError;
      doneBanner.querySelector('[data-fr-act="retry"]').onclick = () => compileCurrent(false);
      const uBtn = doneBanner.querySelector('[data-fr-act="undo"]');
      if (uBtn) uBtn.onclick = undoLastAppliedBatch;
    } else if (isNonDeliverable) {
      doneBanner.style.cssText =
        "padding:12px 13px;border-radius:10px;background:rgba(245,158,11,0.12);border:1px solid var(--warn);color:var(--warn);font-weight:600;";
      doneBanner.textContent =
        "⚠ 已写入 " +
        fullReviewState.appliedHistory.length +
        " 处修订，已生成预览 PDF 但存在缺字（不可直接交付）。";
    } else {
      doneBanner.style.cssText =
        "padding:13px;border-radius:10px;background:var(--ok-soft);border:1px solid var(--ok);color:var(--ok);font-weight:600;display:flex;flex-direction:column;gap:4px;";
      const mainLine = document.createElement("div");
      mainLine.textContent =
        "✓ 所有修改项均已处理完毕：已写入 " +
        fullReviewState.appliedHistory.length +
        " 处修订 · 编译通过 · PDF 预览已更新。";
      doneBanner.appendChild(mainLine);
      if (outcome?.gitStatus === "failed") {
        const gWarn = document.createElement("div");
        gWarn.style.cssText = "font-size:11.5px;color:var(--warn);";
        gWarn.textContent = "Git 记录失败：" + (outcome.gitError || "提交失败");
        doneBanner.appendChild(gWarn);
      } else if (outcome?.gitStatus === "committed" && outcome.gitHash) {
        const gOk = document.createElement("div");
        gOk.style.cssText = "font-size:11.5px;color:var(--muted);";
        gOk.textContent = "Git 已记录版本：" + outcome.gitHash.slice(0, 7);
        doneBanner.appendChild(gOk);
      }
    }
    box.appendChild(doneBanner);
  }

  let visibleCardCount = 0;
  fullReviewState.items.forEach((item, idx) => {
    ensureItemFactWarnings(item, false);
    if (!matchesReviewQueueFilter(item)) return;
    visibleCardCount++;
    const card = document.createElement("div");
    card.dataset.reviewIdx = String(idx);
    const itemKey = item.id || String(idx);
    const isFoldedAgreed =
      Boolean(layout.frFoldDecided) && item.decision === "agree" && !manuallyExpandedFoldSet.has(itemKey);
    const hasHumanOriginOrNote = () =>
      Boolean(
        item.decision === "note" || (item.pendingFeedback || "").trim() || (item.lastAuthorNote || "").trim(),
      );
    const updateCardClasses = () => {
      card.className =
        "fr-item" +
        (item.decision === "agree" ? " checked" : "") +
        (item.decision === "note" ? " annotated" : "") +
        (hasHumanOriginOrNote() ? " has-human-note" : "") +
        (idx === focusedReviewIdx ? " focus-ring" : "") +
        (isFoldedAgreed ? " is-folded" : "");
    };
    updateCardClasses();

    const rCode = "R" + (idx + 1);
    if (isFoldedAgreed) {
      card.innerHTML =
        '<div class="fr-folded-row">' +
        '<div class="fr-folded-left">' +
        '<button type="button" class="fr-r-badge agent" title="点击在 PDF 定位">' +
        rCode +
        "</button>" +
        '<span class="fr-folded-check">✓ 已同意</span>' +
        '<span class="fr-cat-pill">' +
        escapeHtml(item.category || "优化") +
        "</span>" +
        '<span class="fr-folded-issue">' +
        escapeHtml(item.issue || item.proposedLatex || "") +
        "</span>" +
        "</div>" +
        '<div class="fr-folded-actions">' +
        '<button type="button" class="mini-btn ghost fr-unfold-btn">展开</button>' +
        '<button type="button" class="mini-btn ghost fr-undo-agree-btn">取消同意</button>' +
        "</div></div>";
      card.querySelector(".fr-r-badge").onclick = () => {
        focusedReviewIdx = idx;
        scrollToPdfReviewItem(idx);
      };
      card.querySelector(".fr-unfold-btn").onclick = () => {
        manuallyExpandedFoldSet.add(itemKey);
        renderFullReviewList();
      };
      card.querySelector(".fr-undo-agree-btn").onclick = () => {
        item.decision = "skip";
        manuallyExpandedFoldSet.delete(itemKey);
        renderFullReviewList();
        scheduleSnapshotSave();
      };
      box.appendChild(card);
      return;
    }

    card.innerHTML =
      '<div class="fr-item-top">' +
      '<div class="fr-item-meta">' +
      '<button type="button" class="fr-r-badge ' +
      (hasHumanOriginOrNote() ? "human" : "agent") +
      '" title="点击在 PDF 中定位闪烁 ' +
      rCode +
      '">' +
      rCode +
      (hasHumanOriginOrNote() ? "·改" : "") +
      "</button>" +
      '<span class="fr-cat-pill">' +
      escapeHtml(item.category || "优化") +
      "</span>" +
      (item.round > 1
        ? '<span class="fr-cat-pill" style="color:var(--warn);">第' + item.round + "轮</span>"
        : "") +
      (Array.isArray(item.factWarnings) && item.factWarnings.length
        ? '<span class="fr-cat-pill fr-risk-pill" title="' +
          escapeHtml("写入前需核对：" + item.factWarnings.join("、")) +
          '">⚠ 事实变更</span>'
        : "") +
      '<button type="button" class="fr-file-link" title="在编辑器定位该句源码">' +
      escapeHtml(item.targetTexFile) +
      " ↗</button>" +
      "</div>" +
      '<div class="fr-decision-seg">' +
      '<button type="button" data-dec="agree" class="' +
      (item.decision === "agree" ? "act-agree" : "") +
      '" title="标记同意（再点一次可取消同意）">✓ 同意</button>' +
      '<button type="button" data-dec="note" class="' +
      (item.decision === "note" ? "act-note" : "") +
      '">✎ 修改意见</button>' +
      '<button type="button" data-dec="skip" class="' +
      (item.decision === "skip" ? "act-skip" : "") +
      '">跳过</button>' +
      "</div>" +
      "</div>" +
      (item.lastAuthorNote
        ? '<div class="human-note-quote">🟨 <b>' +
          (item.round > 1 ? "上一轮我的修改意见：" : "我的修改意见：") +
          "</b>" +
          escapeHtml(item.lastAuthorNote) +
          "</div>"
        : "") +
      (item.authorReply
        ? '<div class="fr-reply-banner"><b>Agent 调整：</b>' + escapeHtml(item.authorReply) + "</div>"
        : "") +
      (item.issue
        ? '<div class="fr-issue"><span class="fr-issue-tag">建议理由</span>' +
          escapeHtml(item.issue) +
          "</div>"
        : "") +
      '<div class="fr-diff-preview">' +
      renderReviewDiffHtml(item.originalLatex, item.proposedLatex) +
      "</div>" +
      '<div class="fr-card-actions">' +
      '<button type="button" class="link-btn fr-locate-pdf" title="在 PDF 预览中定位高亮此句">PDF 定位</button>' +
      '<div style="display:inline-flex;gap:8px;align-items:center;">' +
      '<button type="button" class="link-btn fr-regen-item" title="仅重新生成此条候选方案（不改动磁盘文件）">↻ 再生成此条</button>' +
      '<button type="button" class="link-btn fr-toggle-edit">微调 LaTeX 源码</button>' +
      "</div></div>" +
      '<div class="fr-edit-box">' +
      '<textarea class="fr-prop-ta" spellcheck="false">' +
      escapeHtml(item.proposedLatex || "") +
      "</textarea>" +
      "</div>" +
      '<div class="fr-feedback-drawer' +
      (item.decision === "note" ? " open" : "") +
      '">' +
      '<textarea class="fr-fb-ta human-note-ta" placeholder="输入你的真人修改意见（黄色高亮标识，点下方「再生成」进入下一轮迭代）...">' +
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
    const rBadgeBtn = card.querySelector(".fr-r-badge");

    const syncBadgeAppearance = () => {
      const hm = hasHumanOriginOrNote();
      rBadgeBtn.className = "fr-r-badge " + (hm ? "human" : "agent");
      rBadgeBtn.textContent = rCode + (hm ? "·改" : "");
    };

    const setDecision = (dec, focusNote = false) => {
      focusedReviewIdx = idx;
      item.decision = dec;
      if (dec === "agree" && layout.frFoldDecided) {
        manuallyExpandedFoldSet.delete(itemKey);
        renderFullReviewList();
        scheduleSnapshotSave();
        return;
      }
      segBtns.forEach((b) => {
        const d = b.dataset.dec;
        b.className = d === dec ? (d === "agree" ? "act-agree" : d === "note" ? "act-note" : "act-skip") : "";
      });
      fbDrawer.classList.toggle("open", dec === "note");
      updateCardClasses();
      syncBadgeAppearance();
      updateFullReviewStats();
      renderQuickReviewNavigator();
      renderPdfAnnotationHighlights();
      scheduleSnapshotSave();
      if (dec === "note" && focusNote) fbTa.focus();
    };

    segBtns.forEach((b) => {
      b.onclick = () => {
        const clicked = b.dataset.dec;
        if (clicked === "agree" && item.decision === "agree") {
          setDecision("skip", false);
        } else {
          setDecision(clicked, true);
        }
      };
    });

    const onLocatePdf = () => {
      focusedReviewIdx = idx;
      renderQuickReviewNavigator();
      scrollToPdfReviewItem(idx);
    };
    rBadgeBtn.onclick = onLocatePdf;
    card.querySelector(".fr-locate-pdf").onclick = onLocatePdf;
    card.querySelector(".fr-file-link").onclick = () => {
      focusedReviewIdx = idx;
      jumpToTexSnippet(item.targetTexFile, item.originalLatex);
    };

    const toggleCodeEdit = () => {
      const open = !editBox.classList.contains("open");
      editBox.classList.toggle("open", open);
      toggleEditBtn.textContent = open ? "收起源码框" : "微调 LaTeX 源码";
      if (open) propTa.focus();
    };
    toggleEditBtn.onclick = toggleCodeEdit;

    const regenBtn = card.querySelector(".fr-regen-item");
    regenBtn.onclick = () => void regenerateSingleReviewCard(idx, regenBtn);

    propTa.addEventListener("input", () => {
      item.proposedLatex = propTa.value;
      ensureItemFactWarnings(item, true);
      diffPreview.innerHTML = renderReviewDiffHtml(item.originalLatex, item.proposedLatex);
      if (item.decision !== "agree") setDecision("agree", false);
      updateFullReviewStats();
      scheduleSnapshotSave();
    });

    fbTa.addEventListener("input", () => {
      item.pendingFeedback = fbTa.value;
      if (item.pendingFeedback.trim() && item.decision !== "note") {
        setDecision("note", false);
      } else {
        updateCardClasses();
        syncBadgeAppearance();
        renderPdfAnnotationHighlights();
      }
      updateFullReviewStats();
      scheduleSnapshotSave();
    });

    box.appendChild(card);
  });

  if (fullReviewState.items.length > 0 && visibleCardCount === 0) {
    const emptyFilter = document.createElement("div");
    emptyFilter.className = "empty-hint";
    emptyFilter.textContent = "当前筛选条件下没有匹配的审阅条目。";
    box.appendChild(emptyFilter);
  }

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
  fullReviewState.items.filter(matchesReviewQueueFilter).forEach((it) => {
    it.decision = "agree";
  });
  renderFullReviewList();
};
$("frSelectNoneBtn").onclick = () => {
  fullReviewState.items.filter(matchesReviewQueueFilter).forEach((it) => {
    it.decision = "skip";
  });
  renderFullReviewList();
};
for (const fid of ["frFilterRisk", "frFilterFile", "frFilterReason"]) {
  if ($(fid)) $(fid).onchange = () => renderFullReviewList();
}
if ($("frFilterKeyword")) {
  $("frFilterKeyword").addEventListener("input", () => renderFullReviewList());
}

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
      factWarnings: Array.isArray(it.factWarnings)
        ? it.factWarnings
        : detectClientFactWarnings(it.originalLatex, it.proposedLatex),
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
      const orig = it.originalLatex || (prevSrc && prevSrc.originalLatex) || "";
      const prop = it.proposedLatex || "";
      return {
        id: it.id || (prevSrc && prevSrc.id) || "r" + nextRound + "-" + (idx + 1),
        version: it.version || (prevSrc && prevSrc.version),
        targetTexFile: it.targetTexFile || (prevSrc && prevSrc.targetTexFile) || entryTex,
        category: it.category || (prevSrc && prevSrc.category) || "迭代",
        issue: it.issue || "",
        originalLatex: orig,
        proposedLatex: prop,
        factWarnings: Array.isArray(it.factWarnings) ? it.factWarnings : detectClientFactWarnings(orig, prop),
        decision: "skip",
        round: nextRound,
        lastAuthorNote:
          noteMap.get(it.id) || (prevSrc && prevSrc.pendingFeedback) || ctx.globalFollowup || "",
        authorReply: it.authorReply || "",
        pendingFeedback: "",
      };
    });

    const nextById = new Map(nextItems.map((x) => [x.id, x]));
    if (Array.isArray(ctx.preservedOrderItems) && ctx.preservedOrderItems.length) {
      const merged = [];
      const usedIds = new Set();
      for (const oldItem of ctx.preservedOrderItems) {
        if (nextById.has(oldItem.id)) {
          merged.push(nextById.get(oldItem.id));
          usedIds.add(oldItem.id);
        } else {
          merged.push(oldItem);
        }
      }
      for (const ni of nextItems) {
        if (!usedIds.has(ni.id)) merged.push(ni);
      }
      fullReviewState.items = merged;
    } else {
      fullReviewState.items = [...(ctx.failedAgreedRemaining || []), ...nextItems];
    }
    fullReviewState.pendingBatchCtx = null;
    showToast(
      "第 " + nextRound + " 轮再生成完成（未改动磁盘），更新 " + nextItems.length + " 项候选",
      "ok",
      3500,
    );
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
      const orig = it.originalLatex || (matchedAnn && matchedAnn.selectedText) || "";
      const prop = it.proposedLatex || "";
      return {
        id: it.id || "ann-item-" + (idx + 1),
        version: it.version,
        targetTexFile: it.targetTexFile || (matchedAnn && matchedAnn.activeTex) || entryTex,
        category: it.category || "批注改写",
        issue: it.issue || "",
        originalLatex: orig,
        pdfSelection: matchedAnn?.page ? matchedAnn : undefined,
        proposedLatex: prop,
        factWarnings: Array.isArray(it.factWarnings) ? it.factWarnings : detectClientFactWarnings(orig, prop),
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
  focusedReviewIdx = 0;
  manuallyExpandedFoldSet.clear();
  if (fullReviewState.items.length >= 5) {
    setReviewComposerCollapsed(true, true);
  }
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
        fullReviewState.pendingBatchCtx = null;
        $("frStartBtn").disabled = false;
        $("frStartBtn").textContent = "开始全文审阅";
        setAiStateBadge("done");
        if (t.status === "failed") {
          if (fullReviewState.items.length > 0) {
            renderFullReviewList();
          } else {
            $("frList").innerHTML =
              '<div class="empty-hint" style="color:var(--err);">任务失败：' +
              escapeHtml(t.error || "未知错误") +
              "</div>";
          }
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
        confidentialMode: Boolean($("frConfidentialCheck")?.checked),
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

let reviewWriteInFlight = false;
let reviewIterateInFlight = false;

async function regenerateSingleReviewCard(idx, btnEl) {
  const item = fullReviewState.items[idx];
  if (!item || reviewIterateInFlight || reviewWriteInFlight) return;
  if (!hasCurrentReviewContext()) return;
  const feedback =
    (item.pendingFeedback || "").trim() ||
    ($("frFollowupInput") ? $("frFollowupInput").value.trim() : "") ||
    "请换一种更准确凝练的学术改写候选方案，严格保留全部科研事实、数值、单位和引文";
  reviewIterateInFlight = true;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = "生成中...";
  }
  setAiStateBadge("working");
  try {
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const sessToUse = $("frInheritSessCheck").checked
      ? aiState.activeSessionId || undefined
      : fullReviewState.sessionId || "auto";
    const res = await fetch("/api/ai/review-item-iterate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: item.id,
        version: item.version,
        targetTexFile: item.targetTexFile,
        category: item.category,
        originalLatex: item.originalLatex,
        currentProposedLatex: item.proposedLatex,
        currentIssue: item.issue,
        authorFeedback: feedback,
        reviewRequirement: fullReviewState.requirement,
        journalId: reviewJournalId(),
        sessionId: sessToUse,
        agent: chosenAgent,
        modelSpec: getEffectiveRoleSpec("full_review"),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "单条再生成失败");
    if (data.sessionId) fullReviewState.sessionId = data.sessionId;
    item.proposedLatex = data.proposedLatex || item.proposedLatex;
    if (data.issue) item.issue = data.issue;
    if (data.version) item.version = data.version;
    item.authorReply = data.authorReply || "";
    item.lastAuthorNote = (item.pendingFeedback || "").trim() || item.lastAuthorNote;
    item.pendingFeedback = "";
    item.round = (item.round || 1) + 1;
    item.decision = "skip";
    item.factWarnings = Array.isArray(data.factWarnings)
      ? data.factWarnings
      : detectClientFactWarnings(item.originalLatex, item.proposedLatex);
    renderFullReviewList();
    scheduleSnapshotSave();
    showToast("已重新生成 R" + (idx + 1) + " 候选方案（未改动磁盘）", "ok", 2400);
  } catch (err) {
    showToast("再生成失败：" + String(err), "err", 4200);
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = "↻ 再生成此条";
    }
  } finally {
    reviewIterateInFlight = false;
    setAiStateBadge("done");
    updateFullReviewStats();
  }
}

async function iterateReviewItemsOnly() {
  if (reviewIterateInFlight || reviewWriteInFlight || fullReviewState.activeTaskId) return;
  if (!hasCurrentReviewContext()) return;
  const review = fullReviewState;
  const annotatedItems = fullReviewState.items.filter(
    (it) => it.decision === "note" && (it.pendingFeedback || "").trim().length > 0,
  );
  const globalFollowup = $("frFollowupInput").value.trim();
  if (!annotatedItems.length && !globalFollowup) {
    $("frFollowupInput").focus();
    showToast("请先在卡片中填写修改意见，或在底部输入补充要求后再生成", "warn");
    return;
  }
  const itemsForNextRound =
    globalFollowup && annotatedItems.length === 0
      ? fullReviewState.items.filter((it) => it.decision !== "agree")
      : annotatedItems;
  if (!itemsForNextRound.length) {
    showToast("当前所有条目均已标记为同意；如需再生成，请先将目标条目标为「修改意见」或「跳过」", "warn");
    return;
  }

  reviewIterateInFlight = true;
  $("frIterGlobalBtn").disabled = true;
  setAiStateBadge("working");
  const journalId = reviewJournalId();

  try {
    const nextRound = fullReviewState.round + 1;
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const sessToUse = $("frInheritSessCheck").checked
      ? aiState.activeSessionId || undefined
      : fullReviewState.sessionId || "auto";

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

    fullReviewState.pendingBatchCtx = {
      nextRound,
      itemsForNextRound,
      preservedOrderItems: fullReviewState.items.map((x) => ({ ...x })),
      failedAgreedRemaining: [],
      globalFollowup,
      newlyAppliedCount: 0,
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
    if (!iRes.ok || iData.error) throw new Error(iData.error || "批量再生成失败");

    $("frFollowupInput").value = "";
    refreshSchedulerOverview(false);
    watchBackgroundReviewTask(iData.taskId, "review-batch-iterate");
    scheduleSnapshotSave();
  } catch (err) {
    if (review === fullReviewState) {
      fullReviewState.pendingBatchCtx = null;
      showToast("再生成请求失败（未改动磁盘）：" + String(err), "err", 4500);
      setAiStateBadge("done");
    }
  } finally {
    reviewIterateInFlight = false;
    if (review === fullReviewState) updateFullReviewStats();
  }
}

async function previewAndApplyAgreedReviewItems(requirePreviewDialog = false) {
  if (reviewWriteInFlight || reviewIterateInFlight || fullReviewState.activeTaskId) return;
  const agreedItems = fullReviewState.items.filter((it) => it.decision === "agree");
  if (!agreedItems.length) return;

  reviewWriteInFlight = true;
  const btn = $("frApplySelectedBtn");
  const prevBtn = $("frPreviewWriteBtn");
  btn.disabled = true;
  if (prevBtn) prevBtn.disabled = true;

  try {
    if (!(await guardDraft())) return;
    const review = fullReviewState;

    if (requirePreviewDialog) {
      const byFile = new Map();
      for (const it of agreedItems) {
        const f = it.targetTexFile || "main.tex";
        if (!byFile.has(f)) byFile.set(f, []);
        byFile.get(f).push(it);
      }
      const origPane = [];
      const propPane = [];
      for (const [f, list] of byFile.entries()) {
        origPane.push("=== 目标文件: " + f + " (" + list.length + " 处) ===");
        propPane.push("=== 目标文件: " + f + " (" + list.length + " 处) ===");
        list.forEach((it, k) => {
          const warn = ensureItemFactWarnings(it);
          const tag = warn.length ? " [⚠ " + warn.join("；") + "]" : "";
          origPane.push("[" + (k + 1) + "] " + (it.category || "修改") + tag + "\n" + it.originalLatex);
          propPane.push("[" + (k + 1) + "] " + (it.category || "修改") + tag + "\n" + it.proposedLatex);
        });
      }
      const confirmed = await reviewDialog({
        title: "整批写入前预演：目标文件与差异核对",
        note:
          "即将向 " +
          byFile.size +
          " 个文件（" +
          [...byFile.keys()].join("、") +
          "）写入 " +
          agreedItems.length +
          " 项已同意修改。点击取消或按 Esc 不会修改磁盘。",
        panes: [
          ["原文（按目标文件）", origPane.join("\n\n")],
          ["拟写入（按目标文件）", propPane.join("\n\n")],
        ],
        accept: "确认整批写入",
        cancel: "取消",
      });
      if (!confirmed || review !== fullReviewState) return;
    }

    setAiStateBadge("working");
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
      const nextVer = wData.versions?.[item.targetTexFile];
      if (!nextVer) continue;
      const base = writePayload.find((other) => other.targetTexFile === item.targetTexFile);
      if (!base || (base.version && item.version === base.version)) {
        item.version = nextVer;
      }
    }
    const appliedSet = new Set(wData.appliedIds || []);
    const newlyAppliedCount = appliedSet.size;
    const touchedFiles = wData.touchedFiles || [];

    const batchApplied = [];
    for (const it of agreedItems) {
      if (appliedSet.has(it.id)) {
        fullReviewState.appliedHistory.push({ ...it });
        batchApplied.push({ ...it });
      }
    }
    fullReviewState.lastBatchAppliedItems = batchApplied;

    await loadInfo(false);
    if (review !== fullReviewState) return;
    if (touchedFiles.length) await openFile(touchedFiles[0], "paper");
    if (review !== fullReviewState) return;

    const compileTex = pickDefaultEntryTex();
    let cData = { success: false, notRun: true };
    if (compileTex) {
      btn.textContent = "同意项已写入，正在自动重编 PDF...";
      cData = await executeCompileAndSyncUi(compileTex, {
        silentToast: true,
        writeSummary: { count: newlyAppliedCount, files: touchedFiles },
      });
      if (review !== fullReviewState) return;
    } else {
      state.pipeline.compile = "not_run";
      state.pipeline.previewStale = true;
      state.pipeline.staleReason = "⚠ 已写入修改，但未指定可编译主稿，当前预览为旧版";
      syncStalePdfBanner();
    }

    fullReviewState.lastWriteOutcome = {
      count: newlyAppliedCount,
      compileOk: Boolean(cData?.success),
      deliverable: cData?.deliverable !== false,
      previewStale: !cData?.success,
      gitStatus: wData.gitStatus || "skipped",
      gitHash: wData.gitCommittedHash || "",
      gitError: wData.gitError || "",
      backupId: wData.backupId || "",
    };

    if ((wData.failed || []).length > 0) {
      showToast("有 " + wData.failed.length + " 项未匹配到原句，已保留在列表中", "warn", 4500);
    }

    fullReviewState.items = fullReviewState.items.filter((x) => !appliedSet.has(x.id));
    renderFullReviewList();
    scheduleSnapshotSave();
    refreshSchedulerOverview(false);
    const out = fullReviewState.lastWriteOutcome;
    if (!out || !out.compileOk) {
      showToast("已写入 " + newlyAppliedCount + " 项修改，编译失败，预览为旧版", "err", 5500);
    } else if (out.deliverable === false) {
      showToast(
        "已写入 " + newlyAppliedCount + " 项修改，已生成预览 PDF 但存在缺字（不可直接交付）",
        "warn",
        5500,
      );
    } else {
      showToast("已写入 " + newlyAppliedCount + " 项修改，编译通过，PDF 预览已更新", "ok", 3800);
    }
  } catch (err) {
    showToast("提交出错：" + String(err), "err", 4500);
  } finally {
    reviewWriteInFlight = false;
    setAiStateBadge("done");
    updateFullReviewStats();
  }
}

$("frFollowupInput").addEventListener("input", updateFullReviewStats);
$("frAskFollowupBtn").onclick = askReviewFollowupQuestion;
$("frIterGlobalBtn").onclick = () => void iterateReviewItemsOnly();
$("frFollowupInput").addEventListener("keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
    ev.preventDefault();
    void iterateReviewItemsOnly();
  } else if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    void askReviewFollowupQuestion();
  }
});
$("frPreviewWriteBtn").onclick = () => void previewAndApplyAgreedReviewItems(true);
$("frApplySelectedBtn").onclick = () => void previewAndApplyAgreedReviewItems(false);
