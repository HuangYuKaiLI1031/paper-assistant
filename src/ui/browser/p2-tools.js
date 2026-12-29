// --- P2 Extended Research Capabilities Workbench UI (C01 - C08) ---
let p2UiState = {
  activeSubTab: "zotero",
  lastZoteroCandidates: [],
  lastZoteroTargetBibVer: "",
  lastWorkbookReport: null,
  lastChecklistId: "claim-2024",
  lastChecklistUpdatedAt: 0,
  lastProofMarkdown: "",
  lastArchiveDirRel: "",
};

function switchP2SubTab(subTab) {
  p2UiState.activeSubTab = subTab;
  document
    .querySelectorAll("#p2SubTabSeg button")
    .forEach((b) => b.classList.toggle("active", b.dataset.p2tab === subTab));
  const map = {
    zotero: "p2ViewZotero",
    workbook: "p2ViewWorkbook",
    scripts: "p2ViewScripts",
    checklist: "p2ViewChecklist",
    collab: "p2ViewCollab",
    chinese: "p2ViewChinese",
    venues: "p2ViewVenues",
    proof: "p2ViewProof",
  };
  for (const [key, id] of Object.entries(map)) {
    const el = $(id);
    if (el) el.style.display = key === subTab ? "flex" : "none";
  }
  if (subTab === "scripts") void refreshP2ScriptsOverview();
  if (subTab === "checklist") void refreshP2ChecklistState();
  if (subTab === "collab") void refreshP2CollabOverview();
  if (subTab === "chinese") void runP2ChineseInspect(true);
  if (subTab === "venues") void ensureP2VenueOptionsLoaded();
}

function openP2ToolTab(subTab = "zotero") {
  void (async () => {
    await $("openToolsBtn").onclick();
    switchToolsTab("p2");
    switchP2SubTab(subTab);
  })();
}

document.querySelectorAll("#p2SubTabSeg button").forEach((b) => {
  b.onclick = () => switchP2SubTab(b.dataset.p2tab);
});

// === C01: Zotero Read-Only Local Connection & BibTeX/CSL-JSON Diff ===
function renderP2ZoteroComparison(cmp) {
  const box = $("p2ZoteroResultBox");
  if (!cmp || !cmp.rows?.length) {
    box.innerHTML = '<div class="empty-hint">未解析到可对照的文献条目。</div>';
    return;
  }
  p2UiState.lastZoteroCandidates = cmp.rows.map((r) => r.candidate);
  p2UiState.lastZoteroTargetBibVer = cmp.targetBibVersion || "";

  const statusBadge = {
    new_entry: { text: "新条目", cls: "sub-badge-ok" },
    exact_duplicate: { text: "完全重复", cls: "sub-badge-muted" },
    preprint_vs_published_pair: { text: "预印本↔正式版(不合并)", cls: "sub-badge-warn" },
    same_title_different_paper: { text: "同标题不同文献(禁合并)", cls: "sub-badge-err" },
  };
  const header =
    '<div class="sub-verdict-banner is-info">' +
    "目标 " +
    escapeHtml(cmp.targetBibRel) +
    " · 新条目 " +
    cmp.summary.newCount +
    " / 预印本-正式版对照 " +
    cmp.summary.preprintPublishedPairCount +
    " / 同标题不同文献 " +
    cmp.summary.sameTitleDifferentPaperCount +
    " / 重复 " +
    cmp.summary.exactDuplicateCount +
    "</div>";

  const rowsHtml = cmp.rows
    .map((r) => {
      const m = statusBadge[r.status] || statusBadge.new_entry;
      const checked = r.status === "new_entry" ? " checked" : "";
      const disabled = r.canImportAsSeparate ? "" : " disabled";
      return (
        '<div class="sub-rule-card">' +
        '<div class="sub-rule-top">' +
        '<label style="display:flex;align-items:center;gap:6px;cursor:pointer;">' +
        '<input type="checkbox" class="p2-zot-check" value="' +
        escapeHtml(r.candidate.externalId) +
        '"' +
        checked +
        disabled +
        " />" +
        "<strong>" +
        escapeHtml(r.candidate.title) +
        "</strong></label>" +
        '<span class="sub-status-pill ' +
        m.cls +
        '">' +
        m.text +
        "</span></div>" +
        '<div class="sub-rule-basis">' +
        escapeHtml(r.candidate.authors || "未知作者") +
        (r.candidate.year ? " (" + r.candidate.year + ")" : "") +
        (r.candidate.venue ? " · " + escapeHtml(r.candidate.venue) : "") +
        (r.candidate.doi ? " · DOI: " + escapeHtml(r.candidate.doi) : "") +
        "</div>" +
        '<div class="sub-rule-rem">' +
        escapeHtml(r.reason) +
        "</div></div>"
      );
    })
    .join("");
  box.innerHTML = header + rowsHtml;
  $("p2ZoteroImportBtn").disabled = false;
}

