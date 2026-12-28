// --- File / Folder / Upload Toolbar ---
function getTemplateContent(tpl, filePath) {
  const base = filePath.split("/").pop() || "Section";
  const title = base.replace(/\.[^.]+$/, "").replace(/[-_]/g, " ");
  if (tpl === "section") {
    return (
      "\\section{" +
      title +
      "}\n\\label{sec:" +
      title.toLowerCase().replace(/\s+/g, "-") +
      "}\n\nWrite content here.\n"
    );
  }
  if (tpl === "article") {
    return [
      "\\documentclass[11pt]{article}",
      "\\usepackage{amsmath,graphicx,booktabs,geometry}",
      "\\geometry{margin=1in}",
      "",
      "\\title{" + title + "}",
      "\\author{Author Name}",
      "\\date{\\today}",
      "",
      "\\begin{document}",
      "\\maketitle",
      "",
      "\\begin{abstract}",
      "Abstract text.",
      "\\end{abstract}",
      "",
      "\\section{Introduction}",
      "Introduction text.",
      "",
      "\\end{document}",
      "",
    ].join("\n");
  }
  if (tpl === "article-zh") {
    return [
      "\\documentclass[11pt]{article}",
      "\\usepackage[UTF8,fontset=fandol]{ctex}",
      "\\usepackage{amsmath,amssymb,graphicx,booktabs,geometry}",
      "\\geometry{a4paper,margin=2.4cm}",
      "",
      "\\title{" + title + "}",
      "\\author{作者姓名}",
      "\\date{\\today}",
      "",
      "\\begin{document}",
      "\\maketitle",
      "",
      "\\begin{abstract}",
      "在此填写中文摘要内容。",
      "\\end{abstract}",
      "",
      "\\section{引言}",
      "在此开始撰写正文（建议使用 XeLaTeX 编译）。",
      "",
      "\\end{document}",
      "",
    ].join("\n");
  }
  if (tpl === "outline-zh") {
    return [
      "# 论文写作大纲与中文草稿：" + title,
      "",
      "> 提示：在任意章节下写好中文大纲或中文段落后，**直接鼠标划词选中中文**，即可弹出「中文润色」与「翻译学术英文」，并一键插入大纲、中文正下方或对应 LaTeX 章节。",
      "",
      "## 逐节写作大纲与中文初稿",
      "",
      "### `main.tex` — Abstract / 摘要",
      "- **[背景]** 交代领域核心问题与实际场景价值。",
      "- **[痛点]** 指出当前主流方法在关键约束下的失效机制。",
      "- **[方法]** 一句话概括本文提出的核心机制。",
      "- **[结果]** 填入真实基准上的核心指标提升（待实测补充）。",
      "",
      "### `sections/introduction.tex` — Introduction / 引言 (`\\label{sec:intro}`)",
      "- **[背景铺垫]** ",
      "- **[研究空缺]** ",
      "- **[核心主张与贡献]** ",
      "",
      "### `sections/method.tex` — Method / 方法设计 (`\\label{sec:method}`)",
      "- **[总体架构]** ",
      "- **[核心模块与公式]** ",
      "",
      "### `sections/experiments.tex` — Experiments / 实验与分析 (`\\label{sec:exp}`)",
      "- **[实验设置与基线]** ",
      "- **[主实验与消融结论]** ",
      "",
      "### `sections/conclusion.tex` — Discussion & Limitations / 讨论与局限 (`\\label{sec:conclusion}`)",
      "- **[结论与诚实边界]** ",
      "",
    ].join("\n");
  }
  if (tpl === "review") {
    return "# Review Notes — " + title + "\n\n## Summary\n\n## Major Issues\n- \n\n## Minor Issues\n- \n";
  }
  return "";
}

$("newFileBtn").onclick = () => {
  $("newFileScope").disabled = !(state.workspace && state.workspace.codeDir);
  if (!state.workspace || !state.workspace.codeDir) $("newFileScope").value = "paper";
  $("newFilePath").value = "";
  $("newFileTemplate").value = "empty";
  $("newFileModal").classList.add("open");
  $("newFilePath").focus();
};
$("newFileCancelBtn").onclick = () => $("newFileModal").classList.remove("open");
$("newFileCreateBtn").onclick = async () => {
  const relPath = $("newFilePath").value.trim();
  if (!relPath || !(await guardDraft())) return;
  const scope = $("newFileScope").value;
  const tplChoice = $("newFileTemplate").value;
  const content = getTemplateContent(tplChoice, relPath);

  const res = await fetch("/api/file/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: relPath, scope, content }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    showToast(data.error || "新建文件失败", "err");
    return;
  }
  if (tplChoice === "article-zh") {
    $("engineSelect").value = "xelatex";
  }
  $("newFileModal").classList.remove("open");
  await loadInfo(false);
  if (!(await openFile(data.path, scope))) return;
  if (!layout.showEditor) {
    layout.showEditor = true;
    applyLayout();
  }
  showToast("已创建并打开 " + data.path, "ok");
};

