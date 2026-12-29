async function previewGit(action, payload = {}) {
  const res = await fetch("/api/git/" + action, {
    method: "POST",
    body: JSON.stringify({ ...payload, preview: true }),
  });
  const plan = await res.json();
  if (!res.ok) throw Error(plan.error || "版本预览失败");
  const restore = action === "restore";
  const includeAssets = Boolean(payload.includeAssets);
  const note = restore
    ? (includeAssets
        ? "同步恢复该版本的全部已跟踪论文文件（含 TeX/Bib/MD 文稿、插图、CSV 数据表与样式宏包）。保留该版本之后新建的额外文件，不会删除文件。"
        : "仅恢复该版本的 TeX、BibTeX 和 Markdown 文稿。保留新增文件、图片和暂存区，不会删除文件。") +
      (plan.backupParent ? "\n覆盖前的备份将保存在 " + plan.backupParent : "本次无需覆盖文件。")
    : [
        "仓库 " + plan.repoRoot,
        plan.relPrefix ? "仅提交子目录 " + plan.relPrefix : "",
        plan.ignoreChange ? "将合并本地资料忽略规则。" : "",
        plan.trackedLocal?.length
          ? "已有 " + plan.trackedLocal.length + " 个本地资料文件被 Git 跟踪，本次排除，历史仍会保留。"
          : "",
      ]
        .filter(Boolean)
        .join("\n");
  const panes = restore
    ? [
        ["新增", plan.created.join("\n")],
        ["修改", plan.modified.join("\n")],
      ]
    : [["本次纳入的文件（" + plan.paths.length + "）", plan.paths.join("\n")]];
  if (plan.trackedLocal?.length) panes.push(["已跟踪的本地资料", plan.trackedLocal.join("\n")]);
  if (
    !(await reviewDialog({
      title: restore ? "确认恢复文稿" : plan.initialized ? "确认提交清单" : "纳入 Git 版本管理",
      note,
      panes,
      accept: restore ? "备份并恢复" : "确认提交",
    }))
  )
    return;
  if (state.isDirty) throw Error("预览期间有新修改，请保存后重新预览");
  return plan.planVersion;
}
// --- Git Version Control & Smart Previous-Round Latexdiff Center ---
let gitState = {
  overview: null,
  diffMode: "git", // "git" | "files"
  vcTab: "diff", // "diff" | "timeline"
  autoCommitAi: localStorage.getItem("pa_auto_git_ai") !== "0",
};

$("autoGitAiCommitCheck").checked = gitState.autoCommitAi;
$("autoGitAiCommitCheck").onchange = (e) => {
  gitState.autoCommitAi = e.target.checked;
  try {
    localStorage.setItem("pa_auto_git_ai", gitState.autoCommitAi ? "1" : "0");
  } catch {}
  showToast(
    gitState.autoCommitAi
      ? "已开启：AI 写入修订时自动保存 Git 版本节点"
      : "已关闭 AI 自动提交（您可手动在版本时间线归档）",
    "ok",
    2200,
  );
};

function updateTopBarGitBadge() {
  const btn = $("gitVersionBtn");
  if (!btn) return;
  const ov = gitState.overview;
  if (!ov || !ov.initialized) {
    btn.textContent = "版本 (未启用)";
    btn.classList.remove("git-pill-dirty");
    return;
  }
  const latest = ov.commits && ov.commits[0] ? ov.commits[0].roundLabel : "新仓库";
  if (ov.isDirty) {
    btn.textContent = "版本 · " + latest + " (+" + ov.dirtyFiles.length + " 改动)";
    btn.classList.add("git-pill-dirty");
  } else {
    btn.textContent = "版本 · " + latest;
    btn.classList.remove("git-pill-dirty");
  }
}

let gitRefreshId = 0;
function setGitOverview(overview) {
  gitRefreshId++;
  gitState.overview = overview;
  updateTopBarGitBadge();
}
async function refreshGitOverviewSilent(showError = false) {
  const id = ++gitRefreshId;
  try {
    const res = await fetch("/api/git/overview");
    const data = await res.json();
    if (id !== gitRefreshId) return false;
    if (!res.ok || !data.overview) throw Error(data.error || "无法读取 Git 版本信息");
    setGitOverview(data.overview);
    return true;
  } catch (error) {
    if (id === gitRefreshId) {
      gitState.overview = null;
      $("gitVersionBtn").textContent = "版本状态待检查";
      $("gitVersionBtn").classList.remove("git-pill-dirty");
      if (showError) showToast(String(error), "err");
    }
    return false;
  }
}

