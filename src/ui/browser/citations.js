// Confirm imported metadata independently of the source document and the model's prose.
async function confirmCitation(id) {
  const item = cfgState.corpusItems.find((it) => it.id === id);
  if (!item || !(await guardDraft())) return;
  const popup = document.createElement("dialog");
  popup.className = "review-dialog citation-form";
  popup.setAttribute("aria-label", "核对引用信息");
  const form = document.createElement("form");
  form.innerHTML =
    '<h2>核对引用信息</h2><p></p><div class="cite-fields"></div><p role="alert"></p><footer><button type="button">取消</button><button type="submit" class="primary">确认并加入文献库</button></footer>';
  form.querySelector("p").textContent =
    (item.source === "uploaded" ? "来自本地导入，字段可能不完整。" : "来自公开检索结果，仍需核对。") +
    "按原文顺序填写作者，多人用 and 分隔。未发表文稿可以留空发表来源。";
  const fields = form.querySelector(".cite-fields");
  const inputs = {};
  for (const [name, label, required] of [
    ["title", "题名", true],
    ["authors", "全部作者", true],
    ["year", "年份", true],
    ["venue", "期刊、会议或来源"],
    ["doi", "DOI"],
    ["arxivId", "arXiv ID"],
    ["bibFile", "目标 .bib", true],
  ]) {
    const row = document.createElement("label");
    const input = document.createElement(name === "bibFile" ? "select" : "input");
    if (name === "bibFile") {
      for (const file of state.bibFiles.length ? state.bibFiles : ["references.bib"])
        input.add(new Option(file, file));
    } else {
      input.value = item[name] || "";
      if (name === "year") {
        input.type = "number";
        input.min = 1000;
        input.max = 9999;
      }
    }
    input.required = !!required;
    row.append(label, input);
    inputs[name] = input;
    fields.append(row);
  }
  const submit = form.querySelector('[type="submit"]');
  form.querySelector("button").onclick = () => popup.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    try {
      const { bibFile, ...metadata } = Object.fromEntries(
        Object.entries(inputs).map(([name, input]) => [name, input.value.trim()]),
      );
      metadata.year = Number(metadata.year);
      const result = await fetch("/api/tools/bib-add-from-corpus", {
        method: "POST",
        body: JSON.stringify({ corpusItemId: id, bibFile, confirmed: true, metadata }),
      });
      const data = await result.json();
      if (!result.ok || data.error) throw Error(data.error || "引用未写入");
      popup.close();
      let copied = false;
      try {
        await navigator.clipboard.writeText(data.citeCommand);
        copied = true;
      } catch {}
      await loadInfo();
      if (state.activeScope === "paper" && state.activeFile === bibFile && !state.isDirty)
        await openFile(bibFile);
      showToast(
        (data.alreadyExisted ? "沿用已有条目 " : "已写入 ") +
          data.bibFile +
          (copied ? "，已复制 " : "，引用命令 ") +
          data.citeCommand,
        "ok",
        4200,
      );
    } catch (err) {
      form.querySelector("[role=alert]").textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  };
  popup.onclose = () => popup.remove();
  popup.append(form);
  document.body.append(popup);
  popup.showModal();
}
