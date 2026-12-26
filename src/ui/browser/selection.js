// --- Shared selection actions for PDF and Markdown ---
let currentSelectionCtx = { text: "", context: "", pdfFile: "", page: 0, anchorX: 200, anchorY: 150 };
let selCardPinned = false;
// A later selection, translation or dismissal owns the card. Ignore late model results.
let selectionRun = 0;

function hideSelectionPopovers() {
  dismissPdfMenu();
  $("selActionMenu").style.display = "none";
}
function closeDetailCard() {
  selectionRun++;
  $("selDetailCard").style.display = "none";
}

function extractContextAround(fullText, snippet) {
  if (!fullText) return snippet;
  const cleanFull = fullText.replace(/\s+/g, " ");
  const cleanSnip = snippet.replace(/\s+/g, " ");
  const idx = cleanFull.toLowerCase().indexOf(cleanSnip.toLowerCase().slice(0, 48));
  if (idx < 0) return cleanFull.slice(0, 500);
  const start = Math.max(0, idx - 240);
  const end = Math.min(cleanFull.length, idx + cleanSnip.length + 240);
  return (start > 0 ? "..." : "") + cleanFull.slice(start, end) + (end < cleanFull.length ? "..." : "");
}

function handlePreviewTextSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const rawText = sel.toString().replace(/\s+/g, " ").trim();
  if (!rawText) return;

  const range = sel.getRangeAt(0);
  const node =
    range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (!node || !node.closest) return;
  if (node.closest("#selDetailCard") || node.closest("#selActionMenu")) return;

  const textLayer = node.closest(".pdf-text-layer");
  const mdContainer = node.closest(".md-view");
  if (!textLayer && !mdContainer) return;

  let pdfFile = "",
    page = 0,
    surrounding = rawText,
    hlRects = [];
  if (textLayer) {
    pdfFile = textLayer.dataset.pdf || state.activePdf || "";
    page = Number(textLayer.dataset.page) || 1;
    const doc = pdfLayoutMap[pdfFile];
    const pageObj = doc && doc.pages ? doc.pages.find((x) => x.page === page) : null;
    surrounding = extractContextAround(pageObj ? pageObj.fullText : "", rawText);
    hlRects = captureSelectedWordRectsInTextLayer(textLayer, range);
  } else if (mdContainer) {
    pdfFile = state.activeFile || "Markdown";
    surrounding = extractContextAround(mdContainer.innerText || "", rawText);
  }

  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;

  const menu = $("selActionMenu");
  menu.classList.remove("pdf-range-active");
  $("selSourceBtn").hidden = !textLayer;
  $("selStashBtn").hidden = !textLayer;
  menu.style.display = "flex";
  const menuW = menu.offsetWidth || 210;
  const menuH = menu.offsetHeight || 40;

  let left = Math.round(rect.left + rect.width / 2 - menuW / 2);
  left = Math.max(12, Math.min(window.innerWidth - menuW - 12, left));
  let top = Math.round(rect.top - menuH - 10);
  if (top < 54) top = Math.round(rect.bottom + 10);

  menu.style.left = left + "px";
  menu.style.top = top + "px";

  currentSelectionCtx = {
    text: rawText,
    context: surrounding,
    pdfFile,
    page,
    rects: hlRects,
    anchorX: left,
    anchorY: Math.min(window.innerHeight - 380, Math.max(64, Math.round(rect.bottom + 12))),
  };
}

["pdfInteractiveView", "cmpPdfInteractiveView", "mdPreview", "cmpMdPreview"].forEach((id) => {
  $(id).addEventListener("mouseup", () => {
    if (!isPointerPdfSelection($(id))) setTimeout(handlePreviewTextSelection, 20);
  });
});

document.addEventListener("mousedown", (e) => {
  if (!e.target.closest("#selDetailCard, #selActionMenu, .interactive-pdf-viewer, #pdfZoomGroup"))
    resetPdfSelection();
  if (!e.target.closest("#selActionMenu, #pdfZoomGroup")) hideSelectionPopovers();
  if (!selCardPinned && !e.target.closest("#selDetailCard") && !e.target.closest("#selActionMenu")) {
    if ($("selDetailCard").style.display === "flex") closeDetailCard();
  }
});