if ($("p2ZoteroConnectBtn")) {
  $("p2ZoteroConnectBtn").onclick = async () => {
    const btn = $("p2ZoteroConnectBtn");
    btn.disabled = true;
    try {
      const res = await fetch("/api/p2/zotero/fetch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ baseUrl: $("p2ZoteroUrlInput").value.trim() || "http://127.0.0.1:23119" }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "连接 Zotero 失败");
      $("p2ZoteroStatusBanner").textContent = data.zotero.message;
      $("p2ZoteroStatusBanner").className =
        "sub-verdict-banner " + (data.zotero.connected ? "is-ok" : "is-warn");
      if (data.comparison) renderP2ZoteroComparison(data.comparison);
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    } finally {
      btn.disabled = false;
    }
  };
}

if ($("p2ZoteroCompareBtn")) {
  $("p2ZoteroCompareBtn").onclick = async () => {
    const rawText = $("p2ZoteroFallbackInput").value.trim();
    if (!rawText) {
      showToast("请先粘贴 BibTeX 或 CSL-JSON 内容", "warn");
      return;
    }
    try {
      const res = await fetch("/api/p2/zotero/compare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          format: $("p2ZoteroFormatSelect").value,
          rawText,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "文献对照失败");
      renderP2ZoteroComparison(data.comparison);
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}

if ($("p2ZoteroImportBtn")) {
  $("p2ZoteroImportBtn").onclick = async () => {
    const selectedIds = [...document.querySelectorAll("#p2ZoteroResultBox .p2-zot-check:checked")].map(
      (el) => el.value,
    );
    if (!selectedIds.length) {
      showToast("请先勾选至少一条待导入文献", "warn");
      return;
    }
    try {
      const prevRes = await fetch("/api/p2/zotero/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidates: p2UiState.lastZoteroCandidates,
          selectedExternalIds: selectedIds,
          ifBibVersion: p2UiState.lastZoteroTargetBibVer,
          previewOnly: true,
        }),
      });
      const prevData = await prevRes.json();
      if (!prevRes.ok || !prevData.ok) throw Error(prevData.error || "导入预演失败");
      const ok = await reviewDialog({
        title: "确认导入至 " + prevData.targetBibRel,
        note:
          "将新增 " +
          prevData.addedKeys.length +
          " 条文献（自动跳过重复 " +
          prevData.skippedDuplicates.length +
          " 条，绝不修改 Zotero 原库）。",
        panes: [["拟追加 BibTeX 预览", prevData.previewBibAppend || "(无新增条目)"]],
        accept: "确认写入 .bib",
        cancel: "取消",
      });
      if (!ok) return;
      const res = await fetch("/api/p2/zotero/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          candidates: p2UiState.lastZoteroCandidates,
          selectedExternalIds: selectedIds,
          ifBibVersion: p2UiState.lastZoteroTargetBibVer,
          previewOnly: false,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "导入失败");
      await loadInfo(false);
      showToast("已安全导入 " + data.addedKeys.length + " 条文献至 " + data.targetBibRel, "ok", 2800);
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}

// === C02: Zero-Macro XLSX Workbook Importer & Analysis ===
async function runP2WorkbookInspect(offset = 0) {
  const rel = $("p2WbFileInput").value.trim();
  const scope = $("p2WbScopeSelect") ? $("p2WbScopeSelect").value : "paper";
  if (!rel) {
    showToast("请输入项目内的 .xlsx 或 .xlsm 文件路径", "warn");
    return;
  }
  try {
    const res = await fetch("/api/p2/workbook/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope,
        fileRelPath: rel,
        sheetName: $("p2WbSheetSelect").value || undefined,
        headerRow: Number($("p2WbHeaderRowInput").value) || 1,
        previewOffset: offset,
        previewLimit: 25,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "工作簿解析失败");
    const r = data.report;
    p2UiState.lastWorkbookReport = r;
    $("p2WbSheetSelect").innerHTML = (r.sheets || [])
      .map(
        (s) =>
          '<option value="' +
          escapeHtml(s.name) +
          '"' +
          (s.name === r.selectedSheet ? " selected" : "") +
          ">" +
          escapeHtml(s.name) +
          (s.state !== "visible" ? " [隐藏表]" : "") +
          "</option>",
      )
      .join("");

    const summary =
      '<div class="sub-verdict-banner ' +
      (r.hasMacros || r.longIdFindings.length || r.hiddenRows.length ? "is-warn" : "is-ok") +
      '">' +
      "只读解析（原文件未修改 · 不执行宏）· 工作表：" +
      escapeHtml(r.selectedSheet) +
      " · 总数据行 " +
      r.totalDataRows +
      " · 隐藏行 " +
      r.hiddenRows.length +
      " · 合并单元格 " +
      r.mergedCells.length +
      " · 公式 " +
      r.formulaCells.length +
      " · 长 ID 提示 " +
      r.longIdFindings.length +
      " · 缺失值 " +
      r.missingCells.length +
      (r.macroNotice ? "<br/>" + escapeHtml(r.macroNotice) : "") +
      "</div>";

    const tableHead =
      "<tr><th>行</th>" +
      r.headers
        .map(
          (h) =>
            "<th>" +
            escapeHtml(h) +
            ' <span style="font-weight:400;color:var(--muted);">(' +
            escapeHtml(r.appliedColumnTypes[h] || "text") +
            ")</span></th>",
        )
        .join("") +
      "</tr>";
    const tableRows = r.rows
      .map(
        (row) =>
          "<tr" +
          (row.isHidden ? ' style="opacity:0.55;text-decoration:line-through;" title="Excel 隐藏行"' : "") +
          "><td>" +
          row.excelRowNumber +
          (row.isHidden ? " (隐)" : "") +
          "</td>" +
          r.headers.map((h) => "<td>" + escapeHtml(row.cells[h] ?? "") + "</td>").join("") +
          "</tr>",
      )
      .join("");

    $("p2WbResultBox").innerHTML =
      summary +
      '<div style="overflow:auto;max-height:240px;border:1px solid var(--border);border-radius:6px;">' +
      '<table class="data-preview-tbl" style="width:100%;border-collapse:collapse;font-size:11.5px;"><thead>' +
      tableHead +
      "</thead><tbody>" +
      tableRows +
      "</tbody></table></div>";
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  }
}

if ($("p2WbInspectBtn")) $("p2WbInspectBtn").onclick = () => void runP2WorkbookInspect(0);
if ($("p2WbAnalyzeBtn")) {
  $("p2WbAnalyzeBtn").onclick = async () => {
    const rel = $("p2WbFileInput").value.trim();
    const scope = $("p2WbScopeSelect") ? $("p2WbScopeSelect").value : "paper";
    if (!rel) return;
    try {
      const res = await fetch("/api/p2/workbook/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope,
          fileRelPath: rel,
          sheetName: $("p2WbSheetSelect").value || undefined,
          headerRow: Number($("p2WbHeaderRowInput").value) || 1,
          steps: [{ kind: "exclude_hidden_rows" }],
          saveRecipe: true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "保存分析记录失败");
      showToast(
        "已记录只读分析步骤（输出 " + data.analysis.outputRowCount + " 行，原工作簿零改动）",
        "ok",
        2800,
      );
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}

async function exportP2WorkbookToDataPoolCsv(forceOverwrite = false) {
  const rel = $("p2WbFileInput").value.trim();
  const scope = $("p2WbScopeSelect") ? $("p2WbScopeSelect").value : "paper";
  if (!rel) {
    showToast("请先输入并解析 .xlsx 或 .xlsm 工作簿", "warn");
    return;
  }
  try {
    const res = await fetch("/api/p2/workbook/export-csv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope,
        fileRelPath: rel,
        sheetName: $("p2WbSheetSelect").value || undefined,
        headerRow: Number($("p2WbHeaderRowInput").value) || 1,
        steps: [{ kind: "exclude_hidden_rows" }],
        overwrite: forceOverwrite,
      }),
    });
    const data = await res.json();
    if (res.status === 409 && !forceOverwrite && String(data.error || "").includes("同名")) {
      const ok = await reviewDialog({
        title: "确认覆盖数据池 CSV",
        note: data.error + "\n确认后将先把旧版 CSV 备份至备份中心，再写入最新工作表数据。",
        panes: [],
        accept: "备份旧版并覆盖导出",
        cancel: "取消",
      });
      if (ok) return await exportP2WorkbookToDataPoolCsv(true);
      return;
    }
    if (!res.ok || !data.ok) throw Error(data.error || "导出 CSV 失败");
    await loadInfo(false);
    await $("openToolsBtn").onclick();
    switchToolsTab("table");
    const targetVal = "paper:" + data.csvRelPath;
    if ($("toolTabularFileSelect")) $("toolTabularFileSelect").value = targetVal;
    if ($("toolPlotFileSelect")) $("toolPlotFileSelect").value = targetVal;
    showToast(
      "已导出 " + data.rowCount + " 行至论文数据池 " + data.csvRelPath + " 并载入三线表/制图选择器",
      "ok",
      3400,
    );
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  }
}
if ($("p2WbExportCsvBtn")) $("p2WbExportCsvBtn").onclick = () => void exportP2WorkbookToDataPoolCsv(false);

// === C03: Data / Plot Script Lineage ===
async function refreshP2ScriptsOverview() {
  try {
    if ($("p2ScriptScopeSelect") && $("p2ScriptWorkDirSelect")) {
      const hasCode = Boolean(state.workspace && state.workspace.codeDir);
      for (const sel of [$("p2ScriptScopeSelect"), $("p2ScriptWorkDirSelect")]) {
        const codeOpt = sel.querySelector('option[value="code"]');
        if (codeOpt) codeOpt.disabled = !hasCode;
        if (!hasCode && sel.value === "code") sel.value = "paper";
      }
    }
    const res = await fetch("/api/p2/scripts/overview");
    const data = await res.json();
    if (!res.ok || !data.ok) return;
    const discovered = data.discovered || [];
    const stalenessMap = data.staleness || {};
    const discHtml = discovered.length
      ? discovered
          .map(
            (d, idx) =>
              '<div class="sub-rule-card"><div class="sub-rule-top"><strong>[' +
              escapeHtml(d.scope === "code" ? "代码库" : "论文库") +
              " · " +
              escapeHtml(d.runtime) +
              "] " +
              escapeHtml(d.relPath) +
              '</strong><div style="display:flex;gap:5px;align-items:center;">' +
              '<span class="sub-status-pill ' +
              (d.hasExternalPathCue ? "sub-badge-warn" : "sub-badge-info") +
              '">' +
              (d.hasExternalPathCue ? "含外部路径/删除提示" : "已发现·未自动执行") +
              "</span>" +
              '<button type="button" class="mini-btn ghost" data-p2-fill-disc="' +
              idx +
              '">填入关联表单</button></div></div>' +
              (d.detectedReadPaths?.length || d.detectedWritePaths?.length
                ? '<div class="sub-rule-basis">' +
                  (d.detectedReadPaths?.length
                    ? "静态读取: " + escapeHtml(d.detectedReadPaths.join(", ")) + " "
                    : "") +
                  (d.detectedWritePaths?.length
                    ? "· 静态写入: " + escapeHtml(d.detectedWritePaths.join(", "))
                    : "") +
                  "</div>"
                : "") +
              "</div>",
          )
          .join("")
      : '<div class="empty-hint">未发现 .py / .R / .qmd / .ipynb 脚本。</div>';
    const linksHtml = (data.store?.links || [])
      .map((l) => {
        const st = stalenessMap[l.linkId];
        return (
          '<div class="sub-rule-card">' +
          '<div class="sub-rule-top"><strong>' +
          escapeHtml(l.label) +
          " ([" +
          (l.scriptScope === "code" ? "代码库" : "论文库") +
          "] " +
          escapeHtml(l.scriptRelPath) +
          ")" +
          (st?.isStale
            ? ' <span class="sub-status-pill sub-badge-warn" title="' +
              escapeHtml((st.reasons || []).join("；")) +
              '">源码或输入已更新</span>'
            : "") +
          '</strong><div style="display:flex;gap:5px;">' +
          '<button type="button" class="mini-btn" data-p2-run-script="' +
          escapeHtml(l.linkId) +
          '">预览范围并运行复现</button>' +
          '<button type="button" class="mini-btn ghost" data-p2-del-script="' +
          escapeHtml(l.linkId) +
          '">解除</button></div></div>' +
          '<div class="sub-rule-basis">运行目录：' +
          (l.workingDirScope === "code" ? "代码库" : "论文库") +
          " · 种子：" +
          escapeHtml(l.randomSeed || "未设") +
          " · 产物：" +
          escapeHtml((l.outputFiles || []).join(", ") || "无") +
          (l.linkedLabels?.length ? " · 图表标签：" + escapeHtml(l.linkedLabels.join(", ")) : "") +
          "</div>" +
          (l.lastRun
            ? '<div class="sub-rule-rem">上次运行退出码 ' +
              l.lastRun.exitCode +
              " (" +
              escapeHtml(l.lastRun.runtimeVersion) +
              ")" +
              (l.lastRun.backupId ? " · 已自动备份被覆盖产物" : "") +
              " · " +
              escapeHtml(
                (l.lastRun.comparisons || []).map((c) => c.relPath + ": " + c.explanation).join("；"),
              ) +
              "</div>"
            : "") +
          "</div>"
        );
      })
      .join("");
    $("p2ScriptsListBox").innerHTML =
      '<div style="font-size:12px;font-weight:700;margin-bottom:4px;">已关联的脚本 (' +
      (data.store?.links?.length || 0) +
      ")</div>" +
      (linksHtml ||
        '<div class="empty-hint">暂无已关联脚本。可点击下方扫描列表中的「填入关联表单」快速绑定。</div>') +
      '<div style="font-size:12px;font-weight:700;margin:8px 0 4px;">已扫描到的项目脚本（仅发现，绝不自动执行）</div>' +
      discHtml;

    $("p2ScriptsListBox")
      .querySelectorAll("[data-p2-fill-disc]")
      .forEach((btn) => {
        btn.onclick = () => {
          const d = discovered[Number(btn.dataset.p2FillDisc)];
          if (!d) return;
          if ($("p2ScriptScopeSelect")) $("p2ScriptScopeSelect").value = d.scope;
          if ($("p2ScriptWorkDirSelect")) $("p2ScriptWorkDirSelect").value = d.scope;
          $("p2ScriptPathInput").value = d.relPath;
          if (!$("p2ScriptLabelInput").value.trim()) {
            $("p2ScriptLabelInput").value = d.relPath.split("/").pop() || "数据脚本";
          }
          if (d.detectedSeeds?.length && !$("p2ScriptSeedInput").value.trim()) {
            $("p2ScriptSeedInput").value = d.detectedSeeds[0];
          }
          if (d.detectedReadPaths?.length && !$("p2ScriptInputsInput").value.trim()) {
            $("p2ScriptInputsInput").value = d.detectedReadPaths
              .filter((p) => !p.includes("..") && !p.startsWith("/"))
              .join(", ");
          }
          if (d.detectedWritePaths?.length && !$("p2ScriptOutputsInput").value.trim()) {
            $("p2ScriptOutputsInput").value = d.detectedWritePaths
              .filter((p) => !p.includes("..") && !p.startsWith("/"))
              .join(", ");
          }
          showToast("已将脚本信息填入上方表单，核对产物路径后点击「关联脚本」即可", "info", 2200);
        };
      });

    $("p2ScriptsListBox")
      .querySelectorAll("[data-p2-del-script]")
      .forEach((btn) => {
        btn.onclick = async () => {
          const deleteLinkId = btn.dataset.p2DelScript;
          try {
            const dRes = await fetch("/api/p2/scripts/save", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ deleteLinkId }),
            });
            const dData = await dRes.json();
            if (!dRes.ok || !dData.ok) throw Error(dData.error || "解除关联失败");
            await refreshP2ScriptsOverview();
            showToast("已解除该脚本关联（原脚本文件未删除）", "ok", 2000);
          } catch (err) {
            showToast(String(err.message || err), "err", 3600);
          }
        };
      });

    $("p2ScriptsListBox")
      .querySelectorAll("[data-p2-run-script]")
      .forEach((btn) => {
        btn.onclick = async () => {
          const linkId = btn.dataset.p2RunScript;
          try {
            const pRes = await fetch("/api/p2/scripts/preview", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ linkId }),
            });
            const pData = await pRes.json();
            if (!pRes.ok || !pData.ok) throw Error(pData.error || "范围预览失败");
            const pv = pData.preview;
            const ok = await reviewDialog({
              title: "确认执行数据脚本：" + pv.scriptRelPath,
              note:
                "工作目录：" +
                pv.workingDirAbs +
                " · 随机种子：" +
                (pv.randomSeed || "默认") +
                (pv.externalPathWarnings.length ? " · ⚠ " + pv.externalPathWarnings.join(" ") : ""),
              panes: [
                [
                  "读写范围与输入/输出清单",
                  "输入：" +
                    pv.declaredInputs.map((i) => i.relPath).join(", ") +
                    "\n输出：" +
                    pv.declaredOutputs.map((o) => o.relPath).join(", ") +
                    "\n静态写入提示：" +
                    pv.staticWriteTargets.join(", "),
                ],
              ],
              accept: "确认手动执行并对比产物",
              cancel: "取消",
            });
            if (!ok) return;
            const rRes = await fetch("/api/p2/scripts/run", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ linkId, explicitUserConfirm: true }),
            });
            const rData = await rRes.json();
            if (!rRes.ok || !rData.ok) throw Error(rData.error || "运行失败");
            await refreshP2ScriptsOverview();
            showToast("脚本运行完成（退出码 " + rData.run.exitCode + "），已记录产物差异", "ok", 2800);
          } catch (err) {
            showToast(String(err.message || err), "err", 4200);
          }
        };
      });
  } catch {}
}