$("newFolderBtn").onclick = () => {
  $("newFolderScope").disabled = !(state.workspace && state.workspace.codeDir);
  if (!state.workspace || !state.workspace.codeDir) $("newFolderScope").value = "paper";
  $("newFolderPath").value = "";
  $("newFolderModal").classList.add("open");
  $("newFolderPath").focus();
};
$("newFolderCancelBtn").onclick = () => $("newFolderModal").classList.remove("open");
$("newFolderCreateBtn").onclick = async () => {
  const relPath = $("newFolderPath").value.trim();
  if (!relPath) return;
  const scope = $("newFolderScope").value;
  const res = await fetch("/api/folder/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: relPath, scope }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    showToast(data.error || "新建目录失败", "err");
    return;
  }
  $("newFolderModal").classList.remove("open");
  await loadInfo(false);
  showToast("已创建目录 " + data.path, "ok");
};

function uploadFiles(path, files, fields) {
  const items = Array.from(files);
  if (!items.length || items.length > 64 || items.reduce((sum, f) => sum + f.size, 0) > 32 * 1024 ** 2)
    throw Error("请选择 1 至 64 个附件，合计不超过 32 MiB");
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  for (const f of items) body.append("files", f, f.name);
  return fetch(path, { method: "POST", body });
}

$("uploadFileBtn").onclick = () => {
  $("uploadScope").disabled = !(state.workspace && state.workspace.codeDir);
  if (!state.workspace || !state.workspace.codeDir) $("uploadScope").value = "paper";
  $("uploadInput").value = "";
  $("uploadModal").classList.add("open");
};
$("uploadCancelBtn").onclick = () => $("uploadModal").classList.remove("open");
$("uploadSubmitBtn").onclick = async () => {
  const fileList = $("uploadInput").files;
  if (!fileList || !fileList.length) return;
  $("uploadSubmitBtn").disabled = true;
  setStatus("上传中...");
  try {
    const res = await uploadFiles("/api/file/upload", fileList, {
      scope: $("uploadScope").value,
      subDir: $("uploadSubDir").value.trim(),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "上传失败");
    $("uploadModal").classList.remove("open");
    await loadInfo(false);
    setStatus("上传成功", "ok");
    showToast("成功上传 " + (data.uploaded || []).length + " 个文件", "ok");
  } catch (err) {
    setStatus("上传失败", "err");
    showToast(String(err), "err");
  } finally {
    $("uploadSubmitBtn").disabled = false;
  }
};

$("deleteActiveFileBtn").onclick = () => {
  if (!state.activeFile) {
    showToast("请先在左侧选择一个要删除的文件", "warn");
    return;
  }
  deleteFileByPath(state.activeFile, state.activeScope);
};

// --- PDF Zoom & Raw Mode ---
$("pdfZoomOutBtn").onclick = () => {
  state.pdfZoom = Math.max(0.55, Number((state.pdfZoom - 0.1).toFixed(2)));
  applyZoomToContainer($("pdfInteractiveView"));
  applyZoomToContainer($("cmpPdfInteractiveView"));
};
$("pdfZoomInBtn").onclick = () => {
  state.pdfZoom = Math.min(2.2, Number((state.pdfZoom + 0.1).toFixed(2)));
  applyZoomToContainer($("pdfInteractiveView"));
  applyZoomToContainer($("cmpPdfInteractiveView"));
};
$("pdfZoomResetBtn").onclick = () => {
  state.pdfZoom = 1.0;
  applyZoomToContainer($("pdfInteractiveView"));
  applyZoomToContainer($("cmpPdfInteractiveView"));
};
$("toggleRawPdfBtn").onclick = () => {
  state.rawPdfMode = !state.rawPdfMode;
  setPreviewMode("pdf");
  if (state.activePdf) openPdf(state.activePdf, false);
  showToast(state.rawPdfMode ? "已切换至浏览器原生 PDF 控件" : "已切换至可划词 AI 交互 PDF 视图", "ok", 2000);
};

// --- Layout Controls ---
$("toggleSidebarBtn").onclick = () => {
  const cur = getEffectivePaneVisibility().showSidebar;
  promoteAutoLayoutToCustom();
  layout.showSidebar = !cur;
  applyLayout();
};
$("toggleEditorBtn").onclick = () => {
  const cur = getEffectivePaneVisibility().showEditor;
  promoteAutoLayoutToCustom();
  layout.showEditor = !cur;
  applyLayout();
};
$("hideEditorBtn").onclick = () => {
  promoteAutoLayoutToCustom();
  layout.showEditor = false;
  applyLayout();
};
$("togglePreviewBtn").onclick = () => {
  const cur = getEffectivePaneVisibility().showPreview;
  promoteAutoLayoutToCustom();
  layout.showPreview = !cur;
  applyLayout();
};
$("hidePreviewBtn").onclick = () => {
  promoteAutoLayoutToCustom();
  layout.showPreview = false;
  if (!layout.showEditor && !layout.showCompare && !layout.showAi) layout.showEditor = true;
  applyLayout();
};
function toggleSwap() {
  layout.swapped = !layout.swapped;
  applyLayout();
  showToast(
    layout.swapped ? "布局已互换：预览在左 · 源码在右" : "布局已还原：源码在左 · 预览在右",
    "ok",
    1800,
  );
}
$("swapLayoutBtn").onclick = toggleSwap;
$("swapFromEditorBtn").onclick = toggleSwap;

$("toggleCompareBtn").onclick = async () => {
  const cur = getEffectivePaneVisibility().showCompare;
  promoteAutoLayoutToCustom();
  layout.showCompare = !cur;
  applyLayout();
  if (layout.showCompare) await setCompareMode(state.cmpMode);
};
$("closeCompareBtn").onclick = () => {
  if (compactScreen.matches) return selectPane("previewPane");
  promoteAutoLayoutToCustom();
  layout.showCompare = false;
  if (!layout.showEditor && !layout.showPreview && !layout.showAi) layout.showPreview = true;
  applyLayout();
};

// --- Task Workspace Modes & Command Search (B02) ---
function setWorkspaceTaskMode(mode, silent = false) {
  const ed = $("editor");
  const hadEditorFocus = document.activeElement === ed;
  const edSnap = {
    selStart: ed.selectionStart,
    selEnd: ed.selectionEnd,
    selDir: ed.selectionDirection || "none",
    scrollTop: ed.scrollTop,
    scrollLeft: ed.scrollLeft,
  };
  const pdfBox = $("pdfInteractiveView");
  const pdfScrollTop = pdfBox ? pdfBox.scrollTop : 0;

  layout.workspaceMode = mode;
  if (mode === "ideation") {
    layout.showSidebar = false;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = true;
    layout.editorFlex = 0.88;
    layout.previewFlex = 0.92;
    layout.aiFlex = 1.15;
    if (state.previewMode === "img" && state.activePdf) setPreviewMode("pdf");
    switchAiSubTab("ideation");
    if (compactScreen.matches) selectPane("aiPane");
  } else if (mode === "writing") {
    layout.showSidebar = false;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = false;
    layout.editorFlex = 1.08;
    layout.previewFlex = 1.0;
    if (state.previewMode === "img" && state.activePdf) setPreviewMode("pdf");
    if (compactScreen.matches) selectPane("editorPane");
  } else if (mode === "figure") {
    layout.showSidebar = false;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = true;
    layout.editorFlex = 0.92;
    layout.previewFlex = 1.15;
    switchAiSubTab("illustrator");
    if (!pdfPick && state.previewMode !== "img") setPreviewMode("img");
    if (compactScreen.matches) selectPane("previewPane");
  } else if (mode === "review") {
    layout.showSidebar = false;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = true;
    layout.editorFlex = 0.95;
    layout.previewFlex = 1.05;
    if (state.previewMode === "img" && state.activePdf) setPreviewMode("pdf");
    switchAiSubTab("review");
    if (compactScreen.matches) selectPane("aiPane");
  } else if (mode === "submission") {
    layout.showSidebar = false;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = true;
    layout.editorFlex = 0.92;
    layout.previewFlex = 1.03;
    if (state.previewMode === "img" && state.activePdf) setPreviewMode("pdf");
    switchAiSubTab("submission");
    if (compactScreen.matches) selectPane("aiPane");
  } else {
    layout.workspaceMode = mode === "auto" ? "auto" : "full";
    layout.showSidebar = true;
    layout.showEditor = true;
    layout.showPreview = true;
    layout.showCompare = false;
    layout.showAi = true;
    layout.editorFlex = DEFAULT_LAYOUT.editorFlex;
    layout.previewFlex = DEFAULT_LAYOUT.previewFlex;
    layout.aiFlex = DEFAULT_LAYOUT.aiFlex;
    if (state.previewMode === "img" && state.activePdf && !state.activeImage) setPreviewMode("pdf");
    if (compactScreen.matches) selectPane("editorPane");
  }

  applyLayout();
  updateLineNumbers();
  syncWritingQuickBarVisibility();

  try {
    ed.setSelectionRange(edSnap.selStart, edSnap.selEnd, edSnap.selDir);
  } catch {}
  ed.scrollTop = edSnap.scrollTop;
  ed.scrollLeft = edSnap.scrollLeft;
  if (pdfBox && state.previewMode === "pdf") {
    pdfBox.scrollTop = pdfScrollTop;
  }
  if (hadEditorFocus && layout.showEditor && (!compactScreen.matches || singlePane === "editorPane")) {
    ed.focus({ preventScroll: true });
    ed.scrollTop = edSnap.scrollTop;
  }
  requestAnimationFrame(() => {
    ed.scrollTop = edSnap.scrollTop;
    paintLineNumbers();
    if (pdfBox && state.previewMode === "pdf") pdfBox.scrollTop = pdfScrollTop;
  });

  if (!silent) {
    const labels = {
      ideation: "构思模式（5 步多轮对话定方向、假设翻转、核心图表骨架与逐节论文大纲）",
      writing: "写作模式（宽屏源码 + PDF + 顶部写作工具栏：锦囊/提纲/术语/引用证据/三线表/AI 助写）",
      figure: "图表模式（插图预览与绘图修改助手）",
      review: "审阅模式（源码、PDF R1 标记与审阅队列联动）",
      submission: "投稿与返修工作台（合规核查 · 交付包 · 投稿材料 · 返修三件套 · Agent 助手）",
      full: "标准四栏高级布局",
      auto: "自适应布局",
    };
    showToast("已切换至 " + (labels[mode] || mode), "ok", 2100);
  }
}

function updateWritingQuickWordCount() {
  const pill = $("wqWordCountPill");
  const ed = $("editor");
  if (!pill || !ed) return;
  const raw =
    ed.selectionEnd > ed.selectionStart ? ed.value.slice(ed.selectionStart, ed.selectionEnd) : ed.value;
  const plain = raw
    .replace(/%[^\n]*/g, " ")
    .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, " ")
    .replace(/[{}~$^&_]/g, " ");
  const cjk = (plain.match(/[\u4e00-\u9fa5]/g) || []).length;
  const en = (plain.replace(/[\u4e00-\u9fa5]/g, " ").match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || [])
    .length;
  const total = cjk + en;
  pill.textContent = (ed.selectionEnd > ed.selectionStart ? "选区 " : "") + total + " 词";
}

