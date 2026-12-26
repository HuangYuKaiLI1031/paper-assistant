// =========================================================================
// --- PDF Batch-Annotation Highlighter, Config Center, Journal Switcher, Corpora & Tools ---
// =========================================================================

let cfgState = {
  pluginConfigDir: "",
  pluginTemplatesDir: "",
  paperLocalConfigDir: "",
  paperCorporaDir: "",
  globalSettings: null,
  paperConfig: null,
  targetJournal: null,
  journals: [],
  templatesStatus: [],
  taskRoleMetas: [],
  modelsCatalog: [],
  highlightSpanCount: 0,
  corpusTotalCount: 0,
  modelSaveScope: "global",
  corpusTrack: "domain",
  corpusSourceFilter: "all",
  corpusItems: [],
  selectedCorpusItemId: "",
  attachTargetItemId: "",
  extractedDirection: null,
  distilledExpanded: false,
  domainProfile: null,
  journalProfile: null,
};

function captureSelectedWordRectsInTextLayer(textLayer, range) {
  const words = [...textLayer.querySelectorAll(".pdf-word")];
  const hitBoxes = [];
  for (const sp of words) {
    try {
      if (range.intersectsNode(sp)) {
        const xPct = parseFloat(sp.style.left) || 0;
        const yPct = parseFloat(sp.style.top) || 0;
        const wPct = parseFloat(sp.style.width) || 0;
        const hPct = parseFloat(sp.style.height) || 0;
        if (wPct > 0 && hPct > 0) {
          hitBoxes.push({ xPct, yPct, wPct, hPct });
        }
      }
    } catch {}
  }
  return mergeWordBoxesIntoLineRects(hitBoxes);
}

function mergeWordBoxesIntoLineRects(boxes) {
  if (!boxes || !boxes.length) return [];
  const sorted = [...boxes].sort((a, b) =>
    Math.abs(a.yPct - b.yPct) < 0.95 ? a.xPct - b.xPct : a.yPct - b.yPct,
  );
  const lines = [];
  for (const b of sorted) {
    const last = lines[lines.length - 1];
    // Prevent merging across column gutters in 2-column IEEE/CVPR PDFs (max horizontal gap 2.6%)
    if (
      last &&
      Math.abs(b.yPct - last.yPct) < 1.0 &&
      b.xPct >= last.xPct - 0.5 &&
      b.xPct <= last.xPct + last.wPct + 2.6
    ) {
      const right = Math.max(last.xPct + last.wPct, b.xPct + b.wPct);
      const top = Math.min(last.yPct, b.yPct);
      const bottom = Math.max(last.yPct + last.hPct, b.yPct + b.hPct);
      last.xPct = Math.min(last.xPct, b.xPct);
      last.yPct = top;
      last.wPct = right - last.xPct;
      last.hPct = bottom - top;
    } else {
      lines.push({ ...b });
    }
  }
  return lines.map((r) => ({
    xPct: Number(r.xPct.toFixed(2)),
    yPct: Number(r.yPct.toFixed(2)),
    wPct: Number(r.wPct.toFixed(2)),
    hPct: Number(Math.max(1.15, r.hPct).toFixed(2)),
  }));
}

const defaultPdfAnnotationNote = "优化此处学术表达与上下文逻辑";

function findStashedSelection(snap) {
  const normalize = (text) =>
    String(text || "")
      .normalize("NFKC")
      .replace(/\s+/g, " ")
      .trim();
  const selectedText = normalize(snap.text);
  return stagedAnnotations.find(
    (ann) =>
      (ann.pdfFile || "") === (snap.pdfFile || "") &&
      (ann.page || 0) === (snap.page || 0) &&
      normalize(ann.selectedText) === selectedText,
  );
}