(() => {
  const card = $("selDetailCard");
  const hdr = card.querySelector(".sel-card-header");
  let dragging = false,
    startX = 0,
    startY = 0,
    origL = 0,
    origT = 0;
  hdr.addEventListener("mousedown", (e) => {
    if (e.target.closest("button")) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    const r = card.getBoundingClientRect();
    origL = r.left;
    origT = r.top;
    e.preventDefault();
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    card.style.left = Math.max(8, Math.min(window.innerWidth - 120, origL + (e.clientX - startX))) + "px";
    card.style.top = Math.max(8, Math.min(window.innerHeight - 80, origT + (e.clientY - startY))) + "px";
  });
  window.addEventListener("mouseup", () => {
    dragging = false;
  });
})();

document.addEventListener("keydown", (e) => {
  // Native dialogs and modal backdrops each handle their own Escape key.
  if (e.key === "Escape" && !document.querySelector("dialog[open]")) {
    resetPdfSelection();
    hideSelectionPopovers();
    closeDetailCard();
  }
});

$("selCardCloseBtn").onclick = () => {
  selCardPinned = false;
  closeDetailCard();
};

function openPositionedDetailCard(titleText, badgeText, pinned = false, snap = currentSelectionCtx) {
  selectionRun++;
  hideSelectionPopovers();
  selCardPinned = pinned;
  const card = $("selDetailCard");
  $("selCardTitle").textContent = titleText;
  $("selCardBadge").textContent = badgeText || "";
  $("selCardQuote").textContent = (snap.page ? "[P" + snap.page + "] " : "") + snap.text;
  $("selCardBody").scrollTop = 0;
  card.style.display = "flex";
  card.style.left = Math.max(8, Math.min(window.innerWidth - card.offsetWidth - 12, snap.anchorX)) + "px";
  card.style.top = Math.max(8, Math.min(window.innerHeight * 0.17 - 12, snap.anchorY)) + "px";
  return selectionRun;
}

function renderSkeletonBlock(caption) {
  return (
    '<div style="padding:6px 2px;">' +
    '<div style="font-size:calc(var(--ui-font) - 1px);color:var(--muted);margin-bottom:10px;">' +
    escapeHtml(caption) +
    "</div>" +
    '<div class="skeleton-bar" style="width:92%;"></div>' +
    '<div class="skeleton-bar" style="width:76%;"></div>' +
    '<div class="skeleton-bar" style="width:84%;"></div>' +
    "</div>"
  );
}

// Action 1: Fast Cheapest-Model Translation
$("selTranslateBtn").onclick = async (e) => {
  e.stopPropagation();
  const snap = { ...currentSelectionCtx };
  const run = openPositionedDetailCard("极速学术翻译", "轻量模型", false);
  renderInlineRoleBar("inlineRoleSelection", "translate", "翻译模型");
  $("selCardBody").innerHTML = renderSkeletonBlock("正在按配置的翻译模型与思考档位极速翻译...");
  $("selCardFooter").innerHTML = "";

  try {
    const res = await fetch("/api/ai/translate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: snap.text,
        version: state.version,
        context: snap.context,
        modelSpec: getEffectiveRoleSpec("translate"),
      }),
    });
    const data = await res.json();
    if (selectionRun !== run) return;
    if (!res.ok || data.error) throw new Error(data.error || "翻译失败");
    refreshSchedulerOverview(false);

    $("selCardBadge").textContent = data.modelLabel || data.agent || "Translator";
    $("selCardBody").innerHTML = renderMarkdown(data.translation || "");
    $("selCardFooter").innerHTML =
      '<button type="button" id="copyTransBtn" class="ghost">复制译文</button>' +
      '<button type="button" id="openTransSessBtn" class="primary">在 AI 窗口查看会话</button>';

    $("copyTransBtn").onclick = async () => {
      try {
        await navigator.clipboard.writeText(data.translation || "");
        showToast("译文已复制到剪贴板", "ok", 1800);
      } catch {}
    };
    $("openTransSessBtn").onclick = async () => {
      closeDetailCard();
      if (!layout.showAi) toggleAiPane(true);
      switchAiSubTab("chat");
      if (data.sessionId) {
        aiState.selectedAgent = "all";
        aiState.activeSessionId = data.sessionId;
        await loadAgentsAndSessions();
      }
    };
  } catch (err) {
    if (selectionRun !== run) return;
    $("selCardBadge").textContent = "失败";
    $("selCardBody").innerHTML =
      '<div style="color:var(--err);">翻译失败：' + escapeHtml(err.message || String(err)) + "</div>";
  }
};

