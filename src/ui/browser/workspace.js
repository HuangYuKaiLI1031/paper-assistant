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

  $("paperDirText").textContent = state.workspace ? formatPathDisplay(state.workspace.paperDir, 38) : "-";
  $("paperDirText").title = state.workspace ? state.workspace.paperDir : "";
  if (state.workspace && state.workspace.codeDir) {
    $("codeDirText").textContent = formatPathDisplay(state.workspace.codeDir, 30);
    $("codeDirText").title = state.workspace.codeDir;
    $("copyCodeDirBtn").style.display = "inline-block";
    $("openCodeDirBtn").style.display = "inline-block";
  } else {
    $("codeDirText").textContent = "未关联（点「论文库」配置）";
    $("codeDirText").title = "可关联实验代码仓库以供智能体核对公式、配置与超参数";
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
    state.pipeline = makeInitialPipeline();
    syncStalePdfBanner();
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
    if (typeof resetIdeationStateForWorkspaceSwitch === "function") {
      resetIdeationStateForWorkspaceSwitch();
    }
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
  } else if (!state.activePdf && !state.rawPdfMode) {
    void renderInteractivePdfInto("pdfInteractiveView", "", false);
  }

  if (layout.showCompare && !state.cmpPdf && state.pdfFiles.length) {
    const second = state.pdfFiles.find((f) => f !== state.activePdf) || state.pdfFiles[0];
    openComparePdf(second);
  }
  const guide = $("emptyProjectGuide");
  if (guide) {
    const isEmptyPaper = state.texFiles.length === 0 && state.mdFiles.length === 0;
    guide.hidden = !isEmptyPaper;
  }
  renderLists();
}

async function openEnvironmentSelfCheckModal() {
  const modal = $("envCheckModal");
  if (!modal) return;
  modal.classList.add("open");
  $("envSummaryBanner").textContent = "正在检测本机编写、TeX/Poppler、Orca、Git 与绘图环境...";
  $("envCapabilitiesList").innerHTML = renderSkeletonBlock("正在扫描系统工具链...");
  try {
    const res = await fetch("/api/system/self-check");
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "环境检测失败");
    const r = data.report;
    $("envSummaryBanner").innerHTML =
      "<b>总体状态</b>：" +
      (r.canEditAndCompileOffline
        ? '<span style="color:var(--ok);font-weight:700;">✓ 本地离线编写与 LaTeX 编译就绪</span>'
        : '<span style="color:var(--warn);font-weight:700;">⚠ 本地编写就绪，部分外部编译组件待安装</span>') +
      " · Poppler 交互解析：" +
      (r.popplerReady
        ? '<span style="color:var(--ok);">已就绪</span>'
        : '<span style="color:var(--warn);">缺失（见下方修复方式）</span>') +
      " · Orca AI：" +
      (r.orcaReady ? '<span style="color:var(--ok);">已连接</span>' : "未启动（离线写作不受影响）");

    $("envCapabilitiesList").innerHTML = (r.capabilities || [])
      .map((cap) => {
        const col =
          cap.status === "ready"
            ? "var(--ok)"
            : cap.status === "missing"
              ? "var(--err)"
              : cap.status === "degraded"
                ? "var(--warn)"
                : "var(--accent)";
        const badge =
          cap.status === "ready"
            ? "✓ 就绪"
            : cap.status === "missing"
              ? "✕ 缺失"
              : cap.status === "degraded"
                ? "⚠ 部分受限"
                : "○ 可选未启用";
        return (
          '<div class="hub-section" style="padding:10px 13px;border-left:3px solid ' +
          col +
          ';display:flex;flex-direction:column;gap:5px;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
          '<strong style="font-size:13px;color:var(--text);">' +
          escapeHtml(cap.title) +
          "</strong>" +
          '<span class="fr-cat-pill" style="color:' +
          col +
          ';font-weight:700;">' +
          badge +
          "</span>" +
          "</div>" +
          '<div style="font-size:12.5px;color:var(--text-2);">' +
          escapeHtml(cap.summary) +
          "</div>" +
          (cap.affectedFeatures?.length
            ? '<div style="font-size:12px;color:var(--warn);"><b>受影响功能</b>：' +
              escapeHtml(cap.affectedFeatures.join("、")) +
              "</div>"
            : "") +
          '<div style="font-size:11.5px;color:var(--muted);"><b>不受影响</b>：' +
          escapeHtml(cap.unaffectedNote) +
          "</div>" +
          (cap.remediation
            ? '<div style="font-size:12px;padding:6px 9px;border-radius:6px;background:var(--bg);border:1px solid var(--border);color:var(--text);"><b>修复方式</b>：' +
              escapeHtml(cap.remediation) +
              "</div>"
            : "") +
          "</div>"
        );
      })
      .join("");
  } catch (err) {
    $("envSummaryBanner").textContent = "检测出错：" + (err.message || String(err));
    $("envCapabilitiesList").innerHTML = "";
  }
}

