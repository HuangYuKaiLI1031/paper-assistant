// Source navigation is read-only. It uses the same local sentence boundaries
// as a proposed edit, but can display individual occurrences of repeated text.
let pdfJumpRun = 0;

async function choosePdfLocation({ choices, ambiguous, confidence }, toSource) {
  if (!choices?.length) {
    showToast(
      toSource
        ? "无法匹配源稿，请选取更完整的句子或重新编译。"
        : "未找到对应 PDF 正文，请检查当前预览或重新编译。",
      "warn",
    );
    return;
  }
  if (!ambiguous && choices.length === 1 && confidence !== "low" && choices[0].confidence !== "low") {
    return choices[0];
  }
  const kindLabel = { prose: "正文", heading: "章节标题", caption: "图表题注", formula: "公式" };
  const confLabel = { high: "高置信", medium: "中置信", low: "低置信" };
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "review-dialog";
    dialog.style.maxWidth = "640px";
    const heading = document.createElement("h2");
    heading.textContent = toSource ? "选择源稿位置" : "选择 PDF 位置";
    dialog.setAttribute("aria-label", heading.textContent);
    dialog.append(heading);
    const note = document.createElement("p");
    note.textContent =
      choices.length > 1
        ? "找到多个匹配候选（歧义位置不会自动写入）。请选择要查看的位置，或扩大选区后重试。"
        : "当前定位置信度较低，请核对下方候选内容后再跳转。";
    dialog.append(note);
    let selected;
    for (const row of choices) {
      const button = document.createElement("button");
      button.style.cssText =
        "display:block;text-align:left;white-space:normal;overflow-wrap:anywhere;width:100%;margin:8px 0;padding:10px;line-height:1.5;height:auto";
      const label = document.createElement("strong");
      const metaParts = [];
      if (row.matchKind && kindLabel[row.matchKind]) metaParts.push(kindLabel[row.matchKind]);
      if (row.confidence && confLabel[row.confidence]) metaParts.push(confLabel[row.confidence]);
      if (typeof row.confidenceScore === "number") metaParts.push(row.confidenceScore + "%");
      const metaSuffix = metaParts.length ? "  [" + metaParts.join(" · ") + "]" : "";
      label.textContent =
        (toSource
          ? row.file + " · 第 " + row.line + " 行"
          : "第 " + row.page + " 页 · 第 " + row.sentence + " 句") + metaSuffix;
      const text = toSource ? row.originalLatex : row.text;
      button.append(label, document.createElement("br"), text.length > 200 ? text.slice(0, 200) + "…" : text);
      if (row.reason) {
        const sub = document.createElement("div");
        sub.style.cssText = "font-size:11.5px;color:var(--muted);margin-top:4px;";
        sub.textContent = row.reason;
        button.append(sub);
      }
      button.onclick = () => {
        selected = row;
        dialog.close();
      };
      dialog.append(button);
    }
    const footer = document.createElement("footer");
    const cancel = document.createElement("button");
    cancel.textContent = "取消";
    cancel.autofocus = true;
    cancel.onclick = () => dialog.close();
    footer.append(cancel);
    dialog.append(footer);
    dialog.onclose = () => {
      dialog.remove();
      resolve(selected);
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function requestPdfJump(toSource, pdfFile, input, valid) {
  const key = pdfLayoutMap[pdfFile]?.cacheKey;
  if (!key) throw Error("请等待 PDF 加载完成再定位。");
  const res = await fetch(toSource ? "/api/pdf/source" : "/api/pdf/locate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...input,
      pdfFile,
      cacheKey: key,
      ...(!toSource ? { columnMode: state.pdfColumnMode || "auto" } : {}),
    }),
  });
  const data = await res.json();
  if (!valid() || pdfLayoutMap[pdfFile]?.cacheKey !== key) return;
  if (!res.ok) throw Error(data.error || "定位失败");
  const target = await choosePdfLocation(data, toSource);
  if (valid() && pdfLayoutMap[pdfFile]?.cacheKey === key) return target;
}