function suggestionUsage(data) {
  if (data.cached || data.sessionUsage === "cached")
    return '<div id="sugCost">命中缓存，本次未调用模型</div>';
  const session = { new: "新会话", reuse: "复用会话", manual: "指定会话" }[data.sessionUsage];
  const hasEstimate = Number.isFinite(data.promptTokens) && Number.isFinite(data.completionTokens);
  if (!hasEstimate) return session ? '<div id="sugCost">' + escapeHtml(session) + "</div>" : "";
  return (
    '<details id="sugCost"><summary>' +
    (session ? session + " · " : "") +
    "本轮约 " +
    formatTok(data.promptTokens + data.completionTokens) +
    " Token</summary>" +
    "估算输入 " +
    data.promptTokens +
    (Number.isFinite(data.guideTokens) && data.guideTokens > 0
      ? "（含写作参考约 " + data.guideTokens + "）"
      : "") +
    "，输出 " +
    data.completionTokens +
    "。仅统计本轮提示与回复，不含会话历史，实际计费用量以服务商为准。</details>"
  );
}

function showSuggestionIssue(message, flow, details) {
  const choices = Array.isArray(details?.choices) ? details.choices : [];
  const canChoose = choices.length > 0;
  const fallback =
    flow.sourceChoice?.file ||
    (state.activeScope === "paper" && /\.tex$/i.test(state.activeFile)
      ? state.activeFile
      : pickDefaultEntryTex());
  const usage =
    details?.modelCalled === false ? "尚未调用模型。" : details?.modelCalled ? "本次已调用模型。" : "";
  const note = usage + (canChoose ? "点「按此句生成」将请求模型，确认后才写入。" : "");
  $("selCardBadge").textContent = canChoose ? "核对原句" : "未生成";
  $("selCardBody").innerHTML =
    '<div role="status" class="sug-issue">' +
    escapeHtml(String(message).replace(/^Error:\s*/i, "")) +
    "</div>" +
    (note ? '<div class="sug-request">' + note + "</div>" : "") +
    (flow.userInstruction
      ? '<div class="sug-request">修改要求 · ' + escapeHtml(flow.userInstruction) + "</div>"
      : "") +
    (canChoose
      ? '<fieldset id="sugSourceChoices"><legend>候选原句</legend>' +
        choices
          .map(
            (choice, i) =>
              '<label><input type="radio" name="sugSource" value="' +
              i +
              '"/><span><strong>' +
              escapeHtml(choice.file) +
              (choice.line ? " · 第 " + Number(choice.line) + " 行" : "") +
              "</strong><code>" +
              escapeHtml(choice.originalLatex) +
              "</code></span></label>",
          )
          .join("") +
        "</fieldset>"
      : "");
  $("selCardFooter").innerHTML =
    '<button type="button" id="sugErrCloseBtn" class="ghost">关闭</button>' +
    (canChoose || fallback ? '<button type="button" id="sugOpenSourceBtn">查看源稿</button>' : "") +
    (canChoose ? '<button type="button" class="primary" id="sugRetryBtn" disabled>按此句生成</button>' : "");
  $("sugErrCloseBtn").onclick = closeDetailCard;
  let selected;
  const open = $("sugOpenSourceBtn");
  if (open) {
    open.disabled = canChoose;
    open.onclick = async () => {
      open.disabled = true;
      try {
        // The exact candidate can span lines. A line number would override the exact offset.
        await jumpToTexSnippet(selected?.file || fallback, selected?.originalLatex || flow.snap.text);
        if (open.isConnected)
          $("selDetailCard").style.left =
            Math.max(8, window.innerWidth - $("selDetailCard").offsetWidth - 12) + "px";
      } catch (err) {
        showToast(err.message || "打开源稿失败", "err");
      } finally {
        open.disabled = false;
      }
    };
  }
  if (!canChoose) return;
  const retry = $("sugRetryBtn");
  $("sugSourceChoices").onchange = (event) => {
    selected = choices[Number(event.target.value)];
    retry.disabled = open.disabled = !selected;
  };
  retry.onclick = () => {
    if (!selected || retry.disabled || !retry.isConnected) return;
    retry.disabled = true;
    const { file, version, originalLatex } = selected;
    runStructuredSuggestionFlow({ ...flow, sourceChoice: { file, version, originalLatex } });
  };
}