function syncWritingQuickBarVisibility() {
  const bar = $("writingQuickBar");
  if (!bar) return;
  const show = layout.workspaceMode === "writing";
  bar.hidden = !show;
  if (show) {
    updateWritingQuickWordCount();
    if (typeof updateContextualWritingGuidePill === "function") updateContextualWritingGuidePill();
  }
}

let wqWordCountTimer = 0;
$("editor").addEventListener("input", () => {
  if (!$("writingQuickBar") || $("writingQuickBar").hidden) return;
  clearTimeout(wqWordCountTimer);
  wqWordCountTimer = setTimeout(updateWritingQuickWordCount, 180);
});
$("editor").addEventListener("select", () => {
  if ($("writingQuickBar") && !$("writingQuickBar").hidden) updateWritingQuickWordCount();
});

async function openToolsAtTab(tab) {
  await $("openToolsBtn").onclick();
  switchToolsTab(tab);
}
if ($("wqOutlineBtn")) {
  $("wqOutlineBtn").onclick = () => void openToolsAtTab("outline");
}
if ($("wqNotationBtn")) {
  $("wqNotationBtn").onclick = async () => {
    await openToolsAtTab("notation");
    if ($("toolNotationRunBtn")) $("toolNotationRunBtn").click();
  };
}
if ($("wqEvidenceBtn")) {
  $("wqEvidenceBtn").onclick = () => void openToolsAtTab($("toolPanelEvidence") ? "evidence" : "bib");
}
if ($("wqTableBtn")) {
  $("wqTableBtn").onclick = () => void openToolsAtTab("table");
}
if ($("wqZhBridgeBtn")) {
  $("wqZhBridgeBtn").onclick = () => {
    if (typeof triggerEditorZhBridgeQuickAction === "function") {
      triggerEditorZhBridgeQuickAction("assist_write");
    }
  };
}
if ($("wqAiPolishBtn")) {
  $("wqAiPolishBtn").onclick = () => {
    const ed = $("editor");
    const sel = ed.value.slice(ed.selectionStart, ed.selectionEnd).trim();
    const prompt = sel
      ? "请按当前目标期刊的写作风格润色以下 LaTeX 选段，严格保留所有数值、单位、\\cite、\\ref 与数学公式不变：\n\n" +
        sel.slice(0, 2400)
      : "请按当前目标期刊风格润色我当前打开的 LaTeX 章节草稿，重点提升学术地道性与句间衔接，严格保留数值、公式和引用不变。";
    switchAiSubTab("chat");
    if (!layout.showAi) toggleAiPane(true);
    $("aiInput").value = prompt;
    $("aiInput").focus();
    showToast("已将润色上下文填入写作对话助手（按 Enter 发送）", "ok", 2200);
  };
}
if ($("wqAiLogicBtn")) {
  $("wqAiLogicBtn").onclick = () => {
    switchAiSubTab("chat");
    if (!layout.showAi) toggleAiPane(true);
    $("aiInput").value =
      "请对照当前论文的摘要、研究空缺、核心主张和实验结果，检查论证逻辑是否闭环、是否存在缺少证据支撑的结论，并指出最需要补强或收紧的段落。";
    $("aiInput").focus();
    showToast("已填入逻辑与摘要一致性诊断提示（按 Enter 发送）", "ok", 2200);
  };
}

