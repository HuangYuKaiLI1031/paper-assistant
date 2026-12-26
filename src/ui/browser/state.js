import { createClient, diagnosticLocation } from "./client.js";
const client = createClient();
const { assetUrl } = client;
function fetch(path, options) {
  const config =
    path === "/api/config/paper"
      ? cfgState.paperConfig
      : path === "/api/config/global"
        ? cfgState.globalSettings
        : null;
  if (options?.method === "POST" && config) {
    options = {
      ...options,
      body: JSON.stringify({ ...JSON.parse(options.body), ifUpdatedAt: config.updatedAt }),
    };
  }
  return client.request(path, options);
}
let store = { activeId: "", workspaces: [] };
let state = {
  workspace: null,
  paperFolders: [],
  codeFolders: [],
  texFiles: [],
  bibFiles: [],
  mdFiles: [],
  pdfFiles: [],
  assetFiles: [],
  codeFiles: [],
  activeFile: "",
  activeScope: "paper",
  savedContent: "",
  isDirty: false,
  activePdf: "",
  activeImage: "",
  activeImageScope: "paper",
  activeFigureCtx: null,
  previewMode: "pdf",
  rawPdfMode: false,
  pdfZoom: 1.0,
  cmpMode: "pdf",
  cmpPdf: "",
  cmpMd: "",
};

const DEFAULT_LAYOUT = {
  showSidebar: true,
  showEditor: true,
  showPreview: true,
  showCompare: false,
  showAi: true,
  swapped: false,
  sidebarWidth: 260,
  editorFlex: 1,
  previewFlex: 1.15,
  compareFlex: 1.15,
  aiFlex: 0.82,
  uiFont: 14,
  contentFont: 15,
  theme: "dark",
  logsExpanded: false,
};

let layout = { ...DEFAULT_LAYOUT };
try {
  const saved = JSON.parse(
    localStorage.getItem("pa_layout_v3") || localStorage.getItem("pa_layout_v2") || "null",
  );
  if (saved && typeof saved === "object") {
    layout = { ...DEFAULT_LAYOUT, ...saved };
  }
} catch {}

const $ = (id) => document.getElementById(id);

function saveLayout() {
  try {
    localStorage.setItem("pa_layout_v3", JSON.stringify(layout));
  } catch {}
}

function showToast(message, kind = "ok", durationMs = 3200) {
  const stack = $("toastStack");
  const el = document.createElement("div");
  el.className = "toast " + kind;
  const icon = kind === "err" ? "✕" : kind === "warn" ? "!" : "✓";
  el.innerHTML = '<span style="font-weight:800;">' + icon + "</span><span>" + escapeHtml(message) + "</span>";
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(6px)";
    el.style.transition = "all 0.2s ease";
    setTimeout(() => el.remove(), 220);
  }, durationMs);
}

function setStatus(text, cls = "") {
  const el = $("status");
  el.textContent = text;
  el.className = cls;
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Word-level Inline Diff Highlighter (shows red deletions & green insertions clearly!)
function renderWordDiffHtml(oldStr, newStr) {
  const a = String(oldStr || "")
    .trim()
    .split(/(\s+)/);
  const b = String(newStr || "")
    .trim()
    .split(/(\s+)/);
  if (a.length * b.length > 16000) {
    return (
      '<div class="diff-del">' +
      escapeHtml(oldStr) +
      '</div><div class="diff-ins" style="margin-top:4px;">' +
      escapeHtml(newStr) +
      "</div>"
    );
  }
  const n = a.length,
    m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  let i = 0,
    j = 0;
  const out = [];
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(escapeHtml(a[i]));
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      if (a[i].trim()) out.push('<span class="diff-del">' + escapeHtml(a[i]) + "</span>");
      else out.push(escapeHtml(a[i]));
      i++;
    } else {
      if (b[j].trim()) out.push('<span class="diff-ins">' + escapeHtml(b[j]) + "</span>");
      else out.push(escapeHtml(b[j]));
      j++;
    }
  }
  while (i < n) {
    if (a[i].trim()) out.push('<span class="diff-del">' + escapeHtml(a[i]) + "</span>");
    else out.push(escapeHtml(a[i]));
    i++;
  }
  while (j < m) {
    if (b[j].trim()) out.push('<span class="diff-ins">' + escapeHtml(b[j]) + "</span>");
    else out.push(escapeHtml(b[j]));
    j++;
  }
  return out.join("");
}