// Multi-Option Suggestion & Iterative Decision Flow with Inline Word Diff
async function runStructuredSuggestionFlow(flowParams) {
  const {
    snap,
    userInstruction,
    previousOptions,
    sourceChoice,
    round = 1,
    heading = "上下文优化建议",
  } = flowParams;
  const run = openPositionedDetailCard(
    heading,
    (snap.page ? "P" + snap.page + " · " : "") + "第 " + round + " 轮",
    true,
    snap,
  );
  renderInlineRoleBar("inlineRoleSelection", "suggest", "改写模型");
  $("selCardBody").innerHTML = renderSkeletonBlock(
    userInstruction ? "正在根据您的补充意见迭代生成新方案..." : "正在结合写作设置和源稿生成改写建议…",
  );
  $("selCardFooter").innerHTML = '<button type="button" id="sugAbortBtn" class="ghost">暂不修改</button>';
  $("sugAbortBtn").onclick = () => {
    selCardPinned = false;
    closeDetailCard();
  };

  try {
    const activeTex =
      sourceChoice?.file ||
      (state.activeScope === "paper" && state.activeFile.endsWith(".tex") ? state.activeFile : "");
    const saved = await guardDraft();
    if (selectionRun !== run) return;
    if (!saved) return showSuggestionIssue("请先保存源稿后再生成建议。", flowParams);
    const res = await fetch("/api/ai/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selectedText: snap.text,
        pdfFile: snap.pdfFile,
        activeTex,
        userInstruction,
        previousOptions,
        sourceChoice,
        modelSpec: getEffectiveRoleSpec("suggest"),
        sessionId: "auto",
      }),
    });
    const data = await res.json();
    if (selectionRun !== run) return;
    if (!res.ok || data.error) {
      return showSuggestionIssue(
        data.error || "未能生成建议",
        flowParams,
        res.status === 422 ? data.details : null,
      );
    }
    refreshSchedulerOverview(false);

    const options = Array.isArray(data.options) && data.options.length ? data.options : [];
    let selectedIdx = 0;
    const origBase = data.originalLatex;
    if (!origBase || !data.targetTexFile || !data.version || !options.length)
      return showSuggestionIssue("未取得可验证的改写方案，请核对源稿。", flowParams);

    const cardsHtml = options
      .map(
        (opt, idx) =>
          '<div class="opt-card' +
          (idx === 0 ? " selected" : "") +
          '" data-idx="' +
          idx +
          '">' +
          '<div class="opt-head">' +
          '<input type="radio" name="sugOptRadio" value="' +
          idx +
          '"' +
          (idx === 0 ? " checked" : "") +
          ' style="margin:0;accent-color:var(--accent);" />' +
          "<span>" +
          escapeHtml(opt.title || "方案 " + (idx + 1)) +
          "</span>" +
          '<div class="spacer"></div>' +
          '<button type="button" class="mini-btn ghost opt-edit-toggle" data-toggle-idx="' +
          idx +
          '">微调源码</button>' +
          "</div>" +
          (opt.rationale ? '<div class="opt-rationale">' + escapeHtml(opt.rationale) + "</div>" : "") +
          '<div class="inline-diff-box" data-diff-idx="' +
          idx +
          '">' +
          renderWordDiffHtml(origBase, opt.replacementLatex || "") +
          "</div>" +
          '<textarea class="opt-latex" data-latex-idx="' +
          idx +
          '" style="display:none;" spellcheck="false">' +
          escapeHtml(opt.replacementLatex || "") +
          "</textarea>" +
          "</div>",
      )
      .join("");

    const tierLabel = data.modelLabel || data.agent || "";
    $("selCardBadge").textContent = (tierLabel ? tierLabel + " · " : "") + "第 " + round + " 轮";
    $("selCardBody").innerHTML =
      suggestionUsage(data) +
      (data.guideCount > 0
        ? '<div class="guide-source">' +
          escapeHtml(data.guideJournal) +
          " · 已参考写作风格（" +
          Number(data.guideCount) +
          " 篇样本）</div>"
        : "") +
      '<div style="font-size:calc(var(--ui-font) - 0.5px);color:var(--text-2);margin-bottom:11px;">' +
      escapeHtml(data.diagnosis || "请选择最贴合您意图的一项（红字为删改，绿字为新增）：") +
      "</div>" +
      '<details class="sug-range"><summary id="sugRange">源稿原句 · ' +
      escapeHtml(data.targetTexFile) +
      '</summary><textarea id="sugOrigLatexInput" class="opt-latex" readonly spellcheck="false">' +
      escapeHtml(origBase) +
      "</textarea></details>" +
      '<div id="sugCardsBox">' +
      cardsHtml +
      "</div>" +
      '<div id="otherIterBox" class="other-iter-box">' +
      '<div style="font-size:calc(var(--ui-font) - 1px);color:var(--text-2);margin-bottom:6px;">默认仅附上当前选中的方案（含微调）</div>' +
      '<textarea id="iterFeedbackInput" placeholder="例如，将 A 和 B 结合，语气更克制。按 Ctrl+Enter 发送。"></textarea>' +
      '<div class="sug-iter-footer">' +
      (options.length > 1 ? '<label><input id="sugSendAll" type="checkbox">附上全部方案</label>' : "") +
      '<button type="button" id="iterRunBtn" class="primary">发送并重新生成 ↻</button>' +
      "</div>" +
      "</div>";

    const defaultMarkHl = Boolean(
      cfgState.paperConfig &&
      cfgState.paperConfig.revisionHighlight &&
      cfgState.paperConfig.revisionHighlight.markNewEdits,
    );
    $("selCardFooter").innerHTML =
      '<label style="font-size:12px;color:var(--text-2);display:inline-flex;align-items:center;gap:5px;cursor:pointer;margin-right:auto;" title="勾选后在编译出的 PDF 中用颜色高亮标出本次修改，方便随时回溯">' +
      '<input type="checkbox" id="sugHighlightCheck"' +
      (defaultMarkHl ? " checked" : "") +
      ' style="margin:0;accent-color:var(--accent);" />' +
      "<span>颜色高亮标注修改处</span>" +
      "</label>" +
      '<button type="button" id="sugCancelNoChangeBtn" class="ghost">暂不修改</button>' +
      '<button type="button" id="sugOtherToggleBtn" aria-expanded="false" aria-controls="otherIterBox">继续修改</button>' +
      '<button type="button" id="sugAcceptWriteBtn" class="primary">同意修改并写入</button>';

    const cardEls = $("sugCardsBox").querySelectorAll(".opt-card");
    const selectOption = (idx) => {
      selectedIdx = idx;
      cardEls.forEach((c, i) => {
        c.classList.toggle("selected", i === idx);
        const radio = c.querySelector('input[type="radio"]');
        if (radio) radio.checked = i === idx;
      });
    };
    cardEls.forEach((c) => {
      c.addEventListener("click", (ev) => {
        if (ev.target.closest(".opt-edit-toggle")) return;
        selectOption(Number(c.dataset.idx));
      });
    });

    $("sugCardsBox")
      .querySelectorAll(".opt-edit-toggle")
      .forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const idx = Number(btn.dataset.toggleIdx);
          selectOption(idx);
          const ta = $("sugCardsBox").querySelector('[data-latex-idx="' + idx + '"]');
          const isHidden = ta.style.display === "none";
          ta.style.display = isHidden ? "block" : "none";
          btn.textContent = isHidden ? "收起源码" : "微调源码";
          if (isHidden) ta.focus();
        };
      });

    $("sugCardsBox")
      .querySelectorAll(".opt-latex")
      .forEach((ta) => {
        ta.addEventListener("input", () => {
          const idx = Number(ta.dataset.latexIdx);
          const diffEl = $("sugCardsBox").querySelector('[data-diff-idx="' + idx + '"]');
          if (diffEl) diffEl.innerHTML = renderWordDiffHtml(origBase, ta.value);
        });
      });

    const write = $("sugAcceptWriteBtn");
    write.onclick = async () => {
      const targetTex = data.targetTexFile;
      const chosenTextarea = $("sugCardsBox").querySelector('[data-latex-idx="' + selectedIdx + '"]');
      const replLatex = chosenTextarea ? chosenTextarea.value : options[selectedIdx]?.replacementLatex || "";
      if (selectionRun !== run || write.disabled || !targetTex || !replLatex.trim()) return;

      write.disabled = true;
      write.textContent = "正在写入并重编 PDF...";
      let committed = false;
      try {
        if (!(await guardDraft()) || selectionRun !== run) return;
        const written = await writeSuggestions("/api/file/replace", {
          path: targetTex,
          version: data.version,
          originalLatex: origBase,
          replacementLatex: replLatex,
          highlightChange: Boolean($("sugHighlightCheck")?.checked),
          autoGitCommit: gitState.autoCommitAi,
        });
        if (!written) return;
        committed = true;
        write.textContent = "已写入";
        await loadInfo(false);
        await openFile(targetTex, "paper");

        const compileTarget = pickDefaultEntryTex();
        const cRes = await fetch("/api/compile", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ texFile: compileTarget, engine: $("engineSelect").value }),
        });
        const cData = await cRes.json();
        await loadInfo(false);
        if (cData.success) {
          const outPdf = compileTarget.replace(/\.tex$/i, ".pdf");
          if (state.pdfFiles.includes(outPdf)) openPdf(outPdf, true);
          showToast("已写入 " + targetTex + " 并自动更新 PDF", "ok");
        } else {
          showToast("已写入 " + targetTex + "，但编译有报错", "warn");
        }
        if (selectionRun === run) closeDetailCard();
      } catch (err) {
        showToast((committed ? "已写入，请检查编译结果。" : "") + (err.message || String(err)), "err", 4500);
      } finally {
        if (!committed) {
          write.disabled = false;
          write.textContent = "同意修改并写入";
        }
      }
    };

    $("sugCancelNoChangeBtn").onclick = () => {
      selCardPinned = false;
      closeDetailCard();
    };

    const sendAll = $("sugSendAll");
    if (sendAll) {
      // An explicit author choice wins over our suggestion, including while typing.
      let manual = false;
      sendAll.onchange = () => {
        manual = true;
      };
      $("iterFeedbackInput").oninput = (event) => {
        if (manual) return;
        const feedback = event.target.value;
        const named = feedback.match(/\b[ABC]\b|第[一二三123]|方案\s*[一二三123]/gi);
        sendAll.checked =
          (named?.length || 0) >= 2 ||
          /(?:组合|结合|综合|合并|融合|整合|对比|比较)\s*(?:一下)?(?:这|上面|以上|之前的)?(?:方案|版本)|(?:各|几|全部|所有|多个|[两三23]个?)\s*(?:方案|版本)|\b(?:merge|combine|mix|blend|compare|both|all) (?:the )?(?:options|versions|alternatives)\b/i.test(
            feedback,
          );
      };
    }
    const triggerNextIteration = () => {
      if (selectionRun !== run || write.disabled) return;
      const fb = $("iterFeedbackInput").value.trim();
      if (!fb) {
        $("iterFeedbackInput").focus();
        return;
      }
      const currentOpts = options.flatMap((o, i) => {
        if (!sendAll?.checked && i !== selectedIdx) return [];
        const ta = $("sugCardsBox").querySelector('[data-latex-idx="' + i + '"]');
        return [{ id: o.id, replacementLatex: ta ? ta.value : o.replacementLatex }];
      });
      runStructuredSuggestionFlow({
        snap,
        sourceChoice: { file: data.targetTexFile, version: data.version, originalLatex: origBase },
        userInstruction: fb,
        previousOptions: currentOpts,
        round: round + 1,
        heading,
      });
    };

    const toggle = $("sugOtherToggleBtn");
    toggle.onclick = () => {
      const box = $("otherIterBox");
      const open = box.classList.toggle("open");
      toggle.classList.toggle("toggle-on", open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.textContent = open ? "收起要求" : "继续修改";
      if (open) $("iterFeedbackInput").focus();
    };

    $("iterRunBtn").onclick = triggerNextIteration;
    $("iterFeedbackInput").addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
        ev.preventDefault();
        triggerNextIteration();
      }
    });
  } catch (err) {
    if (selectionRun === run) showSuggestionIssue(err.message || "未能生成建议，请稍后重试。", flowParams);
  }
}

