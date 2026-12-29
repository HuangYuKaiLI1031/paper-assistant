// Drafts and the workspace selection are tab-local. Never automatically rebase a draft on an external edit.
const normalizeLines = (text) => text.replace(/\r\n?/g, "\n");
function draftId(binding = state.workspace?.binding, scope = state.activeScope, path = state.activeFile) {
  return "pa.draft." + JSON.stringify([binding, scope, path]);
}
function recoverDraft(binding) {
  if (!binding) return;
  const last = readSessionJSON("pa.recover." + binding);
  if (!last?.path) return;
  const draft = readSessionJSON(draftId(binding, last.scope, last.path));
  if (typeof draft?.content === "string") return { ...last, content: draft.content };
}
let draftTimer,
  draftWarning = false;
function persistDraft() {
  clearTimeout(draftTimer);
  if (!state.activeFile || !state.workspace) return;
  const key = draftId(),
    last = "pa.recover." + state.workspace.binding;
  try {
    if (state.isDirty) {
      sessionStorage.setItem(key, JSON.stringify({ content: $("editor").value, version: state.version }));
      sessionStorage.setItem(last, JSON.stringify({ path: state.activeFile, scope: state.activeScope }));
    } else {
      sessionStorage.removeItem(key);
      const saved = readSessionJSON(last);
      if (saved?.path === state.activeFile && saved?.scope === state.activeScope)
        sessionStorage.removeItem(last);
    }
  } catch {
    if (!draftWarning) showToast("浏览器无法保存恢复副本，请及时保存或复制草稿。", "err", 6000);
    draftWarning = true;
  }
}
function queueDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(persistDraft, 350);
}
function readSessionJSON(key) {
  try {
    return JSON.parse(sessionStorage.getItem(key) || "null");
  } catch {
    return null;
  }
}
function recoveryFile() {
  return readSessionJSON("pa.recover." + state.workspace.binding);
}
window.addEventListener("pagehide", persistDraft);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) persistDraft();
});
window.addEventListener("beforeunload", (event) => {
  persistDraft();
  if (!state.isDirty) return;
  event.preventDefault();
  event.returnValue = true;
});

function reviewDialog({
  title,
  note,
  image,
  panes = [],
  accept = "确认",
  cancel = "取消",
  editable = false,
  draft,
}) {
  return new Promise((resolve) => {
    const popup = document.createElement("dialog");
    popup.className = "review-dialog";
    const heading = document.createElement("h2");
    heading.textContent = title;
    popup.setAttribute("aria-label", title);
    const explanation = document.createElement("p");
    explanation.textContent = note;
    const columns = document.createElement("div");
    columns.className = "review-columns";
    const fields = panes.map(([label, value], i) => {
      const group = document.createElement("label"),
        field = document.createElement("textarea");
      field.readOnly = !editable || i > 0;
      field.spellcheck = false;
      field.value = value ?? "";
      group.append(label, field);
      columns.append(group);
      return field;
    });
    const actions = document.createElement("footer");
    const decline = document.createElement("button"),
      proceed = document.createElement("button");
    decline.textContent = cancel;
    proceed.textContent = accept;
    proceed.className = "primary";
    decline.autofocus = true;
    decline.onclick = () => popup.close("cancel");
    proceed.onclick = () => popup.close("accept");
    if (image) {
      const img = document.createElement("img");
      img.alt = "输出图稿预览";
      img.style.cssText = "max-width:100%;max-height:53vh;object-fit:contain;background:white";
      proceed.disabled = true;
      img.onload = () => {
        proceed.disabled = false;
      };
      img.onerror = () => {
        img.alt = "预览无法加载，请取消并重试。";
      };
      img.src = assetUrl(image);
      columns.prepend(img);
    }
    if (draft) {
      const download = document.createElement("button");
      download.textContent = "下载草稿副本";
      download.onclick = () => {
        const link = document.createElement("a");
        link.download = (draft.path.split(/[\\/]/).pop() || "paper") + ".draft.txt";
        link.href = URL.createObjectURL(new Blob([draft.content], { type: "text/plain;charset=utf-8" }));
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      };
      actions.append(download);
    }
    actions.append(decline, proceed);
    popup.append(heading, explanation, columns, actions);
    const previous = document.activeElement;
    document.body.append(popup);
    popup.onclose = () => {
      popup.remove();
      if (previous?.isConnected) previous.focus();
      resolve(popup.returnValue === "accept" ? (editable ? fields[0].value : true) : false);
    };
    popup.showModal();
  });
}
async function handleSaveConflict(details) {
  const draft = $("editor").value;
  const disk = normalizeLines(details.content);
  const localLines = draft.split("\n"),
    otherLines = disk.split("\n");
  let index = 0;
  while (index < Math.min(localLines.length, otherLines.length) && localLines[index] === otherLines[index])
    index++;
  const next = await reviewDialog({
    title: "文件已被外部修改 · " + state.activeFile,
    note:
      "首处差异在第 " +
      (index + 1) +
      " 行。可在左侧合并，也可以复制右侧全文替换左侧。确认后仍需手动保存，取消会保留现有草稿。",
    panes: [
      ["本页草稿（可编辑）", draft],
      ["最新磁盘内容", disk],
    ],
    editable: true,
    accept: "采用左侧内容",
    cancel: "保留草稿",
  });
  if (next !== false && $("editor").value === draft) {
    state.version = details.version;
    state.savedContent = disk;
    $("editor").value = next;
    updateDirtyState();
    updateLineNumbers();
    persistDraft();
    setStatus(state.isDirty ? "已合并，请核对后保存" : "已采用磁盘内容");
  }
}
let saving = null;
async function saveCurrentFile(silent = false) {
  if (saving) return saving;
  if (!state.activeFile || !state.isDirty) return true;
  persistDraft();
  const key = draftId();
  const content = $("editor").value;
  const input = { path: state.activeFile, scope: state.activeScope, version: state.version, content };
  $("saveBtn").disabled = true;
  setStatus("正在保存…");
  saving = (async () => {
    try {
      const res = await client.save(input);
      const data = await res.json();
      if (key !== draftId()) return false;
      if (!res.ok || !data.ok || !data.version) {
        if (res.status === 409 && data.details?.version && typeof data.details.content === "string") {
          setStatus("磁盘版本已变更，草稿未覆盖", "err");
          await handleSaveConflict(data.details);
          return false;
        }
        throw Error(data.error || "未收到保存回执");
      }
      state.savedContent = content;
      state.version = data.version;
      updateDirtyState();
      persistDraft();
      if (input.scope === "paper" && typeof flushPendingTableBindingsOnSave === "function") {
        void flushPendingTableBindingsOnSave(input.path, content);
      }
      if (state.isDirty) {
        setStatus("保存期间有新修改，请再次保存");
        return false;
      }
      setStatus("已保存", "ok");
      if (!silent) showToast("已保存 " + input.path, "ok", 1800);
      refreshGitOverviewSilent();
      if (layout.showCompare && state.cmpMode === "md" && state.cmpMd === input.path)
        $("cmpMdPreview").innerHTML = renderMarkdown(content);
      return true;
    } catch (e) {
      setStatus("保存失败，草稿已保留", "err");
      showToast("保存失败，已停止切换或写入。" + e.message, "err", 5000);
      return false;
    } finally {
      $("saveBtn").disabled = false;
      saving = null;
    }
  })();
  return saving;
}
async function guardDraft() {
  if (saving && !(await saving)) return false;
  return !state.isDirty || ((await saveCurrentFile(true)) && !state.isDirty);
}

