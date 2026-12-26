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
      "\\usepackage{amsmath,graphicx,geometry}",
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
  const content = getTemplateContent($("newFileTemplate").value, relPath);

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
  layout.showSidebar = !layout.showSidebar;
  applyLayout();
};
$("toggleEditorBtn").onclick = () => {
  layout.showEditor = !layout.showEditor;
  applyLayout();
};
$("hideEditorBtn").onclick = () => {
  layout.showEditor = false;
  applyLayout();
};
$("togglePreviewBtn").onclick = () => {
  layout.showPreview = !layout.showPreview;
  applyLayout();
};
$("hidePreviewBtn").onclick = () => {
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
  layout.showCompare = !layout.showCompare;
  applyLayout();
  if (layout.showCompare) await setCompareMode(state.cmpMode);
};
$("closeCompareBtn").onclick = () => {
  if (compactScreen.matches) return selectPane("previewPane");
  layout.showCompare = false;
  if (!layout.showEditor && !layout.showPreview && !layout.showAi) layout.showPreview = true;
  applyLayout();
};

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