$("selReviseBtn").onclick = (e) => {
  e.stopPropagation();
  const snap = { ...currentSelectionCtx };
  let revMode = localStorage.getItem("pa_revise_mode") === "batch" ? "batch" : "instant";

  openPositionedDetailCard("针对性修改", snap.page ? "PDF P" + snap.page : "选区", true);
  renderInlineRoleBar("inlineRoleSelection", revMode === "batch" ? "batch_annotate" : "suggest", "修改模型");

  const quickTags = [
    "表达偏口语化，改得更学术地道",
    "句子冗长，精简字数",
    "增强前后逻辑衔接",
    "突出核心方法贡献",
    "理顺公式与符号解释",
  ];
  const tagsHtml = quickTags
    .map(
      (t) =>
        '<button type="button" class="chip-btn rev-tag" data-tag="' +
        escapeHtml(t) +
        '">' +
        escapeHtml(t) +
        "</button>",
    )
    .join(" ");

  $("selCardBody").innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:9px;">' +
    '<div class="seg-group" id="revModeSeg">' +
    '<button type="button" data-rm="instant" class="' +
    (revMode === "instant" ? "active" : "") +
    '">即时修改</button>' +
    '<button type="button" data-rm="batch" class="' +
    (revMode === "batch" ? "active" : "") +
    '">批量批注 (' +
    stagedAnnotations.length +
    ")</button>" +
    "</div>" +
    '<span id="revModeHint" style="font-size:11.5px;color:var(--muted);"></span>' +
    "</div>" +
    '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;">' +
    tagsHtml +
    "</div>" +
    '<textarea id="revCritiqueInput" placeholder="输入您对这部分不满意的地方或修改要求..."></textarea>';

  const inputEl = $("revCritiqueInput");

  const submitInstantRevision = () => {
    const critique = inputEl.value.trim() || "请针对学术表达、清晰度与严谨性优化这段内容";
    runStructuredSuggestionFlow({ snap, userInstruction: critique, round: 1, heading: "候选修改方案" });
  };

  const existing = findStashedSelection(snap);
  if (existing?.authorNote && existing.authorNote !== defaultPdfAnnotationNote) {
    inputEl.value = existing.authorNote;
  }
  const stashCurrentAnnotation = (andGenerateNow = false) => {
    const saved = stashPdfSelection(snap, inputEl.value);
    if (!saved && !findStashedSelection(snap)) return;
    selCardPinned = false;
    closeDetailCard();
    if (andGenerateNow) triggerBatchAnnotationGenerate();
  };

  const renderRevModeControls = () => {
    document.querySelectorAll("#revModeSeg button").forEach((b) => {
      b.classList.toggle("active", b.dataset.rm === revMode);
    });
    if (revMode === "instant") {
      $("revModeHint").textContent = "输入后立即生成候选方案";
      inputEl.placeholder = "输入您对这部分不满意的地方（Ctrl+Enter 立即生成修改建议）...";
      $("selCardFooter").innerHTML =
        '<button type="button" id="revCancelBtn" class="ghost">暂不修改</button>' +
        '<button type="button" id="revStashSwitchBtn" class="ghost" title="先存进批注篮，继续阅读其他段落">先存为批注 (' +
        stagedAnnotations.length +
        ")</button>" +
        '<button type="button" id="revSubmitBtn" class="primary">立即生成修改建议 →</button>';
      $("revCancelBtn").onclick = () => {
        selCardPinned = false;
        closeDetailCard();
      };
      $("revStashSwitchBtn").onclick = () => stashCurrentAnnotation(false);
      $("revSubmitBtn").onclick = submitInstantRevision;
    } else {
      $("revModeHint").textContent = "先暂存批注不打断阅读，攒齐后统一生成与审批";
      inputEl.placeholder = "写下您对此处的批注或修改想法（Ctrl+Enter 暂存并继续阅读）...";
      $("selCardFooter").innerHTML =
        '<button type="button" id="revCancelBtn" class="ghost">取消</button>' +
        '<button type="button" id="revStashAndRunBtn" title="暂存本条并立刻把所有批注统一发给 AI 生成建议">暂存并统一生成 (' +
        (stagedAnnotations.length + (findStashedSelection(snap) ? 0 : 1)) +
        ")</button>" +
        '<button type="button" id="revStashOnlyBtn" class="primary">+ 暂存批注（继续阅读）</button>';
      $("revCancelBtn").onclick = () => {
        selCardPinned = false;
        closeDetailCard();
      };
      $("revStashAndRunBtn").onclick = () => stashCurrentAnnotation(true);
      $("revStashOnlyBtn").onclick = () => stashCurrentAnnotation(false);
    }
  };

  document.querySelectorAll("#revModeSeg button").forEach((b) => {
    b.onclick = () => {
      revMode = b.dataset.rm === "batch" ? "batch" : "instant";
      try {
        localStorage.setItem("pa_revise_mode", revMode);
      } catch {}
      renderRevModeControls();
      inputEl.focus();
    };
  });

  renderRevModeControls();
  inputEl.focus();

  $("selCardBody")
    .querySelectorAll(".rev-tag")
    .forEach((btn) => {
      btn.onclick = () => {
        const cur = inputEl.value.trim();
        inputEl.value = cur ? cur + "；" + btn.dataset.tag : btn.dataset.tag;
        inputEl.focus();
      };
    });

  inputEl.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      if (revMode === "batch") stashCurrentAnnotation(false);
      else submitInstantRevision();
    }
  });
};

