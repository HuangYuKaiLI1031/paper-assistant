// --- Academic Auxiliary Toolbox Modal Logic ---
function switchToolsTab(tab) {
  document
    .querySelectorAll("#toolsTabSeg button")
    .forEach((b) => b.classList.toggle("active", b.dataset.ttab === tab));
  $("toolPanelBib").style.display = tab === "bib" ? "flex" : "none";
  $("toolPanelTable").style.display = tab === "table" ? "flex" : "none";
  if ($("toolPanelPlot")) $("toolPanelPlot").style.display = tab === "plot" ? "flex" : "none";
  $("toolPanelNotation").style.display = tab === "notation" ? "flex" : "none";
  if ($("toolPanelOutline")) $("toolPanelOutline").style.display = tab === "outline" ? "flex" : "none";
  if ($("toolPanelEvidence")) $("toolPanelEvidence").style.display = tab === "evidence" ? "flex" : "none";
  if ($("toolPanelP2")) $("toolPanelP2").style.display = tab === "p2" ? "flex" : "none";
  if (tab === "outline") void runReverseOutlineScan();
  if (tab === "plot") void refreshSavedPlotsList();
  if (tab === "evidence") void refreshClaimEvidencePanel(true);
  if (tab === "p2" && typeof switchP2SubTab === "function")
    switchP2SubTab(p2UiState.activeSubTab || "zotero");
}
document.querySelectorAll("#toolsTabSeg button").forEach((b) => {
  b.onclick = () => switchToolsTab(b.dataset.ttab);
});
$("toolsCloseBtn").onclick = () => {
  stopTableFreshnessWatch();
  $("academicToolsModal").classList.remove("open");
};

$("openToolsBtn").onclick = async () => {
  $("academicToolsModal").classList.add("open");
  if ($("toolTabularFileSelect").value) invalidateTable(true);
  $("toolBibSelect").innerHTML =
    state.bibFiles && state.bibFiles.length
      ? state.bibFiles
          .map((f) => '<option value="' + escapeHtml(f) + '">' + escapeHtml(f) + "</option>")
          .join("")
      : '<option value="">(当前论文目录暂无 .bib 文件)</option>';

  const res = await fetch("/api/tools/tabular-files");
  if (res.ok) {
    const data = await res.json();
    const fileOptsHtml =
      '<option value="">-- 选择论文或关联代码目录中的 .csv / .json 数据文件（或在下方直接粘贴） --</option>' +
      (data.files || [])
        .map(
          (f) =>
            '<option value="' +
            f.scope +
            ":" +
            escapeHtml(f.relPath) +
            '">[' +
            (f.scope === "code" ? "关联代码" : "论文目录") +
            "] " +
            escapeHtml(f.relPath) +
            "</option>",
        )
        .join("");
    $("toolTabularFileSelect").innerHTML = fileOptsHtml;
    if ($("toolPlotFileSelect")) $("toolPlotFileSelect").innerHTML = fileOptsHtml;
  }
};

$("toolBibRunBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const bibFile = $("toolBibSelect").value;
  if (!bibFile) {
    showToast("当前目录下没有 .bib 文件", "warn");
    return;
  }
  $("toolBibRunBtn").disabled = true;
  $("toolBibResultBox").innerHTML = renderSkeletonBlock("正在比对公开文献元数据...");
  try {
    const res = await fetch("/api/tools/bib-verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bibFile }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "核验失败");
    const items = data.items || [];
    const retractedAlert =
      data.retractedCount > 0
        ? '<div style="padding:9px 12px;border-radius:8px;background:var(--err-soft);border:1px solid var(--err);color:var(--err);font-weight:700;font-size:12.5px;">🚨 检测到 ' +
          data.retractedCount +
          " 条文献存在撤稿记录！题录匹配与撤稿状态已分开展示，请查阅出版方原始撤稿公告后再决定是否引用。</div>"
        : "";
    $("toolBibResultBox").innerHTML =
      retractedAlert +
      '<div style="font-size:12.5px;font-weight:700;">共比对 ' +
      data.total +
      " 条文献：" +
      '<span style="color:var(--ok);">✓ 题录一致 ' +
      data.verifiedCount +
      "</span> · " +
      (data.retractedCount > 0
        ? '<span style="color:var(--err);">🚨 撤稿记录 ' + data.retractedCount + "</span> · "
        : "") +
      (data.venueConflictCount > 0
        ? '<span style="color:var(--warn);">刊名冲突 ' + data.venueConflictCount + "</span> · "
        : "") +
      '<span style="color:var(--accent);">可升级正式版 ' +
      data.upgradableCount +
      "</span> · " +
      '<span style="color:var(--err);">待核对 ' +
      data.unverifiedCount +
      "</span> · 字段冲突 " +
      (data.mismatchCount ?? data.conflictCount) +
      " · 状态未知(服务异常) " +
      data.serviceErrorCount +
      " · 解析失败 " +
      data.unparsedCount +
      "</div>" +
      items
        .map((it, idx) => {
          const badgeCol =
            it.status === "retracted"
              ? "var(--err)"
              : it.status === "verified"
                ? "var(--ok)"
                : it.status === "preprint_upgradable"
                  ? "var(--accent)"
                  : it.status === "venue_conflict" || it.status === "mismatch"
                    ? "var(--warn)"
                    : "var(--err)";
          const bibTag =
            it.bibliographicStatus === "matched"
              ? "题录：字段匹配"
              : it.bibliographicStatus === "venue_conflict"
                ? "题录：刊名冲突"
                : it.bibliographicStatus === "preprint_upgradable"
                  ? "题录：预印本（有正式版候选）"
                  : it.bibliographicStatus === "mismatch"
                    ? "题录：字段不一致"
                    : it.bibliographicStatus === "unknown"
                      ? "题录：未知（离线）"
                      : "题录：待核对";
          const pubTag =
            it.publicationStatus === "retracted"
              ? "出版状态：🚨 命中撤稿（" + (it.retractionSource || "公开索引") + "）"
              : it.publicationStatus === "active_indexed"
                ? "出版状态：已收录（未见撤稿标记）"
                : it.publicationStatus === "preprint"
                  ? "出版状态：预印本仓储"
                  : "出版状态：未知";
          return (
            '<div class="hub-section" style="padding:9px 12px;border-left:3px solid ' +
            badgeCol +
            ';">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">' +
            '<div style="font-weight:700;font-size:12.5px;"><code>' +
            escapeHtml(it.key) +
            "</code> — " +
            escapeHtml(it.rawTitle) +
            "</div>" +
            (it.suggestedBibtex
              ? '<button type="button" class="mini-btn primary" data-bib-upg-idx="' +
                idx +
                '">保留原键并对比更新</button>'
              : "") +
            "</div>" +
            '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:4px;font-size:11.5px;">' +
            '<span class="fr-cat-pill">' +
            escapeHtml(bibTag) +
            "</span>" +
            '<span class="fr-cat-pill" style="' +
            (it.publicationStatus === "retracted" ? "color:var(--err);border:1px solid var(--err);" : "") +
            '">' +
            escapeHtml(pubTag) +
            "</span>" +
            "</div>" +
            '<div style="font-size:12px;color:' +
            badgeCol +
            ';margin-top:4px;">' +
            escapeHtml(it.note) +
            "</div>" +
            (it.suggestedBibtex
              ? '<pre style="margin:6px 0 0 0;padding:7px;background:var(--bg);border-radius:6px;font-size:11.5px;overflow-x:auto;">' +
                escapeHtml(it.suggestedBibtex) +
                "</pre>"
              : "") +
            "</div>"
          );
        })
        .join("");

    $("toolBibResultBox")
      .querySelectorAll("[data-bib-upg-idx]")
      .forEach((btn) => {
        btn.onclick = async () => {
          const item = items[Number(btn.dataset.bibUpgIdx)];
          if (!item || !item.suggestedBibtex) return;
          if (!(await guardDraft())) return;
          if (
            !(await reviewDialog({
              title: "核对正式出版信息",
              note: "保留原引用键和未变更的字段，确认后写入 " + bibFile,
              panes: [
                ["当前记录", item.rawBlock],
                ["更新后", item.suggestedBibtex],
              ],
              accept: "写入并保留备份",
            }))
          )
            return;
          btn.disabled = true;
          const upRes = await fetch("/api/tools/bib-upgrade-entry", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              bibFile,
              version: data.version,
              citeKey: item.key,
              newBibtex: item.suggestedBibtex,
            }),
          });
          const updated = await upRes.json();
          if (upRes.ok) {
            data.version = updated.version;
            btn.textContent = "✓ 已升级写入";
            if (state.activeFile === bibFile) await openFile(bibFile, "paper");
            showToast("已将 " + item.key + " 升级替换为正式刊物 BibTeX 条目！", "ok", 2600);
          } else {
            btn.disabled = false;
            showToast(updated.error || "文献升级未完成", "err", 4500);
          }
        };
      });
  } catch (err) {
    $("toolBibResultBox").innerHTML = '<div style="color:var(--err);">' + escapeHtml(String(err)) + "</div>";
  } finally {
    $("toolBibRunBtn").disabled = false;
  }
};

let tableGeneration = 0;
let boundTableSource = null;
let lastGeneratedTableMeta = null;
let lastExistingProjectLabels = [];
let tableWatchTimer = null;
const lastTableBestByFile = new Map();

function stopTableFreshnessWatch() {
  if (tableWatchTimer) {
    clearInterval(tableWatchTimer);
    tableWatchTimer = null;
  }
}

function markBoundTableStale(reasonText, notify = false) {
  stopTableFreshnessWatch();
  boundTableSource = null;
  $("toolTableCopyBtn").disabled = $("toolTableInsertBtn").disabled = true;
  $("toolTableGenBtn").disabled = false;
  $("tableWarnings").textContent = reasonText;
  if (notify) showToast(reasonText, "warn", 4200);
}

async function verifyBoundTableFresh(notify = false) {
  if (!boundTableSource) return true;
  const src = boundTableSource;
  if (!state.workspace || state.workspace.id !== src.workspaceId) {
    markBoundTableStale("⚠ 工作区已切换，旧表格结果已失效，请重新生成后再插入或复制。", notify);
    return false;
  }
  if (src.scope === "code" && (state.workspace.codeDir || "") !== (src.codeDir || "")) {
    markBoundTableStale("⚠ 关联代码目录已切换，旧表格结果已失效，请重新生成后再插入或复制。", notify);
    return false;
  }
  try {
    const res = await fetch(
      "/api/tools/tabular-file-stat?scope=" +
        encodeURIComponent(src.scope) +
        "&path=" +
        encodeURIComponent(src.fileRelPath),
    );
    const data = await res.json();
    if (!boundTableSource || boundTableSource !== src) return false;
    if (!res.ok || !data.exists) {
      markBoundTableStale(
        "⚠ 数据文件 " +
          src.fileRelPath +
          " " +
          (data.reason || "已不存在") +
          "，旧表格已禁止插入，请重新选择或重新生成。",
        notify,
      );
      return false;
    }
    if (data.version !== src.version) {
      markBoundTableStale(
        "⚠ 数据文件 " +
          src.fileRelPath +
          " 已更新（摘要版本变化），当前表格已过期，请点击「生成三线表 LaTeX」重新生成后再使用。",
        notify,
      );
      return false;
    }
    return true;
  } catch {
    markBoundTableStale("⚠ 无法核验数据文件最新状态，请重新生成三线表后再使用。", notify);
    return false;
  }
}

