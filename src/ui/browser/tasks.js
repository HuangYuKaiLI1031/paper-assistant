// --- Global Task Scheduler, Agent Tier Router & Token Telemetry Hub ---
let schedulerPollTimer = null;

function renderRoutingSelectors(policy) {
  const mode = (policy && policy.mode) || "auto";
  document.querySelectorAll("#routingModeSeg button").forEach((b) => {
    b.classList.toggle("active", b.dataset.rmode === mode);
  });

  const fillAgentDropdown = (selId, curVal) => {
    const sel = $(selId);
    if (!sel) return;
    sel.innerHTML = '<option value="auto">智能自动分配 (Auto)</option>';
    for (const a of aiState.installed) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name + " (" + a.id + ")";
      if (a.id === curVal) opt.selected = true;
      sel.appendChild(opt);
    }
  };

  const ta = (policy && policy.tierAgents) || {};
  fillAgentDropdown("routeFlashSelect", ta.flash || "auto");
  fillAgentDropdown("routeBalancedSelect", ta.balanced || "auto");
  fillAgentDropdown("routeDeepSelect", ta.deep || "auto");
}

async function saveRoutingPolicyFromUi(overrideMode) {
  const curMode =
    overrideMode || document.querySelector("#routingModeSeg button.active")?.dataset.rmode || "auto";
  const payload = {
    mode: curMode,
    tierAgents: {
      flash: $("routeFlashSelect").value || "auto",
      balanced: $("routeBalancedSelect").value || "auto",
      deep: $("routeDeepSelect").value || "auto",
    },
  };
  const res = await fetch("/api/routing/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (res.ok && data.routingPolicy) {
    aiState.routingPolicy = data.routingPolicy;
    renderRoutingSelectors(data.routingPolicy);
    const modeNames = { auto: "智能分级路由", economy: "极致省流路由", quality: "顶会高精度路由" };
    showToast(
      "已切换调度策略：" + (modeNames[data.routingPolicy.mode] || data.routingPolicy.mode),
      "ok",
      2000,
    );
  }
}

document.querySelectorAll("#routingModeSeg button").forEach((btn) => {
  btn.onclick = () => saveRoutingPolicyFromUi(btn.dataset.rmode);
});
["routeFlashSelect", "routeBalancedSelect", "routeDeepSelect"].forEach((id) => {
  $(id).onchange = () => saveRoutingPolicyFromUi();
});

