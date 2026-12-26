// --- Per-Feature Agent × Model × Effort Resolution & Inline Quick Selectors ---
function getEffectiveRoleSpec(roleId) {
  const gRoles = (cfgState.globalSettings && cfgState.globalSettings.taskRoles) || {};
  const pOverrides = (cfgState.paperConfig && cfgState.paperConfig.taskRoleOverrides) || {};
  const base = gRoles[roleId] || { agent: "auto", model: "auto", effort: "auto" };
  const ov = pOverrides[roleId];
  if (
    ov &&
    ((ov.agent && ov.agent !== "inherit") ||
      (ov.model && ov.model !== "inherit") ||
      (ov.effort && ov.effort !== "inherit"))
  ) {
    return {
      agent: ov.agent || base.agent || "auto",
      model: ov.model || base.model || "auto",
      modelLabel: ov.modelLabel || base.modelLabel || "",
      effort: ov.effort || base.effort || "auto",
    };
  }
  return { ...base };
}

function getModelsForAgent(agentId) {
  if (!agentId || agentId === "auto") return [];
  const hit = (cfgState.modelsCatalog || []).find((c) => c.agent === agentId);
  return hit && Array.isArray(hit.models) ? hit.models : [];
}

function getEffortsForAgentAndModel(agentId, modelId) {
  const models = getModelsForAgent(agentId);
  const matched = models.find((m) => m.id === modelId) || models.find((m) => m.isDefault) || models[0];
  if (matched && Array.isArray(matched.efforts) && matched.efforts.length > 0) {
    return matched.efforts;
  }
  return [
    { value: "off", label: "Off (不思考)" },
    { value: "low", label: "Low (轻思考)" },
    { value: "medium", label: "Medium (均衡)" },
    { value: "high", label: "High (深度)" },
    { value: "max", label: "Max (极限)" },
  ];
}

function formatEffortOptionText(ef) {
  if (!ef) return "";
  if (ef.value === "off") return "Off (不思考 · 极速省流)";
  const lbl = String(ef.label || ef.value);
  if (lbl.toLowerCase().includes(ef.value.toLowerCase())) return lbl;
  return lbl + " (" + ef.value + ")";
}

async function persistSingleRoleSpec(roleId, nextSpec, scope = "global") {
  if (scope === "paper") {
    const curOv = { ...((cfgState.paperConfig && cfgState.paperConfig.taskRoleOverrides) || {}) };
    curOv[roleId] = nextSpec;
    const res = await fetch("/api/config/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskRoleOverrides: curOv }),
    });
    const data = await res.json();
    if (!res.ok || !data.paperConfig) return showToast(data.error || "保存设置失败", "err");
    cfgState.paperConfig = data.paperConfig;
  } else {
    const patch = {};
    patch[roleId] = nextSpec;
    const res = await fetch("/api/config/global", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskRoles: patch }),
    });
    const data = await res.json();
    if (!res.ok || !data.globalSettings) return showToast(data.error || "保存设置失败", "err");
    cfgState.globalSettings = data.globalSettings;
  }
  renderAllInlineRoleBars();
}

