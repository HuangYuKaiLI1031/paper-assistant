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
  showToast(
    previous ? "已更新这条黄标修改意见" : "已添加黄色高亮修改意见（共 " + stagedAnnotations.length + " 处）",
    "ok",
    1500,
  );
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

function buildPdfWordSearchIndex(index) {
  if (index.wordSearch) return index.wordSearch;
  const words = [];
  const postings = new Map();
  const pushExtracted = (rawStr, firstTok, lastTok) => {
    const norm = String(rawStr || "")
      .normalize("NFKC")
      .toLowerCase();
    const matches = norm.match(/[a-z0-9]+|[\u4e00-\u9fff]/g);
    if (!matches) return;
    for (const m of matches) {
      const idx = words.length;
      words.push({ w: m, firstTok, lastTok });
      let list = postings.get(m);
      if (!list) {
        list = [];
        postings.set(m, list);
      }
      list.push(idx);
    }
  };
  let i = 0;
  const toks = index.tokens || [];
  while (i < toks.length) {
    const t = toks[i];
    if (t.w.marginal) {
      i++;
      continue;
    }
    let combined = String(t.w.t || "");
    const firstTok = t;
    let lastTok = t;
    while (lastTok.w.join === "dehyphenate" && i + 1 < toks.length) {
      combined = combined.replace(/[-‐‑\u00ad]$/u, "");
      i++;
      if (toks[i].w.marginal) continue;
      lastTok = toks[i];
      combined += String(lastTok.w.t || "");
    }
    pushExtracted(combined, firstTok, lastTok);
    i++;
  }
  index.wordSearch = { words, postings };
  return index.wordSearch;
}

function latexToPdfQueryTokens(latex) {
  let s = String(latex || "").replace(/(?<!\\)%[^\r\n]*/g, " ");
  s = s.replace(/\\label\s*\{[^{}]*\}/g, " ");
  s = s.replace(
    /\\(?:[a-zA-Z]*cite\w*|ref|cref|Cref|eqref|autoref|subref|pageref)\*?(?:\[[^\]]*\])*\s*\{[^{}]*\}/g,
    " xxgapxx ",
  );
  s = s.replace(
    /\\(?:includegraphics|bibliographystyle|bibliography|url)\*?(?:\[[^\]]*\])*\s*\{[^{}]*\}/g,
    " ",
  );
  s = s.replace(/\\(?:begin|end)\s*\{[^{}]*\}(?:\[[^\]]*\])?/g, " ");
  s = s.replace(/\$\$?([^$]+)\$\$?|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g, (_m, g1, g2, g3) => {
    const inner = String(g1 ?? g2 ?? g3 ?? "").replace(/\\[a-zA-Z]+/g, " ");
    return " " + inner + " ";
  });
  for (let pass = 0; pass < 5; pass++) {
    const next = s.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*\s*\{([^{}]*)\}/g, " $1 ");
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\\[a-zA-Z@]+\*?/g, " ");
  const norm = s.normalize("NFKC").toLowerCase();
  const raw = norm.match(/xxgapxx|[a-z0-9]+|[\u4e00-\u9fff]/g) || [];
  const qWords = [];
  let gaps = 0;
  for (const tok of raw) {
    if (tok === "xxgapxx") {
      gaps++;
    } else {
      qWords.push({ w: tok, gapBefore: gaps > 0 });
      gaps = 0;
    }
  }
  return qWords;
}

