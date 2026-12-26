// =========================================================================
// --- Academic reference library ---
// =========================================================================
// Keep the venue study independent from the domain keywords, even on a tab change.
let journalStudy = null;
let corpusAction = "";
let corpusLoading = false;
const domainJournalIds = new Set();
const journalTypes = Object.fromEntries(
  [...$("journalArticleType").options].map((o) => [o.value, o.textContent]),
);
$("openCorpusBtn").onclick = () => openCorpusCenterModal();
$("corpusCloseBtn").onclick = () => $("corpusCenterModal").classList.remove("open");
$("corpusDetailCloseBtn").onclick = () => {
  cfgState.selectedCorpusItemId = "";
  $("corpusDetailDrawer").classList.remove("open");
  const card = document.querySelector("#corpusItemsList .corpus-card.selected");
  if (card && window.matchMedia("(max-width:640px)").matches) card.scrollIntoView({ block: "nearest" });
  card?.classList.remove("selected");
};

document.querySelectorAll("#corpusTrackSeg button").forEach((b) => {
  b.onclick = () => {
    cfgState.corpusTrack = b.dataset.ctrack;
    document.querySelector("#corpusCenterModal .corpus-left-col").scrollTop = 0;
    cfgState.selectedCorpusItemId = "";
    $("corpusDetailDrawer").classList.remove("open");
    cfgState.corpusSourceFilter = "all";
    document.querySelectorAll("#corpusTrackSeg button").forEach((x) => {
      x.classList.toggle("active", x === b);
      x.setAttribute("aria-pressed", String(x === b));
    });
    renderCorpusModalContent();
  };
});
document.querySelectorAll("#corpusSourceFilterSeg button").forEach((b) => {
  b.onclick = () => {
    cfgState.corpusSourceFilter = b.dataset.csrc;
    if (!$("journalStudyPanel").hidden) cfgState.distilledExpanded = false;
    document.querySelector("#corpusCenterModal .corpus-left-col").scrollTop = 0;
    renderCorpusModalContent();
  };
});

async function openCorpusCenterModal() {
  $("corpusCenterModal").classList.add("open");
  if (corpusLoading || corpusAction) return;
  try {
    await loadCorpusOverview();
  } catch (error) {
    $("corpusCenterModal").classList.remove("open");
    showToast(String(error), "err", 8000);
  }
}

async function loadCorpusOverview() {
  corpusLoading = true;
  renderCorpusControls();
  let data;
  try {
    const res = await fetch("/api/corpora/overview");
    data = await res.json();
    if (!res.ok) throw Error(data.error || "无法读取参考库");
    cfgState.corpusNotice = "";
  } finally {
    corpusLoading = false;
    renderCorpusControls();
  }
  const switched = cfgState.paperCorporaDir !== data.corporaDir;
  cfgState.paperCorporaDir = data.corporaDir;
  cfgState.paperConfig = data.paperConfig;
  if (switched || $("journalStudyPanel").dataset.target !== (data.targetJournal?.id || "")) {
    $("journalManualQuery").value = "";
    $("journalFieldInput").value = "";
    $("journalArticleType").value = "";
    $("journalManualSearch").open = false;
  }
  cfgState.targetJournal = data.targetJournal;
  $("journalStudyPanel").dataset.target = data.targetJournal?.id || "";
  journalStudy = data.journalStudy?.journalId === data.targetJournal?.id ? data.journalStudy || null : null;
  journalStatus("");
  cfgState.corpusItems = data.items || [];
  cfgState.corpusTotalCount = cfgState.corpusItems.length;
  cfgState.extractedDirection = data.extractedDirection || null;
  cfgState.domainProfile = data.domainProfile || null;
  cfgState.journalProfile = data.journalProfile || null;
  if (switched || !$("corpusCrawlQueryInput").value)
    $("corpusCrawlQueryInput").value = data.paperConfig?.domainTopic || "";
  if (switched) {
    cfgState.selectedCorpusItemId = "";
    $("corpusDetailDrawer").classList.remove("open");
    cfgState.corpusSourceFilter = "all";
    cfgState.distilledExpanded = false;
  }
  cfgState.journals = data.journals || cfgState.journals;
  const prefs = data.paperConfig || {};
  $("corpusCrawlMaxInput").max = data.maxDomainCollectLimit || 200;
  $("corpusCrawlMaxInput").value = prefs.domainMaxLimit || 50;
  $("corpusCrawlLimitInput").value = prefs.domainCollectLimit || 8;
  $("journalYearsInput").value = prefs.journalYearsBack || journalStudy?.yearsBack || 2;
  $("journalLimitInput").max = data.maxCollectLimit || 50;
  domainJournalIds.clear();
  for (const id of prefs.domainJournalIds || []) domainJournalIds.add(id);
  renderDomainJournalSelection();
  updateDomainMax();
  updateTopBarConfigAndHighlightBadges();
  renderExtractedDirectionsBar();
  renderCorpusModalContent();
}

// Re-read eligibility and evidence because a removed or replaced source can invalidate a guide.
async function refreshJournalSources() {
  try {
    await loadCorpusOverview();
  } catch {
    journalStudy = null;
    cfgState.journalProfile = null;
    journalStatus("文献已更新，未能刷新写作样本。请重新打开参考库。", true);
  }
}

function updateDomainMax() {
  const max = $("corpusCrawlMaxInput");
  if (!max.value || !max.validity.valid) return;
  $("corpusCrawlLimitInput").max = max.value;
  if ($("corpusCrawlLimitInput").valueAsNumber > max.valueAsNumber)
    $("corpusCrawlLimitInput").value = max.value;
}
$("corpusCrawlMaxInput").onchange = updateDomainMax;