if ($("wsModeIdeationBtn")) {
  $("wsModeIdeationBtn").onclick = () => {
    recordRecentTask("mode:ideation", "切换至构思模式");
    setWorkspaceTaskMode("ideation");
  };
}
$("wsModeWritingBtn").onclick = () => {
  recordRecentTask("mode:writing", "切换至写作模式");
  setWorkspaceTaskMode("writing");
};
$("wsModeFigureBtn").onclick = () => {
  recordRecentTask("mode:figure", "切换至图表模式");
  setWorkspaceTaskMode("figure");
};
$("wsModeReviewBtn").onclick = () => {
  recordRecentTask("mode:review", "切换至审阅模式");
  setWorkspaceTaskMode("review");
};
$("wsModeSubBtn").onclick = () => {
  recordRecentTask("mode:submission", "切换至投稿与返修模式");
  setWorkspaceTaskMode("submission");
};
$("wsModeFullBtn").onclick = () => {
  recordRecentTask("mode:full", "恢复标准四栏高级布局");
  setWorkspaceTaskMode("full");
};

const RECENT_TASKS_KEY = "pa_recent_tasks_v1";
function loadRecentTasks() {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_TASKS_KEY) || "[]");
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.id === "string") : [];
  } catch {
    return [];
  }
}
function recordRecentTask(id, label) {
  try {
    const prev = loadRecentTasks().filter((x) => x.id !== id);
    prev.unshift({ id, label: label || id, ts: Date.now() });
    localStorage.setItem(RECENT_TASKS_KEY, JSON.stringify(prev.slice(0, 6)));
  } catch {}
}