async function refreshSchedulerOverview(renderModal = false) {
  try {
    const res = await fetch("/api/scheduler/overview");
    if (!res.ok) return;
    const data = await res.json();
    const tasks = data.tasks || [];
    const m = data.metrics || {};
    const pool = data.rolePool || [];
    if (data.routingPolicy) aiState.routingPolicy = data.routingPolicy;

    const totalUsed = (m.promptTokens || 0) + (m.completionTokens || 0);
    const totalSaved =
      (m.savedByCompaction || 0) +
      (m.savedByDeltaDedup || 0) +
      (m.savedByWindowing || 0) +
      (m.savedByCache || 0);
    const activeCount = tasks.filter((t) => t.status === "running" || t.status === "queued").length;

    // Update top-bar live pill
    const pill = $("schedulerHubBtn");
    pill.classList.toggle("running", activeCount > 0);
    if (activeCount > 0) {
      pill.textContent = "" + activeCount + " 任务运行中 · 预计省 " + formatTok(totalSaved) + " tok";
    } else {
      pill.textContent = "调度 · 预计省 " + formatTok(totalSaved) + " tok";
    }

    if (!renderModal && !$("schedulerModal").classList.contains("open")) return;

    // Each cache hit also increments totalTasks, but produces no model reply.
    const cacheHits = m.cacheHits || 0;
    const replies = Math.max(0, (m.totalTasks || 0) - cacheHits);
    $("mTotalUsed").textContent = formatTok(totalUsed) + " tok";
    $("mTotalUsed").title =
      "按所有工作区逐轮记录的输入和回复估算，未计平台附加的会话历史、系统提示或推理用量。实际费用以平台账单为准。";
    $("mTierBreakdown").textContent =
      `全局已记录 ${replies} 轮回复 · 输入 ${formatTok(m.promptTokens)} · 输出 ${formatTok(m.completionTokens)}（未计平台历史）`;
    $("mTotalSaved").textContent = formatTok(totalSaved) + " tok";
    $("mSavedBreakdown").textContent =
      "降噪 " +
      formatTok(m.savedByCompaction) +
      " · 增量去重 " +
      formatTok(m.savedByDeltaDedup) +
      " · 窗口 " +
      formatTok(m.savedByWindowing) +
      " · 缓存 " +
      formatTok(m.savedByCache);
    $("mCacheHits").textContent = cacheHits + " 次";
    $("mPoolHealth").textContent = `当前工作区有 ${pool.length} 个角色会话，按需复用，超限轮换`;
    $("mPoolHealth").title = "同一论文中，任务角色、模型和推理设置匹配时可复用会话。缓存命中不增加会话轮数。";

    renderRoutingSelectors(aiState.routingPolicy);

    const qBox = $("schedulerTaskList");
    if (!tasks.length) {
      qBox.innerHTML =
        '<div class="empty-hint">暂无任务记录。发起翻译、改写、全文审阅或编译后将在此实时追踪。</div>';
      return;
    }

    const statusLabels = {
      queued: "排队中",
      running: "运行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
    };

    qBox.innerHTML = tasks
      .slice(0, 25)
      .map((t) => {
        const durSec = ((t.finishedAt || Date.now()) - (t.startedAt || t.createdAt)) / 1000;
        const tokInfo = [];
        if (t.cached) tokInfo.push("缓存命中，未请求模型");
        else if ((t.promptTokens || 0) + (t.completionTokens || 0) > 0) {
          tokInfo.push(
            "本轮输入和回复约 " + formatTok((t.promptTokens || 0) + (t.completionTokens || 0)) + " tok",
          );
        }
        if ((t.savedTokens || 0) > 0) tokInfo.push("估算减少 " + formatTok(t.savedTokens) + " tok");

        const canCancel = t.status === "running" || t.status === "queued";
        const canJumpReview =
          t.status === "completed" &&
          (t.kind === "full-review" ||
            t.kind === "review-batch-iterate" ||
            t.kind === "batch-annotate-suggest");

        return (
          '<div class="task-row">' +
          '<div style="min-width:0;flex:1;">' +
          '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
          '<span class="task-badge ' +
          t.status +
          '">' +
          (statusLabels[t.status] || t.status) +
          "</span>" +
          (t.tier ? '<span class="tier-tag">' + escapeHtml(t.tier) + "</span>" : "") +
          '<strong style="color:var(--text);">' +
          escapeHtml(t.title) +
          "</strong>" +
          '<span style="color:var(--muted);font-size:11.5px;">[' +
          escapeHtml(t.workspaceName || "") +
          "]</span>" +
          "</div>" +
          '<div style="font-size:11.5px;color:var(--muted);margin-top:3px;">' +
          (t.modelLabel ? escapeHtml(t.modelLabel) + " · " : t.agent ? escapeHtml(t.agent) + " · " : "") +
          durSec.toFixed(1) +
          "s" +
          (tokInfo.length ? " · " + tokInfo.join(" / ") : "") +
          (t.error ? ' · <span style="color:var(--err);">' + escapeHtml(t.error) + "</span>" : "") +
          "</div>" +
          "</div>" +
          '<div style="display:flex;gap:6px;flex-shrink:0;">' +
          (canCancel
            ? '<button type="button" class="mini-btn danger" data-cancel-task="' + t.id + '">取消</button>'
            : "") +
          (canJumpReview
            ? '<button type="button" class="mini-btn primary" data-jump-task="' +
              t.id +
              '" data-jump-ws="' +
              escapeHtml(t.workspaceId) +
              '">切换查看 →</button>'
            : "") +
          "</div>" +
          "</div>"
        );
      })
      .join("");

    qBox.querySelectorAll("[data-cancel-task]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        await fetch("/api/tasks/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ taskId: b.dataset.cancelTask }),
        });
        await refreshSchedulerOverview(true);
        showToast("已发送任务取消指令", "warn");
      };
    });

    qBox.querySelectorAll("[data-jump-task]").forEach((b) => {
      b.onclick = async () => {
        try {
          const targetWs = b.dataset.jumpWs;
          const tId = b.dataset.jumpTask;
          $("schedulerModal").classList.remove("open");
          if (state.workspace && targetWs && targetWs !== state.workspace.id) {
            await switchWorkspaceSeamless(targetWs);
            return;
          }
          if (!layout.showAi) toggleAiPane(true);
          switchAiSubTab("review");
          const dRes = await fetch("/api/tasks/detail?id=" + encodeURIComponent(tId));
          if (dRes.ok) {
            const dData = await dRes.json();
            if (dData.task && dData.task.result && !fullReviewState.items.length) {
              consumeCompletedReviewTask(dData.task);
            }
          }
        } catch {}
      };
    });
  } catch {}
}

function openSchedulerModal() {
  $("schedulerModal").classList.add("open");
  refreshSchedulerOverview(true);
  if (schedulerPollTimer) clearInterval(schedulerPollTimer);
  schedulerPollTimer = setInterval(() => {
    if (!$("schedulerModal").classList.contains("open")) {
      clearInterval(schedulerPollTimer);
      schedulerPollTimer = null;
      return;
    }
    refreshSchedulerOverview(true);
  }, 1800);
}

$("schedulerHubBtn").onclick = openSchedulerModal;
$("openRoutingFromAiBtn").onclick = openSchedulerModal;
$("schedulerCloseTopBtn").onclick = () => $("schedulerModal").classList.remove("open");
$("hubRefreshBtn").onclick = () => refreshSchedulerOverview(true);
$("hubClearTasksBtn").onclick = async () => {
  await fetch("/api/tasks/clear", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  refreshSchedulerOverview(true);
  showToast("已清理已完成的历史任务", "ok", 1600);
};
$("resetMetricsBtn").onclick = async () => {
  await fetch("/api/metrics/reset", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  refreshSchedulerOverview(true);
  showToast("估算统计已清零", "ok", 1600);
};
$("resetRolePoolBtn").onclick = async () => {
  const res = await fetch("/api/sessions/reset-pool", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  if (res.ok) {
    await loadAgentsAndSessions(true);
    await refreshSchedulerOverview(true);
    showToast("已轮换清空后台角色会话池与缓存，后续任务将按需启用全新轻量会话", "ok", 3000);
  }
};