// Preserve an unknown saved ID until explicitly cleared. Silently dropping it
// would broaden a restricted search to every venue.
function renderDomainJournalSelection() {
  const selected = [...domainJournalIds].map((id) => {
    const journal = cfgState.journals.find((j) => j.id === id);
    return journal?.shortName || journal?.name || "已移除的期刊";
  });
  const count = selected.length;
  const value = $("domainJournalValue");
  value.textContent = count > 1 ? `${selected[0]} 等 ${count} 个来源` : selected[0] || "不限期刊";
  value.title = selected.join("、");
  value.classList.toggle("active", !!count);
  $("domainJournalHint").textContent = count
    ? "仅检索所选来源　" + selected.join("、")
    : "不限期刊时检索 OpenAlex 和 arXiv。指定来源后，仅收录所选期刊或会议的论文。";
  $("domainJournalHint").title = $("domainJournalHint").textContent;
  $("domainJournalClearBtn").disabled = !count;
  $("domainSelectedCount").textContent = count ? `已选 ${count} / 20` : "不勾选时检索全部来源";
  for (const option of $("domainJournalOptions").querySelectorAll("input")) {
    option.checked = domainJournalIds.has(option.dataset.journalId);
    option.disabled = !option.checked && count >= 20;
  }
}

function renderDomainJournalOptions() {
  const filter = $("domainJournalSearch").value.trim().toLowerCase();
  const journals = cfgState.journals.filter((j) =>
    [j.name, j.shortName, j.issn, j.id].join(" ").toLowerCase().includes(filter),
  );
  $("domainJournalOptions").innerHTML =
    journals
      .map(
        (j) =>
          `<label>
      <input type="checkbox" data-journal-id="${escapeHtml(j.id)}" />
      <span>${escapeHtml(j.name)}</span>
      <small>${j.category === "conference" ? "会议" : "期刊"}</small>
    </label>`,
      )
      .join("") || '<div class="empty-hint">没有匹配的来源，可在目标期刊设置中添加。</div>';
  renderDomainJournalSelection();
}

$("domainJournalBtn").onclick = () => {
  $("domainJournalSearch").value = "";
  renderDomainJournalOptions();
  $("domainJournalPicker").showModal();
};
$("domainJournalOptions").onchange = (e) => {
  const id = e.target.dataset.journalId;
  if (!id) return;
  if (e.target.checked) domainJournalIds.add(id);
  else domainJournalIds.delete(id);
  renderDomainJournalSelection();
};
$("domainJournalClearBtn").onclick = () => {
  domainJournalIds.clear();
  $("domainJournalSearch").value = "";
  renderDomainJournalOptions();
};
$("domainJournalSearch").oninput = renderDomainJournalOptions;
$("domainJournalDoneBtn").onclick = () => $("domainJournalPicker").close();

function renderExtractedDirectionsBar() {
  const bar = $("corpusDirectionBar");
  const directions = cfgState.extractedDirection?.suggestedDirections;
  bar.hidden = !directions?.length;
  if (bar.hidden) {
    bar.replaceChildren();
    return;
  }
  bar.innerHTML =
    "<span>建议方向</span>" +
    directions
      .map(
        (d) =>
          `<button type="button" data-dir-query="${escapeHtml(d.query)}" title="${escapeHtml([d.query, d.rationale].filter(Boolean).join(" · "))}">${escapeHtml(d.label)}</button>`,
      )
      .join("");

  bar.querySelectorAll("[data-dir-query]").forEach((btn) => {
    btn.onclick = () => {
      $("corpusCrawlQueryInput").value = btn.dataset.dirQuery;
      $("corpusCrawlQueryInput").focus();
      showToast("已填入检索词，点击「检索并收录」开始检索", "ok", 2200);
    };
  });
}

$("corpusExtractDirBtn").onclick = async () => {
  const btn = $("corpusExtractDirBtn");
  const orig = btn.textContent;
  btn.disabled = true;
  setCorpusAction("extract");
  btn.textContent = "正在分析主稿…";
  try {
    const res = await fetch("/api/corpora/extract-direction", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelSpec: getEffectiveRoleSpec("corpus_analysis") }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "提炼研究方向失败");
    if (data.paperConfig) cfgState.paperConfig = data.paperConfig;
    cfgState.extractedDirection = data.extractedDirection;
    if (data.extractedDirection && data.extractedDirection.primaryPrompt) {
      $("corpusCrawlQueryInput").value = data.extractedDirection.primaryPrompt;
    }
    renderExtractedDirectionsBar();
    showToast("已从本文提炼研究主题：「" + (data.extractedDirection.paperSummary || "") + "」", "ok", 3200);
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
    setCorpusAction("");
  }
};

function renderPaletteSwatchesHtml(hexList, compactOnly = false) {
  if (!Array.isArray(hexList) || !hexList.length) return "";
  hexList = hexList.filter((h) => /^#[a-f0-9]{6}$/i.test(h));
  if (!hexList.length) return "";
  const dots = hexList
    .map(
      (h) =>
        '<span class="color-swatch-dot" style="background:' +
        escapeHtml(h) +
        ';" title="采样主色 ' +
        escapeHtml(h) +
        '"></span>',
    )
    .join("");
  if (compactOnly) {
    return '<span style="display:inline-flex;align-items:center;gap:3px;">' + dots + "</span>";
  }
  return (
    '<span style="display:inline-flex;align-items:center;gap:4px;">' +
    dots +
    ' <button type="button" class="mini-btn ghost" data-apply-pal="' +
    escapeHtml(hexList.join(",")) +
    '" style="padding:1px 6px;font-size:11px;color:var(--accent);" title="一键将这套顶刊插图配色应用到当前 Adobe Illustrator 画板" data-icon="pen">同步色板到 AI</button></span>'
  );
}

function bindPaletteApplyButtons(rootEl) {
  rootEl.querySelectorAll("[data-apply-pal]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const hexColors = (btn.dataset.applyPal || "").split(",").filter(Boolean);
      btn.disabled = true;
      try {
        const res = await fetch("/api/tools/illustrator-apply-palette", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ hexColors }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "同步色板失败");
        await finishFigure(data);
      } catch (err) {
        showToast(String(err), "err");
      } finally {
        btn.disabled = false;
      }
    };
  });
}

function journalStatus(message, error = false) {
  const status = $("journalStudyStatus");
  status.textContent = message;
  status.classList.toggle("warning", error);
}