$("selSuggestBtn").onclick = async (e) => {
  e.stopPropagation();
  await runStructuredSuggestionFlow({
    snap: { ...currentSelectionCtx },
    round: 1,
    heading: "上下文优化建议",
  });
};

// --- Agent Selectors & Events ---
$("aiAgentSelect").onchange = async (e) => {
  aiState.selectedAgent = e.target.value;
  renderAiSelectors();
  if (aiState.activeSessionId) {
    await readActiveAiSession(true, false);
  } else renderAiFeed(false);
};
$("aiSessionSelect").onchange = async (e) => {
  const sid = e.target.value;
  const session = aiState.sessions.find((s) => s.orcaSessionId === sid);
  if (
    session?.group === "external" &&
    !confirm("这是其他会话。继续后可读取其历史并向它发送当前论文内容。确认选择？")
  ) {
    renderAiSelectors();
    return;
  }
  aiState.activeSessionId = sid;
  aiState.entries = [];
  renderAiFeed(false);
  updateBindSessionBtnState();
  scheduleSnapshotSave();
  scheduleAiPoll(false);
  await readActiveAiSession(true, false);
};
$("refreshAgentsBtn").onclick = () => {
  loadAgentsAndSessions(true);
  refreshSchedulerOverview(false);
  showToast("已刷新 Agent 与会话列表", "ok", 1600);
};