function startTableFreshnessWatch() {
  stopTableFreshnessWatch();
  if (!boundTableSource) return;
  tableWatchTimer = setInterval(() => {
    if (!$("academicToolsModal")?.classList.contains("open") || !boundTableSource) {
      stopTableFreshnessWatch();
      return;
    }
    void verifyBoundTableFresh(false);
  }, 280);
}

function invalidateTable(resetSource = false) {
  tableGeneration++;
  stopTableFreshnessWatch();
  boundTableSource = null;
  lastGeneratedTableMeta = null;
  $("toolTableCopyBtn").disabled = $("toolTableInsertBtn").disabled = true;
  $("toolTableGenBtn").disabled = false;
  if (resetSource) {
    $("tableDirections").replaceChildren();
    $("tablePreview").open = false;
    $("tablePreview").querySelector("summary").textContent = "查看源数据";
    $("tablePreview").querySelector("table").replaceChildren();
  }
  $("tableWarnings").textContent = $("toolTableLatexOutput").value
    ? "输入已更新。下方为上次的结果，请重新生成后再使用。"
    : "";
}

invalidateTable();
$("toolPanelTable").addEventListener("input", (event) => {
  const id = event.target.id;
  if (
    id === "toolTableLatexOutput" ||
    event.target.closest("#tableDictBox") ||
    event.target.closest("#tableImpactBox")
  )
    return;
  invalidateTable(id === "toolTableRawInput" || id === "toolTabularFileSelect");
});

function resolveActiveTabularInput() {
  const picked = $("toolTabularFileSelect").value;
  let scope = "paper",
    fileRelPath = "";
  if (picked && picked.includes(":")) {
    const idx = picked.indexOf(":");
    scope = picked.slice(0, idx);
    fileRelPath = picked.slice(idx + 1);
  }
  const rawDataText = $("toolTableRawInput").value;
  if (fileRelPath && rawDataText.trim()) {
    throw Error("请选择数据文件或粘贴表格，只保留一种数据来源");
  }
  if (!fileRelPath && !rawDataText.trim()) {
    throw Error("请先选择一个数据文件或在文本框中粘贴实验数据");
  }
  const datasetKey = fileRelPath ? scope + ":" + fileRelPath : "paste:default";
  return { scope, fileRelPath, rawDataText, datasetKey };
}

function renderDataDictionaryBox(rep) {
  const box = $("tableDictBox");
  if (!box || !rep) return;
  box.style.display = "flex";
  const ch = rep.columnChanges || {};
  const diag = rep.diagnostics || {};
  const driftParts = [];
  if (ch.reusedDictionary) driftParts.push("✓ 已自动复用上次确认的数据字典");
  if (ch.addedColumns?.length) driftParts.push("新增列: " + ch.addedColumns.join("、"));
  if (ch.removedColumns?.length) driftParts.push("已移除列: " + ch.removedColumns.join("、"));
  if (ch.reordered) driftParts.push("列顺序已变化");

  const diagBlocks = [];
  if (diag.missingCells?.length) {
    diagBlocks.push(
      '<div style="color:var(--warn);">• <b>缺失值 (' +
        diag.missingCells.length +
        " 处)</b>：" +
        diag.missingCells
          .slice(0, 8)
          .map((m) => escapeHtml(m.column) + " [源第" + m.sourceRow + "行,第" + m.sourceCol + "列]")
          .join("；") +
        "</div>",
    );
  }
  if (diag.duplicateRecords?.length) {
    diagBlocks.push(
      '<div style="color:var(--warn);">• <b>重复记录 (' +
        diag.duplicateRecords.length +
        " 组)</b>：" +
        diag.duplicateRecords
          .slice(0, 6)
          .map((d) => escapeHtml(d.keyDescription) + " [源行 " + d.sourceRows.join("/") + "]")
          .join("；") +
        "</div>",
    );
  }
  if (diag.unconvertibleCells?.length) {
    diagBlocks.push(
      '<div style="color:var(--err);">• <b>无法转换/单位冲突 (' +
        diag.unconvertibleCells.length +
        " 处)</b>：" +
        diag.unconvertibleCells
          .slice(0, 6)
          .map(
            (u) =>
              escapeHtml(u.column) +
              '="' +
              escapeHtml(u.rawValue) +
              '" (' +
              escapeHtml(u.reason) +
              ") [源第" +
              u.sourceRow +
              "行,第" +
              u.sourceCol +
              "列]",
          )
          .join("；") +
        "</div>",
    );
  }
  if (diag.pairingGaps?.length) {
    diagBlocks.push(
      '<div style="color:var(--warn);">• <b>配对缺项 (' +
        diag.pairingGaps.length +
        " 组)</b>：" +
        diag.pairingGaps
          .slice(0, 6)
          .map((g) => "配对 " + escapeHtml(g.pairId) + " 缺少分组 " + escapeHtml(g.missingGroups.join("/")))
          .join("；") +
        "</div>",
    );
  }

  const rowsHtml = (rep.columns || [])
    .map(
      (col, idx) =>
        '<tr data-dict-col-idx="' +
        idx +
        '">' +
        "<td><b>" +
        escapeHtml(col.name) +
        "</b> <span style='color:var(--muted);font-size:11px;'>(C" +
        col.colIndex +
        ")</span></td>" +
        '<td><select class="dict-ftype" style="font-size:11.5px;padding:2px 5px;">' +
        [
          ["identifier", "标识符/ID"],
          ["categorical", "分类/方法"],
          ["metric", "数值指标"],
          ["uncertainty", "中心±误差/区间"],
          ["pvalue", "显著性 p/q 值"],
          ["text", "普通文本"],
        ]
          .map(
            ([v, t]) =>
              '<option value="' + v + '"' + (col.fieldType === v ? " selected" : "") + ">" + t + "</option>",
          )
          .join("") +
        "</select></td>" +
        '<td><input type="text" class="dict-unit" value="' +
        escapeHtml(col.unit || "") +
        '" placeholder="无" style="width:58px;font-size:11.5px;padding:2px 5px;" /></td>' +
        '<td><select class="dict-dir" style="font-size:11.5px;padding:2px 5px;">' +
        [
          ["max", "↑ 越大越好"],
          ["min", "↓ 越小越好"],
          ["none", "— 不排名"],
        ]
          .map(
            ([v, t]) =>
              '<option value="' + v + '"' + (col.direction === v ? " selected" : "") + ">" + t + "</option>",
          )
          .join("") +
        "</select></td>" +
        '<td><input type="number" class="dict-prec" min="0" max="20" value="' +
        (col.precision === null || col.precision === undefined ? "" : col.precision) +
        '" placeholder="原值" style="width:56px;font-size:11.5px;padding:2px 5px;" /></td>' +
        '<td><select class="dict-role" style="font-size:11.5px;padding:2px 5px;">' +
        [
          ["none", "普通列"],
          ["row_label", "行方法名"],
          ["group", "实验分组"],
          ["pair_id", "配对样本ID"],
        ]
          .map(
            ([v, t]) =>
              '<option value="' + v + '"' + (col.role === v ? " selected" : "") + ">" + t + "</option>",
          )
          .join("") +
        "</select></td>" +
        '<td><select class="dict-unc" style="font-size:11.5px;padding:2px 5px;">' +
        [
          ["none", "无误差项"],
          ["sd", "± SD (标准差)"],
          ["se", "± SE (标准误)"],
          ["ci95", "95% CI"],
          ["iqr", "IQR"],
          ["unspecified", "待注明误差"],
        ]
          .map(
            ([v, t]) =>
              '<option value="' +
              v +
              '"' +
              (col.uncertaintyKind === v ? " selected" : "") +
              ">" +
              t +
              "</option>",
          )
          .join("") +
        "</select></td>" +
        '<td><input type="text" class="dict-miss" value="' +
        escapeHtml((col.missingCodes || []).filter(Boolean).join(",")) +
        '" title="逗号分隔缺失码" style="width:94px;font-size:11.5px;padding:2px 5px;" /></td>' +
        "</tr>",
    )
    .join("");

  box.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;">' +
    '<div style="font-size:12.5px;"><b>可复核数据字典</b> · <code>' +
    escapeHtml(rep.datasetKey) +
    "</code> (" +
    rep.rowCount +
    " 行 × " +
    rep.colCount +
    ' 列 · 源文件零写入)</div><div style="display:flex;gap:6px;">' +
    '<button type="button" id="toolDictSaveBtn" class="mini-btn primary">✓ 确认并保存字典</button>' +
    '<button type="button" id="toolDictCloseBtn" class="mini-btn ghost">收起</button></div></div>' +
    (driftParts.length
      ? '<div style="font-size:12px;color:var(--accent);">' + escapeHtml(driftParts.join(" · ")) + "</div>"
      : "") +
    (diagBlocks.length
      ? '<div style="font-size:11.5px;display:flex;flex-direction:column;gap:3px;padding:6px 9px;background:var(--panel);border-radius:7px;">' +
        diagBlocks.join("") +
        "</div>"
      : '<div style="font-size:11.5px;color:var(--ok);">✓ 未发现缺失值、重复记录、无法转换单元格或配对缺项</div>') +
    '<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;font-size:11.5px;">' +
    "<thead><tr style='text-align:left;color:var(--muted);border-bottom:1px solid var(--border);'>" +
    "<th>列名</th><th>字段类型</th><th>单位</th><th>方向</th><th>精度</th><th>分组/配对</th><th>误差定义</th><th>缺失码</th></tr></thead>" +
    "<tbody>" +
    rowsHtml +
    "</tbody></table></div>";

  box.querySelector("#toolDictCloseBtn").onclick = () => {
    box.style.display = "none";
  };
  box.querySelector("#toolDictSaveBtn").onclick = async () => {
    const btn = box.querySelector("#toolDictSaveBtn");
    btn.disabled = true;
    try {
      const updatedCols = [...box.querySelectorAll("tr[data-dict-col-idx]")].map((tr) => {
        const orig = rep.columns[Number(tr.dataset.dictColIdx)];
        const precVal = tr.querySelector(".dict-prec").value.trim();
        const missStr = tr.querySelector(".dict-miss").value;
        const missArr = [
          "",
          ...missStr
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
        ];
        return {
          name: orig.name,
          fieldType: tr.querySelector(".dict-ftype").value,
          unit: tr.querySelector(".dict-unit").value.trim(),
          direction: tr.querySelector(".dict-dir").value,
          precision: precVal === "" ? null : Number(precVal),
          role: tr.querySelector(".dict-role").value,
          uncertaintyKind: tr.querySelector(".dict-unc").value,
          missingCodes: [...new Set(missArr)],
          confirmed: true,
        };
      });
      const res = await fetch("/api/tools/data-dictionary-save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          datasetKey: rep.datasetKey,
          columns: updatedCols,
        }),
      });
      const saved = await res.json();
      if (!res.ok || !saved.ok) throw Error(saved.error || "保存数据字典失败");
      showToast("已确认并保存数据字典（生成三线表与制图将自动复用）", "ok", 2300);
      await inspectActiveDataDictionary();
    } catch (err) {
      showToast(String(err), "err");
    } finally {
      btn.disabled = false;
    }
  };
}