function formatRelTime(ts) {
  if (!ts) return "";
  const sec = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return "刚刚";
  if (sec < 3600) return Math.floor(sec / 60) + " 分钟前";
  if (sec < 86400) return Math.floor(sec / 3600) + " 小时前";
  return Math.floor(sec / 86400) + " 天前";
}

function pickDefaultEntryTex() {
  const nonDiffTex = state.texFiles.filter(
    (f) => !/(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\.tex$/i.test(f),
  );
  const pinned = cfgState.paperConfig?.mainTexFile || state.workspace?.mainTex;
  if (pinned) return pinned;
  if (state.entryTex !== undefined) return state.entryTex;
  const mainHit =
    nonDiffTex.find((f) => /^(main|manuscript)\.tex$/i.test(f)) ||
    nonDiffTex.find((f) => !f.includes("/") && /^main_/i.test(f));
  return mainHit || nonDiffTex[0] || state.texFiles[0] || "";
}

function switchVcTab(tab) {
  gitState.vcTab = tab;
  $("vcTabDiff").classList.toggle("active", tab === "diff");
  $("vcTabTimeline").classList.toggle("active", tab === "timeline");
  $("vcPanelDiff").style.display = tab === "diff" ? "flex" : "none";
  $("vcPanelTimeline").style.display = tab === "timeline" ? "flex" : "none";
  $("gitTextDiffWrap").style.display = "none";
}
$("vcTabDiff").onclick = () => switchVcTab("diff");
$("vcTabTimeline").onclick = () => switchVcTab("timeline");

function switchDiffDataSource(mode) {
  gitState.diffMode = mode;
  $("diffModeGitBtn").classList.toggle("active", mode === "git");
  $("diffModeFilesBtn").classList.toggle("active", mode === "files");
  $("diffGitFields").style.display = mode === "git" ? "flex" : "none";
  $("diffFilesFields").style.display = mode === "files" ? "flex" : "none";
  $("gitPreviewTextDiffBtn").style.display = mode === "git" ? "inline-flex" : "none";
}
$("diffModeGitBtn").onclick = () => switchDiffDataSource("git");
$("diffModeFilesBtn").onclick = () => switchDiffDataSource("files");

function renderUnifiedTextDiffHtml(diffText) {
  if (!diffText || !diffText.trim()) {
    return '<div style="color:var(--muted);">所选两个版本之间没有文本差异。</div>';
  }
  return diffText
    .split(/\r?\n/)
    .map((line) => {
      const esc = escapeHtml(line);
      if (line.startsWith("+++") || line.startsWith("---"))
        return '<span style="color:var(--text);font-weight:700;">' + esc + "</span>";
      if (line.startsWith("@@")) return '<span class="udiff-hunk">' + esc + "</span>";
      if (line.startsWith("+")) return '<span class="udiff-add">' + esc + "</span>";
      if (line.startsWith("-")) return '<span class="udiff-del">' + esc + "</span>";
      return "<span>" + esc + "</span>";
    })
    .join("\n");
}

async function previewGitTextDiff(baseRev, targetRev, titleLabel) {
  if (!baseRev) {
    showToast("请先初始化 Git 版本库并至少保存一个基准版本", "warn");
    return;
  }
  $("gitTextDiffWrap").style.display = "flex";
  $("gitTextDiffTitle").textContent = titleLabel || "源码改动预览";
  $("gitTextDiffBox").innerHTML = "正在提取 Git 文本差异...";
  try {
    const res = await fetch("/api/git/text-diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ baseRev, targetRev: targetRev || "WORKTREE" }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "获取源码差异失败");
    const filesNote =
      data.changedFiles && data.changedFiles.length
        ? "（共变动 " + data.changedFiles.length + " 个文件：" + data.changedFiles.join(", ") + "）"
        : "（无改动文件）";
    $("gitTextDiffTitle").textContent = (titleLabel || "源码改动预览") + " " + filesNote;
    $("gitTextDiffBox").innerHTML = renderUnifiedTextDiffHtml(data.diffText || "");
  } catch (err) {
    $("gitTextDiffBox").innerHTML = '<span style="color:var(--err);">' + escapeHtml(String(err)) + "</span>";
  }
}
$("gitTextDiffCloseBtn").onclick = () => {
  $("gitTextDiffWrap").style.display = "none";
};
$("gitPreviewTextDiffBtn").onclick = () => {
  previewGitTextDiff(
    $("gitDiffBaseSelect").value,
    $("gitDiffTargetSelect").value,
    "所选版本区间 .tex 源码差异",
  );
};

function populateGitModalUI() {
  const ov = gitState.overview;
  updateTopBarGitBadge();

  // Populate legacy file selects (excluding generated diff outputs)
  const nonDiffList = state.texFiles.filter(
    (f) => !/(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\.tex$/i.test(f),
  );
  const texChoices = nonDiffList.length ? nonDiffList : state.texFiles;
  const fillTexSelect = (id, selectedVal) => {
    const sel = $(id);
    sel.innerHTML = "";
    texChoices.forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f;
      opt.textContent = f;
      if (f === selectedVal) opt.selected = true;
      sel.appendChild(opt);
    });
  };
  const defaultEntry = pickDefaultEntryTex();
  fillTexSelect("gitDiffEntrySelect", defaultEntry);
  fillTexSelect("diffOldSelect", texChoices[0] || "");
  fillTexSelect("diffNewSelect", texChoices[Math.min(1, Math.max(0, texChoices.length - 1))] || "");

  if (!ov || !ov.initialized) {
    $("gitInitCard").style.display = "block";
    $("gitInitHintText").textContent =
      ov && ov.ignoredByParentRepo
        ? "检测到当前论文位于父工程忽略目录中：点击右侧按钮即可为本篇论文创建完全独立的专属 Git 版本库并自动归档 v1 基线。"
        : "一键在本论文目录初始化独立 Git 仓库（自动忽略 .aux/.log 等编译产物并创建 v1 基线版本），彻底告别手动复制 V1/V2 文件。";
    $("gitDiffReasonText").textContent =
      "尚未开启 Git 版本库（请点上方按钮一键初始化，或临时切换右侧「不同 .tex 文件互比」）";
    $("gitDiffBaseSelect").innerHTML = '<option value="">(请先初始化 Git 版本库)</option>';
    $("gitDiffTargetSelect").innerHTML = '<option value="WORKTREE">当前工作区最新稿</option>';
    $("gitDirtyFilesHint").textContent =
      "尚未初始化 Git 版本库，点击上方「初始化 Git 版本库」即可开始记录版本。";
    $("gitTimelineList").innerHTML = '<div class="empty-hint">尚未初始化 Git 版本库。</div>';
    return;
  }

  $("gitInitCard").style.display = "none";
  $("gitDiffReasonText").textContent = ov.recommendationReason || "默认与前一轮版本对比";

  // Populate Base & Target Git Revision Dropdowns
  const baseSel = $("gitDiffBaseSelect");
  const targetSel = $("gitDiffTargetSelect");
  baseSel.innerHTML = "";
  targetSel.innerHTML = "";

  const worktreeOpt = document.createElement("option");
  worktreeOpt.value = "WORKTREE";
  worktreeOpt.textContent = ov.isDirty
    ? "★ 当前工作区最新稿（含 " + ov.dirtyFiles.length + " 处未归档新改动）"
    : "★ 当前工作区最新稿（与最新提交一致）";
  if (ov.recommendedTargetRev === "WORKTREE") worktreeOpt.selected = true;
  targetSel.appendChild(worktreeOpt);

  (ov.commits || []).forEach((c, idx) => {
    const timeStr = formatRelTime(c.timestamp);
    const label =
      "[" + c.roundLabel + " · " + c.shortHash + "] " + c.subject + (timeStr ? " (" + timeStr + ")" : "");

    const bOpt = document.createElement("option");
    bOpt.value = c.hash;
    bOpt.textContent =
      label + ((ov.isDirty && idx === 0) || (!ov.isDirty && idx === 1) ? "  ← 前一轮 (默认)" : "");
    if (c.hash === ov.recommendedBaseRev) bOpt.selected = true;
    baseSel.appendChild(bOpt);

    const tOpt = document.createElement("option");
    tOpt.value = c.hash;
    tOpt.textContent = label;
    if (ov.recommendedTargetRev === c.hash) tOpt.selected = true;
    targetSel.appendChild(tOpt);
  });

  // Populate Timeline & Dirty Status
  const nextRoundNum = (ov.commits ? ov.commits.length : 0) + 1;
  if (!$("gitCommitMsgInput").value.trim()) {
    $("gitCommitMsgInput").placeholder =
      "第 " + nextRoundNum + " 轮修改说明（如：优化引言逻辑与公式符号）...";
  }
  if ($("gitUnstageBtn")) {
    $("gitUnstageBtn").hidden = !ov.hasStagedChanges;
  }
  if (ov.isDirty) {
    $("gitDirtyFilesHint").innerHTML =
      '<span style="color:var(--warn);font-weight:600;">● 待归档改动 (' +
      ov.dirtyFiles.length +
      " 个文件" +
      (ov.hasStagedChanges ? " · 含暂存区修改" : "") +
      ")：</span> " +
      ov.dirtyFiles
        .slice(0, 8)
        .map((d) => "<code>[" + escapeHtml(d.status) + "] " + escapeHtml(d.path) + "</code>")
        .join("  ");
  } else {
    $("gitDirtyFilesHint").innerHTML =
      '<span style="color:var(--ok);">✓ 当前工作区所有论文文件均已归档在最新版本中。</span>';
  }

  $("gitHistoryHeader").textContent =
    "历史版本时间线（共 " +
    (ov.commits ? ov.commits.length : 0) +
    " 个版本节点 · 分支 " +
    (ov.branch || "main") +
    "）";
  const tBox = $("gitTimelineList");
  if (!ov.commits || !ov.commits.length) {
    tBox.innerHTML =
      '<div class="empty-hint">暂无历史提交，在上方输入说明并点击「保存新版本」创建首个基线。</div>';
    return;
  }

  tBox.innerHTML = ov.commits
    .map((c, idx) => {
      const isHead = idx === 0;
      const tagBadges = (c.tags || [])
        .map((t) => '<span class="tier-tag" style="color:var(--ok);">' + escapeHtml(t) + "</span>")
        .join(" ");
      return (
        '<div class="git-commit-row">' +
        '<div style="min-width:0;flex:1;">' +
        '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
        '<span class="git-round-badge">' +
        escapeHtml(c.roundLabel) +
        "</span>" +
        (isHead ? '<span class="task-badge completed">最新已存</span>' : "") +
        tagBadges +
        '<strong style="color:var(--text);">' +
        escapeHtml(c.subject) +
        "</strong>" +
        "</div>" +
        '<div style="font-size:11.5px;color:var(--muted);margin-top:3px;">' +
        "Commit <code>" +
        escapeHtml(c.shortHash) +
        "</code> · " +
        escapeHtml(formatRelTime(c.timestamp) || c.dateIso) +
        "</div>" +
        "</div>" +
        '<div style="display:flex;gap:6px;flex-shrink:0;">' +
        '<button type="button" class="mini-btn primary" data-git-pdfdiff="' +
        c.hash +
        '" title="以该历史版本为旧版，与当前最新稿生成红蓝对比 PDF">与当前对比 PDF</button>' +
        '<button type="button" class="mini-btn ghost" data-git-txtdiff="' +
        c.hash +
        '" data-git-label="' +
        escapeHtml(c.roundLabel) +
        '">查看改动</button>' +
        '<button type="button" class="mini-btn danger" data-git-restore="' +
        c.hash +
        '" data-git-label="' +
        escapeHtml(c.roundLabel) +
        '" title="预览此版本的文稿恢复范围，确认后备份并恢复对应文本文件">回退</button>' +
        "</div>" +
        "</div>"
      );
    })
    .join("");

  tBox.querySelectorAll("[data-git-pdfdiff]").forEach((btn) => {
    btn.onclick = async () => {
      switchVcTab("diff");
      switchDiffDataSource("git");
      $("gitDiffBaseSelect").value = btn.dataset.gitPdfdiff;
      $("gitDiffTargetSelect").value = "WORKTREE";
      await executeLatexDiffRun();
    };
  });

  tBox.querySelectorAll("[data-git-txtdiff]").forEach((btn) => {
    btn.onclick = () => {
      previewGitTextDiff(
        btn.dataset.gitTxtdiff,
        "WORKTREE",
        "[" + btn.dataset.gitLabel + "] → 当前最新稿 源码差异",
      );
    };
  });

  tBox.querySelectorAll("[data-git-restore]").forEach((btn) => {
    btn.onclick = async () => {
      const rev = btn.dataset.gitRestore;
      const lbl = btn.dataset.gitLabel;
      const includeAssets = Boolean($("gitIncludeAssetsCheck") && $("gitIncludeAssetsCheck").checked);
      if (!(await guardDraft())) return;
      const planVersion = await previewGit("restore", { revision: rev, includeAssets }).catch((e) => {
        showToast(e.message, "err");
      });
      if (!planVersion) return;
      const res = await fetch("/api/git/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: rev, includeAssets, planVersion }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        showToast("回退失败：" + (data.error || ""), "err");
        return;
      }
      setGitOverview(data.overview);
      populateGitModalUI();
      await loadInfo(false);
      if (state.activeFile) await openFile(state.activeFile, state.activeScope);
      showToast(
        "已恢复版本" +
          (includeAssets ? "全部文稿与图表数据 [" : "中的文稿 [") +
          lbl +
          "]" +
          (data.backupDir ? " 备份位置 " + data.backupDir : ""),
        "ok",
        3500,
      );
    };
  });
}

async function openVersionAndDiffModal(initialTab) {
  if (!(await guardDraft())) return;
  await refreshGitOverviewSilent(true);
  switchVcTab(initialTab);
  if (gitState.overview && gitState.overview.initialized) {
    switchDiffDataSource("git");
  }
  populateGitModalUI();
  $("diffModal").classList.add("open");
}

$("gitVersionBtn").onclick = () => openVersionAndDiffModal("timeline");
$("diffBtn").onclick = () => openVersionAndDiffModal("diff");
$("diffCloseBtn").onclick = () => $("diffModal").classList.remove("open");

$("gitResetPrevRoundBtn").onclick = () => {
  const ov = gitState.overview;
  if (!ov || !ov.initialized) return;
  if (ov.recommendedBaseRev) $("gitDiffBaseSelect").value = ov.recommendedBaseRev;
  if (ov.recommendedTargetRev) $("gitDiffTargetSelect").value = ov.recommendedTargetRev;
  showToast("已重置为默认「与前一轮比较」", "ok", 1600);
};

$("gitInitNowBtn").onclick = async () => {
  $("gitInitNowBtn").disabled = true;
  $("gitInitNowBtn").textContent = "正在初始化...";
  try {
    if (!(await guardDraft())) return;
    const planVersion = await previewGit("init");
    if (!planVersion) return;
    const res = await fetch("/api/git/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planVersion }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "Git 初始化失败");
    setGitOverview(data.overview);
    switchDiffDataSource("git");
    populateGitModalUI();
    showToast("已初始化论文独立 Git 版本库并创建 v1 基线版本！", "ok", 3200);
  } catch (err) {
    showToast(String(err), "err");
  } finally {
    $("gitInitNowBtn").disabled = false;
    $("gitInitNowBtn").textContent = "初始化 Git 版本库";
  }
};

$("gitRefreshBtn").onclick = async () => {
  if (!(await refreshGitOverviewSilent(true))) return;
  populateGitModalUI();
  showToast("已刷新版本历史", "ok", 1400);
};

if ($("gitUnstageBtn")) {
  $("gitUnstageBtn").onclick = async () => {
    $("gitUnstageBtn").disabled = true;
    try {
      const res = await fetch("/api/git/unstage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "重置暂存区失败");
      setGitOverview(data.overview);
      populateGitModalUI();
      showToast("已重置 Git 暂存区锁定（工作区所有磁盘修改均已完整保留）", "ok", 2600);
    } catch (err) {
      showToast(String(err.message || err), "err", 4000);
    } finally {
      $("gitUnstageBtn").disabled = false;
    }
  };
}

$("gitCommitSaveBtn").onclick = async () => {
  const btn = $("gitCommitSaveBtn");
  btn.disabled = true;
  try {
    if (!(await guardDraft())) return;
    const nextNum =
      (gitState.overview && gitState.overview.commits ? gitState.overview.commits.length : 0) + 1;
    const msg = $("gitCommitMsgInput").value.trim() || "第 " + nextNum + " 轮论文修改快照";
    const tag = $("gitCommitTagInput").value.trim();

    const planVersion = await previewGit("commit");
    if (!planVersion) return;
    const res = await fetch("/api/git/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planVersion, message: msg, tag: tag || undefined, autoInitIfMissing: true }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "保存版本失败");

    $("gitCommitMsgInput").value = "";
    $("gitCommitTagInput").value = "";
    setGitOverview(data.overview);
    populateGitModalUI();
    showToast(data.message || "新版本已保存", data.committed || tag ? "ok" : "warn", 2800);
  } catch (err) {
    showToast("保存版本失败：" + String(err), "err");
  } finally {
    btn.disabled = false;
  }
};

async function executeLatexDiffRun() {
  if (!(await guardDraft())) return;

  const payload = {
    mode: gitState.diffMode,
    outputTexFile: $("diffOutInput").value.trim() || "paper_diff.tex",
    engine: $("engineSelect").value,
  };

  if (gitState.diffMode === "git") {
    if (!gitState.overview || !gitState.overview.initialized || !(gitState.overview.commits || []).length) {
      showToast(
        "请先点击上方「初始化 Git 版本库」创建首个基线版本，或切换至「不同 .tex 文件互比」",
        "warn",
        3500,
      );
      return;
    }
    payload.entryTex = $("gitDiffEntrySelect").value;
    payload.baseRev = $("gitDiffBaseSelect").value;
    payload.targetRev = $("gitDiffTargetSelect").value;
    if (payload.baseRev === payload.targetRev) {
      showToast("基准旧版本与目标新版本相同，请选择两个不同的版本节点进行对比", "warn", 3200);
      return;
    }
  } else {
    payload.oldTexFile = $("diffOldSelect").value;
    payload.newTexFile = $("diffNewSelect").value;
  }

  $("diffModal").classList.remove("open");
  setStatus("正在生成 Git 红蓝修订对比 PDF...");
  showToast("正在提取版本快照并运行 latexdiff --flatten 编译红蓝对比 PDF...", "ok", 2800);

  try {
    const res = await fetch("/api/diff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await res.json();
    if (result.diffMessage?.includes("展平失败")) showToast(result.diffMessage, "warn", 9000);
    refreshSchedulerOverview(false);
    if (result.success) {
      setStatus("对比 PDF 已就绪", "ok");
      showToast("红蓝修订对比 PDF 已生成：" + (result.diffPdfFile || ""), "ok", 3000);
      await loadInfo(false);
      if (result.diffPdfFile) {
        if (layout.showCompare) openComparePdf(result.diffPdfFile);
        else openPdf(result.diffPdfFile, true);
      }
    } else {
      setStatus("Diff 失败", "err");
      showToast(
        "生成 Diff 失败：" + (result.message || (result.errors && result.errors[0]) || ""),
        "err",
        4500,
      );
    }
  } catch (err) {
    setStatus("Diff 异常", "err");
    showToast("对比请求出错：" + String(err), "err");
  }
}
$("diffRunBtn").onclick = executeLatexDiffRun;

$("saveBtn").onclick = () => saveCurrentFile(false);
$("compileBtn").onclick = () => compileCurrent();
$("compileFileBtn").onclick = () => compileCurrent(true);
$("tabPdf").onclick = () => setPreviewMode("pdf");
$("tabMd").onclick = () => setPreviewMode("md");
$("tabImg").onclick = () => setPreviewMode("img");
$("pdfSelect").onchange = (e) => openPdf(e.target.value, true);
$("imgSelect").onchange = (e) => openFigurePreview(e.target.value, "paper", true);
$("openFigLightboxBtn").onclick = () =>
  state.activeImage && openFigureLightbox(state.activeImage, state.activeImageScope);
$("refreshPdfBtn").onclick = () => state.activePdf && openPdf(state.activePdf, true);

async function copyPath(scope) {
  if (!state.workspace) return;
  const text = scope === "code" ? state.workspace.codeDir : state.workspace.paperDir;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制路径：" + text, "ok", 2000);
  } catch {}
}
$("copyPaperDirBtn").onclick = () => copyPath("paper");
$("copyCodeDirBtn").onclick = () => copyPath("code");

async function openFolder(scope) {
  const res = await fetch("/api/open-folder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope }),
  });
  if (res.ok) showToast("已在资源管理器请求打开目录", "ok", 2000);
  else showToast("打开目录失败", "err");
}
$("openPaperDirBtn").onclick = () => openFolder("paper");
$("openCodeDirBtn").onclick = () => openFolder("code");

let mdTimer;
$("editor").addEventListener("input", () => {
  updateLineNumbers();
  updateDirtyState();
  clearTimeout(mdTimer);
  if (state.previewMode === "md")
    mdTimer = setTimeout(() => {
      $("mdPreview").innerHTML = renderMarkdown($("editor").value);
    }, 180);
});

window.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if ($("commandPaletteModal").classList.contains("open")) {
      $("commandPaletteModal").classList.remove("open");
    } else {
      openCommandPalette();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveCurrentFile(false);
  } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && document.activeElement === $("editor")) {
    e.preventDefault();
    compileCurrent();
  } else if (
    e.key === "F6" &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !document.querySelector(".modal-backdrop.open, dialog[open]")
  ) {
    e.preventDefault();
    if (document.activeElement === $("editor") || !layout.showEditor) {
      $("compileBtn").focus();
    } else {
      $("editor").focus();
    }
  }
});