function applyThemeAndFonts() {
  const theme = layout.theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", theme);
  $("themeToggleBtn").setAttribute("aria-label", theme === "dark" ? "切换到浅色主题" : "切换到深色主题");

  layout.uiFont = Math.max(12, Math.min(20, Number(layout.uiFont) || 14));
  layout.contentFont = Math.max(12, Math.min(24, Number(layout.contentFont) || 15));
  document.documentElement.style.setProperty("--ui-font", layout.uiFont + "px");
  document.documentElement.style.setProperty("--content-font", layout.contentFont + "px");
  $("fontResetBtn").textContent = layout.contentFont + "px";
}

function applyLayout() {
  if (!layout.showEditor && !layout.showPreview && !layout.showCompare && !layout.showAi) {
    layout.showPreview = true;
  }

  applyThemeAndFonts();

  const sidebar = $("sidebarPane");
  const editor = $("editorPane");
  const preview = $("previewPane");
  const compare = $("comparePane");
  const ai = $("aiPane");

  sidebar.style.width = Math.max(175, Math.min(600, layout.sidebarWidth || 260)) + "px";
  ai.style.width = "";
  editor.style.flex = (layout.editorFlex || 1) + " 1 0px";
  preview.style.flex = (layout.previewFlex || 1.15) + " 1 0px";
  compare.style.flex = (layout.compareFlex || 1.15) + " 1 0px";
  ai.style.flex = (layout.aiFlex || 0.82) + " 1 0px";

  sidebar.style.display = layout.showSidebar ? "flex" : "none";
  editor.style.display = layout.showEditor ? "flex" : "none";
  preview.style.display = layout.showPreview ? "flex" : "none";
  compare.style.display = layout.showCompare ? "flex" : "none";
  ai.style.display = layout.showAi ? "flex" : "none";
  $("aiFabBtn").style.display = layout.showAi ? "none" : "block";

  $("logDrawer").classList.toggle("expanded", Boolean(layout.logsExpanded));
  $("logToggleArrow").textContent = layout.logsExpanded ? "▾" : "▴";

  const visible = [];
  if (layout.showSidebar) visible.push(sidebar);
  if (!layout.swapped) {
    if (layout.showEditor) visible.push(editor);
    if (layout.showPreview) visible.push(preview);
    if (layout.showCompare) visible.push(compare);
  } else {
    if (layout.showPreview) visible.push(preview);
    if (layout.showCompare) visible.push(compare);
    if (layout.showEditor) visible.push(editor);
  }
  if (layout.showAi) visible.push(ai);

  const resizers = [$("resizer0"), $("resizer1"), $("resizer2"), $("resizer3")];
  resizers.forEach((r) => {
    r.style.display = "none";
  });

  visible.forEach((pane, idx) => {
    pane.style.order = String(idx * 2);
    if (idx < visible.length - 1 && resizers[idx]) {
      const r = resizers[idx];
      r.style.display = "block";
      r.style.order = String(idx * 2 + 1);
      r.dataset.leftId = pane.id;
      r.dataset.rightId = visible[idx + 1].id;
    }
  });

  $("toggleSidebarBtn").classList.toggle("toggle-on", layout.showSidebar);
  $("toggleEditorBtn").classList.toggle("toggle-on", layout.showEditor);
  $("togglePreviewBtn").classList.toggle("toggle-on", layout.showPreview);
  $("swapLayoutBtn").classList.toggle("toggle-on", layout.swapped);
  $("toggleCompareBtn").classList.toggle("toggle-on", layout.showCompare);
  $("toggleAiBtn").classList.toggle("toggle-on", layout.showAi);
  for (const button of $("wideLayoutTools").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.classList.contains("toggle-on")));
  }
  saveLayout();
}

// --- Universal Resizer Dragging ---
function getFlexKey(paneId) {
  if (paneId === "editorPane") return "editorFlex";
  if (paneId === "previewPane") return "previewFlex";
  if (paneId === "comparePane") return "compareFlex";
  if (paneId === "aiPane") return "aiFlex";
  return null;
}

