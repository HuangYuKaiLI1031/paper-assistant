async function loadWorkspaces() {
  const res = await fetch("/api/workspaces");
  const next = await res.json();
  if (!res.ok) throw Error(next.error || "无法载入论文目录");
  const changed = client.replacement(next);
  if (changed) {
    const draft = recoverDraft(changed.lostBinding);
    const proceed = await reviewDialog({
      title: "原工作区已移除或目录发生变化",
      note:
        "请先核对当前目录 " +
        changed.next.paperDir +
        "。旧草稿不会写入此目录。" +
        (draft ? "可先下载或复制原工作区的草稿。" : ""),
      draft,
      panes: draft ? [[draft.path, draft.content]] : [],
      accept: "打开此目录",
      cancel: "停止载入",
    });
    if (!proceed) {
      $("workbenchToolbar").inert = true;
      $("mainSplit").inert = true;
      $("compactNav").inert = true;
      throw Error("已停止载入。刷新页面可重新核对目录或取回草稿。");
    }
  }
  store = next;
  client.start(store);
  renderWorkspaceSelect();
}

let infoSerial = 0;
async function loadInfo(resetSelection = false) {
  const serial = ++infoSerial;
  const res = await fetch("/api/info?includeGit=0");
  const data = await res.json();
  if (serial !== infoSerial) return;
  if (!res.ok || data.workspace?.id !== store.activeId) throw Error(data.error || "工作区绑定不匹配");
  const prevWsId = state.workspace ? state.workspace.id : "";
  state.workspace = data.workspace;
  state.paperFolders = data.paperFolders || [];
  state.codeFolders = data.codeFolders || [];
  state.texFiles = data.texFiles || [];
  state.entryTex = data.entryTex;
  if (data.entryNotice && state.entryNotice !== data.entryNotice) showToast(data.entryNotice, "warn", 5000);
  state.entryNotice = data.entryNotice || "";
  state.bibFiles = data.bibFiles || [];
  state.mdFiles = data.mdFiles || [];
  state.pdfFiles = data.pdfFiles || [];
  state.assetFiles = data.assetFiles || [];
  state.codeFiles = data.codeFiles || [];
  if (data.paperConfig) {
    cfgState.paperConfig = data.paperConfig;
  }
  if (data.targetJournal !== undefined) {
    cfgState.targetJournal = data.targetJournal;
  }
  if (typeof data.highlightSpanCount === "number") {
    cfgState.highlightSpanCount = data.highlightSpanCount;
  }
  if (typeof data.corpusTotalCount === "number") {
    cfgState.corpusTotalCount = data.corpusTotalCount;
  }
  if (data.corpusNotice && data.corpusNotice !== cfgState.corpusNotice)
    showToast(data.corpusNotice, "warn", 8000);
  cfgState.corpusNotice = data.corpusNotice || "";
  const unreadable = [...(data.unreadable || []), ...(data.unreadableCode || [])].join("、");
  if (unreadable && unreadable !== state.unreadable)
    showToast("部分目录无法读取 " + unreadable, "warn", 6000);
  state.unreadable = unreadable;
  updateTopBarConfigAndHighlightBadges();
  void refreshGitOverviewSilent();

  $("paperDirText").textContent = state.workspace ? state.workspace.paperDir : "-";
  if (state.workspace && state.workspace.codeDir) {
    $("codeDirText").textContent = state.workspace.codeDir;
    $("copyCodeDirBtn").style.display = "inline-block";
    $("openCodeDirBtn").style.display = "inline-block";
  } else {
    $("codeDirText").textContent = "未关联（点上方「论文库」配置）";
    $("copyCodeDirBtn").style.display = "none";
    $("openCodeDirBtn").style.display = "none";
  }

  const snap = data.snapshot || null;

  if (resetSelection) {
    for (const viewer of pdfViewers) detachPdfViewer(viewer);
    for (const file of Object.keys(pdfLayoutMap)) delete pdfLayoutMap[file];
    state.activeFile = "";
    state.savedContent = "";
    state.activePdf = "";
    state.cmpPdf = "";
    state.cmpMd = "";
    $("editor").value = "";
    $("currentFile").textContent = "未选择文件";
    $("pdfFrame").src = "about:blank";
    $("cmpPdfFrame").src = "about:blank";
    updateLineNumbers();
    updateDirtyState();
  }

  // Restore per-workspace saved snapshot on initial boot or workspace switch
  const isWsSwitchOrInitial = resetSelection || !prevWsId;
  if (isWsSwitchOrInitial) {
    const restore = recoveryFile();
    if (restore && !(await openFile(restore.path, restore.scope))) {
      const draft = recoverDraft(state.workspace.binding);
      if (draft)
        await reviewDialog({
          title: "无法打开草稿对应的原文件",
          note: "文件可能已移动或删除。可下载或复制草稿，原文件不会被重建。",
          panes: [[draft.path, draft.content]],
          draft,
          accept: "继续浏览",
          cancel: "关闭",
        });
    }
    await applyWorkspaceSnapshot(
      restore && state.activeFile ? { ...snap, activeFile: "" } : snap,
      data.activeTasks || [],
    );
  }

  if (!state.activeFile && state.texFiles.length) {
    const preferredEntry = pickDefaultEntryTex();
    await openFile(preferredEntry || state.texFiles[0], "paper");
  } else if (!state.activeFile && state.mdFiles.length) {
    await openFile(state.mdFiles[0], "paper");
  }

  if (!state.activePdf && state.pdfFiles.length) {
    const entryStemPdf = pickDefaultEntryTex().replace(/\.tex$/i, ".pdf");
    openPdf(state.pdfFiles.includes(entryStemPdf) ? entryStemPdf : state.pdfFiles[0], false);
  }

  if (layout.showCompare && !state.cmpPdf && state.pdfFiles.length) {
    const second = state.pdfFiles.find((f) => f !== state.activePdf) || state.pdfFiles[0];
    openComparePdf(second);
  }
  renderLists();
}

