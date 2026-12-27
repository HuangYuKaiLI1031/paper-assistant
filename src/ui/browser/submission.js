// --- Submission & Revision Full-Lifecycle Workbench (B12 Preflight, B13 Clean-Room Bundle, B14 Materials/AI, B15 Revision Triplet) ---
let subUiState = {
  activeSubTab: "preflight",
  lastPreflight: null,
  lastBundlePlan: null,
  lastMaterialsReport: null,
  lastRevisionInspection: null,
};

function getUnsavedTexBuffersForCheck() {
  const out = {};
  if (state.activeScope === "paper" && state.activeFile && /\.tex$/i.test(state.activeFile) && $("editor")) {
    out[state.activeFile] = $("editor").value;
  }
  return out;
}

async function jumpToSubmissionSourceLocation(file, line, page) {
  if (file && /\.pdf$/i.test(file) && Number.isInteger(page) && page >= 1) {
    setPreviewMode("pdf");
    const pageCard = document.querySelector('#pdfInteractiveView .pdf-page-card[data-page="' + page + '"]');
    if (pageCard) pageCard.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (!file) return;
  await openFile(file, "paper");
  if (Number.isInteger(line) && line >= 1) {
    const ed = $("editor");
    const lines = ed.value.split("\n");
    let offset = 0;
    for (let i = 0; i < Math.min(line - 1, lines.length); i++) {
      offset += lines[i].length + 1;
    }
    const lineLen = (lines[line - 1] || "").length;
    ed.focus();
    ed.setSelectionRange(offset, offset + lineLen);
    const approxLineHeight = 21;
    ed.scrollTop = Math.max(0, (line - 4) * approxLineHeight);
    paintLineNumbers();
  }
}

function syncSubmissionHeaderFromConfig() {
  const j = cfgState.targetJournal;
  const p = cfgState.paperConfig || {};
  $("subVenueLabel").textContent = j
    ? (j.shortName || j.name) + (j.edition ? " (" + j.edition + ")" : "")
    : "未设置目标刊会";
  if (
    p.submissionStage &&
    ["initial", "discussion", "revision", "camera_ready"].includes(p.submissionStage)
  ) {
    $("subStageSelect").value = p.submissionStage;
  }
  if (
    p.submissionArticleType &&
    ["regular", "challenge", "resubmission", "short", "survey"].includes(p.submissionArticleType)
  ) {
    $("subArticleTypeSelect").value = p.submissionArticleType;
  }
  renderInlineRoleBar("inlineRoleSubmission", "full_review", "投稿助手");
}

function switchSubmissionInnerView(subTab) {
  subUiState.activeSubTab = subTab;
  const tabs = [
    ["preflight", "subTabPreflightBtn", "subViewPreflight"],
    ["bundle", "subTabBundleBtn", "subViewBundle"],
    ["materials", "subTabMaterialsBtn", "subViewMaterials"],
    ["revision", "subTabRevisionBtn", "subViewRevision"],
  ];
  for (const [key, btnId, viewId] of tabs) {
    const active = key === subTab;
    $(btnId).classList.toggle("active", active);
    $(btnId).setAttribute("aria-selected", String(active));
    $(viewId).hidden = !active;
  }
  if (subTab === "preflight" && !subUiState.lastPreflight) void runUiSubmissionPreflight(true);
  if (subTab === "bundle" && !subUiState.lastBundlePlan) void loadBundleConfigAndPlan(true);
  if (subTab === "materials") void loadUiSubmissionMaterials(true);
  if (subTab === "revision") void loadUiRevisionState(true);
}

async function runSubmissionAiAssist(payload, outputBoxId, triggerBtn, onResult) {
  if (triggerBtn) triggerBtn.disabled = true;
  const origLabel = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) triggerBtn.textContent = "Agent 生成中...";
  const box = outputBoxId ? $(outputBoxId) : null;
  if (box) {
    box.hidden = false;
    box.innerHTML =
      '<div style="font-size:12px;color:var(--muted);">正在调用投稿助手 Agent 生成草稿...</div>';
  }
  setAiStateBadge("working");
  try {
    const res = await fetch("/api/submission/ai-assist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        journalId: cfgState.targetJournal?.id || undefined,
        stage: $("subStageSelect").value,
        articleType: $("subArticleTypeSelect").value,
        modelSpec: getEffectiveRoleSpec("full_review"),
        ...payload,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "投稿 Agent 调用失败");
    if (onResult) {
      onResult(data);
    } else if (box) {
      renderSubmissionAiDraftBox(box, data);
    }
    showToast("投稿 Agent 已生成草稿（请作者核实确认）", "ok", 2600);
  } catch (err) {
    const msg = String(err.message || err);
    if (box) {
      box.hidden = false;
      box.innerHTML =
        '<div style="font-size:12px;color:var(--err);">Agent 调用未完成：' +
        escapeHtml(msg) +
        '</div><div style="margin-top:6px;"><button type="button" class="mini-btn" data-sub-fallback-chat="1">转入对话栏继续处理 →</button></div>';
      const fb = box.querySelector("[data-sub-fallback-chat]");
      if (fb) {
        fb.onclick = () => {
          switchAiSubTab("chat");
          $("aiInput").value =
            "请协助完成当前论文的投稿任务（" +
            payload.task +
            "），目标刊会：" +
            ($("subVenueLabel").textContent || "当前目标") +
            "。";
          $("aiInput").focus();
        };
      }
    }
    showToast("投稿 Agent 调用失败：" + msg, "err", 4200);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origLabel;
    }
    setAiStateBadge("done");
  }
}