async function inspectActiveDataDictionary() {
  const btn = $("toolDictInspectBtn");
  btn.disabled = true;
  try {
    const src = resolveActiveTabularInput();
    const res = await fetch("/api/tools/data-dictionary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: src.scope,
        fileRelPath: src.fileRelPath || undefined,
        rawDataText: src.fileRelPath ? undefined : src.rawDataText,
        datasetKey: src.datasetKey,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw Error(data.error || "解析数据字典失败");
    renderDataDictionaryBox(data);
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    btn.disabled = false;
  }
}

$("toolDictInspectBtn").onclick = () => void inspectActiveDataDictionary();
$("toolTableGenBtn").onclick = async () => {
  invalidateTable();
  const serial = tableGeneration;
  $("toolTableGenBtn").disabled = true;
  try {
    const picked = $("toolTabularFileSelect").value;
    let scope = "paper",
      fileRelPath = "";
    if (picked && picked.includes(":")) {
      const idx = picked.indexOf(":");
      scope = picked.slice(0, idx);
      fileRelPath = picked.slice(idx + 1);
    }
    if (fileRelPath && $("toolTableRawInput").value.trim())
      throw Error("请选择数据文件或粘贴表格，只保留一种数据来源");
    const res = await fetch("/api/tools/generate-table", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope,
        fileRelPath: fileRelPath || undefined,
        rawDataText: $("toolTableRawInput").value || undefined,
        caption: $("toolTableCaptionInput").value.trim() || undefined,
        label: $("toolTableLabelInput").value.trim() || undefined,
        decimals: $("tableDecimals").value,
        directions: Object.fromEntries(
          [...$("tableDirections").querySelectorAll("select")]
            .filter((s) => s.value)
            .map((s) => [s.dataset.header, s.value]),
        ),
        highlightBest: $("toolTableBoldBestCheck").checked,
      }),
    });
    const data = await res.json();
    if (serial !== tableGeneration) return;
    if (!res.ok || data.error || !data.latexTable) throw Error(data.error || "生成三线表失败");
    $("toolTableLatexOutput").value = data.latexTable || "";
    lastExistingProjectLabels = Array.isArray(data.existingProjectLabels) ? data.existingProjectLabels : [];
    const rows = data.sourceRows || [];
    const warningLines = [...(data.warnings || [])];
    if (data.sourceFile) {
      const fileKey =
        (state.workspace?.id || "") + ":" + data.sourceFile.scope + ":" + data.sourceFile.fileRelPath;
      const prevBest = lastTableBestByFile.get(fileKey);
      const curBest = data.bestSummary || {};
      if (prevBest) {
        const winnerChanges = [];
        for (const [col, cur] of Object.entries(curBest)) {
          const old = prevBest[col];
          if (old && (old.winner !== cur.winner || old.value !== cur.value)) {
            winnerChanges.push(
              col +
                " 首名由 " +
                old.winner +
                " (" +
                old.value +
                ") 更新为 " +
                cur.winner +
                " (" +
                cur.value +
                ")",
            );
          }
        }
        if (winnerChanges.length) {
          warningLines.unshift("✓ 已按最新数据文件重新生成：" + winnerChanges.join("；"));
        }
      }
      lastTableBestByFile.set(fileKey, curBest);
      boundTableSource = {
        ...data.sourceFile,
        workspaceId: state.workspace?.id || "",
      };
      const reqDirections = Object.fromEntries(
        [...$("tableDirections").querySelectorAll("select")]
          .filter((s) => s.value)
          .map((s) => [s.dataset.header, s.value]),
      );
      const decStr = $("tableDecimals").value.trim();
      lastGeneratedTableMeta = {
        source: {
          scope: data.sourceFile.scope,
          fileRelPath: data.sourceFile.fileRelPath,
          sourceVersion: data.sourceFile.version,
          datasetKey: data.sourceFile.scope + ":" + data.sourceFile.fileRelPath,
        },
        params: {
          caption: $("toolTableCaptionInput").value.trim() || undefined,
          highlightBest: $("toolTableBoldBestCheck").checked,
          ...(decStr !== "" ? { decimals: Number(decStr) } : {}),
          ...(Object.keys(reqDirections).length ? { directions: reqDirections } : {}),
        },
        sourceRows: rows,
        bestSummary: data.bestSummary || {},
      };
      startTableFreshnessWatch();
    } else {
      lastGeneratedTableMeta = null;
    }
    $("tableWarnings").textContent = warningLines.join("\n");
    const preview = $("tablePreview");
    preview.open = true;
    preview.querySelector("summary").textContent =
      "源数据对照 · " + data.rowCount + " 行" + (rows.length > 101 ? "（展示前 100 行）" : "");
    preview.querySelector("table").innerHTML = rows
      .slice(0, 101)
      .map(
        (r, i) =>
          "<tr>" +
          r.map((v) => (i ? "<td>" + escapeHtml(v) + "</td>" : "<th>" + escapeHtml(v) + "</th>")).join("") +
          "</tr>",
      )
      .join("");
    const controls = $("tableDirections");
    const previous = new Map(
      [...controls.querySelectorAll("select")].map((s) => [s.dataset.header, s.value]),
    );
    controls.replaceChildren();
    for (const header of (rows[0] || []).slice(1)) {
      const label = document.createElement("label"),
        direction = document.createElement("select");
      direction.dataset.header = header;
      for (const [value, title] of [
        ["", "自动"],
        ["max", "越大越好"],
        ["min", "越小越好"],
        ["none", "不排名"],
      ])
        direction.add(new Option(title, value));
      direction.value = previous.get(header) || "";
      label.append(header, direction);
      controls.append(label);
    }
    $("toolTableCopyBtn").disabled = $("toolTableInsertBtn").disabled = false;
    showToast("已生成规范 booktabs 三线表（" + data.rowCount + " 行 × " + data.colCount + " 列）", "ok");
  } catch (error) {
    if (serial === tableGeneration) {
      $("tableWarnings").textContent =
        String(error) + ($("toolTableLatexOutput").value ? "。下方仍为旧结果。" : "");
      showToast(String(error), "err");
    }
  } finally {
    if (serial === tableGeneration) $("toolTableGenBtn").disabled = false;
  }
};

$("toolTableCopyBtn").onclick = async () => {
  if (!(await verifyBoundTableFresh(true))) return;
  const txt = $("toolTableLatexOutput").value;
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    showToast("已复制 LaTeX 三线表代码", "ok");
  } catch {
    showToast("未能访问剪贴板，请手动复制表格代码", "warn");
  }
};
function applySynchronousTableInsertToEditor(rawTableLatex) {
  const ed = $("editor");
  let docText = ed.value;
  let cursor = ed.selectionStart ?? docText.length;
  let txt = rawTableLatex;
  const stripped = docText.replace(/(?<!\\)%[^\r\n]*/g, "");
  const notes = [];

  const knownLabels = new Set(lastExistingProjectLabels || []);
  for (const m of stripped.matchAll(/\\label\s*\{([^}]+)\}/g)) {
    if (m[1]?.trim()) knownLabels.add(m[1].trim());
  }
  const labelMatch = txt.match(/\\label\s*\{([^}]+)\}/);
  if (labelMatch) {
    const baseLabel = labelMatch[1].trim();
    if (knownLabels.has(baseLabel)) {
      let idx = 2;
      let nextLabel = baseLabel + "-" + idx;
      while (knownLabels.has(nextLabel)) {
        idx++;
        nextLabel = baseLabel + "-" + idx;
      }
      txt = txt.replace(labelMatch[0], "\\label{" + nextLabel + "}");
      notes.push("标签自动去重为 " + nextLabel);
    }
  }

  const hasDocClass = /\\documentclass\b/.test(stripped);
  const beginDocMatch = /\\begin\s*\{document\}/.exec(docText);
  if (hasDocClass && beginDocMatch) {
    const preloadsBooktabs = /\\documentclass(?:\[[^\]]*\])?\{(?:memoir|acmart|beamer)\}/.test(stripped);
    const hasBooktabs = preloadsBooktabs || /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bbooktabs\b/.test(stripped);
    const hasGraphicx = /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bgraphicx\b/.test(stripped);
    const missingPkgs = [];
    if (/\\(?:toprule|midrule|bottomrule)\b/.test(txt) && !hasBooktabs) missingPkgs.push("booktabs");
    if (/\\(?:resizebox|includegraphics)\b/.test(txt) && !hasGraphicx) missingPkgs.push("graphicx");
    if (missingPkgs.length) {
      const pkgLine = "\\usepackage{" + missingPkgs.join(",") + "}\n";
      const insertAt = beginDocMatch.index;
      docText = docText.slice(0, insertAt) + pkgLine + docText.slice(insertAt);
      if (cursor >= insertAt) cursor += pkgLine.length;
      notes.push("导言区已补齐 " + missingPkgs.join(", "));
    }
  } else if (!hasDocClass && txt.includes("\\toprule")) {
    notes.push("请确认主稿导言区已加载 booktabs 宏包");
  }

  ed.value = docText.slice(0, cursor) + "\n" + txt + "\n" + docText.slice(cursor);
  updateLineNumbers();
  updateDirtyState();
  return { finalTableLatex: txt, notes };
}

async function persistUpdatedEntryPreambleIfNeeded(plan) {
  if (!plan || !plan.entryTexFile || typeof plan.updatedEntryTex !== "string") return false;
  if (state.activeScope === "paper" && state.activeFile === plan.entryTexFile) return false;
  try {
    const stRes = await fetch("/api/file?stat=1&scope=paper&path=" + encodeURIComponent(plan.entryTexFile));
    const stData = await stRes.json();
    if (!stRes.ok || !stData.version) return false;
    const saveRes = await client.save({
      path: plan.entryTexFile,
      scope: "paper",
      version: stData.version,
      content: plan.updatedEntryTex,
    });
    return saveRes.ok;
  } catch {
    return false;
  }
}

const pendingTableBindingsByFile = new Map();

async function flushPendingTableBindingsOnSave(savedPath, savedContent) {
  const list = pendingTableBindingsByFile.get(savedPath);
  if (!list || !list.length) return;
  pendingTableBindingsByFile.delete(savedPath);
  for (const item of list) {
    if (item.finalLabel && !savedContent.includes(item.finalLabel)) continue;
    try {
      await fetch("/api/tools/table-insert-plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetTexFile: savedPath,
          targetTexContent: savedContent,
          tableLatex: item.tableLatex,
          persistBinding: true,
          registerBinding: item.metaToBind,
        }),
      });
    } catch {}
  }
}