function renderInlineRoleBar(containerId, roleId, titlePrefix) {
  const box = $(containerId);
  if (!box) return;
  const spec = getEffectiveRoleSpec(roleId);

  const agentOpts = [
    '<option value="auto"' + (spec.agent === "auto" ? " selected" : "") + ">自动选择</option>",
  ]
    .concat(
      (aiState.installed || []).map(
        (a) =>
          '<option value="' +
          escapeHtml(a.id) +
          '"' +
          (a.id === spec.agent ? " selected" : "") +
          ">" +
          escapeHtml(a.name) +
          "</option>",
      ),
    )
    .join("");

  const models = getModelsForAgent(spec.agent);
  const modelOpts = [
    '<option value="auto"' + (spec.model === "auto" ? " selected" : "") + ">默认模型</option>",
  ]
    .concat(
      models.map(
        (m) =>
          '<option value="' +
          escapeHtml(m.id) +
          '"' +
          (m.id === spec.model ? " selected" : "") +
          ">" +
          escapeHtml(m.label || m.id) +
          "</option>",
      ),
    )
    .join("");

  const efforts = getEffortsForAgentAndModel(spec.agent, spec.model);
  const effortOpts = [
    '<option value="auto"' + (spec.effort === "auto" ? " selected" : "") + ">默认思考</option>",
  ]
    .concat(
      efforts.map(
        (ef) =>
          '<option value="' +
          escapeHtml(ef.value) +
          '"' +
          (ef.value === spec.effort ? " selected" : "") +
          ">" +
          escapeHtml(ef.value === "off" ? "不思考(Off)" : ef.label || ef.value) +
          "</option>",
      ),
    )
    .join("");

  box.innerHTML =
    '<span style="color:var(--muted);font-weight:600;margin-right:2px;">' +
    escapeHtml(titlePrefix) +
    ":</span>" +
    '<select data-ir-agent="' +
    roleId +
    '" title="切换该功能使用的 Agent">' +
    agentOpts +
    "</select>" +
    '<select data-ir-model="' +
    roleId +
    '" title="切换该功能使用的具体模型">' +
    modelOpts +
    "</select>" +
    '<select data-ir-effort="' +
    roleId +
    '" title="切换该模型的思考推理强度 (Effort)">' +
    effortOpts +
    "</select>" +
    '<button type="button" class="link-btn" data-icon="sliders" data-ir-more="' +
    roleId +
    '" style="margin-left:auto;font-size:11px;" aria-label="更多模型设置" title="打开完整 7 功能配置矩阵"></button>';

  const agSel = box.querySelector("[data-ir-agent]");
  const mdSel = box.querySelector("[data-ir-model]");
  const efSel = box.querySelector("[data-ir-effort]");

  agSel.onchange = async () => {
    const nextAgent = agSel.value;
    const agModels = getModelsForAgent(nextAgent);
    const defModel = agModels.find((m) => m.isDefault) || agModels[0];
    const nextSpec = {
      agent: nextAgent,
      model: nextAgent === "auto" ? "auto" : defModel ? defModel.id : "auto",
      modelLabel: defModel ? defModel.label : "",
      effort: spec.effort,
    };
    await persistSingleRoleSpec(roleId, nextSpec, "global");
    showToast("已更新「" + titlePrefix + "」Agent 为 " + nextAgent, "ok", 1800);
  };
  mdSel.onchange = async () => {
    const agModels = getModelsForAgent(agSel.value);
    const hitM = agModels.find((m) => m.id === mdSel.value);
    await persistSingleRoleSpec(
      roleId,
      {
        agent: agSel.value,
        model: mdSel.value,
        modelLabel: hitM ? hitM.label : "",
        effort: efSel.value,
      },
      "global",
    );
    showToast("已切换「" + titlePrefix + "」模型为 " + (hitM ? hitM.label : mdSel.value), "ok", 1800);
  };
  efSel.onchange = async () => {
    await persistSingleRoleSpec(
      roleId,
      {
        agent: agSel.value,
        model: mdSel.value,
        modelLabel: spec.modelLabel || "",
        effort: efSel.value,
      },
      "global",
    );
    showToast("已调整「" + titlePrefix + "」思考档位为 " + efSel.value, "ok", 1800);
  };
  box.querySelector("[data-ir-more]").onclick = () => openConfigCenterModal("models");
}

function renderAllInlineRoleBars() {
  renderInlineRoleBar("inlineRoleChat", "chat", "新会话模型");
  renderInlineRoleBar("inlineRoleReview", "full_review", "审阅模型");
  renderInlineRoleBar("inlineRoleIllustrator", "illustrator", "绘图模型");
}

// --- Configuration Center Modal Logic ---
function switchConfigTab(tab) {
  document
    .querySelectorAll("#cfgTabSeg button")
    .forEach((b) => b.classList.toggle("active", b.dataset.cfgtab === tab));
  $("cfgPanelJournal").style.display = tab === "journal" ? "flex" : "none";
  $("cfgPanelModels").style.display = tab === "models" ? "flex" : "none";
  $("cfgPanelHighlight").style.display = tab === "highlight" ? "flex" : "none";
}
document.querySelectorAll("#cfgTabSeg button").forEach((b) => {
  b.onclick = () => switchConfigTab(b.dataset.cfgtab);
});
$("cfgCloseBtn").onclick = () => $("configCenterModal").classList.remove("open");

