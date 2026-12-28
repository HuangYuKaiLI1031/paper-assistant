// --- Incremental & Viewport-Windowed Editor Line Numbers, Dirty Dot & Tab Indentation ---
let numberFrame = 0,
  metrics = "",
  offsets = [0],
  lineHeightCache = new Map();
let cachedText = "",
  cachedLines = [""],
  cachedHeights = [22],
  cachedMeasured = [1];
let baseLineHeight = 22,
  editorInnerWidth = 0,
  asciiCharPx = 8.4,
  wideCharPx = 15;
let paintedLines = "";
let unmeasuredCount = 0;
let idleRefineTimer = 0;

function trimLineHeightCache() {
  if (lineHeightCache.size <= 24000) return;
  let remove = 6000;
  for (const key of lineHeightCache.keys()) {
    lineHeightCache.delete(key);
    if (--remove <= 0) break;
  }
}

function calibrateEditorMetrics(ed, mirror, style) {
  const width = ed.clientWidth;
  mirror.style.width = width + "px";
  const padL = parseFloat(style.paddingLeft) || 0;
  const padR = parseFloat(style.paddingRight) || 0;
  editorInnerWidth = Math.max(40, width - padL - padR);

  const probeEmpty = document.createElement("div");
  probeEmpty.textContent = "\u00a0";
  const probeAscii = document.createElement("span");
  probeAscii.textContent = "MMMMMMMMMM";
  const probeWide = document.createElement("span");
  probeWide.textContent = "汉字汉字汉字汉字汉字";
  const probeWrap = document.createElement("div");
  probeWrap.style.whiteSpace = "nowrap";
  probeWrap.append(probeAscii, probeWide);
  mirror.replaceChildren(probeEmpty, probeWrap);

  const h = probeEmpty.getBoundingClientRect().height;
  baseLineHeight = h > 4 ? h : parseFloat(style.lineHeight) || 22;
  const aW = probeAscii.getBoundingClientRect().width;
  const cW = probeWide.getBoundingClientRect().width;
  asciiCharPx = aW > 10 ? aW / 10 : Math.max(6, (parseFloat(style.fontSize) || 14) * 0.62);
  wideCharPx = cW > 10 ? cW / 10 : Math.max(asciiCharPx * 1.6, parseFloat(style.fontSize) || 14);
  mirror.replaceChildren();
}

function estimateLineHeight(text) {
  if (!text) return { guaranteedSingle: true, height: baseLineHeight };
  // Fast upper-bound check before scanning characters
  const maxPossiblePx = text.length * wideCharPx;
  if (maxPossiblePx <= editorInnerWidth * 0.88) {
    return { guaranteedSingle: true, height: baseLineHeight };
  }
  let estPx = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 9) estPx += asciiCharPx * 4;
    else if (code < 128) estPx += asciiCharPx;
    else estPx += wideCharPx;
  }
  if (estPx <= editorInnerWidth * 0.88) {
    return { guaranteedSingle: true, height: baseLineHeight };
  }
  const rows = Math.max(1, Math.ceil(estPx / Math.max(24, editorInnerWidth * 0.92)));
  return { guaranteedSingle: false, height: rows * baseLineHeight };
}

function measureStringsInMirror(mirror, uniqueStrings) {
  if (!uniqueStrings.length) return;
  const nodes = uniqueStrings.map((text) => {
    const row = document.createElement("div");
    row.textContent = text || "\u00a0";
    return row;
  });
  mirror.replaceChildren(...nodes);
  for (let i = 0; i < nodes.length; i++) {
    const h = nodes[i].getBoundingClientRect().height || baseLineHeight;
    lineHeightCache.set(uniqueStrings[i], h);
  }
  mirror.replaceChildren();
  trimLineHeightCache();
}

function findVisibleLineRange(ed) {
  const n = cachedLines.length;
  if (!n) return [0, -1];
  let lo = 0,
    hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= ed.scrollTop) lo = mid;
    else hi = mid - 1;
  }
  const viewEnd = ed.scrollTop + ed.clientHeight + 120;
  let end = lo;
  while (end < n - 1 && offsets[end] < viewEnd) end++;
  return [lo, end];
}