function renderSubmissionAiDraftBox(box, data) {
  box.hidden = false;
  const fname = data.suggestedFileName || "";
  box.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:5px;">' +
    '<strong style="font-size:12px;color:var(--accent);">✦ Agent 草稿（' +
    escapeHtml(data.modelLabel || data.agent || "Agent") +
    " · 供作者核实）</strong>" +
    '<button type="button" class="link-btn" data-close-ai-box="1">收起</button></div>' +
    '<textarea class="fr-prompt-ta sub-ai-draft-ta" style="min-height:110px;">' +
    escapeHtml(data.draftText || "") +
    "</textarea>" +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">' +
    '<button type="button" class="mini-btn" data-copy-ai-draft="1">复制草稿</button>' +
    (fname
      ? '<button type="button" class="mini-btn primary" data-save-mat-file="' +
        escapeHtml(fname) +
        '">保存至 ' +
        escapeHtml(fname) +
        "</button>"
      : "") +
    '<button type="button" class="mini-btn ghost" data-send-ai-chat="1">转入对话继续细化 →</button>' +
    "</div>";

  const ta = box.querySelector(".sub-ai-draft-ta");
  box.querySelector("[data-close-ai-box]").onclick = () => {
    box.hidden = true;
  };
  box.querySelector("[data-copy-ai-draft]").onclick = async () => {
    try {
      await navigator.clipboard.writeText(ta.value);
      showToast("已复制 Agent 草稿", "ok", 1600);
    } catch {
      ta.select();
    }
  };
  const saveBtn = box.querySelector("[data-save-mat-file]");
  if (saveBtn) {
    saveBtn.onclick = async () => {
      const targetFile = saveBtn.dataset.saveMatFile;
      let overwrite = false;
      const sendWrite = async () =>
        fetch("/api/submission/material-write", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ fileName: targetFile, content: ta.value, overwrite }),
        });
      let res = await sendWrite();
      let out = await res.json();
      if (res.status === 409) {
        const ok = await reviewDialog({
          title: "确认覆盖已有投稿材料文件",
          note: "文件 " + targetFile + " 已存在。确认覆盖前系统会自动在 tmp/backups 保留原件备份。",
          panes: [["拟写入内容 (" + targetFile + ")", ta.value]],
          accept: "确认覆盖保存",
          cancel: "取消",
        });
        if (!ok) return;
        overwrite = true;
        res = await sendWrite();
        out = await res.json();
      }
      if (!res.ok || !out.ok) {
        showToast(out.error || "保存材料文件失败", "err", 4000);
        return;
      }
      await loadInfo(false);
      await loadUiSubmissionMaterials(true);
      showToast("已保存至 " + targetFile + "（已更新材料清单状态）", "ok", 2800);
    };
  }
  box.querySelector("[data-send-ai-chat]").onclick = () => {
    switchAiSubTab("chat");
    $("aiInput").value = "请基于以下投稿草稿继续按我的要求修改完善：\n\n" + ta.value.slice(0, 1800);
    $("aiInput").focus();
  };
}

function onOpenSubmissionTab(preferredInnerTab) {
  syncSubmissionHeaderFromConfig();
  switchSubmissionInnerView(preferredInnerTab || subUiState.activeSubTab || "preflight");
}

$("subChangeVenueBtn").onclick = () => openConfigCenterModal("journal");
$("subTabPreflightBtn").onclick = () => switchSubmissionInnerView("preflight");
$("subTabBundleBtn").onclick = () => switchSubmissionInnerView("bundle");
$("subTabMaterialsBtn").onclick = () => switchSubmissionInnerView("materials");
$("subTabRevisionBtn").onclick = () => switchSubmissionInnerView("revision");

function onSubmissionVenueChanged() {
  syncSubmissionHeaderFromConfig();
  subUiState.lastPreflight = null;
  subUiState.lastBundlePlan = null;
  if ($("aiSubmissionPanel") && $("aiSubmissionPanel").style.display !== "none") {
    if (subUiState.activeSubTab === "preflight") void runUiSubmissionPreflight(true);
    else if (subUiState.activeSubTab === "bundle") void runUiBundlePlan(true, true);
    else if (subUiState.activeSubTab === "materials") void loadUiSubmissionMaterials(true);
  }
}

async function persistStageAndArticleTypeSelection() {
  try {
    const res = await fetch("/api/config/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        submissionStage: $("subStageSelect").value,
        submissionArticleType: $("subArticleTypeSelect").value,
      }),
    });
    const data = await res.json();
    if (res.ok && data.paperConfig) {
      cfgState.paperConfig = data.paperConfig;
      if (data.targetJournal) cfgState.targetJournal = data.targetJournal;
    }
  } catch {}
  if (subUiState.activeSubTab === "preflight") void runUiSubmissionPreflight(true);
  else if (subUiState.activeSubTab === "bundle") void runUiBundlePlan(true, true);
  else if (subUiState.activeSubTab === "materials") void loadUiSubmissionMaterials(true);
}
$("subStageSelect").onchange = () => void persistStageAndArticleTypeSelection();
$("subArticleTypeSelect").onchange = () => void persistStageAndArticleTypeSelection();