function revealPdfSource(target) {
  const ed = $("editor");
  const value = ed.value;
  const { originalLatex: text, line } = target;
  // The in-memory editor may contain unsaved edits even if its base file
  // version matches. Only relocate a shifted target if it is still unique.
  let start = target.start;
  if (state.isDirty || state.version !== target.version || !value.startsWith(text, start)) {
    start = value.indexOf(text);
    if (start < 0 || start !== value.lastIndexOf(text)) {
      showToast("编辑中的源稿与 PDF 不一致，请核对原文或重新编译。", "warn");
      return;
    }
  }
  if (!layout.showEditor) {
    layout.showEditor = true;
    applyLayout();
  }
  selectPane("editorPane");
  ed.focus({ preventScroll: true });
  ed.setSelectionRange(start, start + text.length);
  updateLineNumbers();
  requestAnimationFrame(() => {
    if (ed.value !== value || ed.selectionStart !== start) return;
    // A whole abstract can occupy one source line. Measure the wrapped
    // offset of the selection using the editor's existing line-height mirror.
    const mirror = $("editorMirror");
    const lineStart = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
    const lineEnd = value.indexOf("\n", start);
    const marker = document.createElement("span");
    const currentLine = start === target.start ? line - 1 : value.slice(0, start).split("\n").length - 1;
    ensureLineOffsetsExactUpTo(currentLine);
    marker.textContent = value.slice(start, lineEnd < 0 ? value.length : lineEnd);
    mirror.replaceChildren(value.slice(lineStart, start), marker);
    const top = (offsets[currentLine] ?? 0) + marker.offsetTop;
    mirror.replaceChildren();
    ed.scrollTop = Math.max(0, top - ed.clientHeight * 0.35);
    paintLineNumbers();
  });
}

async function jumpPdfSelectionToSource(snap) {
  const serial = ++pdfJumpRun;
  const workspace = state.workspace?.binding;
  const active = state.activeFile;
  const file = snap.pdfFile;
  const valid = () =>
    serial === pdfJumpRun &&
    workspace === state.workspace?.binding &&
    (file === state.activePdf || file === state.cmpPdf);
  try {
    const selectedText = snap.text.trim();
    if (!selectedText || selectedText.length > 4096) throw Error("请选择较短的正文片段进行定位。");
    const target = await requestPdfJump(
      true,
      file,
      {
        selectedText,
        activeTex: state.activeScope === "paper" && /\.tex$/i.test(active) ? active : undefined,
      },
      () => valid() && active === state.activeFile,
    );
    if (!target) return;
    if (state.activeFile !== target.file || state.activeScope !== "paper") {
      if (
        state.isDirty &&
        !(await reviewDialog({
          title: "切换至源稿",
          note: "当前文件有未保存的编辑。保存后将打开 " + target.file + "。",
          accept: "保存并打开",
          cancel: "留在当前文件",
        }))
      )
        return;
      if (!valid() || state.activeFile !== active || !(await openFile(target.file, "paper"))) return;
    }
    if (valid() && state.activeFile === target.file && state.activeScope === "paper") revealPdfSource(target);
  } catch (err) {
    if (valid()) showToast(err.message, "warn");
  }
}

async function jumpEditorToPdf(originalLatex) {
  const serial = ++pdfJumpRun;
  const file = state.activePdf;
  const editor = $("editor");
  const workspace = state.workspace?.binding;
  const active = state.activeFile;
  const useSnippet = typeof originalLatex === "string";
  const value = useSnippet ? originalLatex : editor.value;
  const valid = () =>
    serial === pdfJumpRun &&
    workspace === state.workspace?.binding &&
    file === state.activePdf &&
    (useSnippet || (active === state.activeFile && value === editor.value));
  try {
    if (!useSnippet && (state.activeScope !== "paper" || !/\.tex$/i.test(active)))
      throw Error("请先打开论文的 TeX 源文件。");
    if (!file) throw Error("请先打开或编译 PDF。");
    const from = useSnippet ? 0 : editor.selectionStart,
      to = useSnippet ? value.length : editor.selectionEnd;
    if (!value.trim() || to - from > 4096) throw Error("请将光标放在正文中，或选取较短的片段。");
    const left = Math.max(0, from - 4096);
    const excerpt = value.slice(left, to + 4096);
    await renderInteractivePdfInto("pdfInteractiveView", file);
    if (!valid()) return;
    if ($("pdfInteractiveView").dataset.loadedPdf !== file) throw Error("请刷新 PDF 预览后重试。");
    const target = await requestPdfJump(false, file, { excerpt, start: from - left, end: to - left }, valid);
    if (!target) return;
    state.rawPdfMode = false;
    if (!layout.showPreview) {
      layout.showPreview = true;
      applyLayout();
    }
    setPreviewMode("pdf");
    selectPane("previewPane");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (valid() && !(await focusPdfSentence(file, target.sentence)))
      showToast("PDF 位置已变化，请刷新预览。", "warn");
  } catch (err) {
    if (valid()) showToast(err.message, "warn");
  }
}