let openNumber = 0;
async function openFile(relPath, scope = "paper") {
  const serial = ++openNumber;
  if (!relPath || !(await guardDraft()) || serial !== openNumber) return false;
  const res = await fetch("/api/file?scope=" + scope + "&path=" + encodeURIComponent(relPath));
  const data = await res.json();
  if (serial !== openNumber || state.isDirty || saving) return false;
  if (!res.ok || !data.version) {
    showToast(data.error || "文件载入失败", "err");
    return false;
  }
  state.activeFile = relPath;
  state.activeScope = scope;
  state.savedContent = normalizeLines(data.content || "");
  state.version = data.version;
  const local = readSessionJSON(draftId());
  const shouldRestore = typeof local?.content === "string" && local.content !== state.savedContent;
  if (shouldRestore) {
    state.version = local.version;
    showToast(
      local.version === data.version
        ? "已恢复本页未保存草稿"
        : "已恢复草稿。磁盘内容已变化，保存时请先合并。",
      "warn",
      4600,
    );
  }
  $("currentFile").textContent = (scope === "code" ? "[代码] " : "") + relPath;
  $("scopeBadge").textContent = scope === "code" ? "正在浏览关联代码" : "论文编辑模式";
  $("editor").value = shouldRestore ? local.content : state.savedContent;
  $("editor").scrollTop = 0;
  updateLineNumbers();
  updateDirtyState();
  renderLists();

  if (relPath.toLowerCase().endsWith(".md")) {
    if (!layout.showPreview) {
      layout.showPreview = true;
      applyLayout();
    }
    setPreviewMode("md");
  }
  selectPane("editorPane");
  return true;
}

function openPdf(relPath, switchTab = true) {
  state.activePdf = relPath;
  if (state.rawPdfMode) {
    $("pdfFrame").src = assetUrl(
      "/pdf/" + relPath.split("/").map(encodeURIComponent).join("/") + "?t=" + Date.now(),
    );
  } else {
    renderInteractivePdfInto("pdfInteractiveView", relPath, true);
  }
  if (switchTab) {
    if (!layout.showPreview) {
      layout.showPreview = true;
      applyLayout();
    }
    setPreviewMode("pdf");
    selectPane("previewPane");
  }
  renderLists();
}

