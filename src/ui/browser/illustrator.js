async function runFigureStep(step, id, extra = {}) {
  const result = await fetch("/api/illustrator/" + step, {
    method: "POST",
    body: JSON.stringify({ id, approved: true, ...extra }),
  });
  const payload = await result.json();
  if (!result.ok || !payload.ok)
    throw Object.assign(Error(payload.error || "图稿操作未完成"), {
      canSaveCopy: payload.details?.canSaveCopy === true,
    });
  return payload;
}

async function finishFigure(plan, writeTarget = "") {
  if (!plan.planId) throw Error("未返回可确认的图稿操作");
  const note = [
    plan.fromSavedFile ? "已保存的矢量源文件 " + plan.source : plan.source,
    plan.summary,
    plan.advanced
      ? "高级 JSX 可以访问文件和其他文档，副本无法限制脚本权限。请仅运行逐行审阅并信任的脚本。"
      : "确认后仅对临时副本操作，原图不会被替换。",
  ].join("\n");
  const panes = [];
  if (Array.isArray(plan.affectedObjects) && plan.affectedObjects.length) {
    panes.push(["受影响对象清单", plan.affectedObjects.join("\n")]);
  }
  if (plan.jsxCode) {
    panes.push(["将执行以下代码", plan.jsxCode]);
  }
  if (
    !(await reviewDialog({
      title: plan.recolorRequested ? "确认全局换色与受影响对象" : "核对图稿与操作",
      note,
      panes,
      accept: plan.recolorRequested ? "确认换色并在副本预览" : "在副本上预览",
    }))
  ) {
    await runFigureStep("discard", plan.planId);
    return;
  }
  const preview = await runFigureStep("preview", plan.planId);
  const details = [preview.aiRelPath, preview.pdfRelPath, preview.pngRelPath];
  const insert = {};
  try {
    if (writeTarget) {
      const res = await fetch("/api/file?stat=1&scope=paper&path=" + encodeURIComponent(writeTarget));
      const meta = await res.json();
      if (!res.ok || !meta.version) throw Error(meta.error || "无法读取主稿版本");
      Object.assign(insert, {
        insertIntoTex: true,
        targetTexFile: writeTarget,
        version: meta.version,
        engine: $("engineSelect").value,
        autoGitCommit: gitState.autoCommitAi,
      });
      details.push(
        "将向 " +
          writeTarget +
          " 插入图稿，试编译通过后写入。" +
          (insert.autoGitCommit ? "同时记录 Git 版本。" : ""),
      );
    }
    if (
      !(await reviewDialog({
        title: "核对副本并另存",
        note: details.join("\n"),
        image: "/api/illustrator/preview-image?previewId=" + encodeURIComponent(preview.previewId),
        panes: writeTarget ? [["待插入主稿的 LaTeX", preview.latexSnippet]] : [],
        accept: writeTarget ? "试编译并保存" : "另存图稿",
      }))
    )
      return;
    if (state.isDirty && writeTarget) throw Error("编辑器中有新修改，请保存后重新预览");
    const result = await runFigureStep("publish", preview.previewId, insert);
    if (result.warning) showToast(result.warning, "warn", 5000);
    await loadInfo(false);
    $("ilLastSummary").textContent = "副本 " + result.aiRelPath + " 已保存。原图未被替换。";
    showToast("已另存 " + result.aiRelPath, "ok", 4500);
    return result;
  } finally {
    await runFigureStep("discard", preview.previewId).catch(() => {});
  }
}
// --- Adobe Illustrator 2026 Academic Figure Studio Controller ---
function renderIllustratorDocStatus(st, hasPreview, sourcePath) {
  const stage = $("ilPreviewStage");
  stage.onclick = null;
  stage.style.cursor = "";
  if (!hasPreview || !sourcePath) {
    stage.replaceChildren();
    $("ilPreviewTitle").textContent = "请连接或刷新以查看当前画板";
  }
  if (!st || !st.installed) {
    $("ilStatusText").innerHTML = '<span style="color:var(--err);">● 未检测到本机 Adobe Illustrator</span>';
    $("ilDocMetaText").textContent = "请确认已安装 Adobe Illustrator 并注册 Windows COM 接口。";
    return;
  }
  if (!st.running) {
    $("ilStatusText").innerHTML =
      '<span style="color:var(--warn);">● Illustrator 已就绪（待机未启动）</span>';
    $("ilDocMetaText").textContent = "点击「连接 / 刷新」、「+ 新建画板」或发送绘图指令将自动唤起连接。";
    return;
  }
  const doc = st.activeDoc;
  if (!doc || !doc.hasDocument) {
    $("ilStatusText").innerHTML =
      '<span style="color:var(--ok);">● Illustrator 2026 已连接（无打开画板）</span>';
    $("ilDocMetaText").textContent = "请新建或选中当前论文内的矢量图稿并保存。";
    return;
  }
  $("ilStatusText").innerHTML =
    '<span style="color:var(--ok);">● 已连接：' + escapeHtml(doc.name || "Untitled") + "</span>";
  $("ilDocMetaText").textContent =
    "画板 " +
    (doc.widthMm || "?") +
    " × " +
    (doc.heightMm || "?") +
    " mm · " +
    (doc.layerNames ? doc.layerNames.length : 1) +
    " 图层 · " +
    (doc.pathItemCount || 0) +
    " 矢量路径 · " +
    (doc.textFrameCount || 0) +
    " 文本框" +
    (doc.fontsUsed && doc.fontsUsed.length ? " (" + doc.fontsUsed.slice(0, 2).join(", ") + ")" : "");

  const cleanStem = (doc.name || "architecture").replace(/\.(ai|pdf|svg|eps|png)$/i, "");
  if (cleanStem && !/^Untitled/i.test(cleanStem)) {
    $("ilExportNameInput").value = cleanStem;
  }
  if (hasPreview && sourcePath) {
    $("ilPreviewTitle").textContent = doc.saved
      ? "画板预览（点击打开已保存的图稿并圈选）"
      : "此画板有未保存的修改，点击查看磁盘上已保存的版本";
    stage.style.cursor = "zoom-in";
    const img = document.createElement("img");
    img.src = assetUrl("/api/illustrator/preview-image?source=artboard&t=" + Date.now());
    img.alt = "当前 Illustrator 画板";
    stage.replaceChildren(img);
    // An export name is editable and can point at a completely different paper asset.
    stage.onclick = () => openFigureLightbox(sourcePath, "paper");
  }
}