$("toolTableInsertBtn").onclick = async () => {
  if (boundTableSource && !(await verifyBoundTableFresh(true))) return;
  if (state.activeScope !== "paper" || !/\.tex$/i.test(state.activeFile || "")) {
    showToast("请先在论文目录中打开一个 TeX 文件", "warn");
    return;
  }
  const txt = $("toolTableLatexOutput").value;
  if (!txt) return;
  const targetTexFile = state.activeFile;
  const beforeInsertDocText = $("editor").value;
  const metaToBind = lastGeneratedTableMeta;
  const { finalTableLatex, notes } = applySynchronousTableInsertToEditor(txt);
  stopTableFreshnessWatch();
  $("academicToolsModal").classList.remove("open");

  if (metaToBind || !/\\documentclass\b/.test(beforeInsertDocText)) {
    if (metaToBind) notes.push("保存文稿后自动写入数据源追踪");
    void fetch("/api/tools/table-insert-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetTexFile,
        targetTexContent: beforeInsertDocText,
        tableLatex: finalTableLatex,
        persistBinding: false,
        ...(metaToBind ? { registerBinding: metaToBind } : {}),
      }),
    })
      .then(async (r) => (r.ok ? r.json() : null))
      .then(async (plan) => {
        if (!plan || !plan.ok) return;
        let resolvedLatex = finalTableLatex;
        if (
          plan.finalTableLatex &&
          plan.finalTableLatex !== finalTableLatex &&
          state.activeFile === targetTexFile
        ) {
          const cur = $("editor").value;
          const idx = cur.lastIndexOf(finalTableLatex);
          if (idx >= 0) {
            $("editor").value =
              cur.slice(0, idx) + plan.finalTableLatex + cur.slice(idx + finalTableLatex.length);
            updateLineNumbers();
            updateDirtyState();
            resolvedLatex = plan.finalTableLatex;
          }
        }
        if (metaToBind) {
          const arr = pendingTableBindingsByFile.get(targetTexFile) || [];
          arr.push({
            finalLabel: plan.finalLabel || "",
            tableLatex: resolvedLatex,
            metaToBind,
          });
          pendingTableBindingsByFile.set(targetTexFile, arr);
        }
        if (await persistUpdatedEntryPreambleIfNeeded(plan)) {
          showToast("主稿 " + plan.entryTexFile + " 导言区已自动补齐所需宏包", "ok", 2600);
        }
      })
      .catch(() => {});
  }

  showToast(
    "已插入到当前编辑器光标处" +
      (notes.length ? "（" + notes.join("；") + "）" : "") +
      "（按 Ctrl+Enter 编译预览）",
    "ok",
  );
};

async function openTableRefreshMergeDialog(bindingId) {
  const box = $("tableImpactBox");
  const unsavedBuffers = collectActiveUnsavedTexBuffers();
  if (unsavedBuffers && Object.keys(unsavedBuffers).length) {
    if (!(await guardDraft())) return;
  }
  const res = await fetch("/api/tools/table-refresh-plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bindingId }),
  });
  const plan = await res.json();
  if (!res.ok || !plan.ok) {
    showToast(plan.error || "生成表格刷新预演失败", "err");
    return;
  }

  const mergeWrap = document.createElement("div");
  mergeWrap.className = "hub-section";
  mergeWrap.style.cssText =
    "padding:10px 12px;border:1px solid var(--accent);display:flex;flex-direction:column;gap:8px;background:var(--bg-elev);";

  const diffNote = plan.hasManualEdits
    ? '<div style="color:var(--warn);font-size:12px;">⚠ 检测到稿件中的表格含有手工修改：<b>' +
      escapeHtml((plan.manualDifferences || []).join("；")) +
      "</b>。请选择合并方式：</div>"
    : '<div style="color:var(--ok);font-size:12px;">✓ 稿件中的表格未包含额外手工改动，可直接刷新为最新数据。</div>';

  mergeWrap.innerHTML =
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
    "<strong>表格刷新与手工修改对比 · <code>" +
    escapeHtml(plan.label) +
    "</code> (" +
    escapeHtml(plan.targetTexFile) +
    ")</strong>" +
    '<button type="button" class="mini-btn ghost" data-merge-cancel="1">取消</button></div>' +
    diffNote +
    '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:8px;">' +
    '<div><div style="font-size:11.5px;color:var(--muted);margin-bottom:3px;">当前稿件表格</div>' +
    '<pre style="margin:0;padding:7px;background:var(--bg);border-radius:6px;font-size:11px;max-height:190px;overflow:auto;">' +
    escapeHtml(plan.currentManuscriptLatex) +
    "</pre></div>" +
    (plan.hasManualEdits
      ? '<div><div style="font-size:11.5px;color:var(--accent);margin-bottom:3px;">合并方案：保留手改表题/排版/行名 + 刷新数值</div>' +
        '<pre style="margin:0;padding:7px;background:var(--bg);border-radius:6px;font-size:11px;max-height:190px;overflow:auto;">' +
        escapeHtml(plan.mergedPreserveManualLatex) +
        "</pre></div>"
      : "") +
    '<div><div style="font-size:11.5px;color:var(--muted);margin-bottom:3px;">全新重生成表格</div>' +
    '<pre style="margin:0;padding:7px;background:var(--bg);border-radius:6px;font-size:11px;max-height:190px;overflow:auto;">' +
    escapeHtml(plan.freshRegeneratedLatex) +
    "</pre></div></div>" +
    '<div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">' +
    '<button type="button" class="mini-btn" data-merge-strat="keep_manual">保留当前手改不写入</button>' +
    '<button type="button" class="mini-btn" data-merge-strat="overwrite_regenerated">覆盖为全新重生成版</button>' +
    '<button type="button" class="mini-btn primary" data-merge-strat="preserve_manual">' +
    (plan.hasManualEdits ? "✓ 保留手改并刷新数据 (推荐)" : "✓ 确认刷新写入") +
    "</button></div>";

  const prevDialog = box.querySelector("[data-merge-dialog-host]");
  if (prevDialog) prevDialog.remove();
  mergeWrap.dataset.mergeDialogHost = "1";
  box.prepend(mergeWrap);

  mergeWrap.querySelector("[data-merge-cancel]").onclick = () => mergeWrap.remove();
  mergeWrap.querySelectorAll("[data-merge-strat]").forEach((btn) => {
    btn.onclick = async () => {
      const strategy = btn.dataset.mergeStrat;
      btn.disabled = true;
      try {
        const applyRes = await fetch("/api/tools/table-refresh-apply", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bindingId: plan.bindingId,
            strategy,
            expectedFileVersion: plan.targetFileVersion || undefined,
            expectedSourceVersion: plan.sourceVersion || undefined,
          }),
        });
        const applied = await applyRes.json();
        if (!applyRes.ok || !applied.ok) throw Error(applied.error || "刷新表格失败");
        mergeWrap.remove();
        if (applied.cancelled) {
          showToast("已保留当前手改表格，未写入任何修改", "info", 2200);
          return;
        }
        if (state.activeScope === "paper" && state.activeFile === applied.targetTexFile) {
          await openFile(applied.targetTexFile, "paper");
        }
        showToast("已按所选策略刷新表格 " + plan.label + "（已自动备份）", "ok", 2800);
        await runDataImpactScan(
          applied.backupId
            ? { backupId: applied.backupId, bindingId: plan.bindingId, targetTexFile: applied.targetTexFile }
            : null,
        );
      } catch (err) {
        btn.disabled = false;
        showToast(String(err), "err");
      }
    };
  });
}

async function runDataImpactScan(lastUndoInfo = null) {
  const btn = $("toolDataImpactBtn");
  const box = $("tableImpactBox");
  if (!btn || !box) return;
  btn.disabled = true;
  box.style.display = "flex";
  box.innerHTML = renderSkeletonBlock("正在核对绑定的实验数据、三线表、关联图稿及正文结论...");
  try {
    const unsavedBuffers = collectActiveUnsavedTexBuffers();
    const res = await fetch("/api/tools/data-impact-scan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(unsavedBuffers ? { unsavedBuffers } : {}) }),
    });
    const rep = await res.json();
    if (!res.ok || !rep.ok) throw Error(rep.error || "扫描数据影响失败");

    const undoBanner = lastUndoInfo
      ? '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:7px;background:var(--panel);font-size:12px;">' +
        "<span>✓ 刚刚已完成表格刷新并创建本地备份</span>" +
        '<button type="button" id="toolTableRefreshUndoBtn" class="mini-btn">↶ 撤销上次刷新</button></div>'
      : "";

    const affTables = rep.affectedTables || [];
    const affFigs = rep.affectedFigures || [];
    const affSents = rep.affectedSentences || [];

    const totalTracked = (rep.trackedTableCount || 0) + (rep.trackedFigureCount || 0);
    if (!totalTracked) {
      box.innerHTML =
        undoBanner +
        '<div style="display:flex;justify-content:space-between;align-items:center;">' +
        '<div style="font-size:12px;color:var(--muted);">当前项目尚未插入绑定数据文件的三线表或本地可复现图表。从上方选择数据文件生成并插入后，当 CSV/JSON 更新时即可在此追踪受影响的表、图与正文。</div>' +
        '<button type="button" id="toolImpactCloseBtn" class="mini-btn ghost">收起</button></div>';
    } else if (!affTables.length && !affFigs.length && !affSents.length) {
      box.innerHTML =
        undoBanner +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
        '<div style="font-size:12.5px;color:var(--ok);">✓ 已追踪 ' +
        (rep.trackedTableCount || 0) +
        " 张三线表、" +
        (rep.trackedFigureCount || 0) +
        " 幅关联图表均与当前数据文件版本完全一致，无过期结论。</div>" +
        '<button type="button" id="toolImpactCloseBtn" class="mini-btn ghost">收起</button></div>';
    } else {
      const tblHtml = affTables
        .map(
          (t) =>
            '<div style="padding:8px 10px;background:var(--panel);border-radius:7px;border-left:3px solid var(--warn);display:flex;flex-direction:column;gap:4px;">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<div style="font-size:12.5px;"><b>受影响表格 <code>' +
            escapeHtml(t.label) +
            "</code></b> · " +
            escapeHtml(t.targetTexFile) +
            " ← <code>" +
            escapeHtml(t.fileRelPath) +
            "</code>" +
            (t.hasManualEdits
              ? ' <span class="fr-cat-pill" style="color:var(--warn);">含手工修改</span>'
              : "") +
            "</div>" +
            (t.status === "stale"
              ? '<button type="button" class="mini-btn primary" data-tbl-refresh-id="' +
                escapeHtml(t.bindingId) +
                '">预览差异并合并刷新</button>'
              : '<span style="color:var(--err);font-size:11.5px;">源数据文件缺失</span>') +
            "</div>" +
            (t.changedCells?.length
              ? '<div style="font-size:11.5px;color:var(--text-2);">变更单元格：' +
                t.changedCells
                  .slice(0, 6)
                  .map(
                    (c) =>
                      escapeHtml(c.rowKey) +
                      " [" +
                      escapeHtml(c.column) +
                      ": " +
                      escapeHtml(c.oldValue) +
                      " → " +
                      escapeHtml(c.newValue) +
                      "]",
                  )
                  .join("；") +
                "</div>"
              : "") +
            (t.winnerChanges?.length
              ? '<div style="font-size:11.5px;color:var(--accent);">排名变更：' +
                t.winnerChanges
                  .map(
                    (w) =>
                      escapeHtml(w.column) +
                      " 最优由 " +
                      escapeHtml(w.oldWinner) +
                      " (" +
                      escapeHtml(w.oldValue) +
                      ") 变为 " +
                      escapeHtml(w.newWinner) +
                      " (" +
                      escapeHtml(w.newValue) +
                      ")",
                  )
                  .join("；") +
                "</div>"
              : "") +
            "</div>",
        )
        .join("");

      const figHtml = affFigs
        .map(
          (f) =>
            '<div style="padding:8px 10px;background:var(--panel);border-radius:7px;border-left:3px solid var(--accent);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">' +
            '<div style="font-size:12px;"><b>受影响图表 <code>' +
            escapeHtml(f.label || f.figureRelPath) +
            "</code></b> · " +
            escapeHtml(f.figureRelPath) +
            "（变更列: " +
            escapeHtml((f.changedColumns || []).join("、") || f.fileRelPath) +
            "）</div>" +
            (f.specRelPath
              ? '<button type="button" class="mini-btn primary" data-fig-redraw-id="' +
                escapeHtml(f.bindingId) +
                '">按最新数据重绘</button>'
              : '<span style="font-size:11.5px;color:var(--muted);">需核对重绘</span>') +
            "</div>",
        )
        .join("");

      const sentHtml = affSents
        .map(
          (s) =>
            '<div style="padding:7px 10px;background:var(--panel);border-radius:7px;display:flex;justify-content:space-between;align-items:center;gap:8px;">' +
            '<div style="font-size:11.5px;"><b>' +
            escapeHtml(s.file) +
            ":L" +
            s.line +
            "</b> — " +
            escapeHtml(s.sentence.slice(0, 140)) +
            '<div style="color:var(--warn);margin-top:2px;">' +
            escapeHtml((s.reasons || []).join("；")) +
            "</div></div>" +
            '<button type="button" class="mini-btn ghost" data-impact-jump-file="' +
            escapeHtml(s.file) +
            '" data-impact-jump-line="' +
            s.line +
            '" data-impact-jump-snip="' +
            escapeHtml(s.sentence.slice(0, 32)) +
            '">定位 ↗</button></div>',
        )
        .join("");

      box.innerHTML =
        undoBanner +
        '<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">' +
        '<div style="font-size:12.5px;font-weight:700;">数据变更影响追踪：受影响表格 ' +
        affTables.length +
        " 张 · 受影响图稿 " +
        affFigs.length +
        " 幅 · 待核对正文 " +
        affSents.length +
        " 处（未受影响表 " +
        (rep.unaffectedTables?.length || 0) +
        " / 图 " +
        (rep.unaffectedFigures?.length || 0) +
        " 已排除）</div>" +
        '<button type="button" id="toolImpactCloseBtn" class="mini-btn ghost">收起</button></div>' +
        tblHtml +
        figHtml +
        sentHtml;
    }

    const closeBtn = box.querySelector("#toolImpactCloseBtn");
    if (closeBtn) closeBtn.onclick = () => (box.style.display = "none");

    const undoBtn = box.querySelector("#toolTableRefreshUndoBtn");
    if (undoBtn && lastUndoInfo) {
      undoBtn.onclick = async () => {
        undoBtn.disabled = true;
        try {
          const uRes = await fetch("/api/tools/table-refresh-undo", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              backupId: lastUndoInfo.backupId,
              bindingId: lastUndoInfo.bindingId,
            }),
          });
          const uData = await uRes.json();
          if (!uRes.ok || !uData.ok) throw Error(uData.error || "撤销失败");
          if (state.activeScope === "paper" && state.activeFile === lastUndoInfo.targetTexFile) {
            await openFile(lastUndoInfo.targetTexFile, "paper");
          }
          showToast("已恢复到刷新前的表格与绑定状态", "ok", 2500);
          await runDataImpactScan();
        } catch (err) {
          undoBtn.disabled = false;
          showToast(String(err), "err");
        }
      };
    }

    box.querySelectorAll("[data-tbl-refresh-id]").forEach((b) => {
      b.onclick = () => void openTableRefreshMergeDialog(b.dataset.tblRefreshId);
    });
    box.querySelectorAll("[data-fig-redraw-id]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const rRes = await fetch("/api/tools/plot-redraw", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ bindingId: b.dataset.figRedrawId }),
          });
          const rData = await rRes.json();
          if (!rRes.ok || !rData.ok) throw Error(rData.error || "重绘图表失败");
          showToast("已按最新数据重绘图表 " + (rData.figureRelPath || ""), "ok", 2600);
          await runDataImpactScan();
        } catch (err) {
          b.disabled = false;
          showToast(String(err), "err");
        }
      };
    });
    box.querySelectorAll("[data-impact-jump-file]").forEach((b) => {
      b.onclick = () => {
        $("academicToolsModal").classList.remove("open");
        jumpToTexSnippet(
          b.dataset.impactJumpFile,
          b.dataset.impactJumpSnip,
          Number(b.dataset.impactJumpLine),
        );
      };
    });
  } catch (err) {
    box.innerHTML = '<div style="color:var(--err);">' + escapeHtml(String(err)) + "</div>";
  } finally {
    btn.disabled = false;
  }
}

