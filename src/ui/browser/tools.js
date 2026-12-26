// --- Academic Auxiliary Toolbox Modal Logic ---
function switchToolsTab(tab) {
  document
    .querySelectorAll("#toolsTabSeg button")
    .forEach((b) => b.classList.toggle("active", b.dataset.ttab === tab));
  $("toolPanelBib").style.display = tab === "bib" ? "flex" : "none";
  $("toolPanelTable").style.display = tab === "table" ? "flex" : "none";
  $("toolPanelNotation").style.display = tab === "notation" ? "flex" : "none";
}
document.querySelectorAll("#toolsTabSeg button").forEach((b) => {
  b.onclick = () => switchToolsTab(b.dataset.ttab);
});
$("toolsCloseBtn").onclick = () => $("academicToolsModal").classList.remove("open");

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
    $("toolTabularFileSelect").innerHTML =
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
    $("toolBibResultBox").innerHTML =
      '<div style="font-size:12.5px;font-weight:700;">共核验 ' +
      data.total +
      " 条文献：" +
      '<span style="color:var(--ok);">✓ 关键字段一致 ' +
      data.verifiedCount +
      "</span> · " +
      '<span style="color:var(--accent);">可核对正式版本 ' +
      data.upgradableCount +
      "</span> · " +
      '<span style="color:var(--err);">待核对 ' +
      data.unverifiedCount +
      "</span> · 字段冲突 " +
      data.conflictCount +
      " · 服务异常 " +
      data.serviceErrorCount +
      " · 解析失败 " +
      data.unparsedCount +
      "</div>" +
      items
        .map((it, idx) => {
          const badgeCol =
            it.status === "verified"
              ? "var(--ok)"
              : it.status === "preprint_upgradable"
                ? "var(--accent)"
                : it.status === "mismatch"
                  ? "var(--warn)"
                  : "var(--err)";
          return (
            '<div class="hub-section" style="padding:9px 12px;border-left:3px solid ' +
            badgeCol +
            ';">' +
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
            '<div style="font-weight:700;font-size:12.5px;"><code>' +
            escapeHtml(it.key) +
            "</code> — " +
            escapeHtml(it.rawTitle) +
            "</div>" +
            (it.suggestedBibtex
              ? '<button type="button" class="mini-btn primary" data-bib-upg-idx="' +
                idx +
                '">对比并更新条目</button>'
              : "") +
            "</div>" +
            '<div style="font-size:12px;color:' +
            badgeCol +
            ';margin-top:3px;">' +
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
function invalidateTable(resetSource = false) {
  tableGeneration++;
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
  if (id === "toolTableLatexOutput") return;
  invalidateTable(id === "toolTableRawInput" || id === "toolTabularFileSelect");
});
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
    const rows = data.sourceRows || [];
    $("tableWarnings").textContent = (data.warnings || []).join("\n");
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
  const txt = $("toolTableLatexOutput").value;
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    showToast("已复制 LaTeX 三线表代码", "ok");
  } catch {
    showToast("未能访问剪贴板，请手动复制表格代码", "warn");
  }
};
$("toolTableInsertBtn").onclick = () => {
  if (state.activeScope !== "paper" || !/\.tex$/i.test(state.activeFile || "")) {
    showToast("请先在论文目录中打开一个 TeX 文件", "warn");
    return;
  }
  const txt = $("toolTableLatexOutput").value;
  if (!txt) return;
  const ed = $("editor");
  const s = ed.selectionStart ?? ed.value.length;
  ed.value = ed.value.slice(0, s) + "\n" + txt + "\n" + ed.value.slice(s);
  updateLineNumbers();
  updateDirtyState();
  $("academicToolsModal").classList.remove("open");
  showToast("已插入到当前编辑器光标处（按 Ctrl+Enter 编译预览）", "ok");
};

$("toolNotationRunBtn").onclick = async () => {
  $("toolNotationRunBtn").disabled = true;
  $("toolNotationResultBox").innerHTML = renderSkeletonBlock(
    "正在扫描全文英文缩写定义、目标期刊引用前缀规范与数学符号...",
  );
  try {
    const res = await fetch("/api/tools/notation-guard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        deepAiMathCheck: $("toolNotationAiMathCheck").checked,
        modelSpec: getEffectiveRoleSpec("corpus_analysis"),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "扫描失败");
    const issues = data.issues || [];
    $("toolNotationResultBox").innerHTML =
      (data.aiMathSummary
        ? '<div class="hub-section" style="padding:8px 11px;font-size:12.5px;"><b>AI 数学符号审计总结</b>：' +
          escapeHtml(data.aiMathSummary) +
          "</div>"
        : "") +
      (issues.length === 0
        ? '<div style="color:var(--ok);font-weight:700;padding:10px;">✓ 全文未发现缩写漏定义、重复定义或期刊图表引用格式冲突！</div>'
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
            .join(""));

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