async function refreshIllustratorStatus(launch = false, exportPreview = false) {
  try {
    const res = await fetch(
      "/api/illustrator/status?launch=" + (launch ? "1" : "0") + "&preview=" + (exportPreview ? "1" : "0"),
    );
    if (!res.ok) return;
    const data = await res.json();
    renderIllustratorDocStatus(data.status, data.hasPreview, data.sourcePath);
  } catch {}
}

async function openAssetInIllustrator(relPath) {
  if (/\.(png|jpe?g)$/i.test(relPath))
    relPath = findSiblingFigureAsset(relPath, [".ai", ".svg", ".eps", ".pdf"]) || relPath;
  if (!layout.showAi) toggleAiPane(true);
  switchAiSubTab("illustrator");
  setStatus("正在 Adobe Illustrator 中打开 " + relPath + "...");
  showToast("正在唤起 Adobe Illustrator 打开 " + relPath + "...", "ok", 2500);
  try {
    const res = await fetch("/api/illustrator/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: relPath }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "打开失败");
    renderIllustratorDocStatus({ installed: true, running: true, activeDoc: data.doc }, true, relPath);
    setStatus("已在 Illustrator 打开", "ok");
    showToast("已在 Illustrator 打开并同步高清预览：" + relPath, "ok");
  } catch (err) {
    setStatus("打开失败", "err");
    showToast("Illustrator 打开失败：" + String(err), "err");
  }
}

$("ilConnectBtn").onclick = async () => {
  $("ilConnectBtn").disabled = true;
  $("ilConnectBtn").textContent = "连接中...";
  try {
    await refreshIllustratorStatus(true, true);
    showToast("已同步本机 Adobe Illustrator 2026 画板状态", "ok", 1800);
  } finally {
    $("ilConnectBtn").disabled = false;
    $("ilConnectBtn").textContent = "连接 / 刷新";
  }
};

$("ilOrcaShotBtn").onclick = async () => {
  $("ilOrcaShotBtn").disabled = true;
  try {
    const res = await fetch("/api/illustrator/window-capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await res.json();
    if (data.captured) {
      $("ilPreviewTitle").textContent = "Orca 窗口截图（刷新画板后可圈选）";
      $("ilPreviewStage").onclick = null;
      $("ilPreviewStage").style.cursor = "";
      $("ilPreviewStage").innerHTML =
        '<img src="' +
        escapeHtml(assetUrl("/api/illustrator/preview-image?source=window&t=" + Date.now())) +
        '" alt="Illustrator Window Capture" />';
      showToast("已通过 Orca Computer Use 获取 Illustrator 窗口截图", "ok", 2000);
    } else {
      showToast(
        "未捕获到可见的 Illustrator 窗口（可能处于最小化或未启动），请使用画板直出预览",
        "warn",
        3200,
      );
    }
  } finally {
    $("ilOrcaShotBtn").disabled = false;
  }
};

$("ilCreateDocBtn").onclick = async () => {
  const btn = $("ilCreateDocBtn");
  btn.disabled = true;
  btn.textContent = "新建中...";
  try {
    const fileName = $("ilNewNameInput").value.trim() || "architecture";
    const res = await fetch("/api/illustrator/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName,
        presetId: $("ilPresetSelect").value,
        subPanelsCols: Number($("ilSubpanelsSelect").value) || 0,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "新建画板失败");
    $("ilExportNameInput").value = fileName.replace(/\.ai$/i, "");
    renderIllustratorDocStatus({ installed: true, running: true, activeDoc: data.doc }, true, data.relAi);
    await loadInfo(false);
    showToast("已在 Illustrator 创建标准画板：" + data.relAi, "ok");
  } catch (err) {
    showToast("新建画板失败：" + String(err), "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "+ 新建画板";
  }
};

$("ilHarmonizeBtn").onclick = async () => {
  const btn = $("ilHarmonizeBtn");
  const origLabel = btn.textContent;
  btn.disabled = true;
  btn.textContent = "正在统一...";
  try {
    const rawLocks = ($("ilLockedSeriesInput")?.value || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const lockedColors = rawLocks.filter((s) => /^#[0-9a-fA-F]{3,6}$/.test(s));
    const lockedSeriesNames = rawLocks.filter((s) => !/^#[0-9a-fA-F]{3,6}$/.test(s));
    const res = await fetch("/api/illustrator/harmonize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fontFamily: $("ilFontSelect").value,
        paletteId: $("ilPaletteSelect").value,
        ...(lockedColors.length ? { lockedColors } : {}),
        ...(lockedSeriesNames.length ? { lockedSeriesNames } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "统一规范失败");
    await finishFigure(data);
  } catch (err) {
    showToast("样式统一失败：" + String(err), "err");
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
};

document.querySelectorAll(".il-preset").forEach((b) => {
  b.onclick = () => {
    $("ilPromptInput").value = b.dataset.p || "";
    $("ilPromptInput").focus();
  };
});

async function runIllustratorAiEdit() {
  const instruction = $("ilPromptInput").value.trim();
  if (!instruction) {
    $("ilPromptInput").focus();
    return;
  }
  const btn = $("ilRunAiEditBtn");
  btn.disabled = true;
  btn.textContent = "正在准备绘图方案…";
  setAiStateBadge("working");
  $("ilPreviewStage").innerHTML =
    '<div style="width:88%;padding:16px;">' + renderSkeletonBlock("正在生成待核对的绘图方案…") + "</div>";

  try {
    const activeTex =
      state.activeScope === "paper" && state.activeFile.endsWith(".tex")
        ? state.activeFile
        : pickDefaultEntryTex();
    const chosenAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const res = await fetch("/api/illustrator/ai-edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instruction,
        advancedJsx: $("ilAdvancedJsx").checked,
        activeTex,
        attachPaperCtx: $("ilAttachTexCheck").checked,
        agent: chosenAgent,
        modelSpec: getEffectiveRoleSpec("illustrator"),
      }),
    });
    const data = await res.json();
    refreshSchedulerOverview(false);
    if (!res.ok || data.error) throw new Error(data.error || "AI 绘图执行失败");

    await finishFigure(data);
    await refreshIllustratorStatus(false, true);
  } catch (err) {
    $("ilPreviewStage").innerHTML =
      '<div class="empty-hint" style="color:var(--err);padding:14px;">绘制失败：' +
      escapeHtml(String(err)) +
      "</div>";
    showToast("Illustrator AI 绘图失败：" + String(err), "err", 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = "预览绘图方案";
    setAiStateBadge("done");
  }
}

$("ilRunAiEditBtn").onclick = runIllustratorAiEdit;
$("ilPromptInput").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    runIllustratorAiEdit();
  }
});

$("ilExportLatexBtn").onclick = async () => {
  const btn = $("ilExportLatexBtn");
  btn.disabled = true;
  const origLabel = btn.textContent;
  btn.textContent = "正在从 Illustrator 导出矢量 PDF 并重编论文...";
  setStatus("正在导出矢量插图并编译 PDF...");
  try {
    if (!(await guardDraft())) return;
    const targetTex = pickDefaultEntryTex();
    const res = await fetch("/api/illustrator/export-latex", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        figureBaseName: $("ilExportNameInput").value.trim() || "architecture",
        caption: $("ilCaptionInput").value.trim() || undefined,
        doubleColumn: $("ilDoubleColCheck").checked,
        targetTexFile: targetTex,
        insertIntoTex: true,
        autoCompile: true,
        autoGitCommit: gitState.autoCommitAi,
        engine: $("engineSelect").value,
      }),
    });
    const plan = await res.json();
    if (!res.ok || plan.error) throw Error(plan.error || "导出失败");
    const data = await finishFigure(plan, targetTex);
    if (!data) {
      setStatus("导出已取消");
      return;
    }

    await loadInfo(false);
    if (targetTex && !state.isDirty) await openFile(targetTex, "paper");
    if (data.compileSuccess && data.compiledPdf && state.pdfFiles.includes(data.compiledPdf)) {
      openPdf(data.compiledPdf, true);
    }
    setStatus(data.insertedTex ? "插图已同步至 PDF" : "已另存插图副本", "ok");
    showToast(
      "已导出 " +
        data.pdfRelPath +
        (data.insertedTex ? " 并写入 " + targetTex : "") +
        (data.compileSuccess ? "，论文 PDF 已刷新！" : ""),
      "ok",
      3600,
    );
  } catch (err) {
    setStatus("插图导出失败", "err");
    showToast("导出失败：" + String(err), "err", 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
};

async function runCompiledPdfFigureQualityCheck() {
  const btn = $("ilPdfFigCheckBtn");
  const box = $("ilPdfFigCheckBox");
  if (!btn || !box) return;
  btn.disabled = true;
  box.innerHTML = renderSkeletonBlock("正在实测成稿 PDF 放置尺寸、有效分辨率、字体与图例标签...");
  try {
    const res = await fetch("/api/tools/pdf-figure-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(state.activePdf ? { pdfRelPath: state.activePdf } : {}),
      }),
    });
    const rep = await res.json();
    if (!res.ok || !rep.ok) throw Error(rep.error || "成稿图形检查失败");

    const blocks = [];
    if (rep.overallStatus === "unchecked") {
      blocks.push(
        '<div style="color:var(--warn);font-weight:700;">⚠ 未检查（缺少分析工具 ' +
          escapeHtml((rep.missingTools || []).join("、")) +
          "）：未在缺少 Poppler 工具时判为通过。</div>",
      );
    } else {
      const stCol =
        rep.overallStatus === "pass"
          ? "var(--ok)"
          : rep.overallStatus === "pending_confirmation"
            ? "var(--accent)"
            : "var(--warn)";
      const stLabel =
        rep.overallStatus === "pass"
          ? "✓ 已确认图形与内嵌字体均符合规范"
          : rep.overallStatus === "pending_confirmation"
            ? "● 已完成测量，请确认下方位图的图种以套用对应 PPI 标准"
            : "⚠ 检测到低有效分辨率或字体/图例待改进项";
      blocks.push(
        '<div style="font-weight:700;color:' +
          stCol +
          ';">' +
          stLabel +
          " (<code>" +
          escapeHtml(rep.pdfRelPath) +
          "</code>)</div>",
      );
    }

    if (rep.fontCheckStatus === "checked") {
      const fs = rep.fontsSummary || {};
      blocks.push(
        '<div style="padding:5px 8px;border-radius:6px;background:var(--bg-elev);">' +
          "<b>PDF 字体检查</b>：共 " +
          (fs.totalFonts || 0) +
          " 种字体 · " +
          (fs.embeddedAll
            ? '<span style="color:var(--ok);">✓ 全部已嵌入</span>'
            : '<span style="color:var(--err);">未嵌入: ' +
              escapeHtml((fs.unembeddedFonts || []).join(", ")) +
              "</span>") +
          (fs.type3Fonts?.length
            ? ' · <span style="color:var(--warn);">含 Type 3 位图字体: ' +
              escapeHtml(fs.type3Fonts.join(", ")) +
              "</span>"
            : "") +
          "</div>",
      );
    }

    for (const r of rep.rasterPlacements || []) {
      const borderCol =
        r.status === "pass" ? "var(--ok)" : r.status === "low_ppi" ? "var(--err)" : "var(--accent)";
      blocks.push(
        '<div style="padding:6px 8px;border-radius:6px;background:var(--bg-elev);border-left:3px solid ' +
          borderCol +
          ';display:flex;flex-direction:column;gap:4px;">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">' +
          "<span><b>第 " +
          r.page +
          " 页" +
          (r.panelId ? " · 图 " + escapeHtml(r.panelId) : "") +
          "</b> " +
          (r.matchedFigurePath ? "<code>" + escapeHtml(r.matchedFigurePath) + "</code>" : "") +
          " · " +
          r.pixelWidth +
          "×" +
          r.pixelHeight +
          " px · 宽 " +
          r.placedWidthMm +
          " mm · <b>" +
          r.effectivePpi +
          " ppi</b></span>" +
          '<select data-fig-kind-key="' +
          escapeHtml(r.figureKey) +
          '" style="font-size:11px;padding:2px 5px;">' +
          [
            ["unconfirmed", "待确认图种..."],
            ["photo", "实拍/影像 (≥300 ppi)"],
            ["combo", "图文混合 (≥500 ppi)"],
            ["line_art", "纯线条位图 (≥1000 ppi)"],
          ]
            .map(
              ([val, txt]) =>
                '<option value="' +
                val +
                '"' +
                (r.figureKind === val ? " selected" : "") +
                ">" +
                txt +
                "</option>",
            )
            .join("") +
          "</select></div>" +
          '<div style="color:var(--text-2);">' +
          escapeHtml(r.message) +
          "</div></div>",
      );
    }

    if (rep.rasterCheckStatus === "checked" && !(rep.rasterPlacements || []).length) {
      blocks.push('<div style="color:var(--ok);">✓ 成稿 PDF 未嵌入任何栅格位图（全部为纯矢量图形）。</div>');
    }

    for (const iss of rep.labelAndLegendIssues || []) {
      blocks.push(
        '<div style="color:' +
          (iss.severity === "warn" ? "var(--warn)" : "var(--muted)") +
          ';">• ' +
          escapeHtml(iss.message) +
          "</div>",
      );
    }

    box.innerHTML = blocks.join("");
    box.querySelectorAll("select[data-fig-kind-key]").forEach((sel) => {
      sel.onchange = async () => {
        sel.disabled = true;
        try {
          const sRes = await fetch("/api/tools/pdf-figure-kind-save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              figureKey: sel.dataset.figKindKey,
              figureKind: sel.value,
            }),
          });
          const sData = await sRes.json();
          if (!sRes.ok || !sData.ok) throw Error(sData.error || "保存图种失败");
          await runCompiledPdfFigureQualityCheck();
        } catch (err) {
          sel.disabled = false;
          showToast(String(err), "err");
        }
      };
    });
  } catch (err) {
    box.innerHTML = '<div style="color:var(--err);">' + escapeHtml(String(err)) + "</div>";
  } finally {
    btn.disabled = false;
  }
}

if ($("ilPdfFigCheckBtn")) {
  $("ilPdfFigCheckBtn").onclick = () => void runCompiledPdfFigureQualityCheck();
}