async function compileCurrent(currentFile = false) {
  const target = currentFile
    ? state.activeScope === "paper"
      ? state.activeFile
      : ""
    : pickDefaultEntryTex();
  if (!/\.tex$/i.test(target)) {
    showToast("请先指定可编译的 TeX 主稿", "err");
    return;
  }
  if (!(await guardDraft())) return;
  $("compileFileBtn").disabled = true;
  $("compileBtn").disabled = true;
  setStatus("编译中 " + target + "...");
  $("logSummaryText").textContent =
    "◌ 正在运行 latexmk (" + $("engineSelect").value + ") 编译 " + target + "...";
  $("logs").innerHTML =
    "<div>Running latexmk (" + $("engineSelect").value + ") on " + escapeHtml(target) + "...</div>";

  try {
    const res = await fetch("/api/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texFile: target, currentFile, engine: $("engineSelect").value }),
    });
    const result = await res.json();
    const errs = result.errors || [result.error || "未返回编译日志"];
    const warns = result.warnings || [];
    const lines = [];

    if (result.success) {
      lines.push('<div class="log-ok">✓ 编译成功：' + escapeHtml(result.pdfPath || "") + "</div>");
      $("logSummaryText").textContent =
        "✓ 编译通过 · " + target + (warns.length ? " (" + warns.length + " 条警告，点击查看)" : " · 0 错误");
      if (result.generatedAt)
        lines.push(
          '<div class="log-ok">生成于 ' +
            escapeHtml(new Date(result.generatedAt).toLocaleString()) +
            " · 主稿版本 " +
            escapeHtml((result.sourceVersion || "").slice(0, 12)) +
            "</div>",
        );
      const unresolved = warns.some((w) =>
        /undefined (?:references|citations)|(?:Citation|Reference) .*undefined/i.test(w),
      );
      if (unresolved) $("logSummaryText").textContent += " · 仍有未解析的引用";
      setStatus(unresolved ? "已生成 PDF，仍有未解析的引用" : "编译成功", unresolved ? "warn" : "ok");
      showToast(
        unresolved ? "PDF 已生成，请检查未解析引用" : "已生成 " + target.replace(/\.tex$/i, ".pdf"),
        unresolved ? "warn" : "ok",
        3500,
      );
    } else {
      lines.push('<div class="log-err">✕ 编译失败（共 ' + errs.length + " 处错误）</div>");
      $("logSummaryText").textContent = "✕ 编译失败 · " + errs.length + " 处错误（已展开详情）";
      const previous = result.previousPdfPath ? "当前 PDF 是上次成功版本" : "没有本轮 PDF";
      lines.push('<div class="log-warn">' + previous + "</div>");
      $("logSummaryText").textContent += " · " + previous;
      setStatus("编译失败 · " + previous, "err");
      showToast("LaTeX 编译存在错误，请查看底部日志", "err");
      layout.logsExpanded = true;
      applyLayout();
    }
    for (const err of errs) {
      const where = diagnosticLocation(err, target, state.texFiles, state.workspace.paperDir);
      const link = where
        ? '<button type="button" class="mini-btn" data-log-file="' +
          escapeHtml(where.file) +
          '" data-log-line="' +
          where.line +
          '">定位 ' +
          escapeHtml(where.file) +
          " 第 " +
          where.line +
          " 行</button> "
        : "";
      lines.push('<div class="log-err">' + link + "[ERROR] " + escapeHtml(err) + "</div>");
    }
    for (const w of warns) lines.push('<div class="log-warn">[WARN] ' + escapeHtml(w) + "</div>");
    $("logs").innerHTML = lines.join("");
    for (const link of $("logs").querySelectorAll("button[data-log-file]")) {
      link.onclick = () => jumpToTexSnippet(link.dataset.logFile, "", Number(link.dataset.logLine));
    }

    await loadInfo(false);
    const expectedPdf = target.replace(/\.tex$/i, ".pdf");
    if (result.success && state.pdfFiles.includes(expectedPdf)) {
      openPdf(expectedPdf, true);
    }
  } catch (err) {
    setStatus("编译异常", "err");
    showToast("编译请求失败：" + String(err), "err");
  } finally {
    $("compileBtn").disabled = false;
    $("compileFileBtn").disabled = false;
  }
}