// Both quick staging and the annotated revision dialog use this path.
// Keep one logical annotation per passage even if the sentence spans pages.
function stashPdfSelection(snap, authorNote = "") {
  const selectedText = String(snap?.text || "").trim();
  if (!selectedText) return false;
  if (selectedText.length > 4096) {
    showToast("选区超过 4096 个字符，请分段添加批注。", "warn");
    return false;
  }
  const previous = findStashedSelection(snap);
  const note = authorNote.trim();
  if (previous && (!note || note === previous.authorNote)) {
    showToast("这段文字已在批注篮中", "ok", 1300);
    return false;
  }
  if (!previous && stagedAnnotations.length >= 200) {
    showToast("批注篮最多容纳 200 条，请先处理已有批注。", "warn");
    return false;
  }
  const pdfFile = snap.pdfFile || "";
  const page = snap.page || 0;
  const rects = Array.isArray(snap.rects) ? snap.rects : [];
  const pageRects = snap.pageRects?.length ? snap.pageRects : page && rects.length ? [{ page, rects }] : [];
  const ann = previous ?? {
    id: "ann-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7),
    createdAt: Date.now(),
  };
  Object.assign(ann, {
    selectedText,
    context: snap.context,
    pdfFile,
    page,
    rects,
    pageRects,
    pdfCacheKey: pdfLayoutMap[pdfFile]?.cacheKey,
    activeTex: state.activeScope === "paper" && state.activeFile.endsWith(".tex") ? state.activeFile : "",
    authorNote: note || defaultPdfAnnotationNote,
  });
  if (!previous) stagedAnnotations.push(ann);
  renderBatchAnnotationBasket();
  renderFullReviewList();
  scheduleSnapshotSave();
  showToast(previous ? "已更新这条批注" : "已加入批注篮（" + stagedAnnotations.length + " 处）", "ok", 1400);
  return true;
}

// Reuse saved page geometry while the PDF is unchanged. After recompilation
// use only a unique, full passage match, never the first few familiar words.
function annotationTextKey(text) {
  return String(text || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\u00ad]/gu, "")
    .replace(/[‐‑]/g, "-");
}

function locateAnnotationPages(doc, text) {
  const needle = annotationTextKey(text);
  const index = pdfIndexes.get(doc);
  if (!needle || !index) return [];
  if (!index.annotationText) {
    let content = "";
    const spans = [];
    for (const t of index.tokens) {
      if (t.w.marginal) continue;
      const word = annotationTextKey(t.w.t);
      const key = t.w.join === "dehyphenate" ? word.replace(/-$/, "") : word;
      if (!key) continue;
      spans.push({ t, start: content.length });
      content += key;
    }
    index.annotationText = { content, spans };
  }
  const { content, spans } = index.annotationText;
  const from = content.indexOf(needle);
  if (from < 0 || content.indexOf(needle, from + 1) >= 0) return [];
  // Translate the matched text back to the same glyph boundaries used by
  // interactive selection. This preserves partial words and column gutters.
  function boundary(offset, end) {
    let lo = 0,
      hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid].start < offset || (!end && spans[mid].start === offset)) lo = mid + 1;
      else hi = mid;
    }
    const { t, start } = spans[lo - 1];
    if (!end && offset === start) return tokenEdge(t, false);
    if (end && offset === (spans[lo]?.start ?? content.length)) return tokenEdge(t, true);
    const stop = pdfStops(t).find(
      (x) => annotationTextKey(t.w.t.slice(0, x.offset)).length >= offset - start,
    );
    return stop ? { t, ...stop } : tokenEdge(t, end);
  }
  return pdfSelectionGeometry(index, { a: boundary(from, false), b: boundary(from + needle.length, true) })
    .pageRects;
}

function stashedAnnotationPages(ann, loadedPdf) {
  if (ann.pdfFile && ann.pdfFile !== loadedPdf) return [];
  const doc = pdfLayoutMap[loadedPdf];
  if (!ann.pdfCacheKey || ann.pdfCacheKey === doc?.cacheKey) {
    if (ann.pageRects?.length) return ann.pageRects;
    if (ann.rects?.length) return [{ page: ann.page || 1, rects: ann.rects }];
  }
  const groups = locateAnnotationPages(doc, ann.selectedText);
  if (groups.length) {
    ann.page = groups[0].page;
    ann.rects = groups[0].rects;
    ann.pageRects = groups;
    ann.pdfCacheKey = doc.cacheKey;
  }
  return groups;
}