function rebuildOffsetsFrom(startIdx) {
  const n = cachedHeights.length;
  if (offsets.length !== n + 1) offsets.length = n + 1;
  if (startIdx <= 0) {
    offsets[0] = 0;
    startIdx = 0;
  }
  let acc = offsets[startIdx] || 0;
  for (let i = startIdx; i < n; i++) {
    acc += cachedHeights[i];
    offsets[i + 1] = acc;
  }
}

function refineLineRange(mirror, fromIdx, toIdx) {
  const n = cachedLines.length;
  const lo = Math.max(0, fromIdx);
  const hi = Math.min(n - 1, toIdx);
  if (lo > hi || unmeasuredCount <= 0) return false;

  const missingSet = new Set();
  const targetIndices = [];
  for (let i = lo; i <= hi; i++) {
    if (cachedMeasured[i]) continue;
    const text = cachedLines[i];
    const hit = lineHeightCache.get(text);
    if (hit !== undefined) {
      targetIndices.push(i);
    } else {
      missingSet.add(text);
      targetIndices.push(i);
    }
  }
  if (!targetIndices.length) return false;
  if (missingSet.size) measureStringsInMirror(mirror, [...missingSet]);

  let firstChanged = -1;
  for (const idx of targetIndices) {
    const exact = lineHeightCache.get(cachedLines[idx]) ?? baseLineHeight;
    cachedMeasured[idx] = 1;
    unmeasuredCount = Math.max(0, unmeasuredCount - 1);
    if (Math.abs(exact - cachedHeights[idx]) > 0.25) {
      cachedHeights[idx] = exact;
      if (firstChanged === -1) firstChanged = idx;
    }
  }
  if (firstChanged !== -1) {
    rebuildOffsetsFrom(firstChanged);
    return true;
  }
  return false;
}

function scheduleIdleLineRefine() {
  if (idleRefineTimer || unmeasuredCount <= 0) return;
  const runChunk = () => {
    idleRefineTimer = 0;
    if (unmeasuredCount <= 0 || numberFrame) return;
    const ed = $("editor"),
      mirror = $("editorMirror");
    if (!ed || !mirror || !ed.clientWidth) return;
    let firstUnmeasured = -1;
    for (let i = 0; i < cachedMeasured.length; i++) {
      if (!cachedMeasured[i]) {
        firstUnmeasured = i;
        break;
      }
    }
    if (firstUnmeasured === -1) {
      unmeasuredCount = 0;
      return;
    }
    const changed = refineLineRange(mirror, firstUnmeasured, firstUnmeasured + 120);
    if (changed) paintLineNumbers();
    if (unmeasuredCount > 0) scheduleIdleLineRefine();
  };
  idleRefineTimer = setTimeout(runChunk, 60);
}

function ensureLineOffsetsExactUpTo(lineIdx) {
  const mirror = $("editorMirror");
  if (!mirror || unmeasuredCount <= 0) return;
  refineLineRange(mirror, 0, Math.min(cachedLines.length - 1, lineIdx + 10));
}

function paintLineNumbers() {
  const ed = $("editor"),
    gutter = $("lineGutter");
  const [visStart, visEnd] = findVisibleLineRange(ed);
  let html = "";
  const from = Math.max(0, visStart - 2);
  const limit = Math.min(cachedLines.length, visEnd + 3);
  for (let i = from; i < limit; i++) {
    html +=
      '<div style="position:absolute;right:8px;top:' +
      (14 + offsets[i] - ed.scrollTop) +
      'px">' +
      (i + 1) +
      "</div>";
  }
  if (html !== paintedLines) {
    gutter.innerHTML = html;
    paintedLines = html;
  }
}

