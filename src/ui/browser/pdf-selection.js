// Text stays in PDF reading order. Use actual word geometry for hit testing
// and painting; the browser's substitute font only affects native fallback.
const pdfIndexes = new WeakMap();
const viewerIndexes = new WeakMap();
const pdfViewers = [$("pdfInteractiveView"), $("cmpPdfInteractiveView")];
let pdfMode = "sentence";
try {
  if (localStorage.getItem("pa_pdf_pick_mode") === "free") pdfMode = "free";
} catch {}
let pdfPick = null;
let pdfGesture = null;
let pdfHover = null;
let pdfClick = null;
let pdfFloatFrame = 0;
let pdfPanFrame = 0;

function attachPdfIndex(box, doc) {
  let index = pdfIndexes.get(doc);
  if (!index) {
    const pages = new Map(),
      sentences = new Map(),
      paragraphs = new Map(),
      tokens = [];
    function include(groups, id, t) {
      if (!id) return;
      const span = groups.get(id);
      if (span) span.last = t;
      else groups.set(id, { first: t, last: t });
    }
    for (const p of doc.pages) {
      const bins = new Map();
      pages.set(p.page, { p, bins });
      for (const w of p.words) {
        if (!w.t || w.w <= 0 || w.h <= 0) continue;
        const t = { w, p, i: tokens.length };
        tokens.push(t);
        // A small vertical index avoids DOM measurements for every word.
        const y0 = Math.max(0, Math.floor(w.y / 16));
        const y1 = Math.min(y0 + 64, Math.floor(Math.min(p.height, w.y + w.h) / 16));
        for (let y = y0; y <= y1; y++) {
          if (!bins.has(y)) bins.set(y, []);
          bins.get(y).push(t);
        }
        if (!w.marginal) {
          include(sentences, w.sentence, t);
          include(paragraphs, w.paragraph, t);
        }
      }
    }
    const ordered = [...sentences.values()];
    ordered.forEach((s, i) => (s.rank = i));
    index = { pages, sentences, paragraphs, tokens, ordered };
    pdfIndexes.set(doc, index);
  }
  viewerIndexes.set(box, index);
  box.classList.toggle("pdf-pick-ready", index.sentences.size > 0);
}

function textForPdfTokens(tokens, from, to) {
  const chunks = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i],
      last = i === tokens.length - 1;
    let text = t.w.t.slice(i ? 0 : from, last ? to : undefined);
    if (!last && t.w.join === "dehyphenate") text = text.replace(/[-‐\u00ad]$/u, "");
    if (i && !tokens[i - 1].w.join) chunks.push(" ");
    chunks.push(text);
  }
  return chunks.join("").trim();
}

function pdfWordAt(box, x, y, dragging = false) {
  const index = viewerIndexes.get(box);
  if (!index) return;
  const card = document.elementFromPoint(x, y)?.closest(".pdf-page-card");
  if (!card || !box.contains(card)) return;
  const page = index.pages.get(Number(card.dataset.page));
  if (!page) return;
  const r = card.getBoundingClientRect();
  const px = ((x - r.left) * page.p.width) / r.width,
    py = ((y - r.top) * page.p.height) / r.height;
  const row = Math.floor(py / 16);
  let best,
    dist = Infinity;
  for (let k = row - 1; k <= row + 1; k++) {
    for (const t of page.bins.get(k) ?? []) {
      const w = t.w;
      if (pdfMode === "sentence" && w.marginal) continue;
      const dx = Math.max(0, w.x - px, px - w.x - w.w),
        dy = Math.max(0, w.y - py, py - w.y - w.h);
      if (!dragging && (dx > Math.max(2, w.h * 0.48) || dy > w.h * 0.28)) continue;
      const score = dx + dy * (dragging ? 6 : 2) + Math.abs(py - w.y - w.h / 2) * 0.08;
      if (score < dist) {
        best = { t, ratio: Math.min(1, Math.max(0, (px - w.x) / w.w)) };
        dist = score;
      }
    }
  }
  return best;
}