$("bindSessionBtn").onclick = async () => {
  if (!aiState.activeSessionId || !state.workspace) return;
  const currentlyBound = (aiState.boundSessionIds || []).includes(aiState.activeSessionId);
  const nextBind = !currentlyBound;
  const res = await fetch("/api/sessions/bind", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      workspaceId: state.workspace.id,
      sessionId: aiState.activeSessionId,
      bind: nextBind,
    }),
  });
  if (res.ok) {
    await loadAgentsAndSessions(false);
    scheduleSnapshotSave();
    showToast(
      nextBind ? "已将该对话绑定至当前论文，切换回来时将优先恢复" : "已解除会话与当前论文的绑定",
      "ok",
      2200,
    );
  }
};

$("compactSessionBtn").onclick = async () => {
  if (!aiState.activeSessionId) {
    showToast("请先选择一个要压缩交接的会话", "warn");
    return;
  }
  const btn = $("compactSessionBtn");
  btn.disabled = true;
  btn.textContent = "正在提炼…";
  setAiStateBadge("working");
  try {
    const targetAgent = aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined;
    const res = await fetch("/api/sessions/compact-handoff", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: aiState.activeSessionId, targetAgent }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "会话压缩交接失败");

    aiState.activeSessionId = data.newSessionId;
    await loadAgentsAndSessions(true);
    scheduleSnapshotSave();
    refreshSchedulerOverview(false);
    showToast(
      "已交接至新省流会话（单轮预计减少 ~" + formatTok(data.savedTokensEstimate) + " 历史 Token）",
      "ok",
      3800,
    );
  } catch (err) {
    showToast("压缩交接失败：" + String(err), "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "交接摘要";
    setAiStateBadge("done");
  }
};