async function createAndOpenStarterPaper(lang, mode = "current") {
  if (!(await guardDraft())) return;
  try {
    const res = await fetch("/api/workspaces/create-starter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lang, mode }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      if (res.status === 409 && mode === "current") {
        return createAndOpenStarterPaper(lang, "new_workspace");
      }
      throw Error(data.error || "创建示例失败");
    }
    if (data.recommendedEngine) {
      $("engineSelect").value = data.recommendedEngine;
    }
    $("wsModal")?.classList.remove("open");
    if (mode === "new_workspace" && data.store) {
      store = data.store;
      client.start(store);
      renderWorkspaceSelect();
      await loadInfo(true);
    } else {
      await loadInfo(false);
    }
    await openFile("main.tex", "paper");
    showToast(
      (lang === "zh" ? "已创建中文示例论文（已切换 XeLaTeX）" : "已创建英文示例论文") +
        "，按 Ctrl+Enter 即可直接离线编译 PDF",
      "ok",
      3800,
    );
  } catch (err) {
    showToast("创建示例未完成：" + (err.message || String(err)), "err", 4500);
  }
}

$("envCloseBtn").onclick = () => $("envCheckModal").classList.remove("open");
$("envRecheckBtn").onclick = openEnvironmentSelfCheckModal;
$("starterEnvBtn").onclick = openEnvironmentSelfCheckModal;
$("wsEnvCheckBtn").onclick = openEnvironmentSelfCheckModal;
$("starterOpenWsBtn").onclick = () => $("manageWsBtn").click();
$("starterEnBtn").onclick = () => createAndOpenStarterPaper("en", "current");
$("starterZhBtn").onclick = () => createAndOpenStarterPaper("zh", "current");
$("wsStarterEnBtn").onclick = () => createAndOpenStarterPaper("en", "new_workspace");
$("wsStarterZhBtn").onclick = () => createAndOpenStarterPaper("zh", "new_workspace");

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
  if (typeof updateContextualWritingGuidePill === "function") updateContextualWritingGuidePill();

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

function syncStalePdfBanner() {
  const banner = $("pdfStaleBanner");
  if (!banner) return;
  const p = state.pipeline;
  if (!p.previewStale) {
    banner.hidden = true;
    return;
  }
  banner.hidden = false;
  $("pdfStaleText").textContent =
    p.staleReason || "⚠ 当前预览为旧版 PDF（最新修改尚未通过编译，保留上次成功编译版本）";
  const undoBtn = $("pdfStaleUndoBtn");
  if (undoBtn) {
    undoBtn.hidden = !p.lastBatchBackupId;
  }
}