// =========================================================================
// B12: Explainable Submission Preflight
// =========================================================================
function renderPreflightRuleGroup(title, subtitle, list) {
  if (!list || !list.length) return "";
  const statusMeta = {
    pass: { badge: "✓ 通过", cls: "sub-badge-ok" },
    fail: { badge: "✕ 未通过", cls: "sub-badge-err" },
    needs_review: { badge: "⚠ 待核对", cls: "sub-badge-warn" },
    advisory_warn: { badge: "建议关注", cls: "sub-badge-warn" },
    exception_noted: { badge: "ℹ 已记例外", cls: "sub-badge-info" },
    unknown: { badge: "待查官方", cls: "sub-badge-muted" },
  };
  const cards = list
    .map((r) => {
      const m = statusMeta[r.status] || statusMeta.unknown;
      const locLabel = r.location
        ? r.location.page
          ? r.location.file + " · P" + r.location.page
          : r.location.file + (r.location.line ? ":L" + r.location.line : "")
        : "";
      const basisLink = r.basis?.sourceUrl
        ? '<a href="' +
          escapeHtml(r.basis.sourceUrl) +
          '" target="_blank" rel="noopener noreferrer" class="sub-ext-link">官方依据 ↗</a>'
        : "";
      const excHtml = r.exception
        ? '<div class="sub-exc-box">已登记例外依据：' +
          escapeHtml(r.exception.reason) +
          ' <button type="button" class="link-btn" data-clear-exc="' +
          escapeHtml(r.ruleId) +
          '">撤销例外</button></div>'
        : "";
      const canAddExc = r.status === "fail" || r.status === "needs_review" || r.status === "advisory_warn";
      return (
        '<div class="sub-rule-card" data-rule-id="' +
        escapeHtml(r.ruleId) +
        '">' +
        '<div class="sub-rule-top">' +
        "<strong>" +
        escapeHtml(r.title) +
        "</strong>" +
        '<span class="sub-status-pill ' +
        m.cls +
        '">' +
        m.badge +
        "</span>" +
        "</div>" +
        '<div class="sub-rule-measure">' +
        escapeHtml(r.measurement?.summary || "") +
        "</div>" +
        '<div class="sub-rule-basis">' +
        escapeHtml(r.basis?.description || "") +
        (r.basis?.verifiedOn ? " · 复核 " + escapeHtml(r.basis.verifiedOn) : "") +
        (r.checkedVersion?.entryTexVersion
          ? " · 源版本 " + escapeHtml(r.checkedVersion.entryTexVersion.slice(0, 8))
          : "") +
        " " +
        basisLink +
        "</div>" +
        (r.status !== "pass"
          ? '<div class="sub-rule-rem">建议处理：' + escapeHtml(r.remediation || "") + "</div>"
          : "") +
        excHtml +
        '<div class="sub-rule-foot">' +
        (locLabel
          ? '<button type="button" class="mini-btn ghost" data-jump-file="' +
            escapeHtml(r.location.file) +
            '" data-jump-line="' +
            (r.location.line || "") +
            '" data-jump-page="' +
            (r.location.page || "") +
            '">定位 ' +
            escapeHtml(locLabel) +
            " ↗</button>"
          : "<span></span>") +
        (canAddExc
          ? '<button type="button" class="mini-btn ghost" data-prompt-exc="' +
            escapeHtml(r.ruleId) +
            '">登记例外依据</button>'
          : "") +
        "</div>" +
        "</div>"
      );
    })
    .join("");
  return (
    '<div class="sub-group-block">' +
    '<div class="sub-group-hdr"><span>' +
    escapeHtml(title) +
    " (" +
    list.length +
    ")</span><small>" +
    escapeHtml(subtitle) +
    "</small></div>" +
    cards +
    "</div>"
  );
}

async function runUiSubmissionPreflight(silent = false) {
  const btn = $("subRunPreflightBtn");
  const box = $("subPreflightList");
  const verdict = $("subPreflightVerdictBox");
  btn.disabled = true;
  try {
    const res = await fetch("/api/submission/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        journalId: cfgState.targetJournal?.id || undefined,
        stage: $("subStageSelect").value,
        articleType: $("subArticleTypeSelect").value,
        unsavedBuffers: getUnsavedTexBuffersForCheck(),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "投稿前规则核查失败");
    const rep = data.report;
    subUiState.lastPreflight = rep;

    verdict.className =
      "sub-verdict-banner " +
      (rep.overallVerdict === "ready_to_submit"
        ? "is-ok"
        : rep.overallVerdict === "blocked"
          ? "is-err"
          : "is-warn");
    verdict.textContent =
      rep.summaryText +
      (rep.pageMetrics?.totalPages !== null
        ? " · PDF 共 " + rep.pageMetrics.totalPages + " 页"
        : " · 尚未生成 PDF");

    box.innerHTML =
      renderPreflightRuleGroup("硬性要求", "违反或边界不清时不能判定全通过", rep.hardRequirements) +
      renderPreflightRuleGroup("写作与排版建议", "官方建议或当前阶段参考范围", rep.advisories) +
      renderPreflightRuleGroup("未知 / 待官方正文核实", "不设无依据硬拦截", rep.unknownRules);

    box.querySelectorAll("button[data-jump-file]").forEach((b) => {
      b.onclick = () =>
        void jumpToSubmissionSourceLocation(
          b.dataset.jumpFile,
          b.dataset.jumpLine ? Number(b.dataset.jumpLine) : undefined,
          b.dataset.jumpPage ? Number(b.dataset.jumpPage) : undefined,
        );
    });

    box.querySelectorAll("button[data-prompt-exc]").forEach((b) => {
      b.onclick = async () => {
        const reason = window.prompt("请输入该条规则的官方豁免依据或主编确认说明：");
        if (!reason || !reason.trim()) return;
        const sRes = await fetch("/api/submission/preflight-exception", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ruleId: b.dataset.promptExc,
            reason: reason.trim(),
            ifUpdatedAt: rep.exceptionsUpdatedAt,
          }),
        });
        const sData = await sRes.json();
        if (!sRes.ok) {
          showToast(sData.error || "保存例外失败", "err");
          return;
        }
        showToast("已记录规则例外依据", "ok");
        void runUiSubmissionPreflight(true);
      };
    });

    box.querySelectorAll("button[data-clear-exc]").forEach((b) => {
      b.onclick = async () => {
        const sRes = await fetch("/api/submission/preflight-exception", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ruleId: b.dataset.clearExc,
            clear: true,
            ifUpdatedAt: rep.exceptionsUpdatedAt,
          }),
        });
        if (sRes.ok) void runUiSubmissionPreflight(true);
      };
    });

    if (!silent) showToast("投稿前规则核查已更新", "ok", 1800);
  } catch (err) {
    verdict.className = "sub-verdict-banner is-err";
    verdict.textContent = String(err.message || err);
  } finally {
    btn.disabled = false;
  }
}
$("subRunPreflightBtn").onclick = () => void runUiSubmissionPreflight(false);
$("subAiPreflightFixBtn").onclick = () =>
  void runSubmissionAiAssist({ task: "preflight_fix" }, "subAiPreflightBox", $("subAiPreflightFixBtn"));