let configRequest = 0;
async function openConfigCenterModal(initialTab = "journal") {
  const request = ++configRequest;
  // Reopening can otherwise expose the last workspace's choices until the
  // request resolves, overwriting a new selection or binding an old one.
  const journalControls = [$("cfgJournalSelect"), $("cfgBindJournalOnlyBtn")];
  for (const control of journalControls) control.disabled = true;
  $("cfgJournalSelect").replaceChildren(new Option("正在读取目标期刊…", ""));
  switchConfigTab(initialTab);
  $("configCenterModal").classList.add("open");
  let data;
  try {
    const res = await fetch("/api/config/overview");
    data = await res.json();
    if (request !== configRequest) return;
    if (!res.ok) throw Error(data.error || "读取配置失败");
  } catch (error) {
    if (request !== configRequest) return;
    $("configCenterModal").classList.remove("open");
    showToast(String(error), "err");
    return;
  } finally {
    if (request === configRequest) for (const control of journalControls) control.disabled = false;
  }
  cfgState.pluginConfigDir = data.pluginConfigDir;
  cfgState.pluginTemplatesDir = data.pluginTemplatesDir;
  cfgState.paperLocalConfigDir = data.paperLocalConfigDir;
  cfgState.paperCorporaDir = data.paperCorporaDir;
  cfgState.globalSettings = data.globalSettings;
  cfgState.paperConfig = data.paperConfig;
  cfgState.targetJournal = data.targetJournal;
  cfgState.journals = data.journals || [];
  cfgState.templatesStatus = data.templatesStatus || [];
  cfgState.taskRoleMetas = data.taskRoleMetas || [];
  cfgState.modelsCatalog = data.modelsCatalog || [];
  cfgState.highlightSpanCount = data.highlightSpanCount || 0;
  if (data.installed && data.installed.length) aiState.installed = data.installed;

  $("cfgPathsBanner").innerHTML =
    "<b>助手通用配置目录</b>：<code>" +
    escapeHtml(data.pluginConfigDir) +
    "</code> &nbsp;|&nbsp; " +
    "<b>期刊模板库</b>：<code>" +
    escapeHtml(data.pluginTemplatesDir) +
    "</code> &nbsp;|&nbsp; " +
    "<b>当前论文个性配置</b>：<code>" +
    escapeHtml(data.paperLocalConfigDir) +
    "</code>";

  renderConfigJournalPanel();
  renderConfigModelsMatrix();
  renderConfigHighlightPanel();
  updateTopBarConfigAndHighlightBadges();
  renderAllInlineRoleBars();
}

function renderConfigJournalPanel() {
  const sel = $("cfgJournalSelect");
  const curId = (cfgState.paperConfig && cfgState.paperConfig.targetJournalId) || "";
  sel.innerHTML =
    '<option value="">-- 未指定目标期刊（通用学术论文规范） --</option>' +
    (cfgState.journals || [])
      .map(
        (j) =>
          '<option value="' +
          escapeHtml(j.id) +
          '"' +
          (j.id === curId ? " selected" : "") +
          ">[" +
          (j.category === "conference" ? "顶会" : "期刊") +
          "] " +
          escapeHtml(j.name) +
          "</option>",
      )
      .join("");

  const nonDiffTex = state.texFiles.filter((f) => !/paper_diff|_gitdiff/i.test(f));
  const defEntry = pickDefaultEntryTex();
  $("cfgSwitchEntryTexSelect").innerHTML = nonDiffTex
    .map(
      (f) =>
        '<option value="' +
        escapeHtml(f) +
        '"' +
        (f === defEntry ? " selected" : "") +
        ">" +
        escapeHtml(f) +
        "</option>",
    )
    .join("");

  const updateDetail = () => {
    const pickedId = sel.value;
    const j = (cfgState.journals || []).find((x) => x.id === pickedId);
    if (!j) {
      $("cfgJournalDetailBox").innerHTML =
        '<span style="color:var(--muted);">选择上方任一目标期刊或顶会后，可查看其排版规格、图表引用规范、本机 TeX 宏包就绪状态，并可一键套用或切换模板。</span>';
      return;
    }
    const tplSt = (cfgState.templatesStatus || []).find((t) => t.journalId === j.id);
    const entry = $("cfgSwitchEntryTexSelect").value;
    const directory = entry.slice(0, entry.lastIndexOf("/") + 1);
    const available = (name, installed) => state.assetFiles.includes(directory + name) || installed;
    const badge = (name, installed) =>
      '<span style="color:var(--' +
      (available(name, installed) ? "ok" : "warn") +
      ')">' +
      (available(name, installed) ? "已找到 " : "未检出 ") +
      escapeHtml(name) +
      "</span>";
    const clsBadge =
      badge(j.texClass + ".cls", tplSt?.classInstalledInTexSystem) +
      " · " +
      badge(j.bibStyle + ".bst", tplSt?.bibStyleAvailable);
    $("cfgJournalDetailBox").innerHTML =
      "<div><b>文档类与参数</b>：<code>\\documentclass[" +
      escapeHtml(j.texClassOptions) +
      "]{" +
      escapeHtml(j.texClass) +
      "}</code> · <b>参考文献样式</b>：<code>" +
      escapeHtml(j.bibStyle) +
      "</code> · " +
      clsBadge +
      "</div>" +
      "<div><b>版面与插图规格</b>：" +
      (j.columns === 2 ? "双栏" : "单栏") +
      (j.maxPages ? " · 常规上限 " + j.maxPages + " 页" : "") +
      (j.abstractMaxWords ? " · 摘要 ≤" + j.abstractMaxWords + " 词" : "") +
      " · 插图单栏宽 " +
      j.figureSpec.singleColMm +
      "mm / 通栏宽 " +
      j.figureSpec.doubleColMm +
      "mm</div>" +
      "<div><b>该刊写作规范</b>：" +
      escapeHtml(j.writingConventions.styleNotes) +
      "</div>";
  };
  sel.onchange = updateDetail;
  $("cfgSwitchEntryTexSelect").onchange = updateDetail;
  updateDetail();
}