function jumpToFirstCompileError() {
  layout.logsExpanded = true;
  applyLayout();
  const loc = state.pipeline.firstErrorLoc;
  if (loc && loc.file && typeof jumpToTexSnippet === "function") {
    void jumpToTexSnippet(loc.file, "", Number(loc.line) || 1);
  } else {
    $("logs")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

async function undoLastAppliedBatch() {
  const backupId = state.pipeline.lastBatchBackupId;
  if (!backupId) return;
  if (!(await guardDraft())) return;
  const undoBtn = $("pdfStaleUndoBtn");
  if (undoBtn) undoBtn.disabled = true;
  try {
    const res = await fetch("/api/file/undo-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backupId }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "撤销本批修改失败");
    state.pipeline.lastBatchBackupId = "";
    if (typeof fullReviewState === "object" && fullReviewState) {
      if (
        Array.isArray(fullReviewState.lastBatchAppliedItems) &&
        fullReviewState.lastBatchAppliedItems.length
      ) {
        const restoredIds = new Set(fullReviewState.lastBatchAppliedItems.map((it) => it.id));
        fullReviewState.appliedHistory = fullReviewState.appliedHistory.filter(
          (it) => !restoredIds.has(it.id),
        );
        const returned = fullReviewState.lastBatchAppliedItems.map((it) => ({
          ...it,
          decision: "skip",
          version: data.versions?.[it.targetTexFile] || it.version,
        }));
        fullReviewState.items = [...returned, ...fullReviewState.items];
        fullReviewState.lastBatchAppliedItems = [];
      }
      fullReviewState.lastWriteOutcome = null;
    }
    await loadInfo(false);
    const firstRestored = (data.restoredFiles || [])[0];
    if (firstRestored) await openFile(firstRestored, "paper");
    await compileCurrent(false);
    if (typeof renderFullReviewList === "function") renderFullReviewList();
    if (typeof scheduleSnapshotSave === "function") scheduleSnapshotSave();
    showToast("已撤销本批修改并恢复原稿", "ok", 3800);
  } catch (err) {
    showToast("撤销失败：" + (err.message || String(err)), "err", 5000);
  } finally {
    if (undoBtn) undoBtn.disabled = false;
    syncStalePdfBanner();
  }
}

$("pdfStaleErrorBtn").onclick = jumpToFirstCompileError;
$("pdfStaleRetryBtn").onclick = () => compileCurrent(false);
$("pdfStaleUndoBtn").onclick = undoLastAppliedBatch;

async function executeCompileAndSyncUi(target, options = {}) {
  const { currentFile = false, silentToast = false, writeSummary = null } = options;
  $("compileFileBtn").disabled = true;
  $("compileBtn").disabled = true;
  setStatus(writeSummary ? "已写入修改，正在编译 " + target + "..." : "编译中 " + target + "...");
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
    state.pipeline.firstErrorLoc = null;

    if (result.success) {
      const missingCount = Number(result.missingCharacters?.count || 0);
      const nonDeliverable = result.deliverable === false || missingCount > 0;
      state.pipeline.compile = nonDeliverable && missingCount > 0 ? "missing_glyphs" : "ok";
      state.pipeline.previewStale = false;
      state.pipeline.staleReason = "";
      state.pipeline.lastCompiledVersion = result.sourceVersion || "";
      syncStalePdfBanner();

      if (typeof fullReviewState === "object" && fullReviewState?.lastWriteOutcome?.previewStale) {
        fullReviewState.lastWriteOutcome.compileOk = true;
        fullReviewState.lastWriteOutcome.deliverable = !nonDeliverable;
        fullReviewState.lastWriteOutcome.previewStale = false;
        if (typeof renderFullReviewList === "function") renderFullReviewList();
      }

      if (nonDeliverable && missingCount > 0) {
        lines.push(
          '<div class="log-warn">⚠ 已生成预览 PDF，但存在 ' +
            missingCount +
            " 处缺字（不可直接交付）：" +
            escapeHtml(result.pdfPath || "") +
            "</div>",
        );
        $("logSummaryText").textContent =
          "⚠ 编译含缺字（不可交付） · " +
          target +
          " · 缺字 " +
          missingCount +
          " 处（" +
          warns.length +
          " 条警告，点击查看）";
      } else {
        lines.push('<div class="log-ok">✓ 编译成功：' + escapeHtml(result.pdfPath || "") + "</div>");
        $("logSummaryText").textContent =
          "✓ 编译通过 · " +
          target +
          (warns.length ? " (" + warns.length + " 条警告，点击查看)" : " · 0 错误");
      }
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
      if (nonDeliverable && missingCount > 0) {
        setStatus("PDF 含 " + missingCount + " 处字体缺字，不可直接交付", "warn");
        if (!silentToast) {
          showToast(
            "检测到 " + missingCount + " 处字体缺字（不可直接交付），请查看日志中的字体与文档类建议",
            "warn",
            5000,
          );
        }
        layout.logsExpanded = true;
        applyLayout();
      } else {
        setStatus(
          writeSummary
            ? "已写入 · 编译通过 · PDF 预览已更新"
            : unresolved
              ? "已生成 PDF，仍有未解析的引用"
              : "编译成功",
          unresolved ? "warn" : "ok",
        );
        if (!silentToast) {
          showToast(
            unresolved ? "PDF 已生成，请检查未解析引用" : "已生成 " + target.replace(/\.tex$/i, ".pdf"),
            unresolved ? "warn" : "ok",
            3500,
          );
        }
      }
    } else {
      state.pipeline.compile = "failed";
      state.pipeline.previewStale = true;
      const previous = result.previousPdfPath ? "预览为旧版（当前 PDF 是上次成功版本）" : "没有本轮 PDF";
      state.pipeline.staleReason = writeSummary
        ? "⚠ 已写入修改，但编译失败（" + errs.length + " 处错误），当前预览为旧版 PDF"
        : "⚠ 编译失败（" + errs.length + " 处错误），" + previous;
      syncStalePdfBanner();

      lines.push('<div class="log-err">✕ 编译失败（共 ' + errs.length + " 处错误）</div>");
      $("logSummaryText").textContent =
        "✕ 编译失败 · " + target + " · " + errs.length + " 处错误（已展开详情） · " + previous;
      lines.push('<div class="log-warn">' + previous + "</div>");
      setStatus(writeSummary ? "已写入，编译失败，预览为旧版" : "编译失败 · " + previous, "err");
      if (!silentToast) {
        showToast("LaTeX 编译存在错误，请查看底部日志", "err");
      }
      layout.logsExpanded = true;
      applyLayout();
    }
    for (const err of errs) {
      const where = diagnosticLocation(err, target, state.texFiles, state.workspace.paperDir);
      if (where && !state.pipeline.firstErrorLoc) state.pipeline.firstErrorLoc = where;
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
    return result;
  } catch (err) {
    state.pipeline.compile = "failed";
    state.pipeline.previewStale = true;
    state.pipeline.staleReason = "⚠ 编译请求中断或异常，当前预览仍为旧版 PDF";
    syncStalePdfBanner();
    $("logSummaryText").textContent = "✕ 编译请求失败 · " + target + " · 预览为旧版";
    setStatus(writeSummary ? "已写入，编译失败，预览为旧版" : "编译异常", "err");
    if (!silentToast) showToast("编译请求失败：" + String(err), "err");
    return { success: false, errors: [String(err)], warnings: [] };
  } finally {
    $("compileBtn").disabled = false;
    $("compileFileBtn").disabled = false;
  }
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
  return executeCompileAndSyncUi(target, { currentFile, silentToast: false });
}