$("journalChooseBtn").onclick = () => {
  $("corpusCenterModal").classList.remove("open");
  openConfigCenterModal("journal");
};
$("domainImportBtn").onclick = $("journalImportBtn").onclick = () => $("corpusUploadInput").click();

$("journalStyleToggle").onchange = async () => {
  const injectJournalStyle = $("journalStyleToggle").checked;
  setCorpusAction("style");
  try {
    const res = await fetch("/api/config/paper", {
      method: "POST",
      body: JSON.stringify({ injectJournalStyle }),
    });
    const data = await res.json();
    if (!res.ok || !data.paperConfig) throw Error(data.error || "未能保存写作设置");
    cfgState.paperConfig = data.paperConfig;
  } catch (err) {
    showToast(err.message, "err", 4200);
  } finally {
    setCorpusAction("");
  }
};

function setCorpusAction(action) {
  corpusAction = action;
  renderCorpusControls();
}

function renderCorpusControls() {
  const isDomain = cfgState.corpusTrack === "domain";
  const journalPending = corpusAction === "study" || corpusAction === "retry";
  const journal = cfgState.targetJournal;
  const eligible = cfgState.corpusItems.some((it) => {
    if (it.track !== cfgState.corpusTrack) return false;
    if (isDomain) return true;
    if (journalStudy?.sampleIds.length) return journalStudy.sampleIds.includes(it.id);
    if (it.journalMatch) return false;
    return journal
      ? it.journalId === journal.id
      : it.source === "uploaded" && (!it.journalId || it.journalId === "custom");
  });
  const busy = !!corpusAction || corpusLoading;
  $("domainSearchPanel").inert = busy;
  $("corpusUploadInput").disabled = busy;
  $("corpusItemsList")
    .querySelectorAll("[data-corp-del],[data-corp-attach]")
    .forEach((el) => (el.disabled = busy));
  $("corpusAttachSinglePdfInput").disabled = busy;
  $("domainSearchPanel").hidden = !isDomain;
  $("journalStudyPanel").hidden = isDomain;
  $("domainImportBtn").hidden = !isDomain;
  $("domainImportBtn").disabled = busy;
  $("journalImportBtn").hidden = isDomain;
  $("corpusPathHint").textContent = cfgState.paperCorporaDir || "";
  $("corpusPathHint").title = cfgState.paperCorporaDir || "";
  if (corpusAction !== "style")
    $("journalStyleToggle").checked = cfgState.paperConfig?.injectJournalStyle !== false;
  const hasGuide = !!journal && cfgState.journalProfile?.journalId === journal.id;
  $("journalStyleState").textContent =
    corpusAction === "style"
      ? "正在保存…"
      : !$("journalStyleToggle").checked
        ? "指南仅供查阅，审阅仍参考目标期刊"
        : !journal
          ? "绑定期刊并生成指南后生效"
          : !hasGuide
            ? "生成指南后自动应用"
            : cfgState.journalProfile.fullTextCount === 0
              ? "仅有摘要证据"
              : "已启用当前期刊指南";
  $("journalTargetLabel").textContent = journal
    ? journal.name || journal.shortName
    : "请先在论文设置中选择目标期刊";
  $("journalStudyBtn").disabled = busy || !journal;
  $("journalStudyBtn").textContent = journalPending ? "分析中…" : "自动采集并分析";
  $("journalManualSearch").hidden = !journal;
  $("journalManualCollectBtn").disabled = busy || !journal;
  $("journalStudyPanel").setAttribute("aria-busy", String(journalPending));
  for (const id of [
    "journalLimitInput",
    "journalYearsInput",
    "journalStyleToggle",
    "journalArticleType",
    "journalFieldInput",
    "journalManualQuery",
    "journalChooseBtn",
    "journalImportBtn",
  ])
    $(id).disabled = busy;
  const distill = $("corpusDistillBtn");
  distill.disabled = busy || !eligible;
  distill.title = isDomain
    ? "分析领域文献的写作风格、配色与选题重合度"
    : journalStudy?.sampleIds?.length
      ? "沿用当前样本，无需重新检索。修改筛选条件后请选择自动采集并分析。"
      : "将手动补充的参考文献摘要或正文节选交给所选模型分析。";
  distill.textContent = isDomain
    ? "分析已有文献"
    : journalStudy?.sampleIds?.length
      ? "重新分析已有样本"
      : "分析手动补充文献";
  distill.hidden = !eligible;
  if (corpusAction === "distill" || corpusAction === "retry") distill.textContent = "正在分析…";
  $("journalManualCollectBtn").textContent = corpusAction === "manual" ? "正在检索…" : "检索收录";
}