$("cfgToggleCustomJournalBtn").onclick = () => {
  const f = $("cfgCustomJournalForm");
  f.style.display = f.style.display === "none" ? "flex" : "none";
};

$("cjCreateSaveBtn").onclick = async () => {
  const name = $("cjNameInput").value.trim();
  if (!name) {
    showToast("请填写期刊或会议名称", "warn");
    return;
  }
  const res = await fetch("/api/config/journal-create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      shortName: $("cjShortInput").value.trim() || name,
      issn: $("cjIssnInput").value.trim(),
      columns: Number($("cjColsSelect").value),
      texClass: $("cjClassInput").value.trim() || "article",
      texClassOptions: $("cjOptsInput").value.trim(),
      bibStyle: $("cjBibInput").value.trim() || "unsrt",
    }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    showToast(data.error || "添加失败", "err");
    return;
  }
  cfgState.journals = data.journals || [];
  cfgState.paperConfig.targetJournalId = data.journal.id;
  $("cfgCustomJournalForm").style.display = "none";
  renderConfigJournalPanel();
  showToast("已将「" + data.journal.shortName + "」加入助手通用期刊目录", "ok");
};

$("cfgBindJournalOnlyBtn").onclick = async () => {
  try {
    const targetJournalId = $("cfgJournalSelect").value;
    const res = await fetch("/api/config/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetJournalId }),
    });
    const data = await res.json();
    if (res.ok) {
      cfgState.paperConfig = data.paperConfig;
      cfgState.targetJournal = data.targetJournal;
      updateTopBarConfigAndHighlightBadges();
      showToast(
        data.targetJournal
          ? "已绑定目标期刊：" + data.targetJournal.shortName + "（写作审阅与插图尺寸已自动对齐）"
          : "已解除目标期刊绑定",
        "ok",
        2800,
      );
    } else showToast(data.error || "更新期刊绑定失败", "err");
  } catch (error) {
    showToast(String(error), "err");
  }
};

$("cfgTplUploadInput").onchange = async (e) => {
  const journalId = $("cfgJournalSelect").value;
  const fileList = e.target.files;
  if (!journalId || !fileList || !fileList.length) {
    showToast("请先在上方选中对应的目标期刊再导入模板文件", "warn");
    return;
  }
  try {
    const res = await uploadFiles("/api/templates/upload", fileList, { journalId });
    const data = await res.json();
    if (res.ok) {
      showToast(
        "已将 " + (data.saved || []).join(", ") + " 存入助手模板库 ~/.paper-assistant/templates/" + journalId,
        "ok",
        3200,
      );
      await openConfigCenterModal("journal");
    } else showToast(data.error || "上传失败", "err");
  } catch (error) {
    showToast(String(error), "err");
  } finally {
    e.target.value = "";
  }
};

