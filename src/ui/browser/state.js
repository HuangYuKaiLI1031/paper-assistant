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
function makeInitialPipeline() {
  return {
    save: "idle",
    git: "idle",
    gitNote: "",
    compile: "idle",
    previewStale: false,
    staleReason: "",
    lastCompiledVersion: "",
    firstErrorLoc: null,
    lastBatchBackupId: "",
    lastBatchFiles: [],
  };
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
  pdfColumnMode: "auto",
  cmpMode: "pdf",
  cmpPdf: "",
  cmpMd: "",
  pipeline: makeInitialPipeline(),
};

const DEFAULT_LAYOUT = {
  workspaceMode: "auto",
  showSidebar: true,
  showEditor: true,
  showPreview: true,
  showCompare: false,
  showAi: true,
  aiFloating: false,
  aiMaximized: false,
  aiFloatX: null,
  aiFloatY: null,
  aiFloatW: 860,
  aiFloatH: 780,
  showPdfReviewMarks: true,
  frComposerCollapsed: false,
  frDiffStyle: "split",
  frFoldDecided: false,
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

function showToast(message, kind = "ok", durationMs = 3000) {
  const stack = $("toastStack");
  if (!stack) return;
  const text = String(message ?? "");
  // Coalesce identical or rapid mode/theme switch toasts so they never pile up into a wall
  const isSwitchToast = /^已切换至/.test(text);
  for (const prev of [...stack.querySelectorAll(".toast")]) {
    if (prev.dataset.msg === text || (isSwitchToast && prev.dataset.switchToast === "1")) {
      prev.remove();
    }
  }
  while (stack.children.length >= 3) {
    stack.firstElementChild?.remove();
  }
  const normKind = kind === "err" || kind === "warn" || kind === "info" ? kind : "ok";
  const el = document.createElement("div");
  el.className = "toast " + normKind;
  el.dataset.msg = text;
  if (isSwitchToast) el.dataset.switchToast = "1";
  const icon = normKind === "err" ? "✕" : normKind === "warn" ? "!" : normKind === "info" ? "ℹ" : "✓";
  el.innerHTML = '<span style="font-weight:800;">' + icon + "</span><span>" + escapeHtml(text) + "</span>";
  stack.appendChild(el);
  setTimeout(() => {
    if (!el.isConnected) return;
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
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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

// Editorial Split Diff (Original vs Proposed — stacked in sidebar, 2-column side-by-side in wide floating window)
function renderSplitDiffHtml(oldStr, newStr) {
  const a = String(oldStr || "")
    .trim()
    .split(/(\s+)/);
  const b = String(newStr || "")
    .trim()
    .split(/(\s+)/);
  let oldHtml = "";
  let newHtml = "";
  if (a.length * b.length > 20000) {
    oldHtml = '<span class="diff-del-soft">' + escapeHtml(oldStr) + "</span>";
    newHtml = '<span class="diff-ins-soft">' + escapeHtml(newStr) + "</span>";
  } else {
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
    const origOut = [];
    const propOut = [];
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        const esc = escapeHtml(a[i]);
        origOut.push(esc);
        propOut.push(esc);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        if (a[i].trim()) origOut.push('<span class="diff-del-soft">' + escapeHtml(a[i]) + "</span>");
        else origOut.push(escapeHtml(a[i]));
        i++;
      } else {
        if (b[j].trim()) propOut.push('<span class="diff-ins-soft">' + escapeHtml(b[j]) + "</span>");
        else propOut.push(escapeHtml(b[j]));
        j++;
      }
    }
    while (i < n) {
      if (a[i].trim()) origOut.push('<span class="diff-del-soft">' + escapeHtml(a[i]) + "</span>");
      else origOut.push(escapeHtml(a[i]));
      i++;
    }
    while (j < m) {
      if (b[j].trim()) propOut.push('<span class="diff-ins-soft">' + escapeHtml(b[j]) + "</span>");
      else propOut.push(escapeHtml(b[j]));
      j++;
    }
    oldHtml = origOut.join("");
    newHtml = propOut.join("");
  }
  return (
    '<div class="fr-split-diff">' +
    '<div class="fr-diff-col fr-diff-orig">' +
    '<div class="fr-diff-col-label">原文</div>' +
    '<div class="fr-diff-col-body">' +
    (oldHtml || '<span style="color:var(--muted);">(空)</span>') +
    "</div></div>" +
    '<div class="fr-diff-col fr-diff-prop">' +
    '<div class="fr-diff-col-label">建议修改</div>' +
    '<div class="fr-diff-col-body">' +
    (newHtml || '<span style="color:var(--muted);">(删除此段)</span>') +
    "</div></div>" +
    "</div>"
  );
}

function renderReviewDiffHtml(oldStr, newStr, style = layout.frDiffStyle) {
  if (style === "inline") {
    return '<div class="inline-diff-box">' + renderWordDiffHtml(oldStr, newStr) + "</div>";
  }
  return renderSplitDiffHtml(oldStr, newStr);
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

function isAutoCompactDesktop() {
  return (layout.workspaceMode || "auto") === "auto" && window.innerWidth > 1100 && window.innerWidth < 1420;
}

function getEffectivePaneVisibility() {
  const compactAuto = isAutoCompactDesktop();
  let showSidebar = compactAuto ? false : Boolean(layout.showSidebar);
  let showEditor = Boolean(layout.showEditor);
  let showPreview = Boolean(layout.showPreview);
  let showCompare = Boolean(layout.showCompare);
  let showAi = compactAuto ? false : Boolean(layout.showAi);
  if (!showEditor && !showPreview && !showCompare && !showAi) {
    showPreview = true;
  }
  return { showSidebar, showEditor, showPreview, showCompare, showAi, compactAuto };
}

function promoteAutoLayoutToCustom() {
  if ((layout.workspaceMode || "auto") === "auto") {
    const eff = getEffectivePaneVisibility();
    layout.showSidebar = eff.showSidebar;
    layout.showEditor = eff.showEditor;
    layout.showPreview = eff.showPreview;
    layout.showCompare = eff.showCompare;
    layout.showAi = eff.showAi;
  }
  layout.workspaceMode = "custom";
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

  const isWide = window.innerWidth > 1100;
  const eff = getEffectivePaneVisibility();
  const floatingAi = Boolean(eff.showAi && layout.aiFloating && isWide);

  sidebar.style.width = Math.max(175, Math.min(600, layout.sidebarWidth || 260)) + "px";
  editor.style.flex = (layout.editorFlex || 1) + " 1 0px";
  preview.style.flex = (layout.previewFlex || 1.15) + " 1 0px";
  compare.style.flex = (layout.compareFlex || 1.15) + " 1 0px";

  ai.classList.toggle("is-floating", floatingAi);
  ai.classList.toggle("is-maximized", floatingAi && Boolean(layout.aiMaximized));
  if (floatingAi) {
    ai.style.flex = "none";
    ai.style.order = "";
    if (layout.aiMaximized) {
      const mw = Math.min(1180, Math.max(480, window.innerWidth - 48));
      const mh = Math.min(920, Math.max(420, window.innerHeight - 64));
      ai.style.width = mw + "px";
      ai.style.height = mh + "px";
      ai.style.left = Math.round((window.innerWidth - mw) / 2) + "px";
      ai.style.top = Math.max(16, Math.round((window.innerHeight - mh) / 2)) + "px";
    } else {
      const fw = Math.max(360, Math.min(window.innerWidth - 24, Number(layout.aiFloatW) || 780));
      const fh = Math.max(360, Math.min(window.innerHeight - 24, Number(layout.aiFloatH) || 740));
      const defX = Math.max(16, window.innerWidth - fw - 28);
      const defY = Math.max(52, Math.round((window.innerHeight - fh) / 2));
      const fx =
        Number.isFinite(layout.aiFloatX) && layout.aiFloatX !== null
          ? Math.max(8 - fw + 140, Math.min(window.innerWidth - 100, layout.aiFloatX))
          : defX;
      const fy =
        Number.isFinite(layout.aiFloatY) && layout.aiFloatY !== null
          ? Math.max(8, Math.min(window.innerHeight - 64, layout.aiFloatY))
          : defY;
      ai.style.width = fw + "px";
      ai.style.height = fh + "px";
      ai.style.left = Math.round(fx) + "px";
      ai.style.top = Math.round(fy) + "px";
    }
  } else {
    ai.style.width = "";
    ai.style.height = "";
    ai.style.left = "";
    ai.style.top = "";
    ai.style.flex = (layout.aiFlex || 0.82) + " 1 0px";
  }

  sidebar.style.display = eff.showSidebar ? "flex" : "none";
  editor.style.display = eff.showEditor ? "flex" : "none";
  preview.style.display = eff.showPreview ? "flex" : "none";
  compare.style.display = eff.showCompare ? "flex" : "none";
  ai.style.display = eff.showAi ? "flex" : "none";
  $("aiFabBtn").style.display = eff.showAi ? "none" : "block";

  const floatBtn = $("floatAiBtn");
  if (floatBtn) {
    floatBtn.classList.toggle("toggle-on", Boolean(layout.aiFloating));
    floatBtn.setAttribute("aria-pressed", String(Boolean(layout.aiFloating)));
    floatBtn.dataset.icon = layout.aiFloating ? "sidebar" : "expand";
    const span = floatBtn.querySelector("span");
    if (span) span.textContent = layout.aiFloating ? "停靠栏" : "浮动窗";
    floatBtn.title = layout.aiFloating
      ? "将助手窗口停靠回右侧边栏默认版式"
      : "切换为可自由移动和放大缩放的浮动弹窗（默认停靠右侧栏）";
  }
  const maxBtn = $("maxAiFloatBtn");
  if (maxBtn) {
    maxBtn.hidden = !floatingAi;
    maxBtn.classList.toggle("toggle-on", Boolean(layout.aiMaximized));
    maxBtn.title = layout.aiMaximized ? "还原浮动窗口自定义尺寸" : "一键放大至宽屏审阅尺寸";
  }

  $("logDrawer").classList.toggle("expanded", Boolean(layout.logsExpanded));
  $("logToggleArrow").textContent = layout.logsExpanded ? "▾" : "▴";

  const visible = [];
  if (eff.showSidebar) visible.push(sidebar);
  if (!layout.swapped) {
    if (eff.showEditor) visible.push(editor);
    if (eff.showPreview) visible.push(preview);
    if (eff.showCompare) visible.push(compare);
  } else {
    if (eff.showPreview) visible.push(preview);
    if (eff.showCompare) visible.push(compare);
    if (eff.showEditor) visible.push(editor);
  }
  if (eff.showAi && !floatingAi) visible.push(ai);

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

  $("toggleSidebarBtn").classList.toggle("toggle-on", eff.showSidebar);
  $("toggleEditorBtn").classList.toggle("toggle-on", eff.showEditor);
  $("togglePreviewBtn").classList.toggle("toggle-on", eff.showPreview);
  $("swapLayoutBtn").classList.toggle("toggle-on", layout.swapped);
  $("toggleCompareBtn").classList.toggle("toggle-on", eff.showCompare);
  $("toggleAiBtn").classList.toggle("toggle-on", eff.showAi);
  for (const button of $("wideLayoutTools").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.classList.contains("toggle-on")));
  }
  const modeSeg = $("workspaceModeSeg");
  if (modeSeg) {
    const activeMode =
      (layout.workspaceMode || "auto") === "auto"
        ? eff.compactAuto
          ? "writing"
          : "full"
        : layout.workspaceMode;
    for (const btn of modeSeg.querySelectorAll("button[data-wsmode]")) {
      const on = btn.dataset.wsmode === activeMode;
      btn.classList.toggle("toggle-on", on);
      btn.setAttribute("aria-pressed", String(on));
    }
  }
  saveLayout();
}

window.addEventListener("resize", () => applyLayout());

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
  layout.workspaceMode = DEFAULT_LAYOUT.workspaceMode;
  layout.showSidebar = DEFAULT_LAYOUT.showSidebar;
  layout.showEditor = DEFAULT_LAYOUT.showEditor;
  layout.showPreview = DEFAULT_LAYOUT.showPreview;
  layout.showCompare = DEFAULT_LAYOUT.showCompare;
  layout.showAi = DEFAULT_LAYOUT.showAi;
  layout.uiFont = DEFAULT_LAYOUT.uiFont;
  layout.contentFont = DEFAULT_LAYOUT.contentFont;
  layout.sidebarWidth = DEFAULT_LAYOUT.sidebarWidth;
  layout.editorFlex = DEFAULT_LAYOUT.editorFlex;
  layout.previewFlex = DEFAULT_LAYOUT.previewFlex;
  layout.compareFlex = DEFAULT_LAYOUT.compareFlex;
  layout.aiFlex = DEFAULT_LAYOUT.aiFlex;
  layout.aiFloating = false;
  layout.aiMaximized = false;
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