$("toolDataImpactBtn").onclick = () => void runDataImpactScan();

$("toolNotationRunBtn").onclick = async () => {
  $("toolNotationRunBtn").disabled = true;
  $("toolNotationResultBox").innerHTML = renderSkeletonBlock(
    "正在基于当前稿件快照扫描英文缩写定义、语境（正文/摘要/图注）、目标期刊引用规范与数学符号作用域...",
  );
  try {
    const unsavedBuffers = collectActiveUnsavedTexBuffers();
    const res = await fetch("/api/tools/notation-guard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deepAiMathCheck: $("toolNotationAiMathCheck").checked,
        modelSpec: getEffectiveRoleSpec("corpus_analysis"),
        ...(unsavedBuffers ? { unsavedBuffers } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "扫描失败");
    const issues = data.issues || [];
    const checkedFiles = data.filesChecked || [];
    const terms = data.acronymsDetected || [];
    const mathSyms = data.mathSymbolsDetected || [];

    const scopeText = checkedFiles.length
      ? checkedFiles
          .map(
            (f) =>
              escapeHtml(f.file) +
              " (" +
              (f.unsaved ? "编辑器未保存草稿 · " : "已存快照 · ") +
              escapeHtml(String(f.version || "").slice(0, 7)) +
              ")",
          )
          .join("、")
      : "当前主稿";

    const glossaryHtml =
      terms.length || mathSyms.length
        ? '<details class="hub-section" style="padding:8px 11px;font-size:12px;">' +
          '<summary style="cursor:pointer;font-weight:700;">术语表与数学符号作用域快照（缩写 ' +
          terms.length +
          " 项 · 符号 " +
          mathSyms.length +
          " 项）</summary>" +
          '<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px;">' +
          terms
            .map(
              (t) =>
                '<div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:4px 6px;background:var(--bg-elev);border-radius:6px;">' +
                "<div><b>" +
                escapeHtml(t.acronym) +
                "</b>" +
                (t.expansions?.length > 1
                  ? ' <span style="color:var(--warn);">全称冲突: ' +
                    escapeHtml(t.expansions.join(" / ")) +
                    "</span>"
                  : t.expansion
                    ? " — " + escapeHtml(t.expansion)
                    : ' <span style="color:var(--warn);">(未识别到有效全称)</span>') +
                "</div>" +
                '<span style="color:var(--muted);">' +
                (t.definedAt ? "定义于 " + escapeHtml(t.definedAt) : "未定义") +
                (t.scope === "caption" ? " [图注]" : t.scope === "abstract" ? " [摘要]" : "") +
                " · 出现 " +
                t.count +
                " 次</span></div>",
            )
            .join("") +
          (mathSyms.length
            ? '<div style="margin-top:4px;color:var(--muted);font-weight:600;">数学符号跨节作用域：</div>' +
              '<div style="display:flex;flex-wrap:wrap;gap:5px;">' +
              mathSyms
                .slice(0, 24)
                .map(
                  (m) =>
                    '<span style="padding:2px 7px;border-radius:5px;background:var(--bg-elev);border:1px solid var(--border);"><code>' +
                    escapeHtml(m.symbol) +
                    "</code> (" +
                    escapeHtml(m.firstSeenAt) +
                    " · " +
                    escapeHtml((m.sections || []).join("/")) +
                    ")</span>",
                )
                .join("") +
              "</div>"
            : "") +
          "</div></details>"
        : "";

    $("toolNotationResultBox").innerHTML =
      '<div class="hub-section" style="padding:8px 11px;font-size:12px;color:var(--muted);">' +
      "<b>本次检查快照</b>：" +
      scopeText +
      "</div>" +
      (data.aiMathSummary
        ? '<div class="hub-section" style="padding:8px 11px;font-size:12.5px;"><b>AI 数学符号审计总结</b>：' +
          escapeHtml(data.aiMathSummary) +
          "</div>"
        : "") +
      (issues.length === 0
        ? '<div style="color:var(--ok);font-weight:700;padding:10px;">✓ 当前快照未发现缩写漏定义、同名异义、疑似假定义或期刊引用格式冲突（共核查 ' +
          checkedFiles.length +
          " 个文件）。</div>"
        : issues
            .map(
              (iss) =>
                '<div class="hub-section" style="padding:8px 11px;border-left:3px solid ' +
                (iss.severity === "warn" ? "var(--warn)" : "var(--accent)") +
                ';display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
                '<div style="font-size:12.5px;"><b>[' +
                escapeHtml(iss.symbolOrTerm) +
                "]</b> " +
                escapeHtml(iss.message) +
                ' <span style="color:var(--muted);">(' +
                escapeHtml(iss.file) +
                (iss.line ? ":L" + iss.line : "") +
                ")</span></div>" +
                '<button type="button" class="mini-btn ghost" data-jump-iss-file="' +
                escapeHtml(iss.file) +
                '" data-jump-iss-line="' +
                (iss.line || 0) +
                '" data-jump-iss-term="' +
                escapeHtml(iss.symbolOrTerm) +
                '">定位 ↗</button>' +
                "</div>",
            )
            .join("")) +
      glossaryHtml;

    $("toolNotationResultBox")
      .querySelectorAll("[data-jump-iss-file]")
      .forEach((b) => {
        b.onclick = () => {
          $("academicToolsModal").classList.remove("open");
          jumpToTexSnippet(
            b.dataset.jumpIssFile,
            b.dataset.jumpIssTerm.split(" ")[0],
            Number(b.dataset.jumpIssLine),
          );
        };
      });
  } catch (err) {
    $("toolNotationResultBox").innerHTML =
      '<div style="color:var(--err);">' + escapeHtml(String(err)) + "</div>";
  } finally {
    $("toolNotationRunBtn").disabled = false;
  }
};

// --- Tool 4: Local Reverse Outline & Contribution-to-Evidence Traceability (B03) ---
let lastOutlineReport = null;

function collectActiveUnsavedTexBuffers() {
  if (
    state.isDirty &&
    state.activeScope === "paper" &&
    state.activeFile &&
    /\.tex$/i.test(state.activeFile)
  ) {
    return { [state.activeFile]: $("editor").value };
  }
  return undefined;
}

const OUTLINE_ROLE_LABELS = {
  gap: { label: "研究空缺", color: "#f59e0b" },
  claim: { label: "核心主张", color: "#60d9c4" },
  evidence: { label: "实验证据", color: "#60a5fa" },
  limitation: { label: "限定与局限", color: "#c084fc" },
  context: { label: "背景与方法", color: "var(--muted)" },
};

function renderReverseOutlineReport() {
  const box = $("toolOutlineResultBox");
  if (!box || !lastOutlineReport) return;
  const d = lastOutlineReport;
  const filter = $("toolOutlineRoleFilter").value;
  let html = "";

  const rc = d.roleCounts || {};
  const checkedSummary = (d.filesChecked || [])
    .map((f) => escapeHtml(f.file) + (f.unsaved ? " (未保存草稿)" : ""))
    .join("、");
  html +=
    '<div class="hub-section" style="padding:8px 11px;font-size:12px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;">' +
    "<div><b>解析范围</b>：" +
    (checkedSummary || "暂无 TeX 文稿") +
    (d.nonStandardStructure ? ' · <span style="color:var(--muted);">已兼容非标准章节结构</span>' : "") +
    ' · <span style="color:var(--muted);">提纲备注仅存于本地配置，不写回原稿</span></div>' +
    "<div>空缺 " +
    (rc.gap || 0) +
    " · 主张 " +
    (rc.claim || 0) +
    " · 证据 " +
    (rc.evidence || 0) +
    " · 局限 " +
    (rc.limitation || 0) +
    " · 待复核 " +
    (d.needsReviewItems || []).length +
    "</div></div>";

  if ((d.needsReviewItems || []).length > 0) {
    html +=
      '<div class="hub-section" style="padding:10px 12px;border-left:3px solid var(--warn);background:rgba(245,158,11,0.09);display:flex;flex-direction:column;gap:6px;">' +
      '<b style="color:var(--warn);font-size:12.5px;">⚠ 待复核项 (' +
      d.needsReviewItems.length +
      ") — 支撑结果缺失、标签失效或已确认段落发生变更</b>" +
      d.needsReviewItems
        .map(
          (nr) =>
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">' +
            "<div><b>" +
            escapeHtml(nr.title) +
            "</b>：" +
            escapeHtml(nr.reason) +
            "</div>" +
            '<button type="button" class="mini-btn ghost" data-outline-jump-file="' +
            escapeHtml(nr.file) +
            '" data-outline-jump-line="' +
            (nr.line || 1) +
            '">定位 ↗</button></div>',
        )
        .join("") +
      "</div>";
  }

  if (
    (d.abstractClaims || []).length > 0 &&
    (filter === "all" || filter === "needs_review" || filter === "claim")
  ) {
    const claimsToShow =
      filter === "needs_review"
        ? d.abstractClaims.filter((c) => c.status === "needs_review")
        : d.abstractClaims;
    if (claimsToShow.length > 0) {
      html +=
        '<div class="hub-section" style="padding:10px 12px;display:flex;flex-direction:column;gap:8px;">' +
        '<b style="font-size:13px;">摘要结论 → 正文段落与图表证据对照</b>' +
        claimsToShow
          .map((c) => {
            const badge =
              c.status === "needs_review"
                ? '<span style="color:var(--warn);font-weight:700;">⚠ 待复核</span>'
                : c.status === "supported"
                  ? '<span style="color:var(--ok);font-weight:700;">✓ 已有支撑</span>'
                  : '<span style="color:var(--muted);">背景陈述</span>';
            const paraLinks = (c.matchedParagraphs || [])
              .map(
                (p) =>
                  '<button type="button" class="mini-btn" data-outline-jump-file="' +
                  escapeHtml(p.file) +
                  '" data-outline-jump-line="' +
                  p.startLine +
                  '">段落 ' +
                  escapeHtml(p.sectionTitle) +
                  " (" +
                  escapeHtml(p.file) +
                  ":L" +
                  p.startLine +
                  ") ↗</button>",
              )
              .join(" ");
            const artLinks = (c.matchedArtifacts || [])
              .map(
                (a) =>
                  '<button type="button" class="mini-btn primary" data-outline-jump-file="' +
                  escapeHtml(a.file) +
                  '" data-outline-jump-line="' +
                  a.line +
                  '">' +
                  (a.kind === "figure" ? "图 " : a.kind === "table" ? "表 " : "式 ") +
                  escapeHtml(a.label) +
                  " (" +
                  escapeHtml(a.file) +
                  ":L" +
                  a.line +
                  ") ↗</button>",
              )
              .join(" ");
            return (
              '<div style="padding:8px 10px;border-radius:8px;background:var(--bg-elev);border:1px solid ' +
              (c.status === "needs_review" ? "var(--warn)" : "var(--border)") +
              ';display:flex;flex-direction:column;gap:5px;">' +
              '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">' +
              "<div>" +
              badge +
              " <span>" +
              escapeHtml(c.text) +
              "</span></div>" +
              '<button type="button" class="mini-btn ghost" data-outline-jump-file="' +
              escapeHtml(c.file) +
              '" data-outline-jump-line="' +
              c.line +
              '">摘要 L' +
              c.line +
              " ↗</button></div>" +
              (c.reviewReason
                ? '<div style="font-size:11.5px;color:var(--warn);">' + escapeHtml(c.reviewReason) + "</div>"
                : "") +
              (paraLinks || artLinks
                ? '<div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;"><span style="font-size:11.5px;color:var(--muted);">支撑来源：</span>' +
                  paraLinks +
                  artLinks +
                  "</div>"
                : "") +
              "</div>"
            );
          })
          .join("") +
        "</div>";
    }
  }

  const filteredParas = (d.paragraphs || []).filter((p) => {
    if (filter === "all") return true;
    if (filter === "needs_review") return p.needsReview;
    return p.role === filter;
  });

  if (!filteredParas.length) {
    html += '<div class="empty-hint">当前筛选条件下没有匹配的段落。</div>';
  } else {
    html += filteredParas
      .map((p) => {
        const rm = OUTLINE_ROLE_LABELS[p.role] || OUTLINE_ROLE_LABELS.context;
        return (
          '<div class="hub-section" data-outline-pid="' +
          escapeHtml(p.id) +
          '" data-outline-hash="' +
          escapeHtml(p.contentHash) +
          '" style="padding:9px 12px;border-left:3px solid ' +
          (p.needsReview ? "var(--warn)" : rm.color) +
          ';display:flex;flex-direction:column;gap:6px;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;font-size:12px;">' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<strong style="color:' +
          rm.color +
          ';">[' +
          escapeHtml(rm.label) +
          "]</strong>" +
          "<b>" +
          escapeHtml(p.sectionTitle) +
          "</b>" +
          '<span style="color:var(--muted);">' +
          escapeHtml(p.file) +
          ":L" +
          p.startLine +
          "-L" +
          p.endLine +
          "</span>" +
          (p.confirmed ? '<span style="color:var(--ok);font-weight:700;">✓ 已确认段意</span>' : "") +
          (p.refs?.length
            ? '<span style="color:var(--accent);">图表: ' + escapeHtml(p.refs.join(", ")) + "</span>"
            : "") +
          "</div>" +
          '<div style="display:flex;align-items:center;gap:6px;">' +
          '<select class="outline-role-sel" style="font-size:11.5px;padding:2px 6px;">' +
          ["gap", "claim", "evidence", "limitation", "context"]
            .map(
              (rk) =>
                '<option value="' +
                rk +
                '"' +
                (p.role === rk ? " selected" : "") +
                ">" +
                escapeHtml(OUTLINE_ROLE_LABELS[rk].label) +
                "</option>",
            )
            .join("") +
          "</select>" +
          '<button type="button" class="mini-btn ghost" data-outline-jump-file="' +
          escapeHtml(p.file) +
          '" data-outline-jump-line="' +
          p.startLine +
          '">回原稿 ↗</button>' +
          "</div></div>" +
          (p.reviewReason
            ? '<div style="font-size:11.5px;color:var(--warn);">⚠ ' + escapeHtml(p.reviewReason) + "</div>"
            : "") +
          '<div style="display:flex;gap:6px;align-items:center;">' +
          '<input type="text" class="outline-gist-inp" value="' +
          escapeHtml(p.gist) +
          '" placeholder="填写或确认本段核心段意（不写回原稿）..." style="flex:1;font-size:12px;padding:4px 8px;" />' +
          '<button type="button" class="mini-btn outline-save-btn">' +
          (p.confirmed ? "更新段意" : "✓ 确认段意") +
          "</button></div>" +
          "</div>"
        );
      })
      .join("");
  }

  box.innerHTML = html;
  for (const btn of box.querySelectorAll("button[data-outline-jump-file]")) {
    btn.onclick = () => {
      $("academicToolsModal").classList.remove("open");
      jumpToTexSnippet(btn.dataset.outlineJumpFile, "", Number(btn.dataset.outlineJumpLine) || 1);
    };
  }
  for (const card of box.querySelectorAll("[data-outline-pid]")) {
    const pid = card.dataset.outlinePid;
    const chash = card.dataset.outlineHash;
    const roleSel = card.querySelector(".outline-role-sel");
    const gistInp = card.querySelector(".outline-gist-inp");
    const saveBtn = card.querySelector(".outline-save-btn");
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try {
        const res = await fetch("/api/tools/reverse-outline-save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            paragraphId: pid,
            gist: gistInp.value,
            role: roleSel.value,
            confirmed: true,
            confirmedHash: chash,
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || "保存段意失败");
        showToast("段意与角色已保存（原稿未改动）", "ok", 1800);
        await runReverseOutlineScan();
      } catch (err) {
        showToast(String(err), "err");
      } finally {
        saveBtn.disabled = false;
      }
    };
  }
}