[$("resizer0"), $("resizer1"), $("resizer2"), $("resizer3")].forEach((resizer) => {
  resizer.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const leftEl = $(resizer.dataset.leftId);
    const rightEl = $(resizer.dataset.rightId);
    if (!leftEl || !rightEl) return;

    const startX = e.clientX;
    const startLeftW = leftEl.getBoundingClientRect().width;
    const startRightW = rightEl.getBoundingClientRect().width;
    const leftFlexKey = getFlexKey(leftEl.id);
    const rightFlexKey = getFlexKey(rightEl.id);
    const startLeftFlex = leftFlexKey ? layout[leftFlexKey] || 1 : 1;
    const startRightFlex = rightFlexKey ? layout[rightFlexKey] || 1 : 1;

    document.body.classList.add("is-resizing");
    resizer.classList.add("active");

    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      if (leftEl.id === "sidebarPane") {
        layout.sidebarWidth = Math.max(175, Math.min(600, Math.round(startLeftW + dx)));
        leftEl.style.width = layout.sidebarWidth + "px";
      } else if (leftFlexKey && rightFlexKey) {
        const totalW = startLeftW + startRightW;
        if (totalW > 380) {
          const clampedLeftW = Math.max(185, Math.min(totalW - 185, startLeftW + dx));
          const sumFlex = startLeftFlex + startRightFlex;
          layout[leftFlexKey] = Number((sumFlex * (clampedLeftW / totalW)).toFixed(4));
          layout[rightFlexKey] = Number((sumFlex - layout[leftFlexKey]).toFixed(4));
          leftEl.style.flex = layout[leftFlexKey] + " 1 0px";
          rightEl.style.flex = layout[rightFlexKey] + " 1 0px";
        }
      }
    };

    const onUp = () => {
      document.body.classList.remove("is-resizing");
      resizer.classList.remove("active");
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      saveLayout();
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });
});

// --- Font, Theme & Log Drawer Controls ---
$("fontDecBtn").onclick = () => {
  layout.uiFont = Math.max(12, layout.uiFont - 1);
  layout.contentFont = Math.max(12, layout.contentFont - 1);
  applyThemeAndFonts();
  saveLayout();
};
$("fontIncBtn").onclick = () => {
  layout.uiFont = Math.min(20, layout.uiFont + 1);
  layout.contentFont = Math.min(24, layout.contentFont + 1);
  applyThemeAndFonts();
  saveLayout();
};
$("fontResetBtn").onclick = () => {
  layout.uiFont = DEFAULT_LAYOUT.uiFont;
  layout.contentFont = DEFAULT_LAYOUT.contentFont;
  layout.sidebarWidth = DEFAULT_LAYOUT.sidebarWidth;
  layout.editorFlex = DEFAULT_LAYOUT.editorFlex;
  layout.previewFlex = DEFAULT_LAYOUT.previewFlex;
  layout.compareFlex = DEFAULT_LAYOUT.compareFlex;
  layout.aiFlex = DEFAULT_LAYOUT.aiFlex;
  applyLayout();
  showToast("已恢复默认字号与窗口比例", "ok");
};
$("themeToggleBtn").onclick = () => {
  layout.theme = layout.theme === "light" ? "dark" : "light";
  applyThemeAndFonts();
  saveLayout();
  showToast(layout.theme === "light" ? "已切换至护眼浅色主题" : "已切换至深色沉浸主题", "ok", 2000);
};
$("logDrawerBar").onclick = () => {
  layout.logsExpanded = !layout.logsExpanded;
  applyLayout();
};

// Show logical lines and columns only while editing a source file.
(() => {
  const editor = $("editor");
  const position = $("cursorPosition");
  let requested = false;
  const update = () => {
    if (requested) return;
    requested = true;
    requestAnimationFrame(() => {
      requested = false;
      position.hidden = document.activeElement !== editor;
      if (position.hidden) return;
      const offset = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
      const before = editor.value.slice(0, offset);
      let line = 1;
      let previous = -1;
      for (let i = before.indexOf("\n"); i !== -1; i = before.indexOf("\n", i + 1)) {
        previous = i;
        line++;
      }
      position.textContent = "行 " + line + " · 列 " + (offset - previous);
    });
  };
  for (const event of ["focus", "blur", "input", "selectionchange"]) editor.addEventListener(event, update);
})();