function locateLatexPassageInPdf(doc, originalLatex, hint = null) {
  const index = pdfIndexes.get(doc);
  if (!index || !originalLatex) return { groups: [], endWordPos: -1 };
  const ws = buildPdfWordSearchIndex(index);
  const N = ws.words.length;
  const qWords = latexToPdfQueryTokens(originalLatex);
  const M = qWords.length;
  if (!M || !N) return { groups: [], endWordPos: -1 };

  if (M === 1) {
    const only = qWords[0].w;
    const hits = ws.postings.get(only);
    if (only.length >= 4 && hits && hits.length === 1) {
      const entry = ws.words[hits[0]];
      const pageRects = pdfSelectionGeometry(index, {
        a: tokenEdge(entry.firstTok, false),
        b: tokenEdge(entry.lastTok, true),
      }).pageRects;
      return { groups: pageRects, endWordPos: hits[0] };
    }
    return { groups: [], endWordPos: -1 };
  }

  const qWeights = qWords.map((q) => {
    const df = ws.postings.get(q.w)?.length || N + 1;
    const lenBonus = /^\d+$/.test(q.w) ? 1.45 : q.w.length >= 5 ? 1.3 : q.w.length <= 2 ? 0.65 : 1.0;
    return (1 / Math.log2(2 + df)) * lenBonus;
  });
  const totalWeight = qWeights.reduce((a, b) => a + b, 0) || 1;
  const totalGaps = qWords.filter((q) => q.gapBefore).length;

  const presentIndices = [];
  for (let k = 0; k < M; k++) {
    const list = ws.postings.get(qWords[k].w);
    if (list && list.length > 0) presentIndices.push({ k, df: list.length });
  }
  if (!presentIndices.length) return { groups: [], endWordPos: -1 };

  presentIndices.sort((a, b) => a.df - b.df);
  const anchorSet = new Set(presentIndices.slice(0, 6).map((x) => x.k));
  const midCand = presentIndices.find((x) => x.k >= Math.floor(M * 0.35) && x.k <= Math.ceil(M * 0.7));
  if (midCand) anchorSet.add(midCand.k);

  let best = null;
  const visitedSeeds = new Set();

  for (const ak of anchorSet) {
    const occs = ws.postings.get(qWords[ak].w) || [];
    const stepStride = occs.length > 260 ? Math.ceil(occs.length / 260) : 1;
    for (let oi = 0; oi < occs.length; oi += stepStride) {
      const pIdx = occs[oi];
      const seedKey = ak + ":" + pIdx;
      if (visitedSeeds.has(seedKey)) continue;
      visitedSeeds.add(seedKey);

      let firstPos = pIdx;
      let lastPos = pIdx;
      let matchedCount = 1;
      let matchedWeight = qWeights[ak];

      // Tight backward walk from anchor (snaps to nearest preceding words in the same sentence)
      let curBack = pIdx;
      let missedBack = 0;
      for (let k = ak - 1; k >= 0; k--) {
        const maxLook = (qWords[k + 1].gapBefore ? 12 : 4) + missedBack * 2;
        const floor = Math.max(0, curBack - maxLook);
        let hitPos = -1;
        for (let pos = curBack - 1; pos >= floor; pos--) {
          if (ws.words[pos].w === qWords[k].w) {
            hitPos = pos;
            break;
          }
        }
        if (hitPos >= 0) {
          curBack = hitPos;
          firstPos = hitPos;
          matchedCount++;
          matchedWeight += qWeights[k];
          missedBack = 0;
        } else {
          missedBack++;
          if (missedBack > 3) break;
        }
      }

      // Tight forward walk from anchor (snaps to nearest following words in the same sentence)
      let curFwd = pIdx;
      let missedFwd = 0;
      for (let k = ak + 1; k < M; k++) {
        const maxLook = (qWords[k].gapBefore ? 12 : 4) + missedFwd * 2;
        const ceil = Math.min(N - 1, curFwd + maxLook);
        let hitPos = -1;
        for (let pos = curFwd + 1; pos <= ceil; pos++) {
          if (ws.words[pos].w === qWords[k].w) {
            hitPos = pos;
            break;
          }
        }
        if (hitPos >= 0) {
          curFwd = hitPos;
          lastPos = hitPos;
          matchedCount++;
          matchedWeight += qWeights[k];
          missedFwd = 0;
        } else {
          missedFwd++;
          if (missedFwd > 3) break;
        }
      }

      const countRatio = matchedCount / M;
      const coverage = matchedWeight / totalWeight;
      if (M <= 3) {
        if (matchedCount < M || lastPos - firstPos > M + 4 + totalGaps * 8) continue;
      } else {
        if (matchedCount < Math.max(3, Math.ceil(M * 0.65)) || coverage < 0.64) continue;
      }

      const spanWords = lastPos - firstPos + 1;
      const extraWords = Math.max(0, spanWords - matchedCount - totalGaps * 7);
      const bloatPenalty = Math.min(0.28, extraWords * 0.025);
      const firstTok = ws.words[firstPos].firstTok;
      const lastTok = ws.words[lastPos].lastTok;
      const samePageBonus = firstTok.p.page === lastTok.p.page ? 0.02 : 0;
      const sameParaBonus = firstTok.w.paragraph && firstTok.w.paragraph === lastTok.w.paragraph ? 0.03 : 0;

      let orderBonus = 0;
      if (hint && N > 0) {
        if (hint.afterPos >= 0 && firstPos >= hint.afterPos) {
          const dist = (firstPos - hint.afterPos) / N;
          orderBonus += Math.max(0, 0.035 - dist * 0.04);
        }
        if (Number.isFinite(hint.expectedRatio)) {
          const actualRatio = firstPos / N;
          orderBonus += Math.max(0, 0.02 - Math.abs(actualRatio - hint.expectedRatio) * 0.03);
        }
      }

      const score =
        coverage * 0.65 + countRatio * 0.35 + samePageBonus + sameParaBonus + orderBonus - bloatPenalty;
      if (!best || score > best.score) {
        best = { score, firstPos, lastPos, firstTok, lastTok };
      }
    }
  }

  if (!best) return { groups: [], endWordPos: -1 };
  const pageRects = pdfSelectionGeometry(index, {
    a: tokenEdge(best.firstTok, false),
    b: tokenEdge(best.lastTok, true),
  }).pageRects;
  return { groups: pageRects, endWordPos: best.lastPos };
}