function matchSnippetRectsFromPdfLayout(pdfFile, preferredPage, snippet) {
  const doc = pdfLayoutMap[pdfFile];
  if (!doc || !Array.isArray(doc.pages) || !snippet) return null;
  const cleanTokens = String(snippet)
    .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?/g, " ")
    .replace(/[{}~]/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.replace(/[^a-z0-9\u4e00-\u9fa5]/g, ""))
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (!cleanTokens.length) return null;

  const pagesToScan = preferredPage
    ? [
        ...doc.pages.filter((p) => p.page === preferredPage),
        ...doc.pages.filter((p) => p.page !== preferredPage),
      ]
    : doc.pages;

  for (const p of pagesToScan) {
    const words = p.words || [];
    for (let i = 0; i < words.length; i++) {
      const wNorm = String(words[i].t || "")
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
      if (!wNorm || (!wNorm.includes(cleanTokens[0]) && !cleanTokens[0].includes(wNorm))) continue;
      let matched = 1;
      for (let k = 1; k < Math.min(cleanTokens.length, 6) && i + k < words.length; k++) {
        const nk = String(words[i + k].t || "")
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5]/g, "");
        if (nk && (nk.includes(cleanTokens[k]) || cleanTokens[k].includes(nk))) matched++;
      }
      if (matched >= Math.min(2, cleanTokens.length)) {
        const spanLen = Math.min(words.length - i, Math.max(cleanTokens.length, 3));
        const rawBoxes = words.slice(i, i + spanLen).map((w) => ({
          xPct: (w.x / p.width) * 100,
          yPct: (w.y / p.height) * 100,
          wPct: (w.w / p.width) * 100,
          hPct: (w.h / p.height) * 100,
        }));
        return { page: p.page, rects: mergeWordBoxesIntoLineRects(rawBoxes) };
      }
    }
  }
  return null;
}

function paintAnnotationPages(container, groups, { id, label, title, flash = false }) {
  for (const { page, rects } of groups) {
    if (!Number.isInteger(page) || !Array.isArray(rects) || !rects.length) continue;
    const layer = container.querySelector('.pdf-annot-layer[data-page="' + page + '"]');
    if (!layer) continue;
    for (const [idx, r] of rects.entries()) {
      const el = document.createElement("div");
      el.className =
        "pdf-hl-rect " +
        (id ? "pending" : "review-item") +
        (idx === 0 ? " first-seg" : "") +
        (flash ? " flash-pulse" : "");
      if (id) el.dataset.annId = id;
      el.style.left = r.xPct + "%";
      el.style.top = r.yPct + "%";
      el.style.width = r.wPct + "%";
      el.style.height = r.hPct + "%";
      el.title = title;
      layer.appendChild(el);
    }
    const badge = document.createElement("div");
    badge.className = "pdf-hl-badge" + (id ? "" : " review-item");
    badge.style[rects.every((r) => r.xPct > 50) ? "right" : "left"] = "1.1%";
    badge.style.top = rects[0].yPct + "%";
    badge.textContent = label;
    badge.title = title;
    if (id) {
      badge.dataset.annId = id;
      badge.onclick = (ev) => {
        ev.stopPropagation();
        $("batchAnnotDrawer").classList.add("open");
        $("batchAnnotList")
          .querySelector('[data-edit-ann="' + CSS.escape(id) + '"]')
          ?.focus();
      };
    }
    layer.appendChild(badge);
  }
}