$("aiNewSessionBtn").onclick = async () => {
  const chatSpec = getEffectiveRoleSpec("chat");
  const chosenAgent =
    chatSpec.agent && chatSpec.agent !== "auto"
      ? chatSpec.agent
      : aiState.selectedAgent !== "all"
        ? aiState.selectedAgent
        : (aiState.installed.find((a) => a.default) || aiState.installed[0] || { id: "codex" }).id;
  const initialPrompt = $("aiInput").value.trim()
    ? buildContextualPrompt($("aiInput").value.trim())
    : undefined;
  $("aiNewSessionBtn").disabled = true;
  try {
    const res = await fetch("/api/agents/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: chosenAgent,
        model: chatSpec.model !== "auto" ? chatSpec.model : undefined,
        effort: chatSpec.effort !== "auto" ? chatSpec.effort : undefined,
        prompt: initialPrompt,
      }),
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || "启动失败");
    if (initialPrompt) $("aiInput").value = "";
    if (data.sessionId) {
      aiState.activeSessionId = data.sessionId;
    }
    await loadAgentsAndSessions();
    if (initialPrompt) scheduleAiPoll(true);
    showToast("已启动新的 " + chosenAgent + " 会话", "ok");
  } catch (err) {
    showToast("启动失败：" + String(err), "err");
  } finally {
    $("aiNewSessionBtn").disabled = false;
  }
};

$("aiSendBtn").onclick = sendAiPrompt;
$("aiInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendAiPrompt();
  }
});
document.querySelectorAll(".ai-chat-chip").forEach((btn) => {
  btn.onclick = () => {
    $("aiInput").value = btn.dataset.prompt || "";
    $("aiInput").focus();
  };
});
