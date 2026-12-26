// --- Editor Line Numbers, Dirty Dot & Tab Indentation ---
let numberFrame = 0,
  metrics = "",
  offsets = [0],
  lineHeightCache = new Map();
let paintedLines = "";
function paintLineNumbers() {
  const ed = $("editor"),
    gutter = $("lineGutter");
  let lo = 0,
    hi = offsets.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (offsets[mid] <= ed.scrollTop) lo = mid;
    else hi = mid - 1;
  }
  let html = "";
  for (
    let i = Math.max(0, lo - 2);
    i < offsets.length - 1 && offsets[i] < ed.scrollTop + ed.clientHeight + 100;
    i++
  ) {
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
    if (signature !== metrics || lineHeightCache.size > 15000) {
      lineHeightCache.clear();
      metrics = signature;
      mirror.style.width = width + "px";
    }
    const lines = ed.value.split("\n");
    const pending = [...new Set(lines.filter((l) => !lineHeightCache.has(l)))];
    if (pending.length) {
      // One batched layout for previously unseen lines. Only visible numbers are painted.
      const nodes = pending.map((text) => {
        const row = document.createElement("div");
        row.textContent = text || "\u00a0";
        return row;
      });
      mirror.replaceChildren(...nodes);
      nodes.forEach((row, i) =>
        lineHeightCache.set(pending[i], row.getBoundingClientRect().height || parseFloat(style.lineHeight)),
      );
      mirror.replaceChildren();
    }
    offsets = [0];
    for (const line of lines) offsets.push(offsets.at(-1) + lineHeightCache.get(line));
    paintLineNumbers();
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
  if (!numberFrame) paintLineNumbers();
});

$("editor").addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const ed = $("editor");
    const s = ed.selectionStart;
    const end = ed.selectionEnd;
    ed.value = ed.value.slice(0, s) + "  " + ed.value.slice(end);
    ed.selectionStart = ed.selectionEnd = s + 2;
    updateDirtyState();
    updateLineNumbers();
  }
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
    let t = escapeHtml(text);
    t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
    t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/\*([^*]+)\*/g, "<em>$1</em>");
    t = t.replace(
      /\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<a href="$2" target="_blank" style="color:var(--accent);">$1</a>',
    );
    return t;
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