// A PDF file change starts an asynchronous layout request. Complete the jump
// only after the target page layers exist, and only in the original workspace.
let pendingAnnotationJump = null;
function renderPdfAnnotationHighlights() {
  let pageLabelsChanged = false;
  if (pendingAnnotationJump && !stagedAnnotations.includes(pendingAnnotationJump))
    pendingAnnotationJump = null;
  for (const cid of ["pdfInteractiveView", "cmpPdfInteractiveView"]) {
    const container = $(cid);
    if (!container) continue;
    const loadedPdf = container.dataset.loadedPdf;
    container.querySelectorAll(".pdf-annot-layer").forEach((layer) => layer.replaceChildren());
    if (!loadedPdf) continue;
    stagedAnnotations.forEach((ann, idx) => {
      const initialPage = ann.page;
      const initialCount = ann.pageRects?.length;
      const groups = stashedAnnotationPages(ann, loadedPdf);
      if (initialPage !== ann.page || initialCount !== ann.pageRects?.length) pageLabelsChanged = true;
      const label = "#" + (idx + 1);
      paintAnnotationPages(container, groups, {
        id: ann.id,
        label,
        title: "点击角标编辑批注 " + label + " " + (ann.authorNote || ""),
        flash: pendingAnnotationJump === ann,
      });
    });
    if (layout.showAi && fullReviewState.mode === "review") {
      const pdfStem = loadedPdf.replace(/\.pdf$/i, ".tex");
      (fullReviewState.items || []).forEach((it, idx) => {
        let groups;
        if (it.pdfSelection) {
          groups = stashedAnnotationPages(it.pdfSelection, loadedPdf);
        } else {
          if (it.targetTexFile && it.targetTexFile !== pdfStem && !it.targetTexFile.startsWith("sections/"))
            return;
          groups = locateAnnotationPages(pdfLayoutMap[loadedPdf], it.originalLatex);
          if (!groups.length) {
            const found = matchSnippetRectsFromPdfLayout(loadedPdf, 0, it.originalLatex);
            groups = found ? [found] : [];
          }
        }
        const label = "R" + (idx + 1);
        paintAnnotationPages(container, groups, {
          label,
          title: "待审阅建议 " + label + " " + (it.issue || ""),
        });
      });
    }
  }
  if (pageLabelsChanged) renderBatchAnnotationBasket();
  const jump = pendingAnnotationJump;
  const primary = $("pdfInteractiveView");
  if (!jump || !primary?.dataset.loadedPdf || primary.dataset.loadedPdf !== jump.pdfFile) return;
  pendingAnnotationJump = null;
  const targetEl = primary.querySelector('.pdf-hl-rect[data-ann-id="' + CSS.escape(jump.id) + '"]');
  if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
  else showToast("无法唯一定位这条批注，请核对当前 PDF。", "warn");
}

function scrollToPdfAnnotationHighlight(annId) {
  const ann = stagedAnnotations.find((a) => a.id === annId);
  if (!ann) return;
  if (!ann.pdfFile || !/\.pdf$/i.test(ann.pdfFile) || !state.pdfFiles.includes(ann.pdfFile)) {
    showToast("请在批注对应的原文件中查看这段文字。", "warn");
    return;
  }
  pendingAnnotationJump = ann;
  if (!layout.showPreview) {
    layout.showPreview = true;
    applyLayout();
  }
  state.rawPdfMode = false;
  if (state.activePdf !== ann.pdfFile || $("pdfInteractiveView").dataset.loadedPdf !== ann.pdfFile) {
    openPdf(ann.pdfFile, true);
    return;
  }
  setPreviewMode("pdf");
  selectPane("previewPane");
  renderPdfAnnotationHighlights();
}

function syncIllustratorPresetWithTargetJournal(j) {
  if (!j || !$("ilPresetSelect")) return;
  const id = j.id || "";
  if (id.startsWith("ieee-")) {
    $("ilPresetSelect").value = j.columns === 1 ? "ieee-single" : "ieee-double";
    if ($("ilPaletteSelect")) $("ilPaletteSelect").value = "ieee-classic";
  } else if (id.startsWith("nature-")) {
    $("ilPresetSelect").value = j.columns === 1 ? "nature-single" : "nature-double";
    if ($("ilPaletteSelect")) $("ilPaletteSelect").value = "nature-slate";
  } else if (id === "cvpr" || id === "neurips" || id === "icml" || id === "iclr") {
    $("ilPresetSelect").value = "cvpr-double";
  }
}

// --- Subbar Academic Suite Badges & 1-Click Revision Color Highlight Toggle ---
function updateTopBarConfigAndHighlightBadges() {
  const j = cfgState.targetJournal;
  const jBtn = $("openJournalQuickBtn");
  if (jBtn) {
    jBtn.textContent = j ? "目标期刊 · " + j.shortName : "目标期刊 · 未设定";
    jBtn.classList.toggle("active-pill", Boolean(j));
  }
  syncIllustratorPresetWithTargetJournal(j);
  renderReviewJournal();

  const corpCnt = cfgState.corpusNotice
    ? 0
    : (cfgState.corpusTotalCount ?? cfgState.corpusItems?.length ?? 0);
  if ($("openCorpusBtn")) {
    $("openCorpusBtn").textContent =
      "学术参考库" + (cfgState.corpusNotice ? " · 需检查" : corpCnt > 0 ? " · " + corpCnt + "篇" : "");
    $("openCorpusBtn").classList.toggle("active-pill", corpCnt > 0);
  }

  const pCfg = cfgState.paperConfig;
  const hlOn = pCfg && pCfg.revisionHighlight ? pCfg.revisionHighlight.enabledInPdf : true;
  const markNew = pCfg && pCfg.revisionHighlight ? pCfg.revisionHighlight.markNewEdits : false;
  const cnt = cfgState.highlightSpanCount || 0;

  if ($("frHighlightCheck")) $("frHighlightCheck").checked = Boolean(markNew);

  const hlBtn = $("revHighlightToggleBtn");
  if (hlBtn) {
    hlBtn.classList.toggle("active-pill", Boolean((hlOn && cnt > 0) || markNew));
    hlBtn.textContent =
      "修订高亮" +
      (cnt > 0 ? " · " + (hlOn ? "显示(" + cnt + ")" : "已隐藏(" + cnt + ")") : markNew ? " · 自动标色" : "");
  }
}