// Fast chunked common-prefix/suffix check to detect single-line edits in O(changed) time
function tryIncrementalSingleLineUpdate(prevText, nextText, mirror) {
  const aLen = prevText.length;
  const bLen = nextText.length;
  const minLen = Math.min(aLen, bLen);

  // Find prefix length in 2048-char chunks
  let prefix = 0;
  while (
    prefix + 2048 <= minLen &&
    prevText.slice(prefix, prefix + 2048) === nextText.slice(prefix, prefix + 2048)
  ) {
    prefix += 2048;
  }
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++;

  // Find suffix length without overlapping prefix
  const maxSuffix = minLen - prefix;
  let suffix = 0;
  while (
    suffix + 2048 <= maxSuffix &&
    prevText.slice(aLen - suffix - 2048, aLen - suffix) ===
      nextText.slice(bLen - suffix - 2048, bLen - suffix)
  ) {
    suffix += 2048;
  }
  while (
    suffix < maxSuffix &&
    prevText.charCodeAt(aLen - 1 - suffix) === nextText.charCodeAt(bLen - 1 - suffix)
  ) {
    suffix++;
  }

  // Bail out to full-doc sync if either replaced slice contains a newline
  const oldEnd = aLen - suffix;
  const newEnd = bLen - suffix;
  if (prevText.indexOf("\n", prefix) >= 0 && prevText.indexOf("\n", prefix) < oldEnd) return false;
  if (nextText.indexOf("\n", prefix) >= 0 && nextText.indexOf("\n", prefix) < newEnd) return false;

  // Locate the single changed line index (scan whichever side of the edit is shorter!)
  let lineIdx = 0;
  if (prefix <= suffix) {
    for (
      let pos = prevText.indexOf("\n");
      pos !== -1 && pos < prefix;
      pos = prevText.indexOf("\n", pos + 1)
    ) {
      lineIdx++;
    }
  } else {
    let linesAfter = 0;
    for (let pos = prevText.indexOf("\n", oldEnd); pos !== -1; pos = prevText.indexOf("\n", pos + 1)) {
      linesAfter++;
    }
    lineIdx = cachedLines.length - 1 - linesAfter;
  }
  if (lineIdx < 0 || lineIdx >= cachedLines.length) return false;

  const lineStart = nextText.lastIndexOf("\n", prefix - 1) + 1;
  const nlAfter = nextText.indexOf("\n", newEnd);
  const updatedLine = nlAfter === -1 ? nextText.slice(lineStart) : nextText.slice(lineStart, nlAfter);
  cachedLines[lineIdx] = updatedLine;
  cachedText = nextText;

  let newH = lineHeightCache.get(updatedLine);
  if (newH === undefined) {
    const est = estimateLineHeight(updatedLine);
    if (est.guaranteedSingle) {
      newH = est.height;
    } else {
      measureStringsInMirror(mirror, [updatedLine]);
      newH = lineHeightCache.get(updatedLine) ?? baseLineHeight;
    }
  }
  if (!cachedMeasured[lineIdx]) {
    cachedMeasured[lineIdx] = 1;
    unmeasuredCount = Math.max(0, unmeasuredCount - 1);
  }
  const delta = newH - cachedHeights[lineIdx];
  if (Math.abs(delta) > 0.25) {
    cachedHeights[lineIdx] = newH;
    for (let j = lineIdx + 1; j < offsets.length; j++) offsets[j] += delta;
    paintLineNumbers();
  }
  return true;
}