if ($("p2ScriptBindBtn")) {
  $("p2ScriptBindBtn").onclick = async () => {
    try {
      const scriptScope = $("p2ScriptScopeSelect") ? $("p2ScriptScopeSelect").value : "paper";
      const workingDirScope = $("p2ScriptWorkDirSelect") ? $("p2ScriptWorkDirSelect").value : scriptScope;
      const linkedLabels = $("p2ScriptLabelsInput")
        ? $("p2ScriptLabelsInput")
            .value.split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const res = await fetch("/api/p2/scripts/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          label: $("p2ScriptLabelInput").value.trim() || "数据脚本",
          scriptRelPath: $("p2ScriptPathInput").value.trim(),
          scriptScope,
          workingDirScope,
          inputFiles: $("p2ScriptInputsInput")
            .value.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          outputFiles: $("p2ScriptOutputsInput")
            .value.split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          linkedLabels,
          randomSeed: $("p2ScriptSeedInput").value.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "保存关联失败");
      await refreshP2ScriptsOverview();
      showToast("已绑定数据脚本与输入/输出产物", "ok", 2200);
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}

// === C04: Study-Type Specific Checklists ===
async function refreshP2ChecklistState() {
  const checklistId = $("p2ChecklistSelect").value || "claim-2024";
  p2UiState.lastChecklistId = checklistId;
  try {
    const res = await fetch("/api/p2/checklist/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ checklistId }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "加载研究检查表失败");
    const st = data.state;
    p2UiState.lastChecklistUpdatedAt = st.updatedAt || 0;
    $("p2ChecklistSummaryBox").textContent =
      (st.checklist?.name || checklistId) +
      " · 仅加载适用条目 " +
      st.summary.total +
      " 项（有证据 " +
      st.summary.hasEvidence +
      " / 需补充 " +
      st.summary.needsAddition +
      " / 不适用 " +
      st.summary.notApplicable +
      "）";
    $("p2ChecklistItemsBox").innerHTML = (st.items || [])
      .map(
        (it) =>
          '<div class="sub-rule-card" data-cl-item="' +
          escapeHtml(it.itemNumber) +
          '">' +
          '<div class="sub-rule-top"><strong>' +
          escapeHtml(it.itemNumber) +
          " · " +
          escapeHtml(it.topic) +
          '</strong><span class="sub-status-pill sub-badge-info">' +
          escapeHtml(it.section) +
          "</span></div>" +
          '<div class="sub-rule-basis">' +
          escapeHtml(it.requirement) +
          "</div>" +
          '<div style="display:grid;grid-template-columns:130px 1fr 1.2fr auto;gap:5px;margin-top:6px;">' +
          '<select class="p2-cl-status">' +
          '<option value="unreviewed"' +
          (it.status === "unreviewed" ? " selected" : "") +
          ">待核查</option>" +
          '<option value="has_evidence"' +
          (it.status === "has_evidence" ? " selected" : "") +
          ">有证据</option>" +
          '<option value="needs_addition"' +
          (it.status === "needs_addition" ? " selected" : "") +
          ">需补充</option>" +
          '<option value="not_applicable"' +
          (it.status === "not_applicable" ? " selected" : "") +
          ">不适用</option>" +
          "</select>" +
          '<input class="p2-cl-loc" value="' +
          escapeHtml(it.locationFile || it.locationSection || "") +
          '" placeholder="稿件位置（如 main.tex）" />' +
          '<input class="p2-cl-rat" value="' +
          escapeHtml(it.rationale || "") +
          '" placeholder="说明或理由（需补充/不适用必填）" />' +
          '<button type="button" class="mini-btn primary p2-cl-save">保存</button>' +
          "</div></div>",
      )
      .join("");

    $("p2ChecklistItemsBox")
      .querySelectorAll(".p2-cl-save")
      .forEach((btn) => {
        btn.onclick = async () => {
          const card = btn.closest("[data-cl-item]");
          const itemNumber = card.dataset.clItem;
          const status = card.querySelector(".p2-cl-status").value;
          const loc = card.querySelector(".p2-cl-loc").value.trim();
          const rationale = card.querySelector(".p2-cl-rat").value.trim();
          try {
            const sRes = await fetch("/api/p2/checklist/save", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                checklistId,
                ifUpdatedAt: p2UiState.lastChecklistUpdatedAt,
                itemNumber,
                status,
                locationFile: loc.endsWith(".tex") ? loc : undefined,
                locationSection: !loc.endsWith(".tex") ? loc : undefined,
                rationale,
              }),
            });
            const sData = await sRes.json();
            if (!sRes.ok || !sData.ok) throw Error(sData.error || "保存失败");
            await refreshP2ChecklistState();
            showToast("已保存 " + itemNumber + " 核对记录", "ok", 1800);
          } catch (err) {
            showToast(String(err.message || err), "err", 4000);
          }
        };
      });
  } catch (err) {
    showToast(String(err.message || err), "err", 4000);
  }
}