function syncPdfReviewMarksButtons() {
  const show = layout.showPdfReviewMarks !== false;
  const cnt = (fullReviewState.items || []).length;
  const topBtn = $("togglePdfReviewMarksBtn");
  if (topBtn) {
    topBtn.classList.toggle("toggle-on", show);
    topBtn.setAttribute("aria-pressed", String(show));
    topBtn.textContent =
      cnt > 0
        ? show
          ? "Agent建议 (" + cnt + ")"
          : "Agent建议 · 隐藏 (" + cnt + ")"
        : show
          ? "Agent建议"
          : "Agent建议 · 关";
  }
  const frBtn = $("frTogglePdfMarksBtn");
  if (frBtn) {
    frBtn.classList.toggle("toggle-on", show);
    frBtn.setAttribute("aria-pressed", String(show));
    frBtn.textContent = show
      ? "PDF标记: 开" + (cnt > 0 ? " (" + cnt + ")" : "")
      : "PDF标记: 关" + (cnt > 0 ? " (" + cnt + ")" : "");
  }
}

function togglePdfReviewMarks(forceVal) {
  layout.showPdfReviewMarks = typeof forceVal === "boolean" ? forceVal : layout.showPdfReviewMarks === false;
  saveLayout();
  syncPdfReviewMarksButtons();
  renderPdfAnnotationHighlights();
  showToast(
    layout.showPdfReviewMarks
      ? "已在 PDF 开启全文审阅 Agent 建议标记（点击 R1、R2 等序号可直接弹出修改建议）"
      : "已在 PDF 隐藏全文审阅 Agent 建议标记（真人黄色高亮修改意见仍保留显示）",
    "ok",
    2300,
  );
}

if ($("togglePdfReviewMarksBtn")) {
  $("togglePdfReviewMarksBtn").onclick = () => togglePdfReviewMarks();
}
if ($("frTogglePdfMarksBtn")) {
  $("frTogglePdfMarksBtn").onclick = () => togglePdfReviewMarks();
}