// Interpolate inside a word only when refining a free-text selection.
// Offsets use complete code points and measured advances, scaled to the PDF box.
const pdfMeasure = document.createElement("canvas").getContext("2d");
function pdfStops(t) {
  if (t.stops) return t.stops;
  const w = t.w.t;
  pdfMeasure.font = "16px Georgia, serif";
  const units = Array.from(w);
  const positions = [{ offset: 0, ratio: 0 }];
  let offset = 0,
    total = 0;
  for (const c of units) {
    offset += c.length;
    total += pdfMeasure.measureText(c).width;
    positions.push({ offset, ratio: total });
  }
  for (const p of positions) p.ratio /= total || 1;
  return (t.stops = positions);
}
function pdfCursor(hit) {
  const { t, ratio } = hit;
  const near = pdfStops(t).reduce((a, b) => (Math.abs(b.ratio - ratio) < Math.abs(a.ratio - ratio) ? b : a));
  return { t, ...near };
}
function tokenEdge(t, end) {
  return { t, offset: end ? t.w.t.length : 0, ratio: end ? 1 : 0 };
}
function pdfSpan(span) {
  return { a: tokenEdge(span.first, false), b: tokenEdge(span.last, true) };
}
function pdfCompare(a, b) {
  return a.t.i - b.t.i || a.offset - b.offset;
}
function pdfOrdered(a, b) {
  return pdfCompare(a, b) < 0 ? { a, b } : { a: b, b: a };
}
function pdfGroup(index, t, type = "sentence") {
  return (
    (type === "paragraph" ? index.paragraphs.get(t.w.paragraph) : index.sentences.get(t.w.sentence)) ?? {
      first: t,
      last: t,
    }
  );
}
function pdfSingleWordPart(t) {
  const chars = pdfStops(t);
  const match = t.w.t.match(/[\p{L}\p{N}\p{M}]+(?:['’‐-][\p{L}\p{N}\p{M}]+)*/u);
  if (!match) return pdfSpan({ first: t, last: t });
  const a = chars.find((p) => p.offset === match.index);
  const b = chars.find((p) => p.offset === match.index + match[0].length);
  return { a: { t, ...a }, b: { t, ...b } };
}

function pdfSingleWord(index, t) {
  let first = t,
    last = t;
  for (let i = t.i - 1; i >= 0; i--) {
    const prev = index.tokens[i];
    if (prev.w.marginal) continue;
    if (prev.w.join !== "dehyphenate") break;
    first = prev;
  }
  for (let i = t.i + 1; i < index.tokens.length && last.w.join === "dehyphenate"; i++) {
    const next = index.tokens[i];
    if (!next.w.marginal) last = next;
  }
  return { a: pdfSingleWordPart(first).a, b: pdfSingleWordPart(last).b };
}
function pdfSelectionGeometry(index, range) {
  const { a, b } = range;
  const tokens = index.tokens.slice(a.t.i, b.t.i + 1).filter((t) => range.free || !t.w.marginal);
  const pageRects = [];
  let prev, group;
  for (const t of tokens) {
    const { w, p } = t;
    const left = w.x + w.w * (t === a.t ? a.ratio : 0);
    const right = w.x + w.w * (t === b.t ? b.ratio : 1);
    if (right <= left) continue;
    if (group?.page !== p.page) {
      group = { page: p.page, rects: [] };
      pageRects.push(group);
      prev = null;
    }
    const rect = group.rects.at(-1);
    const xPct = (100 * left) / p.width,
      yPct = (100 * w.y) / p.height,
      wPct = (100 * (right - left)) / p.width,
      hPct = (100 * w.h) / p.height;
    if (prev && prev.line === w.line && xPct >= rect.xPct - 0.12 && xPct - rect.xPct - rect.wPct < 1.8) {
      rect.wPct = Math.max(rect.wPct, xPct + wPct - rect.xPct);
      const bottom = Math.max(rect.yPct + rect.hPct, yPct + hPct);
      rect.yPct = Math.min(rect.yPct, yPct);
      rect.hPct = bottom - rect.yPct;
    } else group.rects.push({ xPct, yPct, wPct, hPct });
    prev = w;
  }
  return { tokens, pageRects };
}
function pdfSnapshot(file, index, range) {
  const { tokens, pageRects } = pdfSelectionGeometry(index, range);
  const text = textForPdfTokens(tokens, range.a.offset, range.b.offset);
  const before = index.tokens.slice(Math.max(0, range.a.t.i - 42), range.a.t.i);
  const after = index.tokens.slice(range.b.t.i + 1, range.b.t.i + 43);
  return {
    text,
    context: [textForPdfTokens(before, 0).slice(-240), text, textForPdfTokens(after, 0).slice(0, 240)]
      .filter(Boolean)
      .join(" "),
    pdfFile: file,
    page: pageRects[0]?.page || range.a.t.p.page,
    rects: pageRects[0]?.rects ?? [],
    pageRects,
    anchorX: 0,
    anchorY: 0,
  };
}
function pdfSentenceSnapshot(pdfFile, sentenceNumber) {
  const index = pdfIndexes.get(pdfLayoutMap[pdfFile]);
  const span = index?.sentences.get(sentenceNumber);
  return span ? pdfSnapshot(pdfFile, index, pdfSpan(span)) : null;
}

function drawPdfPick(box, pages, kind, handles = false) {
  const layers = [];
  for (const { page, rects } of pages) {
    const card = box.querySelector('.pdf-page-card[data-page="' + page + '"]');
    if (!card) continue;
    const layer = document.createElement("div");
    layer.className = "pdf-pick-layer " + kind;
    layer.setAttribute("aria-hidden", "true");
    for (const r of rects) {
      const mark = document.createElement("div");
      mark.className = "pdf-pick-line";
      Object.assign(mark.style, {
        left: r.xPct + "%",
        top: r.yPct + "%",
        width: r.wPct + "%",
        height: r.hPct + "%",
      });
      layer.append(mark);
    }
    card.append(layer);
    layers.push(layer);
  }
  if (handles && layers.length) {
    for (const end of ["start", "end"]) {
      const parent = end === "start" ? layers[0].firstElementChild : layers.at(-1).lastElementChild;
      const grip = document.createElement("span");
      grip.className = "pdf-pick-grip";
      grip.dataset.end = end;
      parent.append(grip);
    }
  }
  return layers;
}
function removePdfPaint(pick) {
  pick?.layers.forEach((layer) => layer.remove());
}
function clearPdfHover() {
  removePdfPaint(pdfHover);
  pdfHover = null;
}
function dismissPdfMenu() {
  if (pdfPick) pdfPick.menu = false;
}
function resetPdfSelection(box) {
  if (!box || box === pdfClick?.box) pdfClick = null;
  if (!box || box === pdfHover?.box) clearPdfHover();
  if (!box || box === pdfGesture?.box) endPdfGesture();
  if (!box || box === pdfPick?.box) {
    removePdfPaint(pdfPick);
    pdfPick = null;
    if ($("selActionMenu").classList.contains("pdf-range-active")) {
      $("selActionMenu").style.display = "none";
      $("selActionMenu").classList.remove("pdf-range-active");
    }
  }
}
function isPointerPdfSelection(box) {
  return box.classList.contains("pdf-pick-ready") && !window.getSelection()?.toString().trim();
}

function selectedPdfGroups(pick) {
  const { index, range } = pick;
  return [index.sentences.get(range.a.t.w.sentence), index.sentences.get(range.b.t.w.sentence)];
}
function pdfPageBounds(pick) {
  const view = pick.box.getBoundingClientRect();
  let top = Infinity,
    bottom = -Infinity,
    left = Infinity,
    right = -Infinity;
  for (const layer of pick.layers) {
    const r = layer.getBoundingClientRect();
    if (r.bottom < view.top || r.top > view.bottom) continue;
    for (const line of layer.children) {
      const area = line.getBoundingClientRect();
      if (
        area.bottom < view.top ||
        area.top > view.bottom ||
        area.left > view.right ||
        area.right < view.left
      )
        continue;
      top = Math.min(top, area.top);
      bottom = Math.max(bottom, area.bottom);
      left = Math.min(left, Math.max(view.left, area.left));
      right = Math.max(right, Math.min(view.right, area.right));
    }
  }
  return top === Infinity ? null : { left, right, top, bottom, view };
}
function placePdfMenu() {
  const pick = pdfPick;
  if (!pick?.menu || pdfGesture) return;
  const bounds = pdfPageBounds(pick),
    menu = $("selActionMenu");
  if (!bounds) {
    menu.style.display = "none";
    return;
  }
  const { top, bottom, left, right, view } = bounds;
  menu.classList.toggle("pdf-compact", view.width < 350);
  menu.style.display = "flex";
  const width = menu.offsetWidth,
    height = menu.offsetHeight;
  const above = top - height - 13,
    below = bottom + 13;
  const x0 = Math.max(6, view.left + 5),
    x1 = Math.min(window.innerWidth - 6, view.right - 5) - width;
  let y = above;
  if (above < Math.max(6, view.top)) {
    if (below + height < Math.min(window.innerHeight, view.bottom)) y = below;
    else if (above < 6) y = below + height < window.innerHeight - 6 ? below : view.top + 5;
  }
  const x = x1 >= x0 ? Math.min(x1, Math.max(x0, (left + right - width) / 2)) : (left + right - width) / 2;
  pick.snap.anchorX = Math.max(6, Math.min(window.innerWidth - width - 6, x));
  pick.snap.anchorY = bottom + 12;
  menu.style.left = Math.round(pick.snap.anchorX) + "px";
  menu.style.top = Math.max(6, Math.min(window.innerHeight - height - 6, Math.round(y))) + "px";
}
function updatePdfMenu() {
  const menu = $("selActionMenu");
  const { snap, index, range } = pdfPick;
  menu.classList.add("pdf-range-active");
  $("selSourceBtn").hidden = false;
  $("selStashBtn").hidden = false;
  const [first, last] = selectedPdfGroups(pdfPick);
  const count = first && last ? last.rank - first.rank + 1 : 0;
  const whole =
    count &&
    !pdfCompare(range.a, tokenEdge(first.first, false)) &&
    !pdfCompare(range.b, tokenEdge(last.last, true));
  const chinese = snap.text.match(/\p{Script=Han}/gu)?.length ?? 0;
  const words = snap.text.match(/[\p{L}\p{N}]+(?:[-’'][\p{L}\p{N}]+)*/gu)?.length ?? 0;
  $("pdfPickCount").textContent =
    (whole ? count + " 句 · " : "") + (chinese > words ? chinese + " 字" : words + " 词");
  $("pdfTrimBefore").hidden = $("pdfTrimAfter").hidden = count < 2;
  $("pdfExpandBefore").disabled = !first || first.rank === 0;
  $("pdfExpandAfter").disabled = !last || last.rank === index.ordered.length - 1;
  currentSelectionCtx = snap;
  pdfPick.menu = true;
  placePdfMenu();
}
function schedulePdfMenu() {
  if (!pdfPick?.menu || pdfFloatFrame) return;
  pdfFloatFrame = requestAnimationFrame(() => {
    pdfFloatFrame = 0;
    placePdfMenu();
  });
}
function setPdfPick(box, range, final = false) {
  const index = viewerIndexes.get(box);
  if (!index || pdfCompare(range.a, range.b) >= 0) return false;
  const file = box.dataset.loadedPdf;
  const snap = pdfSnapshot(file, index, range);
  if (!snap.text || !snap.pageRects.length) return false;
  clearPdfHover();
  removePdfPaint(pdfPick);
  pdfPick = {
    box,
    index,
    range,
    snap,
    layers: drawPdfPick(box, snap.pageRects, "committed", final),
    menu: false,
  };
  if (final) updatePdfMenu();
  return true;
}
function focusPdfSentence(pdfFile, sentenceNumber) {
  const box = $("pdfInteractiveView"),
    index = viewerIndexes.get(box);
  if (!index || box.dataset.loadedPdf !== pdfFile) return false;
  const target = index.sentences.get(sentenceNumber);
  if (!target) return false;
  resetPdfSelection();
  if (!setPdfPick(box, pdfSpan(target))) return false;
  const line = pdfPick.layers[0].firstElementChild;
  line.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  box.focus({ preventScroll: true });
  return true;
}

function modifyPdfRange(direction, shrink = false) {
  if (!pdfPick?.menu) return;
  const { box, range, index } = pdfPick;
  const [first, last] = selectedPdfGroups(pdfPick);
  if (!first || !last || (first === last && shrink)) return;
  const left = direction < 0;
  const group = index.ordered[(left ? first : last).rank + direction * (shrink ? -1 : 1)];
  if (!group) return;
  const updated = left
    ? { ...range, a: tokenEdge(group.first, false) }
    : { ...range, b: tokenEdge(group.last, true) };
  if (setPdfPick(box, updated, true)) {
    const layer = left ? pdfPick.layers[0] : pdfPick.layers.at(-1);
    const line = left ? layer.firstElementChild : layer.lastElementChild;
    const rect = line.getBoundingClientRect(),
      view = box.getBoundingClientRect();
    if (rect.top < view.top || rect.bottom > view.bottom)
      line.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    box.focus({ preventScroll: true });
  }
}
function setPdfPickMode(mode, persist = true) {
  resetPdfSelection();
  pdfClick = null;
  pdfMode = mode;
  $("pdfSentenceMode").setAttribute("aria-pressed", String(mode === "sentence"));
  $("pdfFreeMode").setAttribute("aria-pressed", String(mode === "free"));
  $("cmpPickMode").textContent = mode === "sentence" ? "智能选句" : "自由选择";
  pdfViewers.forEach((v) => (v.dataset.pickMode = mode));
  if (persist) {
    try {
      localStorage.setItem("pa_pdf_pick_mode", mode);
    } catch {}
    showToast(
      mode === "sentence"
        ? "单击选句，双击选词，三击选段。Shift 连选，Ctrl 分别加入批注篮。"
        : "拖动选择文字，双击选词，三击选段。",
      "ok",
      3200,
    );
  }
}
function hoverPdfAt(box, x, y) {
  if (pdfMode !== "sentence" || pdfGesture || !box.matches(":hover")) return;
  const hit = pdfWordAt(box, x, y);
  if (!hit || (pdfPick?.box === box && hit.t.i >= pdfPick.range.a.t.i && hit.t.i <= pdfPick.range.b.t.i)) {
    clearPdfHover();
    return;
  }
  const index = viewerIndexes.get(box),
    s = pdfGroup(index, hit.t);
  if (pdfHover?.group === s && pdfHover.box === box) return;
  clearPdfHover();
  const geometry = pdfSelectionGeometry(index, pdfSpan(s));
  pdfHover = { box, group: s, layers: drawPdfPick(box, geometry.pageRects, "preview") };
}
function beginPdfGesture(e, box) {
  if (
    e.button !== 0 ||
    !e.isPrimary ||
    !box.classList.contains("pdf-pick-ready") ||
    e.target.closest(".pdf-hl-badge")
  )
    return;
  const x = e.clientX,
    y = e.clientY,
    now = performance.now();
  const repeat =
    pdfClick?.box === box && now - pdfClick.time < 460 && Math.hypot(x - pdfClick.x, y - pdfClick.y) < 6;
  const grip = repeat || e.ctrlKey || e.metaKey || e.shiftKey ? null : e.target.closest(".pdf-pick-grip");
  const hit = pdfWordAt(box, e.clientX, e.clientY, !!grip);
  if (!hit && !grip) {
    resetPdfSelection();
    return;
  }
  const index = viewerIndexes.get(box);
  const prior = pdfPick?.box === box ? pdfPick : null;
  if (grip && !prior) return;
  const includePrior = prior?.menu && !prior.stashed;
  e.preventDefault();
  clearPdfHover();
  window.getSelection()?.removeAllRanges();
  box.focus({ preventScroll: true });
  if (!selCardPinned && $("selDetailCard").style.display === "flex") closeDetailCard();
  hideSelectionPopovers();
  const extend = prior && e.shiftKey && !grip;
  const stash = !grip && !extend && (e.ctrlKey || e.metaKey);
  const clicks = !extend && !grip && !stash && repeat ? (pdfClick.clicks % 3) + 1 : 1;
  pdfClick = grip || stash || extend ? null : { box, x, y, time: now, clicks };
  let anchor;
  if (grip) anchor = grip.dataset.end === "start" ? prior.range.b : prior.range.a;
  else if (extend) anchor = prior.range.a.t.i > hit.t.i ? prior.range.b : prior.range.a;
  pdfGesture = {
    box,
    index,
    start: hit,
    x,
    y,
    lastX: x,
    lastY: y,
    id: e.pointerId,
    clicks,
    anchor,
    grip: !!grip,
    stash,
    prior,
    includePrior,
    scroll: 0,
  };
  box.setPointerCapture(e.pointerId);
  if (!grip) trackPdfGesture(e.clientX, e.clientY);
}
function trackPdfGesture(x, y) {
  const g = pdfGesture;
  if (!g) return;
  const { box, index, start, clicks, anchor } = g;
  if (Math.hypot(x - g.x, y - g.y) > 3) {
    g.moved = true;
    pdfClick = null;
  }
  if (g.grip && !g.moved) return;
  const hit = g.moved ? pdfWordAt(box, x, y, true) : start;
  if (!hit) return;
  const free = pdfMode === "free";
  let range;
  if (g.grip || (free && clicks === 1 && !g.stash)) {
    if (!g.moved && !anchor) {
      removePdfPaint(pdfPick);
      pdfPick = null;
      return;
    }
    range = pdfOrdered(anchor ?? pdfCursor(start), pdfCursor(hit));
    range.free = free;
  } else if (clicks === 2 && !g.moved) {
    range = pdfSingleWord(index, hit.t);
  } else {
    const unit = clicks === 3 ? "paragraph" : "sentence";
    const origin = anchor ? { a: anchor, b: anchor } : pdfSpan(pdfGroup(index, start.t, unit));
    const focus = pdfSpan(pdfGroup(index, hit.t, unit));
    range = pdfCompare(focus.a, origin.a) < 0 ? { a: focus.a, b: origin.b } : { a: origin.a, b: focus.b };
  }
  const old = g.range;
  if (old && !pdfCompare(old.a, range.a) && !pdfCompare(old.b, range.b)) return;
  if (setPdfPick(box, range)) g.range = range;
}
function edgeScrollPdf() {
  pdfPanFrame = 0;
  const g = pdfGesture;
  if (!g?.scroll) return;
  const before = g.box.scrollTop;
  g.box.scrollTop += g.scroll;
  if (g.box.scrollTop === before) return;
  const view = g.box.getBoundingClientRect();
  trackPdfGesture(
    Math.max(view.left + 18, Math.min(view.right - 18, g.lastX)),
    Math.max(view.top + 3, Math.min(view.bottom - 3, g.lastY)),
  );
  pdfPanFrame = requestAnimationFrame(edgeScrollPdf);
}
function dragPdf(e) {
  const g = pdfGesture;
  if (!g || e.pointerId !== g.id) return;
  g.lastX = e.clientX;
  g.lastY = e.clientY;
  trackPdfGesture(g.lastX, g.lastY);
  if (!g.moved) return;
  const r = g.box.getBoundingClientRect();
  g.scroll =
    g.lastY < r.top + 25
      ? -Math.min(18, (r.top + 25 - g.lastY) / 2)
      : g.lastY > r.bottom - 25
        ? Math.min(18, (g.lastY - r.bottom + 25) / 2)
        : 0;
  if (g.scroll && !pdfPanFrame) pdfPanFrame = requestAnimationFrame(edgeScrollPdf);
}
function endPdfGesture() {
  const g = pdfGesture;
  if (!g) return;
  pdfGesture = null;
  if (g.box.hasPointerCapture(g.id)) g.box.releasePointerCapture(g.id);
  cancelAnimationFrame(pdfPanFrame);
  pdfPanFrame = 0;
}
function finishPdfGesture(e) {
  const g = pdfGesture;
  if (!g || e.pointerId !== g.id) return;
  trackPdfGesture(e.clientX, e.clientY);
  endPdfGesture();
  if (g.range && g.stash) {
    const snap = pdfPick.snap;
    if (g.includePrior && g.prior.snap.text !== snap.text) stashPdfSelection(g.prior.snap);
    stashPdfSelection(snap);
    pdfPick.stashed = true;
    return;
  }
  if (g.range) setPdfPick(g.box, g.range, true);
  else if (g.grip && g.prior) setPdfPick(g.box, g.prior.range, true);
}

for (const box of pdfViewers) {
  box.tabIndex = 0;
  box.setAttribute("aria-label", box.id === "pdfInteractiveView" ? "交互式 PDF 预览" : "对比 PDF 预览");
  let hoverFrame = 0;
  box.addEventListener("pointerdown", (e) => beginPdfGesture(e, box));
  box.addEventListener("pointermove", (e) => {
    if (pdfGesture) {
      dragPdf(e);
      return;
    }
    if (e.pointerType === "touch" || e.buttons || !box.classList.contains("pdf-pick-ready")) return;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = requestAnimationFrame(() => hoverPdfAt(box, e.clientX, e.clientY));
  });
  box.addEventListener("pointerup", finishPdfGesture);
  box.addEventListener("pointercancel", () => resetPdfSelection(box));
  box.addEventListener("lostpointercapture", (e) => {
    if (pdfGesture?.id === e.pointerId) resetPdfSelection(box);
  });
  box.addEventListener("pointerleave", () => {
    cancelAnimationFrame(hoverFrame);
    clearPdfHover();
  });
  box.addEventListener(
    "scroll",
    () => {
      clearPdfHover();
      schedulePdfMenu();
    },
    { passive: true },
  );
  new ResizeObserver(schedulePdfMenu).observe(box);
}
window.addEventListener("resize", schedulePdfMenu);
window.addEventListener("blur", () => {
  if (pdfGesture) resetPdfSelection();
  clearPdfHover();
});
document.addEventListener("keydown", (e) => {
  if (
    !pdfPick?.menu ||
    !e.shiftKey ||
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    !["ArrowUp", "ArrowDown"].includes(e.key)
  )
    return;
  if (e.target !== pdfPick.box && !e.target.closest("#selActionMenu")) return;
  e.preventDefault();
  modifyPdfRange(e.key === "ArrowUp" ? -1 : 1);
});
document.addEventListener("copy", (e) => {
  if (
    !pdfPick ||
    !e.clipboardData ||
    window.getSelection()?.toString() ||
    !(document.activeElement === pdfPick.box || document.activeElement?.closest("#selActionMenu"))
  )
    return;
  e.clipboardData.setData("text/plain", pdfPick.snap.text);
  e.preventDefault();
});
$("pdfExpandBefore").onclick = () => modifyPdfRange(-1);
$("pdfTrimBefore").onclick = () => modifyPdfRange(-1, true);
$("pdfTrimAfter").onclick = () => modifyPdfRange(1, true);
$("pdfExpandAfter").onclick = () => modifyPdfRange(1);
$("pdfFreeMode").onclick = () => setPdfPickMode("free");
$("pdfSentenceMode").onclick = () => setPdfPickMode("sentence");
$("cmpPickMode").onclick = () => setPdfPickMode(pdfMode === "sentence" ? "free" : "sentence");
$("pdfFitWidthBtn").onclick = () => {
  state.pdfZoom = 1 / 0.94;
  for (const box of pdfViewers) applyZoomToContainer(box);
};
$("selCopyBtn").onclick = async () => {
  try {
    await navigator.clipboard.writeText(currentSelectionCtx.text);
    hideSelectionPopovers();
    showToast("已复制选中文字", "ok", 1500);
  } catch {
    showToast("浏览器未允许写入剪贴板，请按 Ctrl + C 复制。", "warn");
  }
};
$("selStashBtn").onclick = () => {
  if (stashPdfSelection({ ...currentSelectionCtx })) {
    hideSelectionPopovers();
    resetPdfSelection();
  }
};
$("selSourceBtn").onclick = async () => {
  const snap = { ...currentSelectionCtx };
  hideSelectionPopovers();
  try {
    await jumpPdfSelectionToSource(snap);
  } catch (e) {
    showToast(e.message, "err");
  }
};
$("editorLocatePdfBtn").onclick = async () => {
  try {
    await jumpEditorToPdf();
  } catch (e) {
    showToast(e.message, "err");
  }
};
setPdfPickMode(pdfMode, false);