async function writeSuggestions(path, payload) {
  payload = { ...payload, engine: $("engineSelect").value };
  const send = async (data) => {
    const res = await fetch(path, { method: "POST", body: JSON.stringify(data) });
    return { res, body: await res.json() };
  };
  let { res, body } = await send(payload);
  if (res.status === 422 && body.details?.sensitive) {
    const reasonsByItem = body.details.reasonsByItem || {};
    const affected = (payload.items || [{ ...payload, id: "edit" }]).filter((i) =>
      body.details.sensitive.includes(i.id),
    );
    const show = (key) =>
      affected
        .map((i) => {
          const rs = reasonsByItem[i.id];
          const tag = Array.isArray(rs) && rs.length ? " 【" + rs.join("；") + "】" : "";
          return (i.targetTexFile || i.path) + tag + "\n" + i[key];
        })
        .join("\n\n");
    const allReasons = [...new Set(Object.values(reasonsByItem).flat())];
    if (
      !(await reviewDialog({
        title: "核对关键科研事实与结论变更",
        note:
          "以下 " +
          affected.length +
          " 项修改涉及关键事实变更" +
          (allReasons.length ? "（" + allReasons.join("、") + "）" : "") +
          "。请逐项对照原文与拟写入内容，确认无误后才会写入。",
        panes: [
          ["原文", show("originalLatex")],
          ["拟写入", show("replacementLatex")],
        ],
        accept: "已逐项核对并写入",
      }))
    )
      return;
    if (state.isDirty) throw Error("编辑器中有新修改，请先保存再核对");
    ({ res, body } = await send({ ...payload, confirmAnchors: true }));
  }
  if (!res.ok || !body.ok) {
    const detail = body.details?.failed?.map((f) => f.id + " " + f.error).join("\n");
    if (detail) await reviewDialog({ title: "修改未写入", note: detail, accept: "知道了" });
    throw Error(body.error || "修改未写入");
  }
  state.pipeline.save = "saved";
  state.pipeline.previewStale = true;
  state.pipeline.staleReason = "已写入最新修改，等待重编更新 PDF";
  state.pipeline.lastBatchBackupId = body.backupId || "";
  state.pipeline.lastBatchFiles = body.touchedFiles || [];
  state.pipeline.git = body.gitStatus || (body.gitCommittedHash ? "committed" : "skipped");
  state.pipeline.gitNote =
    body.gitStatus === "failed"
      ? body.gitError || body.warning || "Git 提交未完成"
      : body.gitCommittedHash
        ? body.gitCommittedHash.slice(0, 7)
        : "";
  if (typeof syncStalePdfBanner === "function") syncStalePdfBanner();
  if (body.gitStatus === "failed") {
    showToast("Git 版本未记录：" + (body.gitError || "提交失败"), "warn", 5500);
  } else if (body.warning && !body.gitError) {
    showToast(body.warning, "warn", 5500);
  }
  return body;
}