function paintAnnotationPages(
  container,
  groups,
  { id, reviewIdx = -1, styleKind = "human-note", label, title, flash = false },
) {
  for (const { page, rects } of groups) {
    if (!Number.isInteger(page) || !Array.isArray(rects) || !rects.length) continue;
    const layer = container.querySelector('.pdf-annot-layer[data-page="' + page + '"]');
    if (!layer) continue;
    for (const [idx, r] of rects.entries()) {
      const el = document.createElement("div");
      el.className =
        "pdf-hl-rect " + styleKind + (idx === 0 ? " first-seg" : "") + (flash ? " flash-pulse" : "");
      if (id) el.dataset.annId = id;
      if (reviewIdx >= 0) el.dataset.reviewIdx = String(reviewIdx);
      el.style.left = r.xPct + "%";
      el.style.top = r.yPct + "%";
      el.style.width = r.wPct + "%";
      el.style.height = r.hPct + "%";
      el.title = title;
      layer.appendChild(el);
    }
    const badge = document.createElement("button");
    badge.type = "button";
    badge.className = "pdf-hl-badge " + styleKind;
    const side = rects.every((r) => r.xPct > 50) ? "right" : "left";
    let yPct = Number(rects[0].yPct) || 0;
    let colSlot = 0;
    const existingBadges = [...layer.querySelectorAll('.pdf-hl-badge[data-side="' + side + '"]')];
    while (
      existingBadges.some(
        (eb) =>
          Number(eb.dataset.colSlot || 0) === colSlot &&
          Math.abs((Number(eb.dataset.yPct) || 0) - yPct) < 2.3,
      )
    ) {
      if (colSlot < 2) {
        colSlot++;
      } else {
        colSlot = 0;
        yPct = Math.min(96, yPct + 2.5);
      }
    }
    badge.dataset.side = side;
    badge.dataset.yPct = String(yPct);
    badge.dataset.colSlot = String(colSlot);
    badge.style[side] = colSlot > 0 ? "calc(1.1% + " + colSlot * 40 + "px)" : "1.1%";
    badge.style.top = yPct + "%";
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
    } else if (reviewIdx >= 0) {
      badge.dataset.reviewIdx = String(reviewIdx);
      badge.onclick = (ev) => {
        ev.stopPropagation();
        openReviewItemPopover(reviewIdx, badge.getBoundingClientRect());
      };
    }
    layer.appendChild(badge);
  }
}

// A PDF file change starts an asynchronous layout request. Complete the jump
// only after the target page layers exist, and only in the original workspace.
let pendingAnnotationJump = null;
let pendingReviewItemJumpIdx = -1;

function locateReviewItemGroupsInPdf(it, loadedPdf, hint = null) {
  if (!it || !loadedPdf) return { groups: [], endWordPos: -1 };
  if (it.pdfSelection) {
    return { groups: stashedAnnotationPages(it.pdfSelection, loadedPdf), endWordPos: -1 };
  }
  const doc = pdfLayoutMap[loadedPdf];
  if (!doc) return { groups: [], endWordPos: -1 };
  const cached = it._cachedPdfLoc;
  if (
    cached &&
    cached.cacheKey === doc.cacheKey &&
    cached.pdfFile === loadedPdf &&
    cached.orig === it.originalLatex
  ) {
    return { groups: cached.groups, endWordPos: cached.endWordPos };
  }
  const aligned = locateLatexPassageInPdf(doc, it.originalLatex, hint);
  it._cachedPdfLoc = {
    cacheKey: doc.cacheKey,
    pdfFile: loadedPdf,
    orig: it.originalLatex,
    groups: aligned.groups,
    endWordPos: aligned.endWordPos,
  };
  return aligned;
}