function updateLineNumbers() {
  if (numberFrame) return;
  numberFrame = requestAnimationFrame(() => {
    numberFrame = 0;
    const ed = $("editor"),
      mirror = $("editorMirror");
    const width = ed.clientWidth;
    if (!width) return;
    const style = getComputedStyle(ed);
    const signature = [width, style.fontSize, style.fontFamily, style.lineHeight].join("|");
    const metricsChanged = signature !== metrics;
    if (metricsChanged) {
      lineHeightCache.clear();
      metrics = signature;
      calibrateEditorMetrics(ed, mirror, style);
    }

    const value = ed.value;
    if (!metricsChanged && value === cachedText) {
      const [vStart, vEnd] = findVisibleLineRange(ed);
      refineLineRange(mirror, vStart - 12, vEnd + 20);
      paintLineNumbers();
      return;
    }

    if (!metricsChanged && cachedText && tryIncrementalSingleLineUpdate(cachedText, value, mirror)) {
      return;
    }

    // Full or multi-line sync: zero synchronous DOM writes for offscreen lines!
    if (idleRefineTimer) {
      clearTimeout(idleRefineTimer);
      idleRefineTimer = 0;
    }
    const lines = value.split("\n");
    const n = lines.length;
    cachedText = value;
    cachedLines = lines;
    cachedHeights = new Array(n);
    cachedMeasured = new Array(n);
    offsets = new Array(n + 1);
    offsets[0] = 0;
    unmeasuredCount = 0;

    let acc = 0;
    for (let i = 0; i < n; i++) {
      const line = lines[i];
      const hit = lineHeightCache.get(line);
      if (hit !== undefined) {
        cachedHeights[i] = hit;
        cachedMeasured[i] = 1;
      } else {
        const est = estimateLineHeight(line);
        cachedHeights[i] = est.height;
        if (est.guaranteedSingle) {
          cachedMeasured[i] = 1;
        } else {
          cachedMeasured[i] = 0;
          unmeasuredCount++;
        }
      }
      acc += cachedHeights[i];
      offsets[i + 1] = acc;
    }

    // Synchronously measure ONLY potentially-wrapped lines in the visible viewport window
    const [vStart, vEnd] = findVisibleLineRange(ed);
    refineLineRange(mirror, vStart - 15, vEnd + 25);
    paintLineNumbers();
    if (unmeasuredCount > 0) scheduleIdleLineRefine();
  });
}
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => updateLineNumbers()).observe($("editor"));
}

function updateDirtyState() {
  state.isDirty = Boolean(state.activeFile && $("editor").value !== state.savedContent);
  $("dirtyDot").classList.toggle("dirty", state.isDirty);
  queueDraft();
}

$("editor").addEventListener("scroll", () => {
  if (!numberFrame) {
    if (unmeasuredCount > 0) {
      const ed = $("editor"),
        mirror = $("editorMirror");
      const [vStart, vEnd] = findVisibleLineRange(ed);
      refineLineRange(mirror, vStart - 15, vEnd + 25);
    }
    paintLineNumbers();
  }
});

let editorComposing = false;
let editorTabMoveFocus = false;

function applyEditorEdit(ed, replaceStart, replaceEnd, replacement, selStart, selEnd) {
  const before = ed.value;
  ed.focus();
  ed.setSelectionRange(replaceStart, replaceEnd);
  let applied = false;
  if (typeof document.execCommand === "function") {
    try {
      applied = replacement.length
        ? document.execCommand("insertText", false, replacement)
        : document.execCommand("delete", false);
    } catch {
      applied = false;
    }
  }
  const expected = before.slice(0, replaceStart) + replacement + before.slice(replaceEnd);
  if (!applied || ed.value !== expected) {
    ed.setRangeText(replacement, replaceStart, replaceEnd, "preserve");
  }
  ed.setSelectionRange(selStart, selEnd);
  updateDirtyState();
  updateLineNumbers();
}

$("editor").addEventListener("compositionstart", () => {
  editorComposing = true;
});
$("editor").addEventListener("compositionend", () => {
  editorComposing = false;
});
$("editor").addEventListener("blur", () => {
  editorTabMoveFocus = false;
});
$("editor").addEventListener("mousedown", () => {
  editorTabMoveFocus = false;
});