async function runReverseOutlineScan() {
  const btn = $("toolOutlineRunBtn");
  const box = $("toolOutlineResultBox");
  if (!btn || !box) return;
  btn.disabled = true;
  box.innerHTML = renderSkeletonBlock("正在本地解析章节段落、论证角色与摘要证据对照...");
  try {
    const unsavedBuffers = collectActiveUnsavedTexBuffers();
    const res = await fetch("/api/tools/reverse-outline", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(unsavedBuffers ? { unsavedBuffers } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "解析提纲失败");
    lastOutlineReport = data;
    renderReverseOutlineReport();
  } catch (err) {
    box.innerHTML = '<div style="color:var(--err);">' + escapeHtml(String(err)) + "</div>";
  } finally {
    btn.disabled = false;
  }
}

$("toolOutlineRunBtn").onclick = () => void runReverseOutlineScan();
$("toolOutlineRoleFilter").onchange = () => renderReverseOutlineReport();

// --- Tool 5: Local Illustrator-Free Reproducible Scientific Plotting (B08) ---
let lastPlotLatexSnippet = "";

function collectPlotRequestPayload(previewOnly, allowOverwrite = false) {
  const picked = $("toolPlotFileSelect").value;
  let scope = "paper",
    fileRelPath = "";
  if (picked && picked.includes(":")) {
    const idx = picked.indexOf(":");
    scope = picked.slice(0, idx);
    fileRelPath = picked.slice(idx + 1);
  }
  const rawDataText = $("toolPlotRawInput").value;
  if (fileRelPath && rawDataText.trim()) {
    throw Error("请只选择一种数据来源（数据文件或粘贴文本）");
  }
  return {
    scope,
    fileRelPath: fileRelPath || undefined,
    rawDataText: fileRelPath ? undefined : rawDataText || undefined,
    plotType: $("toolPlotTypeSelect").value,
    figureBaseName: $("toolPlotNameInput").value.trim() || undefined,
    xCol: $("toolPlotXInput").value.trim() || undefined,
    yCol: $("toolPlotYInput").value.trim() || undefined,
    groupCol: $("toolPlotGroupInput").value.trim() || undefined,
    pairCol: $("toolPlotPairInput").value.trim() || undefined,
    errCol: $("toolPlotErrInput").value.trim() || undefined,
    caption: $("toolPlotCaptionInput").value.trim() || undefined,
    label: $("toolPlotLabelInput").value.trim() || undefined,
    previewOnly,
    allowOverwrite,
  };
}

function renderPlotOutcome(data) {
  const prevBox = $("toolPlotPreviewBox");
  const stBox = $("toolPlotStatusBox");
  if (data.svgContent) {
    prevBox.style.display = "flex";
    prevBox.innerHTML = data.svgContent;
  }
  lastPlotLatexSnippet = data.latexSnippet || "";
  $("toolPlotInsertLatexBtn").disabled = Boolean(data.previewOnly) || !lastPlotLatexSnippet;

  const lines = [];
  if (data.previewOnly) {
    lines.push("✓ 已生成本地矢量图形预演（零写盘；确认无误后点击「保存矢量图与脚本」导出文件）。");
  } else {
    lines.push(
      "✓ 已导出：" +
        data.svgRelPath +
        " · " +
        data.pdfRelPath +
        " · 参数 " +
        data.specRelPath +
        " · 重绘脚本 " +
        data.scriptRelPath,
    );
  }
  if (data.sameSourceVersionTables?.length) {
    lines.push(
      "✓ 版本核验通过：与三线表 " + data.sameSourceVersionTables.join("、") + " 取自同一版数据文件。",
    );
  }
  if (data.staleTablesOnSameDataset?.length) {
    lines.push(
      "⚠ 同源表格 " +
        data.staleTablesOnSameDataset.join("、") +
        " 仍基于旧版数据，建议切换到「数据转三线表」点击扫描影响一并刷新。",
    );
  }
  for (const w of data.warnings || []) {
    lines.push("⚠ " + w);
  }
  stBox.innerHTML =
    lines.map((l) => "<div>" + escapeHtml(l) + "</div>").join("") +
    (!data.previewOnly && data.backupId
      ? '<div style="margin-top:5px;"><button type="button" id="toolPlotUndoBtn" class="mini-btn">↶ 撤销本次覆盖并恢复旧版图稿</button></div>'
      : "");
  if (!data.previewOnly && data.backupId && $("toolPlotUndoBtn")) {
    $("toolPlotUndoBtn").onclick = async () => {
      const btn = $("toolPlotUndoBtn");
      btn.disabled = true;
      try {
        const res = await fetch("/api/tools/plot-undo", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ backupId: data.backupId }),
        });
        const out = await res.json();
        if (!res.ok || !out.ok) throw Error(out.error || "撤销图表写入失败");
        await loadInfo(false);
        await refreshSavedPlotsList();
        stBox.innerHTML = '<div style="color:var(--ok);">✓ 已撤销刚才的图表覆盖并同步回滚数据绑定。</div>';
        showToast("已恢复旧版图表文件与绑定记录", "ok", 2500);
      } catch (err) {
        btn.disabled = false;
        showToast(String(err.message || err), "err", 4000);
      }
    };
  }
}