function renderPdfAnnotationHighlights() {
  syncPdfReviewMarksButtons();
  let pageLabelsChanged = false;
  if (pendingAnnotationJump && !stagedAnnotations.includes(pendingAnnotationJump))
    pendingAnnotationJump = null;
  if (pendingReviewItemJumpIdx >= 0 && pendingReviewItemJumpIdx >= (fullReviewState.items || []).length)
    pendingReviewItemJumpIdx = -1;

  for (const cid of ["pdfInteractiveView", "cmpPdfInteractiveView"]) {
    const container = $(cid);
    if (!container) continue;
    const loadedPdf = container.dataset.loadedPdf;
    container.querySelectorAll(".pdf-annot-layer").forEach((layer) => layer.replaceChildren());
    if (!loadedPdf) continue;

    // 1. Human Modification Notes — ALWAYS rendered with vivid yellow fluorescent highlight
    stagedAnnotations.forEach((ann, idx) => {
      const initialPage = ann.page;
      const initialCount = ann.pageRects?.length;
      const groups = stashedAnnotationPages(ann, loadedPdf);
      if (initialPage !== ann.page || initialCount !== ann.pageRects?.length) pageLabelsChanged = true;
      const label = "改" + (idx + 1);
      paintAnnotationPages(container, groups, {
        id: ann.id,
        styleKind: "human-note",
        label,
        title: "真人修改意见 " + label + "（点击编辑）：" + (ann.authorNote || ""),
        flash: pendingAnnotationJump === ann,
      });
    });

    // 2. Full-Review Agent Suggestions (R1, R2...) — controllable via layout.showPdfReviewMarks toggle!
    // Items with human modification feedback use yellow highlight ("human-note") to visually stand out from pure Agent suggestions ("agent-suggest").
    const reviewItems = fullReviewState.items || [];
    if (layout.showPdfReviewMarks !== false && reviewItems.length > 0) {
      const lastPosByTex = new Map();
      reviewItems.forEach((it, idx) => {
        const texKey = it.targetTexFile || "";
        const hint = {
          afterPos: lastPosByTex.has(texKey) ? lastPosByTex.get(texKey) : -1,
          expectedRatio: idx / Math.max(1, reviewItems.length),
        };
        const { groups, endWordPos } = locateReviewItemGroupsInPdf(it, loadedPdf, hint);
        if (!groups.length) return;
        if (endWordPos >= 0) lastPosByTex.set(texKey, endWordPos);
        const hasHumanMod = Boolean(
          it.decision === "note" || (it.pendingFeedback || "").trim() || (it.lastAuthorNote || "").trim(),
        );
        const isAgreed = it.decision === "agree";
        const styleKind = hasHumanMod ? "human-note" : isAgreed ? "applied" : "agent-suggest";
        const label = "R" + (idx + 1) + (hasHumanMod ? "·改" : isAgreed ? "✓" : "");
        const titlePrefix = hasHumanMod
          ? "含真人修改意见 " + label + "（点击弹出修改建议）"
          : "Agent 审阅建议 " + label + "（点击弹出修改建议）";
        paintAnnotationPages(container, groups, {
          reviewIdx: idx,
          styleKind,
          label,
          title: titlePrefix + "：" + (it.pendingFeedback || it.lastAuthorNote || it.issue || ""),
          flash: pendingReviewItemJumpIdx === idx,
        });
      });
    }
  }
  if (pageLabelsChanged) renderBatchAnnotationBasket();
  const primary = $("pdfInteractiveView");
  if (pendingAnnotationJump && primary?.dataset.loadedPdf === pendingAnnotationJump.pdfFile) {
    const jump = pendingAnnotationJump;
    pendingAnnotationJump = null;
    const targetEl = primary.querySelector('.pdf-hl-rect[data-ann-id="' + CSS.escape(jump.id) + '"]');
    if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    else showToast("无法唯一定位这条修改意见，请核对当前 PDF。", "warn");
  }
  if (pendingReviewItemJumpIdx >= 0 && primary?.dataset.loadedPdf) {
    const rIdx = pendingReviewItemJumpIdx;
    pendingReviewItemJumpIdx = -1;
    const targetEl = primary.querySelector('.pdf-hl-rect[data-review-idx="' + rIdx + '"]');
    if (targetEl) targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
    else showToast("当前 PDF 中暂未定位到 R" + (rIdx + 1) + " 对应文本（可能位于其他文件或已更改）", "warn");
  }
}

function scrollToPdfReviewItem(idx) {
  if (idx < 0 || idx >= (fullReviewState.items || []).length) return;
  if (layout.showPdfReviewMarks === false) {
    layout.showPdfReviewMarks = true;
    saveLayout();
  }
  if (!layout.showPreview) {
    layout.showPreview = true;
    applyLayout();
  }
  state.rawPdfMode = false;
  setPreviewMode("pdf");
  selectPane("previewPane");
  pendingReviewItemJumpIdx = idx;
  if (!state.activePdf && state.pdfFiles.length) {
    openPdf(state.pdfFiles[0], true);
    return;
  }
  renderPdfAnnotationHighlights();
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
  } else if (id.startsWith("nature-")) {
    $("ilPresetSelect").value = j.columns === 1 ? "nature-single" : "nature-double";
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