function journalGuideHtml(profile, items) {
  const study = journalStudy;
  const broad = study
    ? [study.broadField, journalTypes[study.articleType], study.from + " 至 " + study.to]
        .filter(Boolean)
        .join(" · ")
    : "";
  const index = new Map(items.map((it) => [it.id, it]));
  if (!profile)
    return study
      ? `<strong>${escapeHtml(broad)}</strong><p>已筛选 ${study.sampleIds.length} 篇写作样本，尚未生成写作指南。</p>`
      : "";
  const manual = !study;
  const expanded = cfgState.distilledExpanded;
  const terms = study?.fieldTerms?.length
    ? `<dt>检索方向</dt><dd>${escapeHtml(study.fieldTerms.join(" · "))}</dd>`
    : "";
  const sources = (profile.sampleIds || [])
    .map((id, i) => {
      const it = index.get(id);
      return it
        ? `<button type="button" class="link-btn" data-journal-source="${escapeHtml(it.id)}" title="${escapeHtml(it.title)}">#${i + 1} ${escapeHtml(it.title)}</button>`
        : "";
    })
    .join("");
  const phrases = (profile.samplePhrases || []).map((t) => `<li>${escapeHtml(t)}</li>`).join("");
  const abstractOnly = profile.fullTextCount === 0;
  const summary = [abstractOnly ? "仅分析摘要写法" : "", broad, profile.paperCount + " 篇样本"]
    .filter(Boolean)
    .join(" · ");
  return `<div class="journal-title">
    <strong>${manual ? "手动补充文献" : "期刊样本"}写作指南</strong>
    <button type="button" class="link-btn" id="toggleDistilledDetailBtn" aria-expanded="${expanded}">${expanded ? "收起详情" : "展开详情"}</button>
  </div>
  <small>${escapeHtml(summary)}</small>
  <p>${escapeHtml(expanded || profile.stylePlaybook.length <= 225 ? profile.stylePlaybook : profile.stylePlaybook.slice(0, 220) + "…")}</p>
  ${profile.evidenceNotes ? `<small>${escapeHtml(profile.evidenceNotes)}</small>` : ""}
  ${
    expanded
      ? `<dl>
    ${
      abstractOnly
        ? "<dt>正文与图表</dt><dd>暂无正文依据。可为已有样本补传全文后重新分析。</dd>"
        : `<dt>章节与论证</dt><dd>${escapeHtml(profile.sectionStructureNorms)}</dd>
    <dt>图表表达</dt><dd>${escapeHtml(profile.figureAndTableNorms)}</dd>`
    }
    ${phrases ? `<dt>可迁移的句式</dt><dd><ul>${phrases}</ul></dd>` : ""}
    ${terms}
    ${sources ? `<dt>分析依据</dt><dd class="journal-sources">${sources}</dd>` : ""}
  </dl>${abstractOnly ? "" : renderPaletteSwatchesHtml(profile.recommendedPaletteHex)}`
      : ""
  }`;
}