async function executePlotAction(previewOnly, allowOverwrite = false) {
  const btn = previewOnly ? $("toolPlotPreviewBtn") : $("toolPlotSaveBtn");
  btn.disabled = true;
  try {
    const payload = collectPlotRequestPayload(previewOnly, allowOverwrite);
    const res = await fetch("/api/tools/plot-generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (res.status === 409 && data.details?.existingFiles && !previewOnly && !allowOverwrite) {
      const ok = await reviewDialog({
        title: "确认覆盖已有可复现图稿",
        note: "以下文件已存在，确认后将自动备份旧版并写入新版：\n" + data.details.existingFiles.join("\n"),
        panes: [],
        accept: "备份并覆盖导出",
      });
      if (ok) {
        return await executePlotAction(false, true);
      }
      return;
    }
    if (!res.ok || !data.ok) throw Error(data.error || "生成科研图表失败");
    renderPlotOutcome(data);
    if (!previewOnly) {
      await loadInfo(false);
      await refreshSavedPlotsList();
      showToast("已保存矢量图与可复现脚本：" + data.pdfRelPath, "ok", 2600);
    }
  } catch (err) {
    $("toolPlotStatusBox").innerHTML =
      '<span style="color:var(--err);">' + escapeHtml(String(err)) + "</span>";
    showToast(String(err), "err");
  } finally {
    btn.disabled = false;
  }
}

async function refreshSavedPlotsList() {
  const host = $("toolPlotSavedList");
  if (!host) return;
  try {
    const res = await fetch("/api/tools/plot-list");
    const data = await res.json();
    if (!res.ok || !data.ok) return;
    const plots = data.plots || [];
    if (!plots.length) {
      host.innerHTML = "";
      return;
    }
    host.innerHTML =
      '<div style="font-size:12px;font-weight:700;color:var(--muted);margin-top:4px;">已保存的可复现图稿（支持免 Illustrator 从源数据一键重绘）：</div>' +
      plots
        .map(
          (p, idx) =>
            '<div style="padding:7px 10px;background:var(--panel);border-radius:7px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;">' +
            "<div><b>" +
            escapeHtml(p.figureBaseName) +
            "</b> (<code>" +
            escapeHtml(p.plotType) +
            "</code> · " +
            escapeHtml(p.pdfRelPath) +
            ")" +
            (p.isStale
              ? ' <span class="fr-cat-pill" style="color:var(--warn);">源数据已更新</span>'
              : ' <span style="color:var(--ok);font-size:11px;">✓ 最新</span>') +
            "</div>" +
            '<div style="display:flex;gap:6px;">' +
            '<button type="button" class="mini-btn ghost" data-plot-load-idx="' +
            idx +
            '">载入参数</button>' +
            '<button type="button" class="mini-btn primary" data-plot-redraw-spec="' +
            escapeHtml(p.specRelPath) +
            '">从数据重绘</button></div></div>',
        )
        .join("");

    host.querySelectorAll("[data-plot-load-idx]").forEach((b) => {
      b.onclick = () => {
        const p = plots[Number(b.dataset.plotLoadIdx)];
        if (!p?.spec) return;
        $("toolPlotTypeSelect").value = p.spec.plotType;
        $("toolPlotNameInput").value = p.spec.figureBaseName || "";
        $("toolPlotXInput").value = p.spec.xCol || "";
        $("toolPlotYInput").value = p.spec.yCol || "";
        $("toolPlotGroupInput").value = p.spec.groupCol || "";
        $("toolPlotPairInput").value = p.spec.pairCol || "";
        $("toolPlotErrInput").value = p.spec.errCol || "";
        $("toolPlotCaptionInput").value = p.spec.caption || "";
        $("toolPlotLabelInput").value = p.spec.label || "";
        if (p.spec.source) {
          $("toolPlotFileSelect").value = p.spec.source.scope + ":" + p.spec.source.fileRelPath;
        }
        showToast("已载入 " + p.figureBaseName + " 的可编辑绘图参数", "info", 1800);
      };
    });
    host.querySelectorAll("[data-plot-redraw-spec]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const rRes = await fetch("/api/tools/plot-redraw", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ specRelPath: b.dataset.plotRedrawSpec }),
          });
          const rData = await rRes.json();
          if (!rRes.ok || !rData.ok) throw Error(rData.error || "重绘失败");
          renderPlotOutcome(rData);
          await loadInfo(false);
          await refreshSavedPlotsList();
          showToast("已从最新数据文件重绘 " + rData.pdfRelPath, "ok", 2400);
        } catch (err) {
          b.disabled = false;
          showToast(String(err), "err");
        }
      };
    });
  } catch {}
}

$("toolPlotPreviewBtn").onclick = () => void executePlotAction(true);
$("toolPlotSaveBtn").onclick = () => void executePlotAction(false);
$("toolPlotInsertLatexBtn").onclick = async () => {
  if (!lastPlotLatexSnippet) return;
  if (state.activeScope !== "paper" || !/\.tex$/i.test(state.activeFile || "")) {
    showToast("请先打开一个论文 TeX 源文件", "warn");
    return;
  }
  const ed = $("editor");
  const docText = ed.value;
  const cursor = ed.selectionStart ?? docText.length;
  try {
    const res = await fetch("/api/tools/table-insert-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetTexFile: state.activeFile,
        targetTexContent: docText,
        cursorOffset: cursor,
        tableLatex: lastPlotLatexSnippet,
        ...(collectActiveUnsavedTexBuffers() ? { unsavedBuffers: collectActiveUnsavedTexBuffers() } : {}),
      }),
    });
    const plan = await res.json();
    if (res.ok && plan.ok) {
      ed.value = plan.updatedTargetTex;
      await persistUpdatedEntryPreambleIfNeeded(plan);
    } else {
      ed.value = docText.slice(0, cursor) + "\n" + lastPlotLatexSnippet + "\n" + docText.slice(cursor);
    }
  } catch {
    ed.value = docText.slice(0, cursor) + "\n" + lastPlotLatexSnippet + "\n" + docText.slice(cursor);
  }
  updateLineNumbers();
  updateDirtyState();
  $("academicToolsModal").classList.remove("open");
  showToast("已插入图稿 LaTeX 引用代码", "ok", 2200);
};

// =========================================================================
// B11: Claim-to-Evidence Binding & Retraction / Correction / Concern Alerts
// =========================================================================
let lastClaimEvidenceState = { ledger: null, corpusItems: [] };