if ($("p2ChecklistSelect")) $("p2ChecklistSelect").onchange = () => void refreshP2ChecklistState();
if ($("p2ChecklistExportBtn")) {
  $("p2ChecklistExportBtn").onclick = async () => {
    try {
      const res = await fetch("/api/p2/checklist/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checklistId: $("p2ChecklistSelect").value || "claim-2024" }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "导出失败");
      await reviewDialog({
        title: "研究报告检查表导出（保留原版条目编号）",
        note: "可复制下方 Markdown 或 LaTeX 表格随稿提交。",
        panes: [
          ["Markdown 清单", data.exported.markdown],
          ["LaTeX 表格", data.exported.latexTable],
        ],
        accept: "完成",
        cancel: "关闭",
      });
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}

// === C05: Collaborator Offline Review Packet ===
async function refreshP2CollabOverview() {
  try {
    const res = await fetch("/api/p2/collab/overview");
    const data = await res.json();
    if (!res.ok || !data.ok) return;
    const ov = data.overview;
    $("p2CollabSummaryBox").textContent =
      "已导出审阅包 " +
      ov.packetCount +
      " 份 · 已汇集评阅意见 " +
      ov.summary.totalComments +
      " 条（同句多人讨论 " +
      ov.summary.multiReviewerAnchors +
      " 处 · 版本冲突 " +
      ov.summary.conflictCount +
      " 处）";
    const comments = ov.comments || [];
    $("p2CollabCommentsBox").innerHTML = comments.length
      ? comments
          .map(
            (c, idx) =>
              '<div class="sub-rule-card">' +
              '<div class="sub-rule-top"><strong>' +
              escapeHtml(c.reviewerName) +
              " · " +
              escapeHtml(c.anchorId) +
              " (" +
              escapeHtml(c.texFile) +
              ')</strong><div style="display:flex;gap:5px;align-items:center;">' +
              '<span class="sub-status-pill ' +
              (c.conflictStatus === "clean" ? "sub-badge-ok" : "sub-badge-warn") +
              '">' +
              (c.conflictStatus === "clean" ? "版本一致" : "稿件已变·冲突保留锚点") +
              "</span>" +
              '<button type="button" class="mini-btn ghost" data-collab-jump="' +
              idx +
              '">定位源稿 ↗</button>' +
              '<button type="button" class="mini-btn primary" data-collab-stash="' +
              idx +
              '">加入修改篮</button></div></div>' +
              '<div class="sub-rule-basis">意见：' +
              escapeHtml(c.commentText) +
              "</div>" +
              (c.preservedFormulas.length || c.preservedCitations.length
                ? '<div class="sub-rule-rem">原锚点保护：公式 ' +
                  c.preservedFormulas.length +
                  " 处 · 引文 " +
                  c.preservedCitations.length +
                  " 处</div>"
                : "") +
              (c.conflictNote ? '<div class="sub-rule-rem">' + escapeHtml(c.conflictNote) + "</div>" : "") +
              "</div>",
          )
          .join("")
      : '<div class="empty-hint">尚未导入导师或合作者评阅意见。</div>';

    $("p2CollabCommentsBox")
      .querySelectorAll("[data-collab-jump]")
      .forEach((btn) => {
        btn.onclick = () => {
          const c = comments[Number(btn.dataset.collabJump)];
          if (!c) return;
          $("academicToolsModal").classList.remove("open");
          void jumpToTexSnippet(c.texFile, c.originalLatex || "", Number(c.boundLine) || 0);
        };
      });

    $("p2CollabCommentsBox")
      .querySelectorAll("[data-collab-stash]")
      .forEach((btn) => {
        btn.onclick = () => {
          const c = comments[Number(btn.dataset.collabStash)];
          if (!c || !c.originalLatex) return;
          if (stagedAnnotations.length >= 200) {
            showToast("修改篮已达 200 条上限，请先处理现有意见", "warn");
            return;
          }
          stagedAnnotations.push({
            id: "ann-col-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
            createdAt: Date.now(),
            selectedText: c.originalLatex,
            context: c.originalLatex,
            pdfFile: "",
            page: 0,
            rects: [],
            pageRects: [],
            activeTex: c.texFile,
            authorNote: "[" + c.reviewerName + "] " + c.commentText,
          });
          renderBatchAnnotationBasket();
          renderFullReviewList();
          scheduleSnapshotSave();
          showToast(
            "已将 " + c.reviewerName + " 的评阅意见加入底部黄标修改篮（可统一生成 AI 改写方案）",
            "ok",
            2600,
          );
        };
      });
  } catch {}
}

if ($("p2CollabExportBtn")) {
  $("p2CollabExportBtn").onclick = async () => {
    try {
      const res = await fetch("/api/p2/collab/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "导出审阅包失败");
      await refreshP2CollabOverview();
      showToast(
        "已导出离线只读审阅稿至 " + data.htmlRel + "（共 " + data.packet.anchors.length + " 锚点）",
        "ok",
        3600,
      );
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}

if ($("p2CollabImportBtn")) {
  $("p2CollabImportBtn").onclick = async () => {
    const rawJson = $("p2CollabImportInput").value.trim();
    if (!rawJson) {
      showToast("请先粘贴导师/合作者导出的评阅 JSON", "warn");
      return;
    }
    try {
      const res = await fetch("/api/p2/collab/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rawJson }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "导入评阅 JSON 失败");
      await refreshP2CollabOverview();
      showToast(
        "导入完成：新增 " + data.addedCount + " 条，自动去重 " + data.deduplicatedCount + " 条（无互相覆盖）",
        "ok",
        3000,
      );
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}

// === C06: Chinese Journal & Thesis Configuration ===
async function runP2ChineseInspect(silent = false) {
  try {
    const res = await fetch("/api/p2/chinese/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unsavedBuffers: getUnsavedTexBuffersForCheck() }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "中文规范检查失败");
    const r = data.report;
    $("p2ZhPresetSelect").value = r.profile.presetId;
    $("p2ZhBibVerSelect").value = r.profile.bibStandardVersion;
    const conflictsHtml = (r.ruleConflicts || [])
      .map(
        (c) =>
          '<div class="sub-rule-card"><div class="sub-rule-top"><strong>冲突：' +
          escapeHtml(c.label) +
          '</strong><span class="sub-status-pill ' +
          (c.resolvedByOverride ? "sub-badge-ok" : "sub-badge-warn") +
          '">' +
          (c.resolvedByOverride ? "已覆盖并记录理由" : "来源冲突") +
          "</span></div>" +
          '<div class="sub-rule-basis">国标/期刊：' +
          escapeHtml(c.journalOrNationalValue) +
          " (" +
          escapeHtml(c.journalOrNationalSource) +
          ")<br/>院校要求：" +
          escapeHtml(c.institutionValue) +
          " (" +
          escapeHtml(c.institutionSource) +
          ")</div></div>",
      )
      .join("");
    $("p2ZhResultBox").innerHTML =
      '<div class="sub-verdict-banner is-info">' +
      escapeHtml(r.presetName) +
      " · 文献标准：" +
      escapeHtml(r.bibliographyAudit.configuredVersion) +
      "（保留项目偏好不强迁）· 中文摘要 " +
      r.bilingualAbstract.zhAbstractChars +
      " 字 / 英文摘要 " +
      r.bilingualAbstract.enAbstractWords +
      " 词 · 中文作者 " +
      r.authorTraceability.chineseAuthors.length +
      " 人 · 中文文献条目 " +
      r.bibliographyAudit.chineseBibEntries.length +
      " 条 · 标点混用 " +
      r.punctuationFindings.length +
      " 处</div>" +
      conflictsHtml;
    if (!silent) showToast("中文期刊/学位论文规范核查完成", "ok", 2000);
  } catch (err) {
    if (!silent) showToast(String(err.message || err), "err", 4000);
  }
}

if ($("p2ZhSaveBtn")) {
  $("p2ZhSaveBtn").onclick = async () => {
    try {
      const school = $("p2ZhSchoolInput").value.trim();
      const res = await fetch("/api/p2/chinese/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          presetId: $("p2ZhPresetSelect").value,
          bibStandardVersion: $("p2ZhBibVerSelect").value,
          institutionOverlay: school
            ? {
                institutionName: school,
                sourceNote: "院校研究生院学位论文模板",
                bibStandardVersion: $("p2ZhBibVerSelect").value,
                requireToc: true,
              }
            : null,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "保存中文配置失败");
      await runP2ChineseInspect(false);
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}
if ($("p2ZhInspectBtn")) $("p2ZhInspectBtn").onclick = () => void runP2ChineseInspect(false);

// === C07: Multi-Venue Selection & Transfer Comparison ===
async function ensureP2VenueOptionsLoaded() {
  const selA = $("p2VenueASelect");
  const selB = $("p2VenueBSelect");
  if (!selA || selA.options.length > 0) return;
  try {
    const res = await fetch("/api/p2/venues/list");
    const data = await res.json();
    if (!res.ok || !data.ok) return;
    const html = (data.venues || [])
      .map(
        (v) =>
          '<option value="' +
          escapeHtml(v.id) +
          '">' +
          escapeHtml(v.shortName + " — " + v.name) +
          "</option>",
      )
      .join("");
    selA.innerHTML = html;
    selB.innerHTML = html;
    if (selA.querySelector('option[value="ieee-tmi"]')) selA.value = "ieee-tmi";
    if (selB.querySelector('option[value="elsevier-media"]')) selB.value = "elsevier-media";
  } catch {}
}

if ($("p2VenueCompareBtn")) {
  $("p2VenueCompareBtn").onclick = async () => {
    const a = $("p2VenueASelect").value;
    const b = $("p2VenueBSelect").value;
    try {
      const res = await fetch("/api/p2/venues/compare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ venueIds: [a, b], stage: $("subStageSelect")?.value || "initial" }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "选刊对比失败");
      const r = data.report;
      const diff = r.transferDiffs?.[0];
      $("p2VenueResultBox").innerHTML =
        '<div class="sub-verdict-banner is-info">' +
        escapeHtml(r.strictHonestyPolicy) +
        "</div>" +
        (diff
          ? '<div class="sub-rule-card"><div class="sub-rule-top"><strong>转投差异：' +
            escapeHtml(diff.fromVenueName) +
            " → " +
            escapeHtml(diff.toVenueName) +
            "</strong></div>" +
            '<div class="sub-rule-basis"><b>审稿制变化</b>：' +
            escapeHtml(diff.reviewModelShift) +
            "<br/><b>新增材料</b>：" +
            escapeHtml(diff.newlyRequiredMaterials.join("、") || "无") +
            "<br/><b>需重排插图</b>：" +
            escapeHtml(diff.figuresNeedingRelayout.join("；") || "无明显尺寸/DPI 冲突") +
            "<br/><b>需重核声明</b>：" +
            escapeHtml(diff.declarationsNeedingRecheck.join("；")) +
            "</div></div>"
          : "") +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">' +
        r.venues
          .map(
            (v) =>
              '<div class="sub-rule-card"><div class="sub-rule-top"><strong>' +
              escapeHtml(v.shortName) +
              '</strong><span class="sub-status-pill sub-badge-info">' +
              escapeHtml(v.reviewModelLabel) +
              "</span></div>" +
              '<div class="sub-rule-basis">' +
              "范围：" +
              escapeHtml(v.scopeSummary) +
              "<br/>页数：" +
              escapeHtml(v.pageBudgetSummary) +
              "<br/>费用依据：" +
              escapeHtml(v.feeAndOaBasis) +
              "<br/>图件规格：单栏 " +
              (v.figureSpec.singleColumnWidthMm || "-") +
              " mm / 线图 ≥ " +
              (v.figureSpec.minLineArtDpi || "-") +
              " dpi" +
              "</div></div>",
          )
          .join("") +
        "</div>";
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    }
  };
}

// === C08: Proof Check & Read-Only Research Archive ===
if ($("p2ProofCompareBtn")) {
  $("p2ProofCompareBtn").onclick = async () => {
    try {
      const res = await fetch("/api/p2/proof/compare", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accepted: { rawText: $("p2ProofAcceptedInput").value, label: "录用稿" },
          proof: { rawText: $("p2ProofPublisherInput").value, label: "出版社校样" },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "校样核查失败");
      const r = data.report;
      p2UiState.lastProofMarkdown = r.correctionListMarkdown || "";
      $("p2ProofResultBox").innerHTML =
        '<div class="sub-verdict-banner ' +
        (r.summary.criticalCount > 0 ? "is-err" : "is-ok") +
        '">检出待确认差异 ' +
        r.summary.totalFindings +
        " 项（负号丢失 " +
        r.summary.droppedMinusSignCount +
        " / 图例换位 " +
        r.summary.legendSwapCount +
        " / 作者顺序 " +
        r.summary.authorOrderCount +
        "）· " +
        escapeHtml(r.autoReplyBlockedNote) +
        "</div>" +
        (r.findings || [])
          .map(
            (f) =>
              '<div class="sub-rule-card"><div class="sub-rule-top"><strong>' +
              escapeHtml(f.id + " · " + f.category) +
              '</strong><span class="sub-status-pill ' +
              (f.severity === "critical" ? "sub-badge-err" : "sub-badge-warn") +
              '">待人工确认</span></div>' +
              '<div class="sub-rule-basis">' +
              escapeHtml(f.explanation) +
              "<br/>录用稿：<code>" +
              escapeHtml(f.acceptedExcerpt) +
              "</code> → 校样：<code>" +
              escapeHtml(f.proofExcerpt) +
              "</code></div></div>",
          )
          .join("");
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}

if ($("p2ArchiveCreateBtn")) {
  $("p2ArchiveCreateBtn").onclick = async () => {
    try {
      const files = [];
      if (state.activeFile && state.activeScope === "paper") {
        files.push({ relPath: state.activeFile, role: "accepted_manuscript" });
      }
      const res = await fetch("/api/p2/archive/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          venueName:
            $("p2ArchiveVenueInput").value.trim() || cfgState.targetJournal?.shortName || "Target Venue",
          manuscriptId: $("p2ArchiveMsIdInput").value.trim(),
          finalDoi: $("p2ArchiveDoiInput").value.trim(),
          publicCodeUrl: $("p2ArchiveCodeUrlInput").value.trim(),
          includeFiles: files,
          correctionListMarkdown: p2UiState.lastProofMarkdown || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "生成只读归档失败");
      p2UiState.lastArchiveDirRel = data.archiveDirRel;
      $("p2ArchiveStatusBox").textContent =
        "✓ 已生成只读研究归档：" +
        data.archiveDirRel +
        "（共 " +
        data.manifest.artifacts.length +
        " 项 SHA-256 冻结文件，不自动对外提交）";
      showToast("已生成只读研究归档 " + data.archiveDirRel, "ok", 3000);
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}