let cmdActiveIdx = 0;
let cmdRenderedActions = [];

function getCommandRegistry() {
  const cmds = [
    {
      id: "mode:ideation",
      group: "工作区模式",
      label: "切换至构思模式（多轮对话定方向、图表骨架与逐节大纲）",
      keywords: "ideation outline 构思 选题 灵感 大纲 假设翻转 bit-flip",
      run: () => setWorkspaceTaskMode("ideation"),
    },
    {
      id: "draft:ai-assist",
      group: "AI 写作辅助",
      label: "打开 Markdown AI 写作辅助（基于选段提示词扩写/改写/续写）",
      keywords: "ai assist write expand rewrite markdown 辅助写作 扩写 改写 续写 提示词",
      run: () => {
        if (typeof triggerEditorZhBridgeQuickAction === "function") {
          triggerEditorZhBridgeQuickAction("assist_write");
        }
      },
    },
    {
      id: "draft:zh-to-en",
      group: "AI 写作辅助",
      label: "中文大纲/段落 → 翻译为学术英文 LaTeX 并选择插入位置",
      keywords: "chinese translate english latex outline markdown 中文 大纲 草稿 翻译 英文 落稿 插入",
      run: () => {
        if (typeof triggerEditorZhBridgeQuickAction === "function") {
          triggerEditorZhBridgeQuickAction("translate_en");
        }
      },
    },
    {
      id: "draft:zh-polish",
      group: "AI 写作辅助",
      label: "中文大纲/段落 → 中文学术润色（支持默认润色或自定义命令）",
      keywords: "chinese polish expand outline markdown 中文 润色 扩写 大纲 草稿",
      run: () => {
        if (typeof triggerEditorZhBridgeQuickAction === "function") {
          triggerEditorZhBridgeQuickAction("polish_zh");
        }
      },
    },
    {
      id: "mode:writing",
      group: "工作区模式",
      label: "切换至写作模式（宽屏源码 + PDF）",
      keywords: "writing 写作 专注 宽屏 收起侧栏",
      run: () => setWorkspaceTaskMode("writing"),
    },
    {
      id: "mode:figure",
      group: "工作区模式",
      label: "切换至图表模式（插图检视 + 绘图助手）",
      keywords: "figure 图表 插图 绘图 illustrator",
      run: () => setWorkspaceTaskMode("figure"),
    },
    {
      id: "mode:review",
      group: "工作区模式",
      label: "切换至审阅模式（全文审阅队列 + R1 标记）",
      keywords: "review 审阅 修改 批注 R1",
      run: () => setWorkspaceTaskMode("review"),
    },
    {
      id: "mode:submission",
      group: "工作区模式",
      label: "切换至投稿与返修模式（合规核查 · 匿名包 · 材料 · 返修三件套）",
      keywords: "submission 投稿 返修 合规 检查 匿名 材料 回复信",
      run: () => setWorkspaceTaskMode("submission"),
    },
    {
      id: "sub:preflight",
      group: "投稿与返修",
      label: "运行投稿前可解释规则核查",
      keywords: "preflight 投稿 规则 页数 模板 边界 核查",
      run: () => {
        setWorkspaceTaskMode("submission", true);
        onOpenSubmissionTab("preflight");
        void runUiSubmissionPreflight(false);
      },
    },
    {
      id: "sub:bundle",
      group: "投稿与返修",
      label: "检查五面匿名交付包与离线副本重建",
      keywords: "bundle anonymous 匿名 假名 交付包 bbl 副本重建",
      run: () => {
        setWorkspaceTaskMode("submission", true);
        onOpenSubmissionTab("bundle");
      },
    },
    {
      id: "sub:materials",
      group: "投稿与返修",
      label: "核对投稿材料清单与作者确认 AI 使用声明",
      keywords: "materials ai highlights cover letter 材料 亮点 声明",
      run: () => {
        setWorkspaceTaskMode("submission", true);
        onOpenSubmissionTab("materials");
      },
    },
    {
      id: "sub:revision",
      group: "投稿与返修",
      label: "打开返修意见子问题拆分与三件套同步导出",
      keywords: "revision rebuttal response 返修 审稿意见 回复信 清稿 标记稿",
      run: () => {
        setWorkspaceTaskMode("submission", true);
        onOpenSubmissionTab("revision");
      },
    },
    {
      id: "mode:full",
      group: "工作区模式",
      label: "恢复标准四栏高级布局",
      keywords: "full 四栏 标准 高级 恢复默认布局",
      run: () => setWorkspaceTaskMode("full"),
    },
    {
      id: "act:save",
      group: "常用操作",
      label: "保存当前文件",
      hint: "Ctrl+S",
      keywords: "save 保存 写入",
      run: () => $("saveBtn").click(),
    },
    {
      id: "act:compile",
      group: "常用操作",
      label: "保存并编译主稿 PDF",
      hint: "Ctrl+Enter",
      keywords: "compile build pdf 编译 主稿",
      run: () => $("compileBtn").click(),
    },
    {
      id: "act:float-ai",
      group: "常用操作",
      label: layout.aiFloating ? "将 AI 助手窗停靠回右侧默认栏" : "将 AI 助手窗弹出为可缩放自由浮动窗",
      keywords: "float dock ai 浮动窗 停靠 弹窗 放大 助手",
      run: () => $("floatAiBtn").click(),
    },
    {
      id: "act:toggle-r1",
      group: "常用操作",
      label: layout.showPdfReviewMarks
        ? "隐藏 PDF 上的 Agent 审阅建议标记 (R1)"
        : "显示 PDF 上的 Agent 审阅建议标记 (R1)",
      keywords: "r1 mark pdf agent 建议 标记 显示 隐藏",
      run: () => $("togglePdfReviewMarksBtn").click(),
    },
    {
      id: "act:toggle-sidebar",
      group: "常用操作",
      label: "展开 / 收起左侧文件目录栏",
      keywords: "sidebar tree 目录 文件栏 侧栏",
      run: () => $("toggleSidebarBtn").click(),
    },
    {
      id: "tool:guides",
      group: "学术工具",
      label: "打开学术写作与科研绘图精华锦囊（各章节要诀 + 绘图十诫）",
      keywords: "guide tutorial cars ccc 锦囊 教程 摘要 引言 方法 绘图 十诫",
      run: () => {
        if (typeof openAcademicGuidesModal === "function") void openAcademicGuidesModal("all", "");
      },
    },
    {
      id: "tool:outline",
      group: "学术工具",
      label: "打开反向提纲与贡献证据对照",
      keywords: "outline 反向提纲 段落 段意 贡献 证据 摘要",
      run: async () => {
        await $("openToolsBtn").onclick();
        if (document.querySelector('#toolsTabSeg [data-ttab="outline"]')) {
          switchToolsTab("outline");
        }
      },
    },
    {
      id: "tool:notation",
      group: "学术工具",
      label: "扫描全文缩写、期刊引用规范与数学符号",
      keywords: "notation acronym 缩写 术语 符号 一致性",
      run: async () => {
        await $("openToolsBtn").onclick();
        switchToolsTab("notation");
      },
    },
    {
      id: "tool:table",
      group: "学术工具",
      label: "实验数据转 Booktabs 三线表",
      keywords: "table csv booktabs 三线表 表格 数据",
      run: async () => {
        await $("openToolsBtn").onclick();
        switchToolsTab("table");
      },
    },
    {
      id: "tool:bib",
      group: "学术工具",
      label: "文献题录与撤稿索引核验",
      keywords: "bib citation reference 文献 撤稿 核验",
      run: async () => {
        await $("openToolsBtn").onclick();
        switchToolsTab("bib");
      },
    },
    {
      id: "tool:evidence",
      group: "学术工具",
      label: "打开论断原文证据绑定与引用撤稿监控",
      keywords: "evidence claim citation 论断 证据 页码 原文",
      run: async () => {
        await $("openToolsBtn").onclick();
        if ($("toolPanelEvidence")) switchToolsTab("evidence");
      },
    },
    {
      id: "tool:plot",
      group: "学术工具",
      label: "打开免 Illustrator 本地可复现科研制图 (SVG/PDF)",
      keywords: "plot chart svg figure 可复现 制图 折线 柱状 散点 箱线",
      run: async () => {
        await $("openToolsBtn").onclick();
        if ($("toolPanelPlot")) switchToolsTab("plot");
      },
    },
    {
      id: "p2:zotero",
      group: "扩展生态 P2",
      label: "Zotero 本地只读连接与 BibTeX/CSL-JSON 对照导入",
      keywords: "zotero csl bibtex import 文献 导入 只读",
      run: () => openP2ToolTab("zotero"),
    },
    {
      id: "p2:workbook",
      group: "扩展生态 P2",
      label: "XLSX 工作簿无宏导入与分析记录",
      keywords: "xlsx excel workbook 工作簿 表格 隐藏行 公式",
      run: () => openP2ToolTab("workbook"),
    },
    {
      id: "p2:scripts",
      group: "扩展生态 P2",
      label: "Python/R/Quarto/Notebook 数据脚本关联与复现",
      keywords: "script python r quarto notebook 脚本 复现 种子",
      run: () => openP2ToolTab("scripts"),
    },
    {
      id: "p2:checklist",
      group: "扩展生态 P2",
      label: "研究类型专用检查表（CLAIM / NeurIPS / TRIPOD / PRISMA / STROBE）",
      keywords: "checklist claim neurips tripod prisma strobe 检查表 报告规范",
      run: () => openP2ToolTab("checklist"),
    },
    {
      id: "p2:collab",
      group: "扩展生态 P2",
      label: "导师与合作者离线审阅包导出与多评阅人批注合并",
      keywords: "collaborator advisor review packet 合作者 导师 审阅包",
      run: () => openP2ToolTab("collab"),
    },
    {
      id: "p2:chinese",
      group: "扩展生态 P2",
      label: "中文期刊与学位论文配置（GB/T 7714—2015/2025）",
      keywords: "chinese thesis gbt 7714 中文 学位论文 期刊 双语",
      run: () => openP2ToolTab("chinese"),
    },
    {
      id: "p2:venues",
      group: "扩展生态 P2",
      label: "多刊会选刊与转投成本并排比较",
      keywords: "venue transfer compare 选刊 转投 比较",
      run: () => openP2ToolTab("venues"),
    },
    {
      id: "p2:proof",
      group: "扩展生态 P2",
      label: "出版社校样核查与只读研究归档 (SHA-256)",
      keywords: "proof archive doi 校样 负号 图例 归档",
      run: () => openP2ToolTab("proof"),
    },
    {
      id: "act:journal",
      group: "投稿与版本",
      label: "设置目标期刊、投稿阶段与稿件类型",
      keywords: "journal venue 目标期刊 投稿 页数 模板",
      run: () => $("openJournalQuickBtn").click(),
    },
    {
      id: "act:git",
      group: "投稿与版本",
      label: "打开 Git 论文版本时间线与红蓝对比",
      keywords: "git version diff 版本 历史 对比 回退",
      run: () => $("gitVersionBtn").click(),
    },
    {
      id: "act:corpus",
      group: "投稿与版本",
      label: "打开学术参考库与目标期刊写作风格提炼",
      keywords: "corpus arxiv reference style 参考库 文献 风格 提炼",
      run: () => $("openCorpusBtn")?.click(),
    },
    {
      id: "act:workspaces",
      group: "入门与环境",
      label: "打开论文库与多工作区管理",
      keywords: "workspace library 论文库 目录 切换 关联代码",
      run: () => $("manageWsBtn")?.click(),
    },
    {
      id: "act:scheduler",
      group: "入门与环境",
      label: "打开后台任务调度与 Token 省流统计",
      keywords: "scheduler task token 调度 队列 省流 统计",
      run: () => $("schedulerHubBtn")?.click(),
    },
    {
      id: "act:env-check",
      group: "入门与环境",
      label: "运行本地环境能力自检（TeX / Poppler / Orca / Git）",
      keywords: "env check 环境 自检 poppler xelatex orca",
      run: () => $("starterEnvBtn").click(),
    },
    {
      id: "act:starter-en",
      group: "入门与环境",
      label: "新建离线英文示例论文工作区",
      keywords: "starter sample english 英文 示例 新建",
      run: () => $("wsStarterEnBtn").click(),
    },
    {
      id: "act:starter-zh",
      group: "入门与环境",
      label: "新建离线中文示例论文工作区 (XeLaTeX + ctex)",
      keywords: "starter sample chinese 中文 示例 新建 ctex",
      run: () => $("wsStarterZhBtn").click(),
    },
  ];

  const seenFiles = new Set();
  const pushFileCmd = (f, scope) => {
    const key = scope + ":" + f;
    if (!f || seenFiles.has(key)) return;
    seenFiles.add(key);
    cmds.push({
      id: "file:" + key,
      group: scope === "code" ? "关联代码文件" : "论文项目文件",
      label: (scope === "code" ? "[代码] " : "") + f,
      hint: "打开文件",
      keywords: f.toLowerCase(),
      run: () => {
        if (scope === "paper" && isFigureFile(f)) openFigurePreview(f, scope, true);
        else if (scope === "paper" && f.toLowerCase().endsWith(".pdf")) openPdf(f, true);
        else handleAssetOrTextClick(f, scope);
      },
    });
  };
  for (const f of state.texFiles || []) pushFileCmd(f, "paper");
  for (const f of state.bibFiles || []) pushFileCmd(f, "paper");
  for (const f of state.mdFiles || []) pushFileCmd(f, "paper");
  for (const f of (state.pdfFiles || []).slice(0, 30)) pushFileCmd(f, "paper");
  for (const f of (state.assetFiles || []).slice(0, 60)) pushFileCmd(f, "paper");
  for (const f of (state.codeFiles || []).slice(0, 60)) pushFileCmd(f, "code");
  return cmds;
}

