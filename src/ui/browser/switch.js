// --- Workspace Manager Modal ---
function renderWsModalList() {
  const box = $("wsList");
  const editingId = $("wsEditId").value;
  box.innerHTML = "";
  for (const w of store.workspaces) {
    const row = document.createElement("div");
    row.className = "ws-row";
    if (w.id === editingId) row.style.background = "var(--accent-soft)";
    row.innerHTML =
      "<div><strong>" +
      escapeHtml(w.name) +
      (w.id === store.activeId ? ' <span style="color:var(--ok);font-size:11px;">(当前)</span>' : "") +
      "</strong>" +
      '<div class="ws-meta">论文: ' +
      escapeHtml(w.paperDir) +
      "</div>" +
      (w.codeDir ? '<div class="ws-meta">代码: ' + escapeHtml(w.codeDir) + "</div>" : "") +
      "</div>" +
      '<div style="display:flex;gap:6px;">' +
      '<button type="button" class="mini-btn" data-edit="' +
      w.id +
      '">编辑</button>' +
      (store.workspaces.length > 1
        ? '<button type="button" class="mini-btn danger" data-del="' + w.id + '">删除</button>'
        : "") +
      "</div>";
    box.appendChild(row);
  }
  box.querySelectorAll("[data-edit]").forEach((btn) => {
    btn.onclick = () => {
      const w = store.workspaces.find((x) => x.id === btn.dataset.edit);
      if (!w) return;
      $("wsEditId").value = w.id;
      $("wsName").value = w.name;
      $("wsPaperDir").value = w.paperDir;
      $("wsCodeDir").value = w.codeDir || "";
      $("wsFormMode").textContent = "正在编辑：" + w.name;
      renderWsModalList();
      $("wsName").focus();
      $("wsName").select();
    };
  });
  box.querySelectorAll("[data-del]").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm("移除工作区绑定？磁盘文件将保留。")) return;
      await changeWorkspace("delete", { id: btn.dataset.del });
    };
  });
}

$("manageWsBtn").onclick = () => {
  const active = store.workspaces.find((w) => w.id === store.activeId);
  $("wsEditId").value = active ? active.id : "";
  $("wsName").value = active ? active.name : "";
  $("wsPaperDir").value = active ? active.paperDir : "";
  $("wsCodeDir").value = active ? active.codeDir || "" : "";
  $("wsFormMode").textContent = active ? "正在编辑：" + active.name : "新增论文工作区";
  renderWsModalList();
  $("wsModal").classList.add("open");
};
$("wsCloseBtn").onclick = () => $("wsModal").classList.remove("open");
$("wsNewBtn").onclick = () => {
  $("wsEditId").value = "";
  $("wsName").value = "";
  $("wsPaperDir").value = "";
  $("wsCodeDir").value = "";
  $("wsFormMode").textContent = "新增论文工作区";
  renderWsModalList();
  $("wsName").focus();
};
$("wsSaveBtn").onclick = async () => {
  const paperDir = $("wsPaperDir").value.trim();
  if (!paperDir) return;
  await changeWorkspace("save", {
    id: $("wsEditId").value || undefined,
    name: $("wsName").value.trim(),
    paperDir,
    codeDir: $("wsCodeDir").value.trim(),
  });
};
$("workspaceSelect").onchange = async (e) => {
  const targetWsId = e.target.value;
  await switchWorkspaceSeamless(targetWsId);
};

async function switchWorkspaceSeamless(targetWsId) {
  if (targetWsId && targetWsId !== store.activeId) await changeWorkspace("select", { id: targetWsId });
}
let switching = false;
async function changeWorkspace(action, body) {
  renderWorkspaceSelect();
  if (switching) return;
  switching = true;
  $("workspaceSelect").disabled = true;
  try {
    if (!(await guardDraft())) return;
    if (body.id) body.targetBinding = store.workspaces.find((w) => w.id === body.id)?.binding;
    if (action === "select") {
      body.previousWorkspaceId = store.activeId;
      body.previousSnapshot = captureWorkspaceSnapshot();
    }
    $("editor").readOnly = true;
    const res = await fetch("/api/workspaces/" + action, { method: "POST", body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok || data.error) throw Error(data.error || "工作区请求失败");
    if (state.isDirty) {
      persistDraft();
      return;
    }
    client.navigate(data.store || data);
  } catch (e) {
    showToast("切换已停止。" + e.message, "err", 5000);
  } finally {
    switching = false;
    $("workspaceSelect").disabled = false;
    $("editor").readOnly = false;
  }
}