$("editor").addEventListener("keydown", (e) => {
  if (editorComposing || e.isComposing || e.keyCode === 229) {
    if (e.key === "Tab") e.preventDefault();
    return;
  }
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;

  if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (!document.querySelector(".modal-backdrop.open, dialog[open]")) {
      editorTabMoveFocus = true;
      setStatus("按 Tab / Shift+Tab 移出编辑器焦点，或按 F6 直达编译按钮");
    }
    return;
  }

  if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
    if (editorTabMoveFocus) {
      editorTabMoveFocus = false;
      return;
    }
    e.preventDefault();
    const ed = $("editor");
    const val = ed.value;
    const s = ed.selectionStart;
    const end = ed.selectionEnd;

    if (s === end && !e.shiftKey) {
      applyEditorEdit(ed, s, end, "  ", s + 2, s + 2);
      return;
    }

    const lineStart = val.lastIndexOf("\n", s - 1) + 1;
    const effectiveEnd = end > s && val[end - 1] === "\n" ? end - 1 : end;
    const nextNl = val.indexOf("\n", effectiveEnd);
    const lineEnd = nextNl === -1 ? val.length : nextNl;
    const lines = val.slice(lineStart, lineEnd).split("\n");

    if (!e.shiftKey) {
      const indented = lines.map((line) => "  " + line).join("\n");
      applyEditorEdit(ed, lineStart, lineEnd, indented, s + 2, end + 2 * lines.length);
      return;
    }

    const removedAt = lines.map((line) =>
      line.startsWith("  ") ? 2 : line.startsWith(" ") || line.startsWith("\t") ? 1 : 0,
    );
    const totalRemoved = removedAt.reduce((sum, n) => sum + n, 0);
    if (!totalRemoved) return;

    const outdented = lines.map((line, i) => line.slice(removedAt[i])).join("\n");
    const mapPos = (pos) => {
      let origPos = lineStart;
      let removedBefore = 0;
      for (let i = 0; i < lines.length; i++) {
        const origEnd = origPos + lines[i].length;
        if (pos <= origEnd) {
          return origPos - removedBefore + Math.max(0, pos - origPos - removedAt[i]);
        }
        removedBefore += removedAt[i];
        origPos = origEnd + 1;
      }
      return pos - removedBefore;
    };
    applyEditorEdit(ed, lineStart, lineEnd, outdented, mapPos(s), mapPos(end));
    return;
  }

  editorTabMoveFocus = false;
});

// --- Markdown Renderer ---
function renderMarkdown(md) {
  const lines = String(md || "")
    .replace(/\r\n/g, "\n")
    .split("\n");
  let html = "";
  let inCode = false;
  let inUl = false;
  let inOl = false;

  const closeLists = () => {
    if (inUl) {
      html += "</ul>";
      inUl = false;
    }
    if (inOl) {
      html += "</ol>";
      inOl = false;
    }
  };

  const inlineFmt = (text) => {
    const tokens = [];
    const stash = (htmlFrag) => {
      const key = "\u0000PA" + tokens.length + "\u0000";
      tokens.push(htmlFrag);
      return key;
    };
    let t = escapeHtml(text);
    t = t.replace(/`([^`]+)`/g, (_, code) => stash("<code>" + code + "</code>"));
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, label, url) =>
      stash(
        '<a href="' +
          url +
          '" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">' +
          label +
          "</a>",
      ),
    );
    t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    return t.replace(/\u0000PA(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
  };

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      closeLists();
      if (!inCode) {
        html += "<pre><code>";
        inCode = true;
      } else {
        html += "</code></pre>";
        inCode = false;
      }
      continue;
    }
    if (inCode) {
      html += escapeHtml(line) + "\n";
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      closeLists();
      continue;
    }
    if (/^---+$/.test(trimmed)) {
      closeLists();
      html += "<hr style='border:0;border-top:1px solid var(--border);margin:14px 0;'/>";
      continue;
    }
    const hMatch = trimmed.match(/^(#{1,3})\s+(.*)$/);
    if (hMatch) {
      closeLists();
      const lvl = hMatch[1].length;
      html += "<h" + lvl + ">" + inlineFmt(hMatch[2]) + "</h" + lvl + ">";
      continue;
    }
    if (trimmed.startsWith("> ")) {
      closeLists();
      html += "<blockquote>" + inlineFmt(trimmed.slice(2)) + "</blockquote>";
      continue;
    }
    const ulMatch = trimmed.match(/^[-*]\s+(.*)$/);
    if (ulMatch) {
      if (inOl) {
        html += "</ol>";
        inOl = false;
      }
      if (!inUl) {
        html += "<ul>";
        inUl = true;
      }
      html += "<li>" + inlineFmt(ulMatch[1]) + "</li>";
      continue;
    }
    const olMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (olMatch) {
      if (inUl) {
        html += "</ul>";
        inUl = false;
      }
      if (!inOl) {
        html += "<ol>";
        inOl = true;
      }
      html += "<li>" + inlineFmt(olMatch[1]) + "</li>";
      continue;
    }
    closeLists();
    html += "<p>" + inlineFmt(trimmed) + "</p>";
  }
  closeLists();
  if (inCode) html += "</code></pre>";
  return html || "<p style='color:var(--muted);'>空白文档</p>";
}