$("cfgSwitchTemplateBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const targetJournalId = $("cfgJournalSelect").value;
  const entryTex = $("cfgSwitchEntryTexSelect").value;
  const mode = $("cfgSwitchModeSelect").value;
  if (!targetJournalId) {
    showToast("请先选择一个要切换的目标期刊", "warn");
    return;
  }
  if (!entryTex) {
    showToast("当前没有可切换的主 .tex 文件", "warn");
    return;
  }

  const btn = $("cfgSwitchTemplateBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = "正在准备预览…";
  try {
    const payload = {
      targetJournalId,
      entryTex,
      mode: mode === "activate" ? "newfile" : mode,
      activate: mode === "activate",
      autoCompile: true,
      engine: $("engineSelect").value,
    };
    const submit = async (extra) => {
      const res = await fetch("/api/templates/switch", {
        method: "POST",
        body: JSON.stringify({ ...payload, ...extra }),
      });
      return res.json();
    };
    let preview = await submit({ preview: true });
    if (preview.needsCountry) {
      const country = prompt(preview.error);
      if (!country?.trim()) return;
      payload.affiliationCountry = country.trim();
      preview = await submit({ preview: true });
    }
    if (!preview.ok && preview.missingStyle) {
      if (!confirm(preview.error + "\n使用 plainnat 仅生成未启用的预览草稿？")) return;
      payload.allowDraftStyle = true;
      preview = await submit({ preview: true });
    }
    if (!preview.ok || !preview.planVersion) throw Error(preview.error || "无法生成预览");
    const note = [
      "目标文件 " + preview.outputTexFile,
      preview.draft
        ? "仅生成草稿，参考文献格式待补充。"
        : mode === "inplace"
          ? "试编译通过后将替换原文件并留备份。"
          : preview.activate
            ? "试编译通过后将设为新主稿，保留原文件。"
            : "仅生成候选副本，原稿和投稿设置保持不变。",
      "作者 " + preview.authors.join("、"),
      "单位 " + preview.institutions.join("、"),
      "关键词 " + (preview.keywords || "未识别"),
      preview.copiedAuxFiles.length ? "新增辅助文件 " + preview.copiedAuxFiles.join("、") : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (
      !(await reviewDialog({
        title: "核对换刊变更",
        note,
        panes: [
          ["当前源稿", preview.source],
          ["候选稿", preview.candidate],
        ],
        accept: "试编译并保存",
      }))
    )
      return;
    if (!(await guardDraft())) return;
    btn.textContent = "正在隔离试编译…";
    const data = await submit({ planVersion: preview.planVersion });
    if (!data.ok || !data.compileSuccess) throw Error(data.error || "候选稿未通过编译验证");
    await loadInfo(false);
    if (data.outputTexFile) await openFile(data.outputTexFile, "paper");
    if (data.compiledPdf && state.pdfFiles.includes(data.compiledPdf)) {
      openPdf(data.compiledPdf, true);
    }
    $("configCenterModal").classList.remove("open");
    showToast(
      (data.activate
        ? "换刊试编译通过，已切换主稿。"
        : data.draft
          ? "已生成预览草稿，未切换主稿。"
          : "已生成候选副本，未切换主稿。") + data.outputTexFile,
      "ok",
      4500,
    );
    if (data.warning) showToast(data.warning, "warn", 6000);
    if (data.backupDir) showToast("备份位置 " + data.backupDir, "ok", 5600);
  } catch (err) {
    showToast("换刊失败：" + String(err), "err", 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
};

// Tab 2: 7-Role Agent × Model × Thinking Effort Matrix + 1-Click Presets
document.querySelectorAll("#cfgModelSaveScopeSeg button").forEach((b) => {
  b.onclick = () => {
    cfgState.modelSaveScope = b.dataset.mscope;
    document
      .querySelectorAll("#cfgModelSaveScopeSeg button")
      .forEach((x) => x.classList.toggle("active", x === b));
    renderConfigModelsMatrix();
  };
});

function applyRoleMatrixPreset(presetKind) {
  const hasDsh = (aiState.installed || []).some((a) => a.id === "dsh");
  const hasCodex = (aiState.installed || []).some((a) => a.id === "codex");
  const dshFlash =
    (getModelsForAgent("dsh").find((m) => /flash/i.test(m.id + m.label)) || getModelsForAgent("dsh")[0] || {})
      .id || "auto";
  const codexDef =
    (getModelsForAgent("codex").find((m) => m.isDefault) || getModelsForAgent("codex")[0] || {}).id || "auto";

  const presetMap = {};
  if (presetKind === "economy") {
    const fastAg = hasDsh ? "dsh" : "auto";
    const fastMd = hasDsh ? dshFlash : "auto";
    ["translate", "suggest", "batch_annotate", "corpus_analysis"].forEach((r) => {
      presetMap[r] = { agent: fastAg, model: fastMd, effort: r === "translate" ? "off" : "low" };
    });
    ["full_review", "illustrator", "chat"].forEach((r) => {
      presetMap[r] = { agent: fastAg, model: fastMd, effort: "high" };
    });
  } else if (presetKind === "quality") {
    const deepAg = hasCodex ? "codex" : "auto";
    const deepMd = hasCodex ? codexDef : "auto";
    presetMap.translate = {
      agent: hasDsh ? "dsh" : "auto",
      model: hasDsh ? dshFlash : "auto",
      effort: "off",
    };
    presetMap.corpus_analysis = {
      agent: hasDsh ? "dsh" : "auto",
      model: hasDsh ? dshFlash : "auto",
      effort: "low",
    };
    ["suggest", "batch_annotate"].forEach((r) => {
      presetMap[r] = { agent: deepAg, model: deepMd, effort: "medium" };
    });
    ["full_review", "illustrator", "chat"].forEach((r) => {
      presetMap[r] = { agent: deepAg, model: deepMd, effort: "high" };
    });
  } else {
    // balanced
    presetMap.translate = {
      agent: hasDsh ? "dsh" : "auto",
      model: hasDsh ? dshFlash : "auto",
      effort: "off",
    };
    presetMap.corpus_analysis = {
      agent: hasDsh ? "dsh" : "auto",
      model: hasDsh ? dshFlash : "auto",
      effort: "low",
    };
    presetMap.suggest = { agent: "auto", model: "auto", effort: "low" };
    presetMap.batch_annotate = { agent: "auto", model: "auto", effort: "medium" };
    presetMap.full_review = {
      agent: hasCodex ? "codex" : "auto",
      model: hasCodex ? codexDef : "auto",
      effort: "high",
    };
    presetMap.illustrator = { agent: "auto", model: "auto", effort: "medium" };
    presetMap.chat = { agent: "auto", model: "auto", effort: "auto" };
  }

  if (cfgState.modelSaveScope === "paper") {
    if (!cfgState.paperConfig) cfgState.paperConfig = {};
    cfgState.paperConfig.taskRoleOverrides = presetMap;
  } else {
    if (!cfgState.globalSettings) cfgState.globalSettings = {};
    cfgState.globalSettings.taskRoles = presetMap;
  }
  renderConfigModelsMatrix();
  showToast("已填入预设方案，点击右下角「保存」即可生效", "ok", 2200);
}

$("cfgPresetEconomyBtn").onclick = () => applyRoleMatrixPreset("economy");
$("cfgPresetBalancedBtn").onclick = () => applyRoleMatrixPreset("balanced");
$("cfgPresetQualityBtn").onclick = () => applyRoleMatrixPreset("quality");

function renderConfigModelsMatrix() {
  const box = $("cfgRolesTable");
  const isPaperScope = cfgState.modelSaveScope === "paper";
  const gRoles = (cfgState.globalSettings && cfgState.globalSettings.taskRoles) || {};
  const pOverrides = (cfgState.paperConfig && cfgState.paperConfig.taskRoleOverrides) || {};

  box.innerHTML = (cfgState.taskRoleMetas || [])
    .map((meta) => {
      const spec = isPaperScope
        ? pOverrides[meta.id] || gRoles[meta.id] || { agent: "auto", model: "auto", effort: "auto" }
        : gRoles[meta.id] || { agent: "auto", model: "auto", effort: "auto" };
      const models = getModelsForAgent(spec.agent);
      const efforts = getEffortsForAgentAndModel(spec.agent, spec.model);

      const agOpts = [
        '<option value="auto"' + (spec.agent === "auto" ? " selected" : "") + ">自动分配 (Auto)</option>",
      ]
        .concat(
          (aiState.installed || []).map(
            (a) =>
              '<option value="' +
              escapeHtml(a.id) +
              '"' +
              (a.id === spec.agent ? " selected" : "") +
              ">" +
              escapeHtml(a.name) +
              " (" +
              escapeHtml(a.id) +
              ")</option>",
          ),
        )
        .join("");

      const mdOpts = [
        '<option value="auto"' + (spec.model === "auto" ? " selected" : "") + ">默认推荐模型</option>",
      ]
        .concat(
          models.map(
            (m) =>
              '<option value="' +
              escapeHtml(m.id) +
              '"' +
              (m.id === spec.model ? " selected" : "") +
              ">" +
              escapeHtml(m.label || m.id) +
              "</option>",
          ),
        )
        .join("");

      const efOpts = [
        '<option value="auto"' + (spec.effort === "auto" ? " selected" : "") + ">默认思考强度</option>",
      ]
        .concat(
          efforts.map(
            (ef) =>
              '<option value="' +
              escapeHtml(ef.value) +
              '"' +
              (ef.value === spec.effort ? " selected" : "") +
              ">" +
              escapeHtml(formatEffortOptionText(ef)) +
              "</option>",
          ),
        )
        .join("");

      return (
        '<div class="hub-section" data-role-row="' +
        meta.id +
        '" style="padding:9px 12px;display:grid;grid-template-columns:1.25fr 0.85fr 1.15fr 0.85fr;gap:8px;align-items:center;">' +
        '<div><div style="font-weight:700;font-size:13px;color:var(--text);">' +
        escapeHtml(meta.label) +
        '</div><div style="font-size:11px;color:var(--muted);">' +
        escapeHtml(meta.description) +
        "</div></div>" +
        '<select class="cfg-role-agent">' +
        agOpts +
        "</select>" +
        '<select class="cfg-role-model">' +
        mdOpts +
        "</select>" +
        '<select class="cfg-role-effort">' +
        efOpts +
        "</select>" +
        "</div>"
      );
    })
    .join("");

  box.querySelectorAll("[data-role-row]").forEach((row) => {
    const agSel = row.querySelector(".cfg-role-agent");
    const mdSel = row.querySelector(".cfg-role-model");
    const efSel = row.querySelector(".cfg-role-effort");
    const refreshCascading = () => {
      const ms = getModelsForAgent(agSel.value);
      const curM = mdSel.value;
      mdSel.innerHTML =
        '<option value="auto">默认推荐模型</option>' +
        ms
          .map(
            (m) =>
              '<option value="' +
              escapeHtml(m.id) +
              '"' +
              (m.id === curM ? " selected" : "") +
              ">" +
              escapeHtml(m.label || m.id) +
              "</option>",
          )
          .join("");
      const efs = getEffortsForAgentAndModel(agSel.value, mdSel.value);
      const curE = efSel.value;
      efSel.innerHTML =
        '<option value="auto">默认思考强度</option>' +
        efs
          .map(
            (ef) =>
              '<option value="' +
              escapeHtml(ef.value) +
              '"' +
              (ef.value === curE ? " selected" : "") +
              ">" +
              escapeHtml(formatEffortOptionText(ef)) +
              "</option>",
          )
          .join("");
    };
    agSel.onchange = refreshCascading;
    mdSel.onchange = refreshCascading;
  });
}

$("cfgSaveModelsBtn").onclick = async () => {
  const collected = {};
  document.querySelectorAll("#cfgRolesTable [data-role-row]").forEach((row) => {
    const rid = row.dataset.roleRow;
    const ag = row.querySelector(".cfg-role-agent").value;
    const md = row.querySelector(".cfg-role-model").value;
    const ef = row.querySelector(".cfg-role-effort").value;
    const hitM = getModelsForAgent(ag).find((x) => x.id === md);
    collected[rid] = { agent: ag, model: md, modelLabel: hitM ? hitM.label : "", effort: ef };
  });

  if (cfgState.modelSaveScope === "paper") {
    const res = await fetch("/api/config/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskRoleOverrides: collected }),
    });
    const data = await res.json();
    if (!res.ok || !data.paperConfig) return showToast(data.error || "保存设置失败", "err");
    cfgState.paperConfig = data.paperConfig;
    showToast("已保存为当前论文专属功能模型与思考配置 (.paper-assistant/project-config.json)", "ok", 2800);
  } else {
    const res = await fetch("/api/config/global", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // The pool already separates roles, providers, models and effort levels.
      body: JSON.stringify({ taskRoles: collected }),
    });
    const data = await res.json();
    if (!res.ok || !data.globalSettings) return showToast(data.error || "保存设置失败", "err");
    cfgState.globalSettings = data.globalSettings;
    showToast("已保存为论文助手通用默认配置 (~/.paper-assistant/config/global-settings.json)", "ok", 2800);
  }
  renderAllInlineRoleBars();
};

function renderConfigHighlightPanel() {
  const hl = (cfgState.paperConfig && cfgState.paperConfig.revisionHighlight) || {
    enabledInPdf: true,
    markNewEdits: false,
    color: "RoyalBlue",
  };
  $("cfgHlMarkNewCheck").checked = Boolean(hl.markNewEdits);
  $("cfgHlShowInPdfCheck").checked = Boolean(hl.enabledInPdf);
  $("cfgHlColorSelect").value = hl.color || "RoyalBlue";
  $("cfgHlCountBadge").textContent = "当前论文共 " + (cfgState.highlightSpanCount || 0) + " 处高亮修订";
}

$("cfgHlApplyBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const markNewEdits = $("cfgHlMarkNewCheck").checked;
  const enabledInPdf = $("cfgHlShowInPdfCheck").checked;
  const color = $("cfgHlColorSelect").value;
  const entryTex = pickDefaultEntryTex();
  $("cfgHlApplyBtn").disabled = true;
  try {
    const res = await fetch("/api/revision-highlight/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        markNewEdits,
        enabledInPdf,
        color,
        autoCompile: true,
        entryTex,
        engine: $("engineSelect").value,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "保存失败");
    cfgState.paperConfig = data.paperConfig;
    cfgState.highlightSpanCount = data.highlightSpanCount || 0;
    updateTopBarConfigAndHighlightBadges();
    await loadInfo(false);
    if (data.compiledPdf && state.pdfFiles.includes(data.compiledPdf)) openPdf(data.compiledPdf, true);
    if (state.activeScope === "paper" && data.touchedFiles?.includes(state.activeFile) && !state.isDirty)
      await openFile(state.activeFile);
    showToast("已更新修订颜色高亮设置并重编 PDF", "ok");
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    $("cfgHlApplyBtn").disabled = false;
  }
};

$("cfgHlStripAllBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const payload = { autoCompile: true, entryTex: pickDefaultEntryTex(), engine: $("engineSelect").value };
  const submit = async (extra) =>
    (
      await fetch("/api/revision-highlight/strip", {
        method: "POST",
        body: JSON.stringify({ ...payload, ...extra }),
      })
    ).json();
  $("cfgHlStripAllBtn").disabled = true;
  try {
    const preview = await submit({ preview: true });
    if (!preview.ok) throw Error(preview.error);
    if (!preview.touchedFiles.length) return showToast("主稿及依赖中没有待清理的标记", "ok");
    if (
      !(await reviewDialog({
        title: "清理主稿修订标签",
        note:
          "将保留修改后的正文，移除 " +
          preview.removedSpans +
          " 处标记。试编译通过后写入以下文件并备份。\n" +
          preview.touchedFiles.join("\n"),
        accept: "确认清理",
      }))
    )
      return;
    const data = await submit({ planVersion: preview.planVersion });
    if (!data.ok) throw Error(data.error);
    await loadInfo(false);
    renderConfigHighlightPanel();
    if (state.activeScope === "paper" && data.touchedFiles.includes(state.activeFile) && !state.isDirty)
      await openFile(state.activeFile);
    if (data.compiledPdf) openPdf(data.compiledPdf, true);
    showToast("清理完成，备份位置 " + data.backupDir, "ok", 5200);
  } catch (e) {
    showToast(e.message, "err", 5500);
  } finally {
    $("cfgHlStripAllBtn").disabled = false;
  }
};