async function refreshClaimEvidencePanel(silent = false) {
  const sumBox = $("toolEvidenceSummaryBox");
  const listBox = $("toolEvidenceListBox");
  const sel = $("toolEvCorpusSelect");
  if (!sumBox || !listBox) return;
  try {
    const res = await fetch("/api/tools/claim-evidence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(collectActiveUnsavedTexBuffers() ? { unsavedBuffers: collectActiveUnsavedTexBuffers() } : {}),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "加载论断证据链失败");
    lastClaimEvidenceState = { ledger: data.ledger, corpusItems: data.corpusItems || [] };

    const prevSel = sel.value;
    sel.innerHTML = (data.corpusItems || []).length
      ? data.corpusItems
          .map(
            (c) =>
              '<option value="' +
              escapeHtml(c.id) +
              '">' +
              escapeHtml(c.title.slice(0, 62)) +
              (c.hasLocalPdf ? " [含原文PDF]" : " [仅摘要]") +
              "</option>",
          )
          .join("")
      : '<option value="">(参考库暂无文献，请先在「参考库」收录或导入 PDF)</option>';
    if (prevSel && (data.corpusItems || []).some((c) => c.id === prevSel)) sel.value = prevSel;

    const s = data.ledger.summary;
    sumBox.className =
      "sub-verdict-banner " +
      (s.publicationAlertCount > 0
        ? "is-err"
        : s.needsReReviewCount > 0 || s.unsupportedCount > 0
          ? "is-warn"
          : "is-ok");
    sumBox.textContent =
      "已追踪论断 " +
      s.totalClaims +
      " 句：指定原文证实 " +
      s.substantiatedCount +
      " · 仅摘要/节选 " +
      s.abstractOrExcerptOnlyCount +
      " · 需复核 " +
      s.needsReReviewCount +
      " · 撤稿/关注/更正告警 " +
      s.publicationAlertCount +
      " · 未绑定引用句 " +
      (data.ledger.unlinkedCitedSentences || []).length;

    const verdictMeta = {
      verified_source_supported: ["✓ 指定原文证实", "sub-badge-ok"],
      abstract_or_excerpt_only: ["仅摘要/节选", "sub-badge-info"],
      unsupported_no_evidence: ["无证据（未证实）", "sub-badge-warn"],
      contradicted_by_evidence: ["存在反例冲突", "sub-badge-err"],
      needs_re_review: ["⚠ 需重新复核", "sub-badge-warn"],
      publication_alert_blocked: ["🚨 撤稿/关注阻断", "sub-badge-err"],
    };

    const claimCards = (data.ledger.claims || []).map((c) => {
      const [vBadge, vCls] = verdictMeta[c.verdict] || verdictMeta.unsupported_no_evidence;
      const evHtml = (c.evidences || [])
        .map((ev) => {
          const levelMap = {
            verified_source_location: "指定原文",
            excerpt: "二手节选",
            abstract_only: "仅摘要",
          };
          const dirMap = {
            supports: "支持",
            partially_supports: "部分支持",
            contradicts: "冲突/反例",
            background_context: "背景",
          };
          const alertTags = (ev.publicationAlerts || [])
            .map(
              (a) =>
                '<div style="color:var(--err);font-weight:700;font-size:11.5px;">🚨 [' +
                escapeHtml(a.kind) +
                "] " +
                escapeHtml(a.detail) +
                "（来源：" +
                escapeHtml(a.source) +
                "）</div>",
            )
            .join("");
          const staleTags = (ev.staleReasons || [])
            .map(
              (r) =>
                '<div style="color:var(--warn);font-size:11.5px;">⚠ ' +
                escapeHtml(r) +
                ' <button type="button" class="link-btn" data-confirm-ev-rereview="' +
                escapeHtml(ev.evidenceId) +
                '" data-claim-id="' +
                escapeHtml(c.claimId) +
                '" data-tex-file="' +
                escapeHtml(c.texFile) +
                '" data-claim-snippet="' +
                escapeHtml(c.claimSnippet) +
                '">人工复核后更新快照</button></div>',
            )
            .join("");
          return (
            '<div class="sub-sq-box">' +
            '<div class="sub-rule-top">' +
            "<span><b>[" +
            escapeHtml(levelMap[ev.evidenceLevel] || ev.evidenceLevel) +
            " · " +
            escapeHtml(dirMap[ev.supportDirection] || ev.supportDirection) +
            "]</b> " +
            escapeHtml(ev.currentTitle || ev.boundTitle) +
            (ev.pageNumber ? " · P" + ev.pageNumber : "") +
            (ev.tableOrSectionRef ? " · " + escapeHtml(ev.tableOrSectionRef) : "") +
            "</span>" +
            '<div style="display:flex;gap:5px;flex:none;">' +
            (ev.openPageUrl
              ? '<a href="' +
                escapeHtml(ev.openPageUrl) +
                '" target="_blank" rel="noopener noreferrer" class="mini-btn ghost" style="text-decoration:none;">打开原页 ↗</a>'
              : "") +
            "</div></div>" +
            '<div class="sub-rule-basis">摘录：「' +
            escapeHtml(ev.quotedPassage) +
            "」" +
            (ev.applicabilityCondition ? " · 适用条件：" + escapeHtml(ev.applicabilityCondition) : "") +
            "</div>" +
            alertTags +
            staleTags +
            "</div>"
          );
        })
        .join("");

      return (
        '<div class="sub-rule-card" data-ev-claim-id="' +
        escapeHtml(c.claimId) +
        '">' +
        '<div class="sub-rule-top"><strong>' +
        escapeHtml(c.texFile + ":L" + (c.currentLine || c.boundLine)) +
        '</strong><span class="sub-status-pill ' +
        vCls +
        '">' +
        vBadge +
        "</span></div>" +
        '<div class="sub-verbatim-quote">' +
        escapeHtml(c.claimSnippet) +
        "</div>" +
        '<div class="sub-rule-basis">' +
        escapeHtml(c.verdictLabel) +
        "</div>" +
        evHtml +
        "</div>"
      );
    });

    const unlinkedHtml = (data.ledger.unlinkedCitedSentences || [])
      .slice(0, 12)
      .map(
        (u) =>
          '<div class="sub-mini-row">' +
          '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' +
          escapeHtml(u.sentence) +
          '">[未绑定 · 无证据] ' +
          escapeHtml(u.texFile + ":L" + u.line + " — " + u.sentence.slice(0, 88)) +
          "</span>" +
          '<button type="button" class="mini-btn ghost" data-pick-unlinked-claim="' +
          escapeHtml(u.sentence) +
          '" data-pick-unlinked-file="' +
          escapeHtml(u.texFile) +
          '">载入绑定</button></div>',
      );

    listBox.innerHTML =
      claimCards.join("") +
      (unlinkedHtml.length
        ? '<div class="hub-section" style="padding:8px 10px;display:flex;flex-direction:column;gap:5px;"><strong style="font-size:12px;">待绑定参考库原文的引用句（无证据，不可标为已证实）</strong>' +
          unlinkedHtml.join("") +
          "</div>"
        : "");

    listBox.querySelectorAll("[data-pick-unlinked-claim]").forEach((b) => {
      b.onclick = () => {
        $("toolEvClaimInput").value = b.dataset.pickUnlinkedClaim;
        $("toolEvClaimInput").dataset.targetFile = b.dataset.pickUnlinkedFile;
        $("toolEvClaimInput").focus();
      };
    });

    listBox.querySelectorAll("[data-confirm-ev-rereview]").forEach((b) => {
      b.onclick = async () => {
        const sRes = await fetch("/api/tools/claim-evidence-save", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ifUpdatedAt: lastClaimEvidenceState.ledger?.updatedAt,
            claimId: b.dataset.claimId,
            texFile: b.dataset.texFile,
            claimSnippet: b.dataset.claimSnippet,
            confirmReReviewEvidenceId: b.dataset.confirmEvRereview,
          }),
        });
        const sData = await sRes.json();
        if (!sRes.ok) return showToast(sData.error || "更新复核状态失败", "err");
        await refreshClaimEvidencePanel(true);
        showToast("已确认复核并更新最新 DOI / PDF 快照版本", "ok", 2200);
      };
    });

    if (!silent) showToast("论断证据链已刷新", "ok", 1600);
  } catch (err) {
    sumBox.className = "sub-verdict-banner is-err";
    sumBox.textContent = String(err.message || err);
  }
}

if ($("toolEvidenceRefreshBtn")) {
  $("toolEvidenceRefreshBtn").onclick = () => void refreshClaimEvidencePanel(false);
}
if ($("toolEvUseSelBtn")) {
  $("toolEvUseSelBtn").onclick = () => {
    const ed = $("editor");
    const sel = ed.value.slice(ed.selectionStart, ed.selectionEnd).trim();
    if (!sel) {
      showToast("请先在编辑器中选中要绑定证据的论断句子", "warn");
      return;
    }
    $("toolEvClaimInput").value = sel;
    $("toolEvClaimInput").dataset.targetFile = state.activeFile || "main.tex";
  };
}
if ($("toolEvPreviewPagesBtn")) {
  $("toolEvPreviewPagesBtn").onclick = async () => {
    const cid = $("toolEvCorpusSelect").value;
    const box = $("toolEvPagesBox");
    if (!cid) return showToast("请先选择一篇参考库文献", "warn");
    box.textContent = "正在提取该文献 PDF 页码与图表目录...";
    try {
      const res = await fetch("/api/tools/claim-evidence-pages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ corpusItemId: cid }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "无法读取原文页");
      const p = data.pages;
      if (!p.hasLocalPdf) {
        box.innerHTML =
          '<div style="color:var(--warn);">该文献暂无本地 PDF 全文，仅含摘要（只能记录为「仅摘要」级别）：' +
          escapeHtml((p.abstract || "无摘要").slice(0, 260)) +
          "</div>";
        $("toolEvLevelSelect").value = "abstract_only";
        return;
      }
      box.innerHTML = (p.pages || [])
        .slice(0, 12)
        .map(
          (pg) =>
            '<div class="sub-mini-row"><span><b>第 ' +
            pg.page +
            " 页</b>" +
            (pg.detectedTablesOrFigures.length
              ? " (" + escapeHtml(pg.detectedTablesOrFigures.slice(0, 4).join(", ")) + ")"
              : "") +
            " — " +
            escapeHtml(pg.previewText.slice(0, 82)) +
            '</span><span style="display:flex;gap:4px;flex:none;">' +
            '<button type="button" class="mini-btn ghost" data-pick-ev-pg="' +
            pg.page +
            '">选此页</button>' +
            '<a href="' +
            escapeHtml(pg.openPageUrl) +
            '" target="_blank" rel="noopener noreferrer" class="mini-btn ghost" style="text-decoration:none;">打开 ↗</a>' +
            "</span></div>",
        )
        .join("");
      box.querySelectorAll("[data-pick-ev-pg]").forEach((b) => {
        b.onclick = () => {
          $("toolEvPageInput").value = b.dataset.pickEvPg;
          $("toolEvLevelSelect").value = "verified_source_location";
        };
      });
    } catch (err) {
      box.innerHTML = '<span style="color:var(--err);">' + escapeHtml(String(err)) + "</span>";
    }
  };
}
if ($("toolEvCheckPubStatusBtn")) {
  $("toolEvCheckPubStatusBtn").onclick = async () => {
    const cid = $("toolEvCorpusSelect").value;
    const hit = (lastClaimEvidenceState.corpusItems || []).find((c) => c.id === cid);
    if (!hit) return showToast("请先选择一篇参考库文献", "warn");
    try {
      const res = await fetch("/api/tools/claim-evidence-status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doi: hit.doi || undefined, title: hit.title }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "出版状态检查失败");
      await refreshClaimEvidencePanel(true);
      if (data.liveCheckStatus === "service_unavailable") {
        showToast(
          "在线出版状态服务不可用，已保留本地既有告警（共 " + (data.notices || []).length + " 条）",
          "warn",
          3800,
        );
      } else if ((data.notices || []).length > 0) {
        showToast("🚨 检测到 " + data.notices.length + " 条撤稿/更正/关注声明告警！", "err", 4200);
      } else {
        showToast("在线索引核对完成：未发现撤稿、更正或关注声明", "ok", 2400);
      }
    } catch (err) {
      showToast(String(err), "err");
    }
  };
}
if ($("toolEvBindBtn")) {
  $("toolEvBindBtn").onclick = async () => {
    if (!(await guardDraft())) return;
    const claimSnippet = $("toolEvClaimInput").value.trim();
    const corpusItemId = $("toolEvCorpusSelect").value;
    const quotedPassage = $("toolEvQuoteInput").value.trim();
    if (!claimSnippet || !corpusItemId || !quotedPassage) {
      showToast("请填写论断原句、选择参考库文献并填入原文依据摘录", "warn");
      return;
    }
    const targetFile =
      $("toolEvClaimInput").dataset.targetFile ||
      (state.activeScope === "paper" && /\.tex$/i.test(state.activeFile || "")
        ? state.activeFile
        : "main.tex");
    const pageNum = $("toolEvPageInput").value ? Number($("toolEvPageInput").value) : null;
    try {
      const res = await fetch("/api/tools/claim-evidence-save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ifUpdatedAt: lastClaimEvidenceState.ledger?.updatedAt,
          texFile: targetFile,
          claimSnippet,
          addEvidence: {
            corpusItemId,
            evidenceLevel: $("toolEvLevelSelect").value,
            targetKind: $("toolEvTargetKindSelect").value,
            pageNumber: pageNum,
            tableOrSectionRef: $("toolEvRefInput").value.trim() || undefined,
            quotedPassage,
            supportDirection: $("toolEvDirectionSelect").value,
            applicabilityCondition: $("toolEvCondInput").value.trim(),
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "绑定证据失败");
      $("toolEvQuoteInput").value = "";
      await refreshClaimEvidencePanel(true);
      showToast(data.changedSummary || "已绑定论断原文证据", "ok", 2600);
    } catch (err) {
      showToast(String(err.message || err), "err", 4200);
    }
  };
}