function renderCorpusModalContent() {
  const isDomain = cfgState.corpusTrack === "domain";
  const trackItems = (cfgState.corpusItems || []).filter((x) => x.track === cfgState.corpusTrack);
  const profile =
    cfgState.journalProfile?.journalId === (cfgState.targetJournal?.id || "custom")
      ? cfgState.journalProfile
      : null;
  const sampleIds = new Set(isDomain ? [] : journalStudy?.sampleIds || []);
  const analyzed = new Map((profile?.sampleIds || []).map((id, i) => [id, i + 1]));
  if (!sampleIds.size && cfgState.corpusSourceFilter === "study") cfgState.corpusSourceFilter = "all";
  // Distilled Profile Box (compact & expandable)
  const profBox = $("corpusDistilledBox");
  profBox.classList.toggle("journal-guide", !isDomain);
  if (isDomain && cfgState.domainProfile) {
    const dp = cfgState.domainProfile;
    const expanded = cfgState.distilledExpanded;
    const details = expanded
      ? (dp.collisionDetails || [])
          .map(
            (c) =>
              `<div class="domain-comparison">
      <strong>${escapeHtml(c.refTitle)}</strong>
      <p>${escapeHtml(c.overlapPoint)}</p>
      <p>${escapeHtml(c.differentiationAdvice)}</p>
      </div>`,
          )
          .join("")
      : "";
    profBox.style.display = "block";
    profBox.innerHTML = `<div class="journal-title">
      <strong>领域写作与选题建议</strong>
      <button type="button" class="link-btn" id="toggleDistilledDetailBtn" aria-expanded="${expanded}">${expanded ? "收起详情" : "展开详情"}</button>
    </div>
    <p>${escapeHtml(expanded || dp.writingGuidance.length <= 225 ? dp.writingGuidance : dp.writingGuidance.slice(0, 220) + "…")}</p>
    ${expanded ? `<p>${escapeHtml(dp.avoidCollisionNotes || "")}</p>${details}${renderPaletteSwatchesHtml(dp.recommendedPaletteHex)}` : ""}`;
  } else if (!isDomain && (profile || journalStudy)) {
    profBox.style.display = "block";
    profBox.innerHTML = journalGuideHtml(profile, trackItems);
    for (const button of profBox.querySelectorAll("[data-journal-source]"))
      button.onclick = () => selectAndInspectCorpusCard(button.dataset.journalSource);
  } else {
    profBox.style.display = "none";
  }
  if ($("toggleDistilledDetailBtn")) {
    $("toggleDistilledDetailBtn").onclick = () => {
      cfgState.distilledExpanded = !cfgState.distilledExpanded;
      renderCorpusModalContent();
    };
  }
  bindPaletteApplyButtons(profBox);

  const ftAvailCnt = trackItems.filter((x) => x.fullTextStatus === "available").length;
  const ftMissCnt = trackItems.length - ftAvailCnt;
  const upCnt = trackItems.filter((x) => x.source === "uploaded").length;
  const crCnt = trackItems.filter((x) => x.source === "crawled").length;

  const filters = {
    all: ["全部文献", trackItems.length],
    study: ["写作样本", sampleIds.size],
    fulltext: ["已获全文", ftAvailCnt],
    missing_ft: ["待补全文", ftMissCnt],
    uploaded: ["本地导入", upCnt],
    crawled: ["在线收录", crCnt],
  };
  for (const b of document.querySelectorAll("#corpusSourceFilterSeg button")) {
    const key = b.dataset.csrc;
    const [label, count] = filters[key];
    b.hidden = key === "study" && !sampleIds.size;
    const active = key === cfgState.corpusSourceFilter;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
    b.innerHTML = `${label}<span>${count}</span>`;
  }
  const missBanner = $("corpusMissingBanner");
  missBanner.hidden = cfgState.corpusSourceFilter !== "missing_ft" || !ftMissCnt;
  missBanner.textContent = "当前仅有题录或摘要。可访问原文下载 PDF，再点击「补传全文」。";

  const filtered = trackItems.filter((x) => {
    const hasFt = x.fullTextStatus === "available";
    if (cfgState.corpusSourceFilter === "study") return sampleIds.has(x.id);
    if (cfgState.corpusSourceFilter === "fulltext") return hasFt;
    if (cfgState.corpusSourceFilter === "missing_ft") return !hasFt;
    if (cfgState.corpusSourceFilter === "uploaded") return x.source === "uploaded";
    if (cfgState.corpusSourceFilter === "crawled") return x.source === "crawled";
    return true;
  });

  const listEl = $("corpusItemsList");
  if (!filtered.length) {
    const label = trackItems.length ? "此筛选下暂无文献" : isDomain ? "还没有领域文献" : "还没有期刊样本";
    const message = trackItems.length
      ? "切换筛选条件查看其他文献。"
      : isDomain
        ? "输入检索词，从主稿提炼方向，或直接导入本地文献。"
        : "设置目标期刊后，点击「自动采集并分析」学习同类论文的写法。";
    listEl.innerHTML = `<div class="corpus-empty"><strong data-icon="book">${label}</strong>${message}</div>`;
  } else {
    listEl.innerHTML = filtered
      .map((it) => {
        const id = escapeHtml(it.id);
        const hasFt = it.fullTextStatus === "available";
        const isSel = it.id === cfgState.selectedCorpusItemId;
        const sampleLabel = analyzed.has(it.id)
          ? "样本 #" + analyzed.get(it.id)
          : sampleIds.has(it.id)
            ? "写作样本"
            : "";
        const meta = [
          it.source === "uploaded" ? "本地导入" : "在线收录",
          it.year || "年份待核对",
          it.citedByCount ? "被引 " + it.citedByCount : "",
        ]
          .filter(Boolean)
          .join(" · ");
        const summary = it.overview?.tldr || it.abstract || "点击查看题录与精读选项";
        return `<div class="corpus-card${isSel ? " selected" : ""}${hasFt ? "" : " missing-ft"}" data-corp-card="${id}">
        <div class="corpus-meta">
          <span>${escapeHtml(meta)}</span>
          <span class="corpus-availability" title="${escapeHtml(it.unavailableReason || "")}">${hasFt ? "已获全文" : "待补全文"}</span>
        </div>
        <div class="corpus-card-title" role="button" tabindex="0" title="${escapeHtml(it.title)}">${escapeHtml(it.title)}</div>
        <div class="corpus-byline">${escapeHtml([it.venue, it.authors].filter(Boolean).join(" · "))}</div>
        ${!isDomain && sampleLabel ? `<div class="journal-sample"><span class="journal-sample-label">${sampleLabel}</span>${escapeHtml(it.journalMatch?.topic || it.journalMatch?.subfield || "")}</div>` : ""}
        <div class="corpus-card-tldr">${escapeHtml(summary.slice(0, 260))}</div>
        <div class="corpus-card-actions">
          ${
            hasFt
              ? renderPaletteSwatchesHtml(it.colorPaletteHex, true) || "<span>查看详情</span>"
              : `<button type="button" class="link-btn" data-corp-attach="${id}" data-icon="upload">补传全文</button>
            ${/^https?:\/\//i.test(it.url) ? `<a href="${escapeHtml(it.url)}" target="_blank" rel="noopener">原文</a>` : ""}`
          }
          <button type="button" class="link-btn" data-corp-bib="${id}" title="加入本文 .bib 并复制 \\cite" data-icon="plus">引用</button>
          <button type="button" class="link-btn" data-corp-del="${id}" data-icon="trash" title="移除" aria-label="移除文献"></button>
        </div>
      </div>`;
      })
      .join("");
  }
  renderCorpusControls();
  listEl.querySelectorAll("[data-corp-card]").forEach((card) => {
    card.onclick = (e) => {
      if (!e.target.closest("a,button")) selectAndInspectCorpusCard(card.dataset.corpCard);
    };
    card.querySelector(".corpus-card-title").onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        card.click();
        $("corpusDetailCloseBtn").focus();
      }
    };
  });

  listEl.querySelectorAll("[data-corp-attach]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      cfgState.attachTargetItemId = btn.dataset.corpAttach;
      $("corpusAttachSinglePdfInput").value = "";
      $("corpusAttachSinglePdfInput").click();
    };
  });

  listEl.querySelectorAll("[data-corp-bib]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      await confirmCitation(btn.dataset.corpBib);
    };
  });

  listEl.querySelectorAll("[data-corp-del]").forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation();
      const idDel = btn.dataset.corpDel;
      const target = cfgState.corpusItems.find((it) => it.id === idDel);
      if (
        !target ||
        !(await reviewDialog({
          title: "移除参考资料",
          note: "同时移除这条记录独用的本地文件。变更前会创建备份。",
          panes: [["将移除", target.title + "\n" + (target.localFileRel || "")]],
          accept: "确认移除",
        }))
      )
        return;
      if (corpusAction) return;
      setCorpusAction("delete");
      try {
        const res = await fetch("/api/corpora/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: idDel }),
        });
        const data = await res.json();
        if (res.ok) {
          cfgState.corpusItems = data.items || [];
          cfgState.corpusTotalCount = cfgState.corpusItems.length;
          if (target.track === "journal") await refreshJournalSources();
          if (cfgState.selectedCorpusItemId === idDel) {
            cfgState.selectedCorpusItemId = "";
            $("corpusDetailDrawer").classList.remove("open");
          }
          updateTopBarConfigAndHighlightBadges();
          renderCorpusModalContent();
        } else showToast(data.error || "未能移除参考资料", "err");
      } catch (err) {
        showToast(String(err), "err");
      } finally {
        setCorpusAction("");
      }
    };
  });
}

async function selectAndInspectCorpusCard(itemId, forceRefresh = false) {
  const it = (cfgState.corpusItems || []).find((x) => x.id === itemId);
  if (!it) return;
  cfgState.selectedCorpusItemId = itemId;
  document.querySelectorAll("#corpusItemsList .corpus-card").forEach((c) => {
    c.classList.toggle("selected", c.dataset.corpCard === itemId);
  });

  const drawer = $("corpusDetailDrawer");
  drawer.classList.add("open");
  renderCorpusDetailDrawerBody(it, forceRefresh);
  if (window.matchMedia("(max-width:640px)").matches) drawer.scrollIntoView({ block: "start" });
  if (forceRefresh) {
    try {
      const res = await fetch("/api/corpora/item-overview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId,
          forceRefresh,
          modelSpec: getEffectiveRoleSpec("corpus_analysis"),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.item) throw Error(data.error || "未能生成精读概览");
      if (data.item) {
        cfgState.corpusItems = data.items || cfgState.corpusItems;
        if (cfgState.selectedCorpusItemId === itemId) {
          renderCorpusDetailDrawerBody(data.item, false);
        }
        renderCorpusModalContent();
        refreshSchedulerOverview(false);
      }
    } catch (err) {
      if (cfgState.selectedCorpusItemId === itemId) {
        renderCorpusDetailDrawerBody(it, false, String(err));
      }
    }
  }
}

function renderCorpusDetailDrawerBody(it, loadingOverview, errText = "") {
  const box = $("corpusDetailBody");
  const hasFt = it.fullTextStatus === "available";

  const isPdf = hasFt && /\.pdf$/i.test(it.localFileRel || "");
  const match = it.journalMatch;
  const ftStatusCard = hasFt
    ? '<div style="background:rgba(16,185,129,0.10);border:1px solid rgba(16,185,129,0.35);border-radius:8px;padding:8px 10px;font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;">' +
      '<span style="color:var(--ok);font-weight:700;">✓ 已保存本地' +
      (isPdf ? " PDF" : "文档") +
      (it.pmcPublication
        ? " · PMC 正式版 " +
          escapeHtml([it.pmcPublication.id, it.pmcPublication.license].filter(Boolean).join(" · "))
        : "") +
      "</span>" +
      '<div style="display:flex;gap:5px;">' +
      (isPdf
        ? '<a href="' +
          escapeHtml(assetUrl("/api/corpora/pdf?path=" + encodeURIComponent(it.localFileRel))) +
          '" target="_blank" rel="noopener" class="mini-btn" style="text-decoration:none;padding:2px 8px;font-size:11.5px;" data-icon="external">阅读全文 PDF</a>'
        : "") +
      (/^https?:\/\//i.test(it.url)
        ? '<a href="' +
          escapeHtml(it.url) +
          '" target="_blank" rel="noopener" class="mini-btn ghost" style="text-decoration:none;padding:2px 7px;font-size:11.5px;">DOI 网页</a>'
        : "") +
      "</div>" +
      "</div>"
    : '<div style="background:rgba(245,158,11,0.11);border:1px solid rgba(245,158,11,0.42);border-radius:8px;padding:9px 10px;font-size:12px;display:flex;flex-direction:column;gap:6px;">' +
      '<div style="color:var(--warn);font-weight:700;">暂未获取全文 PDF</div>' +
      '<div style="color:var(--text-2);font-size:11.5px;line-height:1.45;">' +
      escapeHtml(it.unavailableReason || "当前没有可用的本地全文，可在这里补传 PDF。") +
      "</div>" +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
      (/^https?:\/\//i.test(it.url)
        ? '<a href="' +
          escapeHtml(it.url) +
          '" target="_blank" rel="noopener" class="mini-btn" style="text-decoration:none;font-size:11.5px;">↗ 访问原文 DOI 下载</a>'
        : "") +
      '<button type="button" class="mini-btn primary" id="drawerAttachPdfBtn" style="font-size:11.5px;" data-icon="upload">补传本地全文 PDF</button>' +
      "</div>" +
      "</div>";

  const ov = it.overview;
  const overviewHtml = loadingOverview
    ? renderSkeletonBlock("正在精读提炼该论文「做了什么 · 核心方法怎么做 · 关键结果」...")
    : errText
      ? '<div style="color:var(--err);font-size:12px;">提炼概览出错：' + escapeHtml(errText) + "</div>"
      : ov
        ? '<div class="corpus-ov-sec">' +
          '<div class="corpus-ov-sec-title">研究问题</div>' +
          '<div style="font-size:12.5px;line-height:1.55;color:var(--text);">' +
          escapeHtml(ov.whatItDid) +
          "</div>" +
          "</div>" +
          '<div class="corpus-ov-sec">' +
          '<div class="corpus-ov-sec-title">核心方法</div>' +
          '<div style="font-size:12.5px;line-height:1.55;color:var(--text);">' +
          escapeHtml(ov.howItDidIt) +
          "</div>" +
          "</div>" +
          '<div class="corpus-ov-sec">' +
          '<div class="corpus-ov-sec-title">主要结论</div>' +
          '<div style="font-size:12.5px;line-height:1.52;color:var(--text-2);">' +
          escapeHtml(ov.keyFindings) +
          "</div>" +
          "</div>" +
          '<div class="corpus-ov-sec">' +
          '<div class="corpus-ov-sec-title">写作与图表思路</div>' +
          '<div style="font-size:12.5px;line-height:1.52;color:var(--text-2);">' +
          escapeHtml(ov.writingTakeaways) +
          "</div>" +
          "</div>"
        : "";

  box.innerHTML =
    '<div style="font-weight:800;font-size:14px;line-height:1.42;color:var(--text);">' +
    escapeHtml(it.title) +
    "</div>" +
    '<div style="font-size:12px;color:var(--accent);"><b>' +
    escapeHtml(it.venue) +
    " (" +
    (it.year || "年份待核对") +
    ")</b>" +
    (it.citedByCount ? " · 被引 " + it.citedByCount : "") +
    '<br/><span style="color:var(--muted);">' +
    escapeHtml(it.authors) +
    "</span></div>" +
    (match
      ? `<div class="journal-match">${escapeHtml([journalTypes[match.articleType], match.publicationDate, match.field, match.subfield, match.topic].filter(Boolean).join(" · "))}</div>`
      : "") +
    ftStatusCard +
    (it.colorPaletteHex && it.colorPaletteHex.length
      ? '<div style="display:flex;align-items:center;justify-content:space-between;background:var(--panel);padding:7px 10px;border-radius:8px;border:1px solid var(--border);font-size:12px;"><span>提取插图主配色：</span>' +
        renderPaletteSwatchesHtml(it.colorPaletteHex) +
        "</div>"
      : "") +
    (ov && !loadingOverview
      ? '<div class="empty-hint">AI 概览依据' +
        (ov.basedOn === "fulltext" ? "正文节选" : "摘要") +
        "，请核对原文。</div>"
      : "") +
    overviewHtml +
    (it.abstract
      ? '<details style="background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:7px 10px;font-size:12px;">' +
        '<summary style="cursor:pointer;font-weight:600;color:var(--muted);">查看摘要或导入节选</summary>' +
        '<div style="margin-top:6px;line-height:1.5;color:var(--text-2);">' +
        escapeHtml(it.abstract) +
        "</div>" +
        "</details>"
      : "") +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:6px;border-top:1px solid var(--border);">' +
    '<button type="button" class="mini-btn primary" id="drawerAddBibBtn">+ 加入本文 .bib 并复制 \\cite</button>' +
    '<button type="button" class="mini-btn ghost" id="drawerRegenOvBtn" ' +
    (loadingOverview ? "disabled" : "") +
    ">" +
    (ov ? "重新生成" : "生成") +
    " AI 精读概览</button>" +
    "<small>生成概览会向所选模型发送该条目的题录及正文节选或摘要。</small>" +
    "</div>";

  bindPaletteApplyButtons(box);

  if ($("drawerAttachPdfBtn")) {
    $("drawerAttachPdfBtn").onclick = () => {
      cfgState.attachTargetItemId = it.id;
      $("corpusAttachSinglePdfInput").value = "";
      $("corpusAttachSinglePdfInput").click();
    };
  }
  if ($("drawerAddBibBtn")) {
    $("drawerAddBibBtn").onclick = async () => {
      await confirmCitation(it.id);
    };
  }
  if ($("drawerRegenOvBtn")) {
    $("drawerRegenOvBtn").onclick = () => selectAndInspectCorpusCard(it.id, true);
  }
}

$("corpusAttachSinglePdfInput").onchange = async (e) => {
  const f = e.target.files && e.target.files[0];
  const targetId = cfgState.attachTargetItemId;
  if (!f || !targetId || corpusAction) return;
  setCorpusAction("attach");
  setStatus("正在为该文献补传全文 PDF 并提取正文与插图色板...");
  try {
    const res = await uploadFiles("/api/corpora/attach-pdf", [f], { itemId: targetId });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "补传失败");
    cfgState.corpusItems = data.items || [];
    if (cfgState.corpusItems.some((it) => it.id === targetId && it.track === "journal")) {
      await refreshJournalSources();
      if (journalStudy?.sampleIds.includes(targetId)) journalStatus("样本已补充全文，可重新分析已有样本。");
    }
    renderCorpusModalContent();
    showToast("已保存全文 PDF，可在详情中生成 AI 概览。", "ok", 3200);
    await selectAndInspectCorpusCard(targetId);
  } catch (err) {
    showToast("补传 PDF 失败：" + String(err), "err");
  } finally {
    e.target.value = "";
    setCorpusAction("");
    setStatus("就绪", "ok");
  }
};

$("corpusUploadInput").onchange = async (e) => {
  const fileList = e.target.files;
  if (!fileList || !fileList.length || corpusAction) return;
  setCorpusAction("upload");
  setStatus("正在解析导入文献全文与科研色板...");
  try {
    const res = await uploadFiles("/api/corpora/upload", fileList, { track: cfgState.corpusTrack });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || "参考资料导入失败");
    cfgState.corpusItems = data.items || [];
    cfgState.corpusTotalCount = cfgState.corpusItems.length;
    updateTopBarConfigAndHighlightBadges();
    renderCorpusModalContent();
    showToast("已本地导入 " + (data.added || []).length + " 篇参考论文", "ok", 3000);
    if (data.added?.[0]?.track === cfgState.corpusTrack) {
      await selectAndInspectCorpusCard(data.added[0].id, false);
    }
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    e.target.value = "";
    setCorpusAction("");
    setStatus("就绪", "ok");
  }
};

function validCorpusInputs(...ids) {
  return ids.every((id) => {
    const input = $(id);
    input.required = true;
    return input.reportValidity();
  });
}

async function runJournalStudy(retry = false) {
  const journalId = cfgState.targetJournal?.id;
  if (!journalId || corpusAction || corpusLoading || cfgState.corpusTrack !== "journal") return;
  const body = { journalId, modelSpec: getEffectiveRoleSpec("corpus_analysis") };
  if (retry) {
    body.retry = true;
    body.studyId = journalStudy?.id;
  } else {
    body.broadField = $("journalFieldInput").value.trim() || undefined;
    body.articleType = $("journalArticleType").value || undefined;
    if (!validCorpusInputs("journalLimitInput", "journalYearsInput")) return;
    body.limit = $("journalLimitInput").valueAsNumber;
    body.yearsBack = $("journalYearsInput").valueAsNumber;
  }
  setCorpusAction(retry ? "retry" : "study");
  journalStatus(
    retry
      ? "正在重新分析已有样本，无需再次检索…"
      : `正在筛选近 ${body.yearsBack} 年同类型、跨子方向的论文并分析写作方法…`,
  );
  try {
    const res = await fetch("/api/corpora/journal-study", { method: "POST", body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok || data.error) throw Error(data.error || "写作样本分析失败");
    if (
      journalId !== cfgState.targetJournal?.id ||
      (data.journalStudy && data.journalStudy.journalId !== journalId)
    )
      throw Error("目标期刊已更改，请重新打开参考库。");
    cfgState.corpusItems = data.items || cfgState.corpusItems;
    cfgState.corpusTotalCount = cfgState.corpusItems.length;
    if (data.paperConfig) cfgState.paperConfig = data.paperConfig;
    journalStudy = data.journalStudy || null;
    cfgState.journalProfile = data.journalProfile || null;
    if (cfgState.corpusTrack === "journal") {
      cfgState.distilledExpanded = true;
      cfgState.corpusSourceFilter = "all";
      cfgState.selectedCorpusItemId = "";
      $("corpusDetailDrawer").classList.remove("open");
      document.querySelector("#corpusCenterModal .corpus-left-col").scrollTop = 0;
    }
    const count = journalStudy?.sampleIds.length || 0;
    const error = data.analysisError;
    const warnings = [...new Set(data.searchErrors || [])].slice(0, 2);
    const summary = !count
      ? "未找到符合条件的样本。可调整研究大方向后重试。"
      : error
        ? "已保留 " + count + " 篇样本。可重新分析已有样本。"
        : "已筛选 " + count + " 篇，使用 " + (data.journalProfile?.paperCount || 0) + " 篇生成写作指南。";
    journalStatus(
      [summary, error, ...warnings].filter(Boolean).join(" "),
      !!error || !count || !!warnings.length,
    );
    renderCorpusModalContent();
    updateTopBarConfigAndHighlightBadges();
    if (cfgState.corpusTrack === "journal" && window.matchMedia("(max-width:780px)").matches)
      $("journalStudyStatus").scrollIntoView({ block: "start" });
    if (!$("corpusCenterModal").classList.contains("open") || cfgState.corpusTrack !== "journal")
      showToast(summary, error || !count ? "warn" : "ok", 4800);
  } catch (err) {
    if (err.name === "AbortError") return;
    journalStatus(err.message, true);
    showToast(err.message, "err", 6000);
  } finally {
    setCorpusAction("");
    refreshSchedulerOverview(false);
  }
}

$("journalStudyBtn").onclick = () => runJournalStudy();
$("journalManualCollectBtn").onclick = () => runCorpusSmartCollect();
$("journalManualQuery").onkeydown = (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    $("journalManualCollectBtn").click();
  }
};

async function runCorpusSmartCollect() {
  if (corpusAction || corpusLoading) return;
  const manual = cfgState.corpusTrack === "journal";
  const query = $(manual ? "journalManualQuery" : "corpusCrawlQueryInput").value.trim();
  if (manual && !query) {
    $("journalManualQuery").focus();
    showToast("请填写要补充的论文题名或检索词。", "warn");
    return;
  }
  const btn = $(manual ? "journalManualCollectBtn" : "corpusCrawlBtn");
  const orig = btn.textContent;
  if (manual) {
    if (!validCorpusInputs("journalLimitInput", "journalYearsInput")) return;
  } else {
    updateDomainMax();
    if (!validCorpusInputs("corpusCrawlMaxInput", "corpusCrawlLimitInput")) return;
  }
  const limit = $(manual ? "journalLimitInput" : "corpusCrawlLimitInput").valueAsNumber;
  setCorpusAction(manual ? "manual" : "collect");
  btn.disabled = true;
  if (!manual) btn.textContent = "正在检索…";
  try {
    const res = await fetch("/api/corpora/crawl", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        track: cfgState.corpusTrack,
        query,
        ...(manual
          ? {
              manual: true,
              journalId: cfgState.targetJournal.id,
              yearsBack: $("journalYearsInput").valueAsNumber,
            }
          : { journalIds: [...domainJournalIds], maxLimit: $("corpusCrawlMaxInput").valueAsNumber }),
        limit,
        modelSpec: getEffectiveRoleSpec("corpus_analysis"),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error)
      throw new Error(
        [
          data.error || "检索收录失败",
          ...(Array.isArray(data.details)
            ? data.details.filter((x) => typeof x === "string").slice(0, 2)
            : []),
        ].join(" · "),
      );
    cfgState.corpusItems = data.items || [];
    cfgState.corpusTotalCount = cfgState.corpusItems.length;
    if (data.paperConfig) cfgState.paperConfig = data.paperConfig;
    if (cfgState.corpusTrack === (manual ? "journal" : "domain")) {
      cfgState.corpusSourceFilter = "all";
      document.querySelector("#corpusCenterModal .corpus-left-col").scrollTop = 0;
    }
    if (!manual && data.extractedDirection) {
      cfgState.extractedDirection = data.extractedDirection;
      renderExtractedDirectionsBar();
    }
    updateTopBarConfigAndHighlightBadges();
    renderCorpusModalContent();
    const ftNote =
      data.unavailableFullTextCount > 0
        ? "（已获全文 " + data.fullTextCount + " 篇，另有 " + data.unavailableFullTextCount + " 篇待补全文）"
        : "（全部 " + data.fullTextCount + " 篇已自动获取全文 PDF）";
    const count = (data.added || []).length;
    const errors = [...new Set(data.searchErrors || [])];
    const summary = count
      ? "已收录 " + count + " 篇文献" + ftNote
      : data.skippedDuplicates
        ? "结果已在参考库中"
        : "未找到匹配文献";
    showToast(
      [summary, ...errors.slice(0, 2)].join(" · "),
      errors.length || !count ? "warn" : "ok",
      errors.length ? 8500 : 4000,
    );
  } catch (err) {
    showToast("检索收录失败：" + String(err), "err");
  } finally {
    setCorpusAction("");
    btn.disabled = false;
    btn.textContent = orig;
  }
}

$("corpusCrawlBtn").onclick = runCorpusSmartCollect;
$("corpusCrawlQueryInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    runCorpusSmartCollect();
  }
});

$("corpusDistillBtn").onclick = async () => {
  if (corpusAction || corpusLoading) return;
  if (cfgState.corpusTrack === "journal" && journalStudy?.sampleIds.length) return runJournalStudy(true);
  setCorpusAction("distill");
  try {
    const res = await fetch("/api/corpora/distill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        track: cfgState.corpusTrack,
        modelSpec: getEffectiveRoleSpec("corpus_analysis"),
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "提炼失败");
    if (data.domainProfile) cfgState.domainProfile = data.domainProfile;
    if (data.journalProfile) cfgState.journalProfile = data.journalProfile;
    cfgState.distilledExpanded = true;
    renderCorpusModalContent();
    refreshSchedulerOverview(false);
    showToast("分析完成，已更新参考库中的写作指南。", "ok", 3600);
  } catch (err) {
    showToast(String(err), "err", 4200);
  } finally {
    setCorpusAction("");
  }
};