// =========================================================================
// B13: Frozen Build Manifest & Clean-Room Anonymous Bundle
// =========================================================================
function parseWatchTermsInput() {
  return $("subWatchTermsInput")
    .value.split(/[,，;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function loadBundleConfigAndPlan(silent = true) {
  try {
    const res = await fetch("/api/submission/bundle-config");
    const data = await res.json();
    if (res.ok && data.config) {
      $("subRequireBblCheck").checked = data.config.requireBbl !== false;
      if (Array.isArray(data.config.watchTerms) && data.config.watchTerms.length) {
        $("subWatchTermsInput").value = data.config.watchTerms.join(", ");
      }
    }
  } catch {}
  await runUiBundlePlan(silent, true);
}

function renderBundlePlanCard(plan, buildResult) {
  const policyEl = $("subBundlePolicyBanner");
  if (policyEl && plan.anonymityPolicy) {
    policyEl.className = "sub-verdict-banner " + (plan.anonymityPolicy.required ? "is-warn" : "is-ok");
    policyEl.textContent = plan.anonymityPolicy.summary;
    if ($("subAnonModeCheck")) $("subAnonModeCheck").checked = Boolean(plan.anonymousMode);
  }
  const blocks = [];
  if (buildResult) {
    const ok = buildResult.deliverable;
    blocks.push(
      '<div class="sub-verdict-banner ' +
        (ok ? "is-ok" : "is-warn") +
        '">' +
        (ok
          ? "✓ 离线洁净室副本重建通过（" +
            escapeHtml(buildResult.bundleRootRel) +
            " · PDF " +
            Math.round((buildResult.rebuild?.rebuiltPdfBytes || 0) / 1024) +
            " KB）"
          : "⚠ 副本已生成，但存在未通过编译或泄漏告警") +
        "</div>",
    );
  }
  blocks.push(
    '<div class="sub-verdict-banner ' +
      (plan.readyToBuild ? "is-ok" : "is-err") +
      '">' +
      (plan.readyToBuild
        ? "✓ 构建依赖完整且未检出五面匿名/假名泄漏（共纳入 " +
          plan.includedFiles.length +
          " 个文件 · 自动隔离 " +
          plan.excludedItems.length +
          " 项私有/备份资料）"
        : "✕ 存在阻塞项：" + escapeHtml(plan.blockingReasons.join("；"))) +
      "</div>",
  );

  if (plan.anonymityAudit?.findings?.length) {
    blocks.push(
      '<div class="sub-rule-card">' +
        '<div class="sub-rule-top"><strong>匿名与假名泄漏告警 (' +
        plan.anonymityAudit.findings.length +
        ')</strong><span class="sub-status-pill sub-badge-err">需清理</span></div>' +
        plan.anonymityAudit.findings
          .slice(0, 12)
          .map(
            (f) =>
              '<div class="sub-rule-rem">[' +
              escapeHtml(f.surface) +
              " · " +
              escapeHtml(f.file) +
              " " +
              escapeHtml(f.location) +
              "] " +
              escapeHtml(f.reason) +
              "</div>",
          )
          .join("") +
        "</div>",
    );
  }

  const missingLines = [
    ...(plan.missingFigures || []).map(
      (m) => "缺图: " + m.ref + " (" + m.file + ":L" + m.line + ") — " + m.reason,
    ),
    ...(plan.missingStyles || []).map(
      (s) => "缺样式: " + s.name + " (" + s.file + ":L" + s.line + ") — " + s.reason,
    ),
    ...(plan.missingBibFiles || []).map((b) => "缺文献库: " + b.ref + " (" + b.file + ":L" + b.line + ")"),
    ...(plan.bblStatus && (plan.bblStatus.status === "missing" || plan.bblStatus.status === "stale")
      ? [plan.bblStatus.message]
      : []),
  ];
  if (missingLines.length) {
    blocks.push(
      '<div class="sub-rule-card">' +
        '<div class="sub-rule-top"><strong>缺失依赖与 .bbl 检查</strong><span class="sub-status-pill sub-badge-warn">' +
        missingLines.length +
        " 项</span></div>" +
        missingLines.map((l) => '<div class="sub-rule-rem">• ' + escapeHtml(l) + "</div>").join("") +
        "</div>",
    );
  }

  blocks.push(
    '<div class="sub-rule-card">' +
      '<div class="sub-rule-top"><strong>冻结外发文件清单 (' +
      plan.includedFiles.length +
      ')</strong><span class="sub-status-pill sub-badge-info">SHA-256 已记录</span></div>' +
      '<div class="sub-rule-basis">' +
      plan.includedFiles
        .map(
          (f) =>
            escapeHtml(f.relPath) +
            " [" +
            escapeHtml(f.role) +
            (f.commentsRedacted ? " · 剥离注释 " + f.commentsRedacted + " 处" : "") +
            "]",
        )
        .join("、") +
      "</div>" +
      '<div class="sub-rule-basis" style="margin-top:4px;">已自动隔离不外发：' +
      escapeHtml(
        plan.excludedItems
          .slice(0, 8)
          .map((e) => e.relPath)
          .join("、") || "无额外私有文件",
      ) +
      (plan.excludedItems.length > 8 ? " 等 " + plan.excludedItems.length + " 项" : "") +
      "</div></div>",
  );

  $("subBundleReportBox").innerHTML = blocks.join("");
}

async function runUiBundlePlan(silent = false, followVenueDefault = false) {
  const btn = $("subPlanBundleBtn");
  btn.disabled = true;
  try {
    const watchTerms = parseWatchTermsInput();
    if (!followVenueDefault) {
      await fetch("/api/submission/bundle-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          watchTerms,
          anonymousMode: $("subAnonModeCheck").checked,
          requireBbl: $("subRequireBblCheck").checked,
        }),
      });
    }
    const res = await fetch("/api/submission/bundle-plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        journalId: cfgState.targetJournal?.id || undefined,
        stage: $("subStageSelect").value,
        articleType: $("subArticleTypeSelect").value,
        ...(followVenueDefault ? {} : { anonymousMode: $("subAnonModeCheck").checked }),
        requireBbl: $("subRequireBblCheck").checked,
        watchTerms,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "预检构建清单失败");
    subUiState.lastBundlePlan = data.plan;
    if (followVenueDefault) {
      $("subAnonModeCheck").checked = Boolean(data.plan.anonymousMode);
    }
    renderBundlePlanCard(data.plan, null);
    if (!silent) showToast("交付包清单与依赖预检完成", "ok", 1800);
  } catch (err) {
    $("subBundleReportBox").innerHTML =
      '<div class="sub-verdict-banner is-err">' + escapeHtml(String(err.message || err)) + "</div>";
  } finally {
    btn.disabled = false;
  }
}