if ($("openJournalQuickBtn")) {
  $("openJournalQuickBtn").onclick = () => openConfigCenterModal("journal");
}
$("openConfigBtn").onclick = () => openConfigCenterModal("models");

$("frHighlightCheck").addEventListener("change", async () => {
  const checked = $("frHighlightCheck").checked;
  const curHl = (cfgState.paperConfig && cfgState.paperConfig.revisionHighlight) || {
    enabledInPdf: true,
    color: "RoyalBlue",
  };
  const res = await fetch("/api/config/paper", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      revisionHighlight: {
        ...curHl,
        markNewEdits: checked,
        enabledInPdf: checked ? true : curHl.enabledInPdf,
      },
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.paperConfig) {
    $("frHighlightCheck").checked = Boolean(curHl.markNewEdits);
    return showToast(data.error || "无法更新修订设置", "err");
  }
  if (res.ok && data.paperConfig) {
    cfgState.paperConfig = data.paperConfig;
    updateTopBarConfigAndHighlightBadges();
    showToast(
      checked ? "已开启：后续写入的修改将自动包裹颜色高亮标注" : "已关闭：后续写入的修改不额外包裹高亮色",
      "ok",
      2200,
    );
  }
});

$("revHighlightToggleBtn").onclick = async () => {
  const curHl = (cfgState.paperConfig && cfgState.paperConfig.revisionHighlight) || {
    enabledInPdf: true,
    markNewEdits: false,
    color: "RoyalBlue",
  };
  if ((cfgState.highlightSpanCount || 0) === 0) {
    const nextMark = !curHl.markNewEdits;
    const res = await fetch("/api/config/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revisionHighlight: { ...curHl, markNewEdits: nextMark, enabledInPdf: true } }),
    });
    const data = await res.json();
    if (!res.ok || !data.paperConfig) return showToast(data.error || "无法更新修订设置", "err");
    if (res.ok && data.paperConfig) {
      cfgState.paperConfig = data.paperConfig;
      updateTopBarConfigAndHighlightBadges();
      showToast(
        nextMark ? "已开启修改处颜色高亮标注（下次写入修改将在 PDF 中标色回溯）" : "已关闭修改处颜色高亮标注",
        "ok",
        2600,
      );
    }
    return;
  }

  if (!(await guardDraft())) return;
  const nextShow = !curHl.enabledInPdf;
  const entryTex = pickDefaultEntryTex();
  $("revHighlightToggleBtn").disabled = true;
  setStatus(nextShow ? "正在开启 PDF 修订颜色高亮并重编..." : "正在隐藏修订高亮生成纯黑终稿 PDF...");
  try {
    const res = await fetch("/api/revision-highlight/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabledInPdf: nextShow,
        color: curHl.color,
        autoCompile: true,
        entryTex,
        engine: $("engineSelect").value,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "切换高亮失败");
    cfgState.paperConfig = data.paperConfig;
    cfgState.highlightSpanCount = data.highlightSpanCount || 0;
    updateTopBarConfigAndHighlightBadges();
    await loadInfo(false);
    if (state.activeFile && (data.touchedFiles || []).includes(state.activeFile) && !state.isDirty) {
      await openFile(state.activeFile, "paper");
    }
    if (data.compiledPdf && state.pdfFiles.includes(data.compiledPdf)) {
      openPdf(data.compiledPdf, true);
    }
    showToast(
      nextShow ? "已在 PDF 中恢复显示所有修订颜色高亮" : "已隐藏修订颜色，源码仍保留修订标记。",
      "ok",
      3000,
    );
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    $("revHighlightToggleBtn").disabled = false;
    setStatus("就绪");
  }
};