function renderCommandPaletteList() {
  const q = $("cmdPaletteInput").value.trim().toLowerCase();
  const listEl = $("cmdPaletteList");
  const all = getCommandRegistry();
  const byId = new Map(all.map((c) => [c.id, c]));
  const recents = loadRecentTasks();
  $("cmdPaletteClearRecentBtn").hidden = recents.length === 0;

  cmdRenderedActions = [];
  let html = "";

  const appendSection = (title, items) => {
    if (!items.length) return;
    html += '<div class="cmd-group-title">' + escapeHtml(title) + "</div>";
    for (const item of items) {
      const idx = cmdRenderedActions.length;
      cmdRenderedActions.push(item);
      html +=
        '<button type="button" role="option" class="cmd-item' +
        (idx === cmdActiveIdx ? " is-active" : "") +
        '" aria-selected="' +
        String(idx === cmdActiveIdx) +
        '" data-cmd-idx="' +
        idx +
        '">' +
        '<span class="cmd-item-label">' +
        escapeHtml(item.label) +
        "</span>" +
        (item.hint ? '<span class="cmd-item-hint">' + escapeHtml(item.hint) + "</span>" : "") +
        "</button>";
    }
  };

  if (!q) {
    const recentItems = recents.map((r) => byId.get(r.id)).filter(Boolean);
    if (recentItems.length) appendSection("最近任务", recentItems);
    const nonFile = all.filter((c) => !c.id.startsWith("file:"));
    const groups = new Map();
    for (const c of nonFile) {
      if (!groups.has(c.group)) groups.set(c.group, []);
      groups.get(c.group).push(c);
    }
    for (const [g, items] of groups) appendSection(g, items);
  } else {
    const tokens = q.split(/\s+/).filter(Boolean);
    const matched = all
      .filter((c) => {
        const hay = (c.label + " " + (c.keywords || "") + " " + c.group).toLowerCase();
        return tokens.every((t) => hay.includes(t));
      })
      .slice(0, 32);
    if (!matched.length) {
      listEl.innerHTML =
        '<div class="empty-hint" style="padding:18px;text-align:center;">未找到匹配的命令或文件</div>';
      return;
    }
    if (cmdActiveIdx >= matched.length) cmdActiveIdx = 0;
    appendSection("匹配结果 (" + matched.length + ")", matched);
  }

  if (cmdActiveIdx >= cmdRenderedActions.length) cmdActiveIdx = 0;
  listEl.innerHTML = html;
  for (const btn of listEl.querySelectorAll("button[data-cmd-idx]")) {
    btn.onclick = () => executeCommandAtIndex(Number(btn.dataset.cmdIdx));
  }
  const activeEl = listEl.querySelector("button.cmd-item.is-active");
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

function executeCommandAtIndex(idx) {
  const item = cmdRenderedActions[idx];
  if (!item) return;
  recordRecentTask(item.id, item.label);
  $("commandPaletteModal").classList.remove("open");
  item.run();
}

function openCommandPalette() {
  cmdActiveIdx = 0;
  $("cmdPaletteInput").value = "";
  $("commandPaletteModal").classList.add("open");
  renderCommandPaletteList();
  $("cmdPaletteInput").focus();
}

$("cmdPaletteBtn").onclick = openCommandPalette;
$("cmdPaletteCloseBtn").onclick = () => $("commandPaletteModal").classList.remove("open");
$("cmdPaletteClearRecentBtn").onclick = () => {
  try {
    localStorage.removeItem(RECENT_TASKS_KEY);
  } catch {}
  cmdActiveIdx = 0;
  renderCommandPaletteList();
};
$("cmdPaletteInput").addEventListener("input", () => {
  cmdActiveIdx = 0;
  renderCommandPaletteList();
});
$("cmdPaletteInput").addEventListener("keydown", (e) => {
  if (!cmdRenderedActions.length) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx + 1) % cmdRenderedActions.length;
    renderCommandPaletteList();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    cmdActiveIdx = (cmdActiveIdx - 1 + cmdRenderedActions.length) % cmdRenderedActions.length;
    renderCommandPaletteList();
  } else if (e.key === "Enter") {
    e.preventDefault();
    executeCommandAtIndex(cmdActiveIdx);
  }
});

$("cmpTabPdf").onclick = () => setCompareMode("pdf");
$("cmpTabMd").onclick = () => setCompareMode("md");
$("cmpPdfSelect").onchange = (e) => openComparePdf(e.target.value);
$("cmpMdSelect").onchange = (e) => loadCompareMarkdown(e.target.value);
$("cmpRefreshBtn").onclick = () => {
  if (state.cmpMode === "pdf" && state.cmpPdf) openComparePdf(state.cmpPdf);
  else if (state.cmpMode === "md" && state.cmpMd) loadCompareMarkdown(state.cmpMd);
};
$("popoutPdfBtn").onclick = () => popoutPdf(state.activePdf);
$("cmpPopoutBtn").onclick = () => popoutPdf(state.cmpPdf);