async function runUiBundleBuild() {
  if (!(await guardDraft())) return;
  const btn = $("subBuildBundleBtn");
  btn.disabled = true;
  const origLabel = btn.textContent;
  btn.textContent = "副本重建中...";
  try {
    const watchTerms = parseWatchTermsInput();
    const res = await fetch("/api/submission/bundle-build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        journalId: cfgState.targetJournal?.id || undefined,
        stage: $("subStageSelect").value,
        articleType: $("subArticleTypeSelect").value,
        anonymousMode: $("subAnonModeCheck").checked,
        requireBbl: $("subRequireBblCheck").checked,
        watchTerms,
        engine: $("engineSelect")?.value || "xelatex",
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      if (data.details?.plan) renderBundlePlanCard(data.details.plan, null);
      throw Error(data.error || "离线副本重建失败");
    }
    subUiState.lastBundlePlan = data.result.plan;
    renderBundlePlanCard(data.result.plan, data.result);
    showToast("冻结交付包已在独立临时副本编译核验通过", "ok", 3200);
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
}
$("subPlanBundleBtn").onclick = () => void runUiBundlePlan(false, false);
$("subBuildBundleBtn").onclick = () => void runUiBundleBuild();
$("subAiAnonAuditBtn").onclick = () =>
  void runSubmissionAiAssist({ task: "anonymity_prose_audit" }, "subAiBundleBox", $("subAiAnonAuditBtn"));

// =========================================================================
// B14: Submission Materials Checklist & Human-Confirmed AI Declarations
// =========================================================================
function renderMaterialsReport(rep) {
  subUiState.lastMaterialsReport = rep;
  const sumBox = $("subMaterialsSummaryBox");
  sumBox.className = "sub-verdict-banner " + (rep.allRequiredReady ? "is-ok" : "is-warn");
  sumBox.textContent = rep.allRequiredReady
    ? "✓ " + rep.shortName + " 必填投稿材料与作者本人确认声明已全部就绪"
    : "待完善：缺失必填独立文件 " +
      rep.missingRequiredFiles.length +
      " 项 · 待作者本人确认声明 " +
      rep.pendingHumanConfirmations.length +
      " 项";

  const statusMap = {
    ready: ["✓ 就绪", "sub-badge-ok"],
    missing_standalone_file: ["缺独立文件", "sub-badge-err"],
    pending_author_confirmation: ["待作者确认", "sub-badge-warn"],
    incomplete: ["待补齐", "sub-badge-warn"],
    optional_missing: ["建议准备", "sub-badge-muted"],
    not_applicable: ["本阶段免交", "sub-badge-muted"],
  };

  $("subMaterialsList").innerHTML = (rep.items || [])
    .map((it) => {
      const [badge, cls] = statusMap[it.status] || statusMap.incomplete;
      return (
        '<div class="sub-rule-card" data-mat-id="' +
        escapeHtml(it.itemId) +
        '">' +
        '<div class="sub-rule-top"><strong>' +
        escapeHtml(it.title) +
        '</strong><span class="sub-status-pill ' +
        cls +
        '">' +
        badge +
        "</span></div>" +
        '<div class="sub-rule-measure">' +
        escapeHtml(it.detail) +
        "</div>" +
        (it.expectedFilePattern && it.status === "missing_standalone_file"
          ? '<div class="sub-rule-rem">期望路径：<code>' +
            escapeHtml((it.expectedSearchDir || "./") + it.expectedFilePattern) +
            "</code></div>"
          : "") +
        "</div>"
      );
    })
    .join("");

  const hints = rep.observedLocalAiHints || [];
  $("subLocalAiHintsBox").textContent = hints.length
    ? "本工作台会话参考记录：" +
      hints.map((h) => h.taskKind + "×" + h.count).join("、") +
      "（仅作参考，请核对下方完整声明）"
    : "本工作台当前会话暂无 AI 调用记录（注意：日志为空不代表未使用外部 AI，仍须作者本人核实确认）。";

  const extTools = rep.state?.externalAiTools || [];
  $("subExtAiList").innerHTML = extTools
    .map(
      (t) =>
        '<div class="sub-mini-row">' +
        "<span><b>" +
        escapeHtml(t.toolName) +
        "</b>" +
        (t.modelOrVersion ? " (" + escapeHtml(t.modelOrVersion) + ")" : "") +
        " · " +
        escapeHtml(t.usagePurpose) +
        "</span>" +
        '<button type="button" class="link-btn" data-del-ext-ai="' +
        escapeHtml(t.id) +
        '">移除</button></div>',
    )
    .join("");

  $("subExtAiList")
    .querySelectorAll("button[data-del-ext-ai]")
    .forEach((b) => {
      b.onclick = () =>
        void saveMaterialsPatch({
          removeExternalAiToolId: b.dataset.delExtAi,
          ifUpdatedAt: rep.state.updatedAt,
        });
    });

  $("subAiChoiceSelect").value = rep.state?.aiDeclaration?.choice || "unselected";
  if (document.activeElement !== $("subAiStatementInput")) {
    $("subAiStatementInput").value =
      rep.state?.aiDeclaration?.statementText ||
      (rep.state?.aiDeclaration?.choice !== "unselected" ? rep.suggestedAiDisclosureDraft : "");
  }
  if (rep.state?.aiDeclaration?.confirmedByName && !$("subAiSignerInput").value) {
    $("subAiSignerInput").value = rep.state.aiDeclaration.confirmedByName;
  }

  const authors = rep.state?.authors || [];
  $("subAuthorsBox").textContent = authors.length
    ? "已登记作者 (" +
      authors.length +
      ")：" +
      authors.map((a) => a.name + (a.isCorresponding ? "*" : "")).join("、") +
      (rep.state.allAuthorsApproved?.status === "confirmed_by_author"
        ? " · ✓ 已由 " + rep.state.allAuthorsApproved.confirmedByName + " 确认全体同意"
        : " · ⚠ 待通讯作者确认全体同意")
    : "尚未登记作者名单。";
  if (document.activeElement !== $("subCoiInput") && rep.state?.competingInterestsText) {
    $("subCoiInput").value = rep.state.competingInterestsText;
  }
  if (rep.state?.allAuthorsApproved?.confirmedByName && !$("subAllApproveSignerInput").value) {
    $("subAllApproveSignerInput").value = rep.state.allAuthorsApproved.confirmedByName;
  }
}

async function loadUiSubmissionMaterials(silent = true) {
  try {
    const res = await fetch("/api/submission/materials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        journalId: cfgState.targetJournal?.id || undefined,
        stage: $("subStageSelect").value,
        articleType: $("subArticleTypeSelect").value,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "读取投稿材料清单失败");
    renderMaterialsReport(data.report);
    if (!silent) showToast("投稿材料清单已刷新", "ok", 1600);
  } catch (err) {
    if (!silent) showToast(String(err.message || err), "err");
  }
}

async function saveMaterialsPatch(patch, okMsg) {
  try {
    const res = await fetch("/api/submission/materials-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "保存投稿材料声明失败");
    renderMaterialsReport(data.report);
    if (okMsg) showToast(okMsg, "ok", 2200);
    return true;
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
    return false;
  }
}

$("subRefreshMaterialsBtn").onclick = () => void loadUiSubmissionMaterials(false);
$("subAiDraftCoverBtn").onclick = () =>
  void runSubmissionAiAssist(
    { task: "draft_material", materialKind: "cover_letter" },
    "subAiMaterialDraftBox",
    $("subAiDraftCoverBtn"),
  );
$("subAiDraftHighlightsBtn").onclick = () =>
  void runSubmissionAiAssist(
    { task: "draft_material", materialKind: "highlights" },
    "subAiMaterialDraftBox",
    $("subAiDraftHighlightsBtn"),
  );
$("subAiDraftSigBtn").onclick = () =>
  void runSubmissionAiAssist(
    { task: "draft_material", materialKind: "significance" },
    "subAiMaterialDraftBox",
    $("subAiDraftSigBtn"),
  );

$("subAddExtAiBtn").onclick = async () => {
  const toolName = $("subExtAiNameInput").value.trim();
  if (!toolName) {
    $("subExtAiNameInput").focus();
    showToast("请填写要补登记的外部 AI 工具名称", "warn");
    return;
  }
  const ok = await saveMaterialsPatch(
    {
      ifUpdatedAt: subUiState.lastMaterialsReport?.state?.updatedAt,
      addExternalAiTool: {
        toolName,
        modelOrVersion: $("subExtAiModelInput").value.trim() || undefined,
        usagePurpose: $("subExtAiPurposeSelect").value,
      },
    },
    "已补登记外部 AI 工具（请重新确认 AI 使用声明）",
  );
  if (ok) {
    $("subExtAiNameInput").value = "";
    $("subExtAiModelInput").value = "";
  }
};

$("subConfirmAiDeclBtn").onclick = () => {
  void saveMaterialsPatch(
    {
      ifUpdatedAt: subUiState.lastMaterialsReport?.state?.updatedAt,
      updateAiDeclaration: {
        choice: $("subAiChoiceSelect").value,
        confirmedByAuthor: true,
        confirmedByName: $("subAiSignerInput").value.trim(),
        statementText: $("subAiStatementInput").value.trim() || undefined,
      },
    },
    "已由作者本人确认 AI 使用声明",
  );
};

$("subAddAuthorBtn").onclick = async () => {
  const name = $("subAuthorNameInput").value.trim();
  if (!name) {
    $("subAuthorNameInput").focus();
    return;
  }
  const curAuthors = (subUiState.lastMaterialsReport?.state?.authors || []).slice();
  const affilRaw = $("subAuthorAffilInput").value.trim();
  curAuthors.push({
    name,
    affiliation: affilRaw || "Affiliation",
    isCorresponding: curAuthors.length === 0,
    creditRoles: ["Conceptualization", "Writing - review & editing"],
  });
  const ok = await saveMaterialsPatch(
    {
      ifUpdatedAt: subUiState.lastMaterialsReport?.state?.updatedAt,
      authors: curAuthors,
    },
    "已添加作者与 CRediT 贡献记录",
  );
  if (ok) {
    $("subAuthorNameInput").value = "";
    $("subAuthorAffilInput").value = "";
  }
};

$("subConfirmAllApproveBtn").onclick = () => {
  void saveMaterialsPatch(
    {
      ifUpdatedAt: subUiState.lastMaterialsReport?.state?.updatedAt,
      competingInterestsText: $("subCoiInput").value.trim(),
      confirmAllAuthorsApproved: {
        confirmed: true,
        confirmedByName: $("subAllApproveSignerInput").value.trim(),
      },
    },
    "已保存利益冲突声明并确认全体作者同意投稿",
  );
};

// =========================================================================
// B15: Revision Sub-Question Tracker & Synchronized 3-Artifact Export
// =========================================================================
function renderRevisionTrackerView(insp) {
  subUiState.lastRevisionInspection = insp;
  const roundView = insp?.currentRound;
  const banner = $("subRevSummaryBanner");
  const box = $("subRevCommentsBox");
  const expBox = $("subRevExportsBox");

  if (!roundView) {
    banner.className = "sub-verdict-banner";
    banner.textContent =
      "当前轮次尚未导入审稿决定信；粘贴决定信原文后点击「导入并拆分子问题」即可逐问关联证据。";
    box.innerHTML = "";
    expBox.innerHTML = "";
    return;
  }

  const s = roundView.summary;
  banner.className =
    "sub-verdict-banner " +
    (s.readyForTripletExport ? "is-ok" : s.staleSubQuestions > 0 ? "is-err" : "is-warn");
  banner.textContent = s.readyForTripletExport
    ? "✓ 第 " +
      roundView.round +
      " 轮全部 " +
      s.totalSubQuestions +
      " 个子问题均已完成且位置有效，可同步导出清稿、标记稿与回复信"
    : "第 " +
      roundView.round +
      " 轮进度：子问题已完成 " +
      s.resolvedSubQuestions +
      " / " +
      s.totalSubQuestions +
      (s.staleSubQuestions > 0 ? " · ⚠ 重排导致旧位置失效 " + s.staleSubQuestions + " 项" : "");

  const exportsList = roundView.frozenExports || [];
  expBox.innerHTML = exportsList.length
    ? "最近同源三件套快照：<code>" +
      escapeHtml(exportsList.at(-1).sourceSnapshotHash.slice(0, 12)) +
      "</code> → <code>" +
      escapeHtml(exportsList.at(-1).exportDirRel) +
      "</code>"
    : "";

  const commentStatusBadge = {
    resolved: ["✓ 全部答复完毕", "sub-badge-ok"],
    partial: ["仅答部分（禁止结束）", "sub-badge-warn"],
    stale_location: ["⚠ 旧位置失效", "sub-badge-err"],
    open: ["待处理", "sub-badge-muted"],
  };

  box.innerHTML = roundView.comments
    .map((c) => {
      const [cBadge, cCls] = commentStatusBadge[c.effectiveStatus] || commentStatusBadge.open;
      const subCards = c.subQuestions
        .map((sq) => {
          const isNoChange = sq.resolutionMode === "no_change_with_reason";
          const evList = (sq.evidenceLocations || [])
            .map(
              (ev) =>
                '<div class="sub-ev-chip ' +
                (ev.locationStale ? "is-stale" : "") +
                '">' +
                escapeHtml(
                  ev.texFile +
                    ":L" +
                    ev.boundLineStart +
                    (ev.boundPdfPage ? " (P" + ev.boundPdfPage + ")" : "") +
                    (ev.locationStale ? " — " + (ev.staleReason || "位置已失效") : ""),
                ) +
                "</div>",
            )
            .join("");
          return (
            '<div class="sub-sq-box" data-comment-id="' +
            escapeHtml(c.commentId) +
            '" data-sub-id="' +
            escapeHtml(sq.subId) +
            '">' +
            '<div class="sub-rule-top">' +
            "<strong>子问题 " +
            escapeHtml(sq.subId) +
            "</strong>" +
            '<span class="sub-status-pill ' +
            (sq.effectiveStatus === "resolved"
              ? "sub-badge-ok"
              : sq.effectiveStatus === "stale_location"
                ? "sub-badge-err"
                : "sub-badge-muted") +
            '">' +
            escapeHtml(
              sq.effectiveStatus === "resolved"
                ? "已解决"
                : sq.effectiveStatus === "stale_location"
                  ? "位置失效"
                  : "待完成",
            ) +
            "</span></div>" +
            '<div class="sub-rule-basis">' +
            escapeHtml(sq.promptExcerpt) +
            "</div>" +
            '<div style="display:flex;gap:5px;margin-top:4px;">' +
            '<input class="sq-assignee" placeholder="负责人" value="' +
            escapeHtml(sq.assignee || "") +
            '" style="width:82px;padding:3px 6px;font-size:11.5px;" />' +
            '<select class="sq-mode" style="flex:1;padding:3px 6px;font-size:11.5px;">' +
            '<option value="manuscript_change"' +
            (!isNoChange ? " selected" : "") +
            ">修改原稿并绑定证据</option>" +
            '<option value="no_change_with_reason"' +
            (isNoChange ? " selected" : "") +
            ">无原稿改动（附学术理由）</option>" +
            "</select>" +
            '<button type="button" class="mini-btn sq-bind-sel-btn" title="将左侧编辑器当前选中的句子绑定为此子问题的修改证据">绑定选区证据</button>' +
            "</div>" +
            evList +
            '<textarea class="fr-prompt-ta sq-reply" style="min-height:44px;margin-top:4px;" placeholder="填写对审稿人的点对点答复...">' +
            escapeHtml(sq.authorReply || "") +
            "</textarea>" +
            '<input class="sq-reason" placeholder="若不修改原稿，必填具体学术理由；若已改稿可填修改摘要..." value="' +
            escapeHtml(isNoChange ? sq.noChangeReason || "" : sq.changeSummary || "") +
            '" style="width:100%;padding:4px 7px;font-size:11.5px;margin-top:4px;" />' +
            '<div style="display:flex;justify-content:flex-end;gap:5px;margin-top:5px;">' +
            '<button type="button" class="mini-btn ghost sq-ai-reply-btn" title="调用 Agent 基于审稿原文和绑定证据起草英文点对点答复">✦ AI 起草答复</button>' +
            '<button type="button" class="mini-btn primary sq-resolve-btn">保存并标为已解决</button>' +
            "</div></div>"
          );
        })
        .join("");

      return (
        '<div class="sub-rule-card" data-rev-comment="' +
        escapeHtml(c.commentId) +
        '">' +
        '<div class="sub-rule-top">' +
        "<strong>" +
        escapeHtml(c.commentId + " · " + c.reviewerLabel) +
        " (" +
        c.resolvedSubQuestions +
        "/" +
        c.totalSubQuestions +
        ')</strong><span class="sub-status-pill ' +
        cCls +
        '">' +
        cBadge +
        "</span></div>" +
        '<div class="sub-verbatim-quote">原文：「' +
        escapeHtml(c.verbatimText) +
        "」</div>" +
        subCards +
        '<div style="display:flex;justify-content:flex-end;margin-top:4px;">' +
        '<button type="button" class="mini-btn rev-close-comment-btn" data-close-cid="' +
        escapeHtml(c.commentId) +
        '">结束此条审稿意见 (' +
        escapeHtml(c.commentId) +
        ")</button></div></div>"
      );
    })
    .join("");

  box.querySelectorAll(".sub-sq-box").forEach((sqEl) => {
    const cid = sqEl.dataset.commentId;
    const sid = sqEl.dataset.subId;

    sqEl.querySelector(".sq-bind-sel-btn").onclick = async () => {
      if (!(await guardDraft())) return;
      const ed = $("editor");
      const snippet = ed.value.slice(ed.selectionStart, ed.selectionEnd).trim();
      if (!snippet || !state.activeFile || !/\.tex$/i.test(state.activeFile)) {
        showToast("请先在左侧 .tex 编辑器中选中对应的修改后语句，再点击绑定证据", "warn");
        return;
      }
      await saveRevisionItemPatch(
        {
          round: roundView.round,
          commentId: cid,
          subId: sid,
          assignee: sqEl.querySelector(".sq-assignee").value.trim(),
          resolutionMode: "manuscript_change",
          authorReply: sqEl.querySelector(".sq-reply").value.trim(),
          changeSummary: sqEl.querySelector(".sq-reason").value.trim(),
          bindEvidence: {
            texFile: state.activeFile,
            anchorSnippet: snippet,
          },
        },
        "已绑定原稿证据位置",
      );
    };

    sqEl.querySelector(".sq-ai-reply-btn").onclick = async (ev) => {
      const btn = ev.currentTarget;
      await runSubmissionAiAssist(
        {
          task: "draft_revision_reply",
          round: roundView.round,
          commentId: cid,
          subId: sid,
        },
        null,
        btn,
        (data) => {
          const replyTa = sqEl.querySelector(".sq-reply");
          if (replyTa) {
            replyTa.value = data.draftText || "";
            replyTa.focus();
          }
        },
      );
    };

    sqEl.querySelector(".sq-resolve-btn").onclick = async () => {
      const mode = sqEl.querySelector(".sq-mode").value;
      const reasonOrSummary = sqEl.querySelector(".sq-reason").value.trim();
      await saveRevisionItemPatch(
        {
          round: roundView.round,
          commentId: cid,
          subId: sid,
          assignee: sqEl.querySelector(".sq-assignee").value.trim(),
          resolutionMode: mode,
          authorReply: sqEl.querySelector(".sq-reply").value.trim(),
          ...(mode === "no_change_with_reason"
            ? { noChangeReason: reasonOrSummary }
            : { changeSummary: reasonOrSummary }),
          status: "resolved",
        },
        "子问题 " + sid + " 已标记解决",
      );
    };
  });

  box.querySelectorAll(".rev-close-comment-btn").forEach((btn) => {
    btn.onclick = () =>
      void saveRevisionItemPatch(
        {
          round: roundView.round,
          commentId: btn.dataset.closeCid,
          closeParentComment: true,
        },
        "审稿意见 " + btn.dataset.closeCid + " 已确认全部完成",
      );
  });
}

async function loadUiRevisionState(silent = true) {
  try {
    const res = await fetch("/api/submission/revision-state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        round: Number($("subRevRoundSelect").value) || 1,
        unsavedBuffers: getUnsavedTexBuffersForCheck(),
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "读取返修状态失败");
    renderRevisionTrackerView(data.inspection);
    if (!silent) showToast("返修跟踪状态已更新", "ok", 1600);
  } catch (err) {
    if (!silent) showToast(String(err.message || err), "err");
  }
}

async function saveRevisionItemPatch(payload, okMsg) {
  try {
    const res = await fetch("/api/submission/revision-item-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "保存返修子问题失败");
    renderRevisionTrackerView(data.inspection);
    if (okMsg) showToast(okMsg, "ok", 2200);
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  }
}

$("subRevRoundSelect").onchange = () => void loadUiRevisionState(true);

$("subImportLetterBtn").onclick = async () => {
  const raw = $("subRevLetterInput").value.trim();
  if (!raw) {
    $("subRevLetterInput").focus();
    showToast("请先粘贴审稿决定信原文", "warn");
    return;
  }
  const round = Number($("subRevRoundSelect").value) || 1;
  const hasExisting =
    subUiState.lastRevisionInspection?.currentRound?.round === round &&
    subUiState.lastRevisionInspection?.currentRound?.comments?.length > 0;
  try {
    const res = await fetch("/api/submission/revision-import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        round,
        decisionType: $("subRevDecisionSelect").value,
        rawDecisionLetter: raw,
        replaceExistingRound: hasExisting,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "导入审稿决定信失败");
    renderRevisionTrackerView(data.inspection);
    showToast(
      "已保留决定信原文并拆分为 " +
        (data.inspection.currentRound?.summary?.totalSubQuestions || 0) +
        " 个子问题",
      "ok",
      2600,
    );
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  }
};

$("subResyncRevBtn").onclick = async () => {
  try {
    const res = await fetch("/api/submission/revision-resync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        round: Number($("subRevRoundSelect").value) || 1,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "同步重排位置失败");
    renderRevisionTrackerView(data.inspection);
    showToast("已重新同步 " + data.resyncedCount + " 处重排位置", "ok", 2400);
  } catch (err) {
    showToast(String(err.message || err), "err", 4200);
  }
};

$("subExportTripletBtn").onclick = async () => {
  if (!(await guardDraft())) return;
  const btn = $("subExportTripletBtn");
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "正在冻结快照并同步导出三件套...";
  try {
    const res = await fetch("/api/submission/revision-export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        round: Number($("subRevRoundSelect").value) || 1,
        compilePdf: $("subCompileTripletCheck").checked,
        engine: $("engineSelect")?.value || "xelatex",
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "同步导出返修三件套失败");
    await loadUiRevisionState(true);
    showToast("已从同一快照导出清稿、标记稿与回复信 (" + data.result.exportDirRel + ")", "ok", 3800);
  } catch (err) {
    showToast(String(err.message || err), "err", 4500);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
};
