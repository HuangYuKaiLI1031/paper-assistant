// --- Markdown & Draft AI Writing Assistant (Morphing Popup <-> Docked Sidebar: 1.Assist Write 2.Chinese Polish 3.Translate Academic English) ---
const MD_AI_PREF_KEY = "pa_md_ai_studio_pref_v1";

function loadMdAiPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(MD_AI_PREF_KEY) || "null");
    if (raw && typeof raw === "object") return raw;
  } catch {}
  return {};
}

const savedMdAiPrefs = loadMdAiPrefs();
let zhDraftBridgeState = {
  activeSnap: null,
  lastTexCursor: { file: "", offset: 0 },
  lastTargets: null,
  lastUndoBackupId: "",
  studioOpen: false,
  docked: Boolean(savedMdAiPrefs.docked),
  dockWidth: Math.max(340, Math.min(720, Number(savedMdAiPrefs.dockWidth) || 430)),
  floatX: Number.isFinite(savedMdAiPrefs.floatX) ? savedMdAiPrefs.floatX : null,
  floatY: Number.isFinite(savedMdAiPrefs.floatY) ? savedMdAiPrefs.floatY : null,
  floatW: Math.max(400, Math.min(960, Number(savedMdAiPrefs.floatW) || 560)),
  floatH: Number.isFinite(savedMdAiPrefs.floatH) ? savedMdAiPrefs.floatH : null,
  activeMode:
    savedMdAiPrefs.activeMode === "polish_zh" || savedMdAiPrefs.activeMode === "translate_en"
      ? savedMdAiPrefs.activeMode
      : "assist_write",
  busy: false,
  runSerial: 0,
  hasResults: false,
  draftCommands: {
    assist_write: "",
    polish_zh: "",
    translate_en: "",
  },
};

function saveMdAiPrefs() {
  try {
    localStorage.setItem(
      MD_AI_PREF_KEY,
      JSON.stringify({
        docked: zhDraftBridgeState.docked,
        dockWidth: zhDraftBridgeState.dockWidth,
        floatX: zhDraftBridgeState.floatX,
        floatY: zhDraftBridgeState.floatY,
        floatW: zhDraftBridgeState.floatW,
        floatH: zhDraftBridgeState.floatH,
        activeMode: zhDraftBridgeState.activeMode,
      }),
    );
  } catch {}
}

const MD_AI_MODE_PRESETS = {
  assist_write: {
    placeholder:
      "输入提示词告诉 AI 如何处理这段内容（例如：基于这句话按 C-C-C 扩写一段方法动机，对比传统方案的局限）...",
    chips: [
      {
        label: "按 C-C-C 扩写成段",
        prompt:
          "基于所选句子，按 C-C-C（背景铺垫 → 核心机制/论据 → 限定结论）学术结构扩写为一段严谨完整的论述",
      },
      {
        label: "补充痛点与研究空缺",
        prompt: "围绕所选内容补充现有主流方法在关键约束下的失效原因，自然引出本文的研究空缺",
      },
      {
        label: "改写得更有说服力",
        prompt: "保留原意，重构句式与论证层次，使学术表达更严谨、更有说服力",
      },
      {
        label: "拆解为 3 条提纲要点",
        prompt: "将这段思路拆解为 3 条层次分明、可证伪的学术大纲要点",
      },
      {
        label: "结合上下文续写下一段",
        prompt: "承接所选内容与当前章节脉络，自然过渡并续写下一段核心论述",
      },
    ],
  },
  polish_zh: {
    placeholder:
      "可选：给出你的润色命令（如：语气更克制客观 / 压缩到 100 字以内 / 突出方法核心贡献）；留空可直接默认润色...",
    chips: [
      { label: "去口语化·严谨客观", prompt: "彻底消除口语化表述，改为严谨、克制、客观的中文学术书面语" },
      { label: "精简压缩字数", prompt: "删减冗余修饰与重复铺垫，在保留全部核心信息的前提下尽量凝练紧凑" },
      { label: "强化句间因果衔接", prompt: "理顺主谓宾与句间因果递进关系，增强段落内部逻辑连贯性" },
      { label: "提纲串成完整中文段", prompt: "将这些零散提纲要点串联润色为一段过渡自然的中文学术正文" },
    ],
  },
  translate_en: {
    placeholder:
      "可选：补充英文转化要求（如：用 We propose 主动语态 / 指定某专业词译法）；留空直接译为顶刊学术英文 LaTeX...",
    chips: [
      {
        label: "顶刊主动语态 (We propose)",
        prompt:
          "采用清晰有力的第一人称复数主动语态（We propose / demonstrate），句首承接旧信息、句尾突出新贡献",
      },
      {
        label: "IEEE 紧凑技术风格",
        prompt: "采用 IEEE 期刊紧凑、客观、定量的工程学术风格，避免冗长从句",
      },
      {
        label: "Nature 叙事衔接风格",
        prompt: "采用 Nature 系列高可读性背景-缺口-发现叙事风格，强化跨学科读者理解",
      },
      {
        label: "精简英文篇幅",
        prompt: "在完整保留公式、引用与数值的前提下，尽量精简英文词数、使用强动词替代名词化结构",
      },
    ],
  },
};

function hasChineseChars(s) {
  return /\p{Script=Han}/u.test(String(s || ""));
}

function findEnclosingHeadingInText(fullText, offset, isTex = false) {
  const before = String(fullText || "").slice(0, Math.max(0, offset));
  if (isTex) {
    const secMatches = [...before.matchAll(/\\(?:section|subsection)\*?(?:\[[^\]]*\])?\s*\{([^{}\n]*)\}/g)];
    if (secMatches.length) {
      const last = secMatches.at(-1);
      const afterHead = before.slice(
        (last.index || 0) + last[0].length,
        (last.index || 0) + last[0].length + 140,
      );
      const lbl = afterHead.match(/\\label\{([^{}]+)\}/);
      return last[1].trim() + (lbl ? " (\\label{" + lbl[1] + "})" : "");
    }
    if (/\\begin\{abstract\}/.test(before) && !/\\end\{abstract\}/.test(before)) {
      return "Abstract";
    }
    return "";
  }
  const lines = before.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  let lastHeading = "";
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{1,3}\s+\S/.test(line)) {
      lastHeading = line.trim();
    }
  }
  return lastHeading;
}

function findEnclosingHeadingInDom(startNode, container) {
  if (!startNode || !container) return "";
  let el = startNode.nodeType === 1 ? startNode : startNode.parentElement;
  while (el && el !== container && el.parentElement !== container) {
    if (/^H[1-3]$/.test(el.tagName)) return el.textContent.trim();
    el = el.parentElement;
  }
  let cur = el;
  while (cur && cur !== container) {
    if (/^H[1-3]$/.test(cur.tagName)) return cur.textContent.trim();
    cur = cur.previousElementSibling;
  }
  const allHeads = container.querySelectorAll("h1, h2, h3");
  if (allHeads.length) return allHeads[allHeads.length - 1].textContent.trim();
  return "";
}

function showFloatingZhMenu(snap, showSaveOutline = false) {
  zhDraftBridgeState.activeSnap = snap;
  currentSelectionCtx = {
    text: snap.text,
    context: snap.context || snap.text,
    pdfFile: snap.sourceFile || "",
    page: 0,
    anchorX: snap.anchorX,
    anchorY: snap.anchorY,
  };

  // If the AI Studio is already open in Docked Sidebar mode and idle, live-sync the selected sentence!
  if (zhDraftBridgeState.studioOpen && zhDraftBridgeState.docked && !zhDraftBridgeState.busy) {
    syncMdAiQuoteDisplay(snap);
  }

  const menu = $("selActionMenu");
  if (!menu) return;
  setSelectionActionMenuVariant("zh", showSaveOutline);
  menu.classList.remove("pdf-range-active");
  menu.style.display = "flex";

  const menuW = menu.offsetWidth || 170;
  const menuH = menu.offsetHeight || 38;
  let left = Math.round(snap.menuCenterX - menuW / 2);
  left = Math.max(12, Math.min(window.innerWidth - menuW - 12, left));
  let top = Math.round(snap.menuTopY - menuH - 10);
  if (top < 54) top = Math.round(snap.menuBottomY + 10);
  top = Math.max(12, Math.min(window.innerHeight - menuH - 12, top));

  menu.style.left = left + "px";
  menu.style.top = top + "px";
  snap.anchorX = left;
  snap.anchorY = Math.min(window.innerHeight - 400, Math.max(60, Math.round(snap.menuBottomY + 12)));
  currentSelectionCtx.anchorX = snap.anchorX;
  currentSelectionCtx.anchorY = snap.anchorY;
}

function openZhSelectionMenuFromMarkdownView(sel, range, mdContainer, rawMultiline) {
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;
  const isCompare = mdContainer.id === "cmpMdPreview";
  const mdFile = isCompare
    ? state.cmpMd || ""
    : state.activeScope === "paper" && /\.md$/i.test(state.activeFile || "")
      ? state.activeFile
      : state.mdFiles?.includes("IDEATION_OUTLINE.md")
        ? "IDEATION_OUTLINE.md"
        : state.mdFiles?.[0] || "";

  const heading = findEnclosingHeadingInDom(range.startContainer, mdContainer);
  const surrounding = extractContextAround(mdContainer.innerText || "", rawMultiline);
  showFloatingZhMenu(
    {
      text: rawMultiline,
      context: surrounding,
      enclosingHeading: heading,
      sourceKind: "markdown_preview",
      sourceFile: mdFile,
      selectionStart: undefined,
      selectionEnd: undefined,
      menuCenterX: rect.left + rect.width / 2,
      menuTopY: rect.top,
      menuBottomY: rect.bottom,
      anchorX: rect.left,
      anchorY: rect.bottom + 12,
    },
    false,
  );
}

function handleEditorChineseSelection(ev) {
  const ed = $("editor");
  if (!ed) return;
  const activeFile = state.activeFile || "";
  const isTex = /\.tex$/i.test(activeFile);
  const isMd = /\.md$/i.test(activeFile);
  if (state.activeScope === "paper" && isTex) {
    zhDraftBridgeState.lastTexCursor = {
      file: activeFile,
      offset: ed.selectionStart || 0,
    };
  }
  const start = ed.selectionStart;
  const end = ed.selectionEnd;
  if (typeof start !== "number" || typeof end !== "number" || end <= start) return;
  const rawSel = ed.value.slice(start, end);
  const trimmed = rawSel.trim();
  if (trimmed.length < 2) return;
  // In Markdown files, ANY selected sentence/phrase triggers AI 辅助; in TeX/other files, trigger when selection contains Chinese
  if (!isMd && !hasChineseChars(trimmed)) return;

  const edRect = ed.getBoundingClientRect();
  let centerX = edRect.left + Math.min(260, edRect.width * 0.42);
  let topY = edRect.top + 36;
  let bottomY = edRect.top + 60;

  if (ev && typeof ev.clientX === "number" && ev.clientX > 0) {
    centerX = Math.max(edRect.left + 24, Math.min(edRect.right - 24, ev.clientX));
    topY = Math.max(edRect.top + 8, Math.min(edRect.bottom - 12, ev.clientY - 14));
    bottomY = Math.max(edRect.top + 20, Math.min(edRect.bottom, ev.clientY + 12));
  } else {
    const lineIdx = ed.value.slice(0, start).split("\n").length - 1;
    if (Array.isArray(offsets) && offsets[lineIdx] !== undefined) {
      const yRel = 14 + offsets[lineIdx] - ed.scrollTop;
      topY = Math.max(edRect.top + 8, Math.min(edRect.bottom - 20, edRect.top + yRel));
      bottomY = Math.min(edRect.bottom, topY + (baseLineHeight || 22));
    }
  }

  const heading = findEnclosingHeadingInText(ed.value, start, isTex);
  const ctxStart = Math.max(0, start - 260);
  const ctxEnd = Math.min(ed.value.length, end + 260);
  const surrounding = ed.value.slice(ctxStart, ctxEnd).trim();

  showFloatingZhMenu(
    {
      text: trimmed,
      rawSelection: rawSel,
      context: surrounding,
      enclosingHeading: heading,
      sourceKind: isTex ? "tex_editor" : "markdown_editor",
      sourceFile: state.activeScope === "paper" ? activeFile : "",
      selectionStart: start,
      selectionEnd: end,
      menuCenterX: centerX,
      menuTopY: topY,
      menuBottomY: bottomY,
      anchorX: centerX,
      anchorY: bottomY + 12,
    },
    false,
  );
}

function handleChatFeedChineseSelection(feedEl) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return;
  const rawMultiline = sel.toString().trim();
  if (rawMultiline.length < 2 || !hasChineseChars(rawMultiline)) return;

  const range = sel.getRangeAt(0);
  const node =
    range.commonAncestorContainer.nodeType === 1
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
  if (!node || !node.closest || !feedEl.contains(node)) return;
  if (node.closest("button, input, textarea, select, #selDetailCard, #selActionMenu, #mdAiStudio")) return;

  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;

  const bubble = node.closest(".chat-msg, .ai-msg, .id-msg-card") || feedEl;
  const heading = findEnclosingHeadingInDom(range.startContainer, bubble);
  const surrounding = extractContextAround(bubble.innerText || "", rawMultiline);

  showFloatingZhMenu(
    {
      text: rawMultiline,
      context: surrounding,
      enclosingHeading: heading,
      sourceKind: "chat",
      sourceFile: "",
      selectionStart: undefined,
      selectionEnd: undefined,
      menuCenterX: rect.left + rect.width / 2,
      menuTopY: rect.top,
      menuBottomY: rect.bottom,
      anchorX: rect.left,
      anchorY: rect.bottom + 12,
    },
    true,
  );
}

// --- Morphing Popup <-> Docked Sidebar Layout Engine ---
function applyMdAiStudioGeometry(anchorSnap = null) {
  const studio = $("mdAiStudio");
  if (!studio) return;
  if (!zhDraftBridgeState.studioOpen) {
    studio.hidden = true;
    return;
  }
  studio.hidden = false;

  const isWide = window.innerWidth > 1020;
  const useDocked = Boolean(zhDraftBridgeState.docked && isWide);
  studio.classList.toggle("is-docked", useDocked);
  studio.classList.toggle("is-floating", !useDocked);
  studio.classList.toggle("has-results", Boolean(zhDraftBridgeState.hasResults));

  const dockBtn = $("mdAiDockToggleBtn");
  if (dockBtn) {
    dockBtn.classList.toggle("toggle-on", useDocked);
    const sp = dockBtn.querySelector("span");
    if (sp) sp.textContent = useDocked ? "浮动窗" : "侧边栏";
    dockBtn.title = useDocked ? "弹出为可自由拖拽与缩放的浮动弹窗" : "停靠为右侧固定侧边栏（不遮挡左侧文稿）";
  }

  if (useDocked) {
    studio.style.left = "";
    studio.style.top = "";
    studio.style.height = "";
    studio.style.maxHeight = "";
    studio.style.width = Math.max(340, Math.min(720, zhDraftBridgeState.dockWidth || 430)) + "px";
    studio.style.order = "22";
    updateLineNumbers();
    return;
  }

  studio.style.order = "";
  const targetW = Math.max(
    360,
    Math.min(
      window.innerWidth - 20,
      zhDraftBridgeState.hasResults
        ? Math.max(540, zhDraftBridgeState.floatW || 580)
        : zhDraftBridgeState.floatW || 530,
    ),
  );
  studio.style.width = targetW + "px";
  if (Number.isFinite(zhDraftBridgeState.floatH) && zhDraftBridgeState.floatH > 260) {
    studio.style.height = Math.min(window.innerHeight - 24, zhDraftBridgeState.floatH) + "px";
  } else {
    studio.style.height = "";
  }

  let x = zhDraftBridgeState.floatX;
  let y = zhDraftBridgeState.floatY;
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    const refX = anchorSnap?.anchorX ?? Math.round((window.innerWidth - targetW) / 2);
    const refY = anchorSnap?.anchorY ?? 88;
    x = refX;
    y = refY;
  }
  const maxTop = zhDraftBridgeState.hasResults
    ? Math.max(12, Math.round(window.innerHeight * 0.12))
    : Math.max(12, window.innerHeight - 360);
  const clampedX = Math.max(10, Math.min(window.innerWidth - targetW - 10, Math.round(x)));
  const clampedY = Math.max(12, Math.min(maxTop, Math.round(y)));
  studio.style.left = clampedX + "px";
  studio.style.top = clampedY + "px";
}

function closeMdAiStudio() {
  zhDraftBridgeState.runSerial++;
  zhDraftBridgeState.busy = false;
  zhDraftBridgeState.studioOpen = false;
  const studio = $("mdAiStudio");
  if (studio) studio.hidden = true;
  updateLineNumbers();
}

function syncMdAiQuoteDisplay(snap) {
  if (!snap) return;
  const srcLabel =
    snap.sourceKind === "chat" ? "对话选段" : snap.sourceFile ? snap.sourceFile : "Markdown 选段";
  if ($("mdAiSourceBadge")) $("mdAiSourceBadge").textContent = srcLabel;
  const secHint = snap.enclosingHeading
    ? "所属章节：" + snap.enclosingHeading.replace(/^#+\s*/, "").slice(0, 48)
    : "当前选中内容";
  if ($("mdAiQuoteMeta")) $("mdAiQuoteMeta").textContent = secHint;
  if ($("mdAiQuotePreview")) $("mdAiQuotePreview").textContent = snap.text;
  if ($("mdAiQuoteInput")) {
    $("mdAiQuoteInput").value = snap.text;
    $("mdAiQuoteInput").hidden = true;
  }
  if ($("mdAiQuotePreview")) $("mdAiQuotePreview").hidden = false;
  if ($("mdAiEditQuoteBtn")) $("mdAiEditQuoteBtn").textContent = "编辑选段";
}

function syncMdAiModeComposerUI() {
  const mode = zhDraftBridgeState.activeMode;
  const preset = MD_AI_MODE_PRESETS[mode] || MD_AI_MODE_PRESETS.assist_write;

  document.querySelectorAll("#mdAiModeSeg button").forEach((btn) => {
    const active = btn.dataset.mdaimode === mode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  if ($("mdAiKindRow")) {
    $("mdAiKindRow").hidden = mode !== "translate_en";
  }

  const cmdInput = $("mdAiCommandInput");
  if (cmdInput) {
    cmdInput.placeholder = preset.placeholder;
    cmdInput.value = zhDraftBridgeState.draftCommands[mode] || "";
  }

  const chipsBox = $("mdAiChipsRow");
  if (chipsBox) {
    chipsBox.innerHTML = (preset.chips || [])
      .map(
        (c, idx) =>
          '<button type="button" class="chip-btn md-ai-chip" data-chip-idx="' +
          idx +
          '" title="' +
          escapeHtml(c.prompt) +
          '">' +
          escapeHtml(c.label) +
          "</button>",
      )
      .join("");
    chipsBox.querySelectorAll(".md-ai-chip").forEach((b) => {
      b.onclick = () => {
        const chip = preset.chips[Number(b.dataset.chipIdx)];
        if (!chip || !cmdInput) return;
        cmdInput.value = chip.prompt;
        zhDraftBridgeState.draftCommands[mode] = chip.prompt;
        syncMdAiRunButtonsState();
        cmdInput.focus();
      };
    });
  }

  renderInlineRoleBar(
    "inlineRoleMdAi",
    "suggest",
    mode === "translate_en" ? "学术英译模型" : mode === "polish_zh" ? "中文润色模型" : "辅助写作模型",
  );
  syncMdAiRunButtonsState();
}

function syncMdAiRunButtonsState() {
  const mode = zhDraftBridgeState.activeMode;
  const cmdText = ($("mdAiCommandInput")?.value || "").trim();
  const runBtn = $("mdAiRunBtn");
  const defBtn = $("mdAiDefaultPolishBtn");
  const hint = $("mdAiCmdHint");
  if (!runBtn) return;

  if (mode === "assist_write") {
    if (defBtn) defBtn.hidden = true;
    runBtn.textContent = cmdText ? "按提示词生成" : "智能扩写本段";
    if (hint) hint.textContent = "输入扩写/改写要求，按 Ctrl+Enter 生成";
  } else if (mode === "polish_zh") {
    if (cmdText) {
      runBtn.textContent = "按我的命令润色";
      if (defBtn) {
        defBtn.hidden = false;
        defBtn.textContent = "默认直接润色";
      }
      if (hint) hint.textContent = "已输入定制润色命令（Ctrl+Enter 执行）";
    } else {
      runBtn.textContent = "默认直接中文润色";
      if (defBtn) defBtn.hidden = true;
      if (hint) hint.textContent = "可直接一键润色，或在上方输入命令定向润色";
    }
  } else {
    if (cmdText) {
      runBtn.textContent = "按要求翻译学术英文";
      if (defBtn) {
        defBtn.hidden = false;
        defBtn.textContent = "默认直接译英文";
      }
      if (hint) hint.textContent = "已附带定制翻译要求（Ctrl+Enter 执行）";
    } else {
      runBtn.textContent = "翻译成学术英文 LaTeX";
      if (defBtn) defBtn.hidden = true;
      if (hint) hint.textContent = "自动对齐目标期刊规范与科研事实校验";
    }
  }
}

function openMdAiStudio(options = {}) {
  const { snap = zhDraftBridgeState.activeSnap, mode, autoRun = false } = options;
  if (!snap || !snap.text) {
    showToast("请先选中一句或一段需要 AI 辅助的文本", "warn", 2400);
    return;
  }
  hideSelectionPopovers();
  zhDraftBridgeState.activeSnap = snap;
  if (mode === "assist_write" || mode === "polish_zh" || mode === "translate_en") {
    zhDraftBridgeState.activeMode = mode;
    saveMdAiPrefs();
  }
  zhDraftBridgeState.studioOpen = true;
  if (!autoRun) {
    zhDraftBridgeState.hasResults = false;
    if ($("mdAiResultsStage")) {
      $("mdAiResultsStage").hidden = true;
      $("mdAiResultsStage").innerHTML = "";
    }
    if ($("mdAiFooter")) {
      $("mdAiFooter").hidden = true;
      $("mdAiFooter").innerHTML = "";
    }
  }

  syncMdAiQuoteDisplay(snap);
  syncMdAiModeComposerUI();
  applyMdAiStudioGeometry(snap);

  if (autoRun) {
    void executeMdAiStudioTransform({ forceDefaultNoCmd: false });
  } else {
    setTimeout(() => $("mdAiCommandInput")?.focus(), 20);
  }
}

function triggerEditorZhBridgeQuickAction(preferredMode = "assist_write") {
  const ed = $("editor");
  if (!ed) return;
  let start = ed.selectionStart || 0;
  let end = ed.selectionEnd || 0;
  let text = end > start ? ed.value.slice(start, end).trim() : "";

  if (!text && ed.value) {
    const val = ed.value;
    let pStart = val.lastIndexOf("\n\n", Math.max(0, start - 1));
    pStart = pStart < 0 ? 0 : pStart + 2;
    let pEnd = val.indexOf("\n\n", start);
    if (pEnd < 0) pEnd = val.length;
    const candidate = val.slice(pStart, pEnd).trim();
    if (candidate.length >= 2) {
      start = pStart;
      end = pEnd;
      text = candidate;
      ed.focus();
      ed.setSelectionRange(start, end);
    }
  }

  if (!text) {
    if (zhDraftBridgeState.activeSnap?.text) {
      openMdAiStudio({ snap: zhDraftBridgeState.activeSnap, mode: preferredMode, autoRun: false });
      return;
    }
    showToast("请先在 Markdown 或编辑器中选中一句或一段文字", "warn", 2600);
    return;
  }

  const isTex = /\.tex$/i.test(state.activeFile || "");
  const edRect = ed.getBoundingClientRect();
  const snap = {
    text,
    rawSelection: ed.value.slice(start, end),
    context: ed.value.slice(Math.max(0, start - 260), Math.min(ed.value.length, end + 260)),
    enclosingHeading: findEnclosingHeadingInText(ed.value, start, isTex),
    sourceKind: isTex ? "tex_editor" : "markdown_editor",
    sourceFile: state.activeScope === "paper" ? state.activeFile || "" : "",
    selectionStart: start,
    selectionEnd: end,
    anchorX: Math.max(24, edRect.left + 40),
    anchorY: Math.max(68, edRect.top + 52),
  };
  openMdAiStudio({ snap, mode: preferredMode, autoRun: false });
}

async function undoBridgedInsertion(backupId) {
  if (!backupId) return;
  if (!(await guardDraft())) return;
  try {
    const res = await fetch("/api/file/undo-batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ backupId }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || "撤销插入失败");
    await loadInfo(false);
    const restored = (data.restoredFiles || [])[0];
    if (restored) {
      await openFile(restored, "paper");
    }
    showToast("已撤销刚才的写入并恢复原文件", "ok", 2600);
  } catch (err) {
    showToast("撤销失败：" + (err.message || String(err)), "err", 3600);
  }
}

function showToastWithUndoInsertion(summaryText, backupId) {
  if (!backupId) {
    showToast(summaryText, "ok", 3200);
    return;
  }
  const stack = $("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast ok";
  el.innerHTML =
    '<span style="font-weight:800;">✓</span>' +
    "<span>" +
    escapeHtml(summaryText) +
    "</span>" +
    '<button type="button" class="mini-btn ghost zh-toast-undo-btn" style="margin-left:6px;padding:2px 7px;height:22px;font-size:11.5px;">撤销</button>';
  const btn = el.querySelector(".zh-toast-undo-btn");
  if (btn) {
    btn.onclick = (e) => {
      e.stopPropagation();
      el.remove();
      void undoBridgedInsertion(backupId);
    };
  }
  stack.appendChild(el);
  setTimeout(() => {
    if (!el.isConnected) return;
    el.style.opacity = "0";
    setTimeout(() => el.remove(), 220);
  }, 5600);
}

function renderThreeWayInsertionControlsHtml(targets, action, snap) {
  const isTranslate = action === "translate_en";
  const hasEditableSource =
    Boolean(snap.sourceFile) && (snap.sourceKind === "markdown_editor" || snap.sourceKind === "tex_editor");
  const hasTexFiles = Array.isArray(targets?.texFiles) && targets.texFiles.length > 0;

  let defaultTarget = "outline";
  if (isTranslate) {
    defaultTarget = hasTexFiles ? "latex_target" : snap.sourceFile ? "below_zh" : "outline";
  } else {
    defaultTarget = hasEditableSource ? "replace_selection" : snap.sourceFile ? "below_zh" : "outline";
  }

  const mdFiles = targets?.mdFiles?.length ? targets.mdFiles : ["IDEATION_OUTLINE.md"];
  const outlineSections = targets?.outlineSections || [];
  const matchedOutlineSec = targets?.matchedOutlineSectionId || "";

  const texFiles = targets?.texFiles || [];
  const matchedTex = targets?.matchedLatexTarget || {};
  const chosenTexFile = matchedTex.texFile || texFiles[0] || "";
  const latexSections = (targets?.latexSections || []).filter((s) => s.texFile === chosenTexFile);

  const belowDesc = !snap.sourceFile
    ? "当前选区来自右侧对话气泡：将在大纲 Markdown 对应章节下成对写入「原句 + 下方生成结果」。"
    : /\.tex$/i.test(snap.sourceFile)
      ? "当前选区位于 " +
        snap.sourceFile +
        "：将自动把上方原中文转为 % [ZH] 注释（防 pdflatex 报错），并在正下方插入英文 LaTeX。"
      : "将在 " +
        snap.sourceFile +
        " 所选句子正下方插入" +
        (isTranslate ? "学术英文 LaTeX 对照代码块" : "生成结果对照块") +
        "。";

  return {
    defaultTarget,
    html:
      '<div id="zhInsertTargetBox" class="zh-insert-box">' +
      '<div class="zh-ins-head">' +
      "<strong>应用与插入位置</strong>" +
      '<div class="seg-group zh-target-tabs" id="zhTargetModeSeg" role="tablist" aria-label="选择结果插入位置">' +
      (hasEditableSource && !isTranslate
        ? '<button type="button" data-zhtarget="replace_selection"' +
          (defaultTarget === "replace_selection" ? ' class="active"' : "") +
          ' title="在当前文件中用选中方案直接替换原选中句段">替换原句</button>'
        : "") +
      '<button type="button" data-zhtarget="below_zh"' +
      (defaultTarget === "below_zh" ? ' class="active"' : "") +
      ' title="插入到所选句子正下方形成对照">对应句下方</button>' +
      '<button type="button" data-zhtarget="outline"' +
      (defaultTarget === "outline" ? ' class="active"' : "") +
      ' title="插入到 IDEATION_OUTLINE.md 或指定 Markdown 大纲的对应章节">插入大纲</button>' +
      (isTranslate || hasTexFiles
        ? '<button type="button" data-zhtarget="latex_target"' +
          (defaultTarget === "latex_target" ? ' class="active"' : "") +
          ' title="自动匹配并插入到对应的 LaTeX 章节文件 (.tex)">LaTeX 对应位置</button>'
        : "") +
      "</div></div>" +
      '<div id="zhTargetCfgOutline" class="zh-target-cfg"' +
      (defaultTarget === "outline" ? "" : " hidden") +
      ">" +
      '<div class="zh-cfg-row">' +
      "<label>大纲文件</label>" +
      '<select id="zhInsOutlineFileSelect" style="flex:0.9;min-width:120px;">' +
      mdFiles
        .map(
          (f) =>
            '<option value="' +
            escapeHtml(f) +
            '"' +
            (f === targets?.outlineFile ? " selected" : "") +
            ">" +
            escapeHtml(f) +
            "</option>",
        )
        .join("") +
      "</select>" +
      "<label>章节</label>" +
      '<select id="zhInsOutlineSecSelect" style="flex:1.4;min-width:145px;">' +
      outlineSections
        .map(
          (s) =>
            '<option value="' +
            escapeHtml(s.id) +
            '"' +
            (s.id === matchedOutlineSec ? " selected" : "") +
            ">" +
            escapeHtml("  ".repeat(Math.max(0, s.level - 1)) + s.title) +
            "</option>",
        )
        .join("") +
      '<option value="">（追加至大纲末尾）</option>' +
      "</select></div></div>" +
      '<div id="zhTargetCfgBelow" class="zh-target-cfg"' +
      (defaultTarget === "below_zh" ? "" : " hidden") +
      ">" +
      '<div class="zh-cfg-hint">' +
      escapeHtml(belowDesc) +
      "</div></div>" +
      '<div id="zhTargetCfgReplace" class="zh-target-cfg"' +
      (defaultTarget === "replace_selection" ? "" : " hidden") +
      ">" +
      '<div class="zh-cfg-hint">将在 <code>' +
      escapeHtml(snap.sourceFile || "") +
      "</code> 中直接替换当前选中的原句段（自动在 tmp/backups 备份，支持一键撤销）。</div></div>" +
      '<div id="zhTargetCfgLatex" class="zh-target-cfg"' +
      (defaultTarget === "latex_target" ? "" : " hidden") +
      ">" +
      (texFiles.length
        ? '<div class="zh-match-reason">📍 ' +
          escapeHtml(matchedTex.matchReason || "已定位目标 LaTeX 章节") +
          "</div>" +
          '<div class="zh-cfg-row">' +
          "<label>TeX 文件</label>" +
          '<select id="zhInsTexFileSelect" style="flex:1;min-width:125px;">' +
          texFiles
            .map(
              (tf) =>
                '<option value="' +
                escapeHtml(tf) +
                '"' +
                (tf === chosenTexFile ? " selected" : "") +
                ">" +
                escapeHtml(tf) +
                "</option>",
            )
            .join("") +
          "</select>" +
          "<label>章节</label>" +
          '<select id="zhInsTexSecSelect" style="flex:1.2;min-width:135px;">' +
          latexSections
            .map(
              (sec) =>
                '<option value="' +
                escapeHtml(sec.id) +
                '"' +
                (sec.id === matchedTex.sectionId ? " selected" : "") +
                ">" +
                escapeHtml(sec.title + (sec.hasPlaceholder ? " [含骨架占位]" : "")) +
                "</option>",
            )
            .join("") +
          "</select></div>" +
          '<div class="zh-cfg-row">' +
          "<label>写入方式</label>" +
          '<select id="zhInsPlacementSelect" style="flex:1;">' +
          '<option value="replace_placeholder"' +
          (matchedTex.recommendedPlacement === "replace_placeholder" ? " selected" : "") +
          ">替换该节骨架占位文字（无占位时自动追加）</option>" +
          '<option value="append_section"' +
          (matchedTex.recommendedPlacement !== "replace_placeholder" ? " selected" : "") +
          ">追加到该小节末尾</option>" +
          (zhDraftBridgeState.lastTexCursor.file
            ? '<option value="cursor_offset">插入到上次 TeX 光标处 (' +
              escapeHtml(zhDraftBridgeState.lastTexCursor.file) +
              ")</option>"
            : "") +
          "</select>" +
          '<label class="zh-chk-label" title="勾选后在插入的英文上方附带 % [ZH] 中文注释，不影响 pdflatex 编译">' +
          '<input type="checkbox" id="zhInsKeepZhCommentCheck" />保留 % [ZH] 注释</label>' +
          "</div>"
        : '<div class="zh-cfg-hint" style="color:var(--warn);">当前论文目录尚无 <code>.tex</code> 文件。可先插入大纲，或在「构思」面板生成 LaTeX 骨架后再写入。</div>') +
      "</div>" +
      '<div id="zhInsertPreviewBox" class="zh-ins-preview" hidden></div>' +
      "</div>",
  };
}

function bindThreeWayInsertionEvents(params) {
  const { getSelectedContent, getContentLang, snap, targets, runId, closeOnSuccess } = params;
  let activeTargetMode = params.initialTargetMode;

  const syncTargetTabs = (nextMode) => {
    activeTargetMode = nextMode;
    document.querySelectorAll("#zhTargetModeSeg button").forEach((b) => {
      b.classList.toggle("active", b.dataset.zhtarget === nextMode);
    });
    if ($("zhTargetCfgOutline")) $("zhTargetCfgOutline").hidden = nextMode !== "outline";
    if ($("zhTargetCfgBelow")) $("zhTargetCfgBelow").hidden = nextMode !== "below_zh";
    if ($("zhTargetCfgReplace")) $("zhTargetCfgReplace").hidden = nextMode !== "replace_selection";
    if ($("zhTargetCfgLatex")) $("zhTargetCfgLatex").hidden = nextMode !== "latex_target";
    if ($("zhInsertPreviewBox")) $("zhInsertPreviewBox").hidden = true;
  };

  document.querySelectorAll("#zhTargetModeSeg button").forEach((btn) => {
    btn.onclick = () => syncTargetTabs(btn.dataset.zhtarget || "outline");
  });

  if ($("zhInsOutlineFileSelect")) {
    $("zhInsOutlineFileSelect").onchange = async (e) => {
      const nextMd = e.target.value;
      try {
        const res = await fetch("/api/draft/targets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            selectedText: snap.text,
            enclosingHeading: snap.enclosingHeading || undefined,
            sourceFile: nextMd,
          }),
        });
        const data = await res.json();
        if (res.ok && data.ok && $("zhInsOutlineSecSelect")) {
          const secs = data.targets?.outlineSections || [];
          const matched = data.targets?.matchedOutlineSectionId || "";
          $("zhInsOutlineSecSelect").innerHTML =
            secs
              .map(
                (s) =>
                  '<option value="' +
                  escapeHtml(s.id) +
                  '"' +
                  (s.id === matched ? " selected" : "") +
                  ">" +
                  escapeHtml("  ".repeat(Math.max(0, s.level - 1)) + s.title) +
                  "</option>",
              )
              .join("") + '<option value="">（追加至大纲末尾）</option>';
        }
      } catch {}
    };
  }

  if ($("zhInsTexFileSelect") && $("zhInsTexSecSelect")) {
    $("zhInsTexFileSelect").onchange = (e) => {
      const tf = e.target.value;
      const secs = (targets?.latexSections || []).filter((s) => s.texFile === tf);
      $("zhInsTexSecSelect").innerHTML = secs
        .map(
          (sec) =>
            '<option value="' +
            escapeHtml(sec.id) +
            '">' +
            escapeHtml(sec.title + (sec.hasPlaceholder ? " [含骨架占位]" : "")) +
            "</option>",
        )
        .join("");
      if ($("zhInsPlacementSelect") && secs[0]) {
        $("zhInsPlacementSelect").value = secs[0].hasPlaceholder ? "replace_placeholder" : "append_section";
      }
    };
    $("zhInsTexSecSelect").onchange = (e) => {
      const sid = e.target.value;
      const hit = (targets?.latexSections || []).find((s) => s.id === sid);
      if (hit && $("zhInsPlacementSelect") && $("zhInsPlacementSelect").value !== "cursor_offset") {
        $("zhInsPlacementSelect").value = hit.hasPlaceholder ? "replace_placeholder" : "append_section";
      }
    };
  }

  const collectInsertPayload = (previewOnly, confirmFactWarning = false) => {
    const content = getSelectedContent().trim();
    const contentLang = getContentLang();
    const placement = $("zhInsPlacementSelect")?.value || "append_section";
    const useCursorTex =
      activeTargetMode === "latex_target" &&
      placement === "cursor_offset" &&
      zhDraftBridgeState.lastTexCursor.file;
    const targetTexFile = useCursorTex
      ? zhDraftBridgeState.lastTexCursor.file
      : $("zhInsTexFileSelect")?.value || undefined;
    const sameActiveSource =
      snap.sourceFile &&
      state.activeScope === "paper" &&
      state.activeFile === snap.sourceFile &&
      state.version;

    return {
      targetMode: activeTargetMode,
      content,
      contentLang,
      sourceText: snap.rawSelection || snap.text,
      sourceFile: snap.sourceFile || undefined,
      sourceVersion: sameActiveSource ? state.version : undefined,
      selectionStart: typeof snap.selectionStart === "number" ? snap.selectionStart : undefined,
      selectionEnd: typeof snap.selectionEnd === "number" ? snap.selectionEnd : undefined,
      outlineFile: $("zhInsOutlineFileSelect")?.value || "IDEATION_OUTLINE.md",
      outlineSectionId: $("zhInsOutlineSecSelect")?.value || undefined,
      includeSourceZh: snap.sourceKind === "chat",
      targetTexFile,
      targetSectionId: $("zhInsTexSecSelect")?.value || undefined,
      placementMode: placement,
      cursorOffset: useCursorTex ? zhDraftBridgeState.lastTexCursor.offset : undefined,
      keepZhComment: Boolean($("zhInsKeepZhCommentCheck")?.checked),
      highlightChange: Boolean(cfgState.paperConfig?.revisionHighlight?.markNewEdits),
      confirmFactWarning: Boolean(previewOnly || confirmFactWarning),
      previewOnly,
    };
  };

  if ($("zhPreviewInsertBtn")) {
    $("zhPreviewInsertBtn").onclick = async () => {
      const box = $("zhInsertPreviewBox");
      if (!box) return;
      if (!box.hidden) {
        box.hidden = true;
        return;
      }
      try {
        if (!(await guardDraft()) || zhDraftBridgeState.runSerial !== runId) return;
        const payload = collectInsertPayload(true);
        const res = await fetch("/api/draft/insert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || !data.ok) throw Error(data.error || "预演失败");
        box.hidden = false;
        box.innerHTML =
          '<div class="zh-prev-title">将写入 <code>' +
          escapeHtml(data.targetFile) +
          "</code> · 写入后上下文预览：</div>" +
          "<pre>" +
          escapeHtml(data.afterSnippet || "") +
          "</pre>";
      } catch (err) {
        showToast("预演未通过：" + (err.message || String(err)), "err", 3400);
      }
    };
  }

  if ($("zhConfirmInsertBtn")) {
    $("zhConfirmInsertBtn").onclick = async () => {
      const btn = $("zhConfirmInsertBtn");
      if (!btn || btn.disabled) return;
      const content = getSelectedContent().trim();
      if (!content) {
        showToast("待插入内容不能为空", "warn");
        return;
      }
      btn.disabled = true;
      const origLabel = btn.textContent;
      btn.textContent = "正在安全写入...";
      try {
        if (!(await guardDraft()) || zhDraftBridgeState.runSerial !== runId) return;
        let payload = collectInsertPayload(false, false);
        let res = await fetch("/api/draft/insert", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        let data = await res.json();
        if (res.status === 422 && Array.isArray(data?.details?.warnings) && data.details.warnings.length) {
          const ok = await reviewDialog({
            title: "跨语种科研事实与 LaTeX 兼容性核对提醒",
            note: "系统检测到以下需作者确认的风险项：\n• " + data.details.warnings.join("\n• "),
            panes: [["待插入内容预览", payload.content]],
            accept: "已核对无误，确认写入",
            cancel: "返回修改",
          });
          if (!ok) {
            btn.disabled = false;
            btn.textContent = origLabel;
            return;
          }
          payload = collectInsertPayload(false, true);
          res = await fetch("/api/draft/insert", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          data = await res.json();
        }
        if (!res.ok || !data.ok) throw Error(data.error || "插入失败");

        zhDraftBridgeState.lastUndoBackupId = data.backupId || "";
        await loadInfo(false);
        await openFile(data.targetFile, "paper");
        if (!layout.showEditor) {
          layout.showEditor = true;
          applyLayout();
        }
        const ed = $("editor");
        if (ed && data.insertedRange && typeof data.insertedRange.start === "number") {
          ed.focus();
          ed.setSelectionRange(data.insertedRange.start, data.insertedRange.end);
          if (/\.tex$/i.test(data.targetFile)) {
            zhDraftBridgeState.lastTexCursor = {
              file: data.targetFile,
              offset: data.insertedRange.end,
            };
          }
          const lineIdx = ed.value.slice(0, data.insertedRange.start).split("\n").length - 1;
          requestAnimationFrame(() => {
            if (Array.isArray(offsets) && offsets[lineIdx] !== undefined) {
              ed.scrollTop = Math.max(0, offsets[lineIdx] - ed.clientHeight * 0.3);
            }
          });
          if (/\.md$/i.test(data.targetFile) && state.previewMode === "md") {
            $("mdPreview").innerHTML = renderMarkdown(ed.value);
          }
        }
        if (closeOnSuccess !== false && !zhDraftBridgeState.docked) {
          closeMdAiStudio();
        } else {
          btn.disabled = false;
          btn.textContent = origLabel;
        }
        showToastWithUndoInsertion(data.summary || "已插入至 " + data.targetFile, data.backupId);
      } catch (err) {
        btn.disabled = false;
        btn.textContent = origLabel;
        showToast("插入未完成：" + (err.message || String(err)), "err", 4200);
      }
    };
  }
}

async function openDirectSaveToOutlineInStudio(snap) {
  openMdAiStudio({ snap, mode: "assist_write", autoRun: false });
  const run = ++zhDraftBridgeState.runSerial;
  const stage = $("mdAiResultsStage");
  const footer = $("mdAiFooter");
  if (!stage || !footer) return;
  zhDraftBridgeState.hasResults = true;
  stage.hidden = false;
  footer.hidden = false;
  applyMdAiStudioGeometry(snap);
  stage.innerHTML = renderSkeletonBlock("正在识别大纲文件与匹配章节...");
  footer.innerHTML = "";

  try {
    const res = await fetch("/api/draft/targets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        selectedText: snap.text,
        enclosingHeading: snap.enclosingHeading || undefined,
      }),
    });
    const data = await res.json();
    if (zhDraftBridgeState.runSerial !== run) return;
    if (!res.ok || !data.ok) throw Error(data.error || "读取大纲章节失败");

    const targets = data.targets;
    const insUi = renderThreeWayInsertionControlsHtml(targets, "polish_zh", {
      ...snap,
      sourceFile: "",
      sourceKind: "chat",
    });
    stage.innerHTML =
      '<div style="font-size:12.5px;color:var(--text-2);margin-bottom:6px;">可在存入大纲前微调这段内容：</div>' +
      '<textarea id="zhDirectSaveTa" class="opt-latex" rows="4" style="margin-bottom:8px;">' +
      escapeHtml(snap.text) +
      "</textarea>" +
      insUi.html;
    footer.innerHTML =
      '<button type="button" id="zhPreviewInsertBtn" class="ghost">预演位置</button>' +
      '<button type="button" id="zhConfirmInsertBtn" class="primary">确认存入大纲</button>';

    bindThreeWayInsertionEvents({
      getSelectedContent: () => $("zhDirectSaveTa")?.value || snap.text,
      getContentLang: () => "zh",
      snap: { ...snap, sourceFile: "", sourceKind: "chat" },
      targets,
      initialTargetMode: "outline",
      runId: run,
    });
  } catch (err) {
    if (zhDraftBridgeState.runSerial !== run) return;
    stage.innerHTML =
      '<div class="sug-issue">读取大纲失败：' + escapeHtml(err.message || String(err)) + "</div>";
  }
}

async function executeMdAiStudioTransform(opts = {}) {
  const { forceDefaultNoCmd = false } = opts;
  const action = zhDraftBridgeState.activeMode;
  const baseSnap = zhDraftBridgeState.activeSnap;
  if (!baseSnap) return;

  const editedQuote =
    $("mdAiQuoteInput") && !$("mdAiQuoteInput").hidden ? $("mdAiQuoteInput").value.trim() : baseSnap.text;
  if (!editedQuote) {
    showToast("待处理的选中文本不能为空", "warn");
    return;
  }
  const snap =
    editedQuote === baseSnap.text
      ? baseSnap
      : {
          ...baseSnap,
          text: editedQuote,
          rawSelection: editedQuote,
          selectionStart: undefined,
          selectionEnd: undefined,
        };
  zhDraftBridgeState.activeSnap = snap;
  if ($("mdAiQuotePreview")) $("mdAiQuotePreview").textContent = snap.text;

  const rawCmd = ($("mdAiCommandInput")?.value || "").trim();
  zhDraftBridgeState.draftCommands[action] = rawCmd;
  const userInstruction = forceDefaultNoCmd ? "" : rawCmd;
  const inputKind = action === "translate_en" ? $("mdAiInputKindSelect")?.value || "auto" : "auto";

  const run = ++zhDraftBridgeState.runSerial;
  zhDraftBridgeState.busy = true;
  zhDraftBridgeState.hasResults = true;
  const stage = $("mdAiResultsStage");
  const footer = $("mdAiFooter");
  const runBtn = $("mdAiRunBtn");
  if (runBtn) runBtn.disabled = true;
  if (stage) {
    stage.hidden = false;
    stage.innerHTML = renderSkeletonBlock(
      action === "assist_write"
        ? "正在结合您的写作提示词、章节上下文与论文构思蓝图生成方案..."
        : action === "translate_en"
          ? "正在对齐目标期刊规范与术语表转化为可编译学术英文 LaTeX..."
          : userInstruction
            ? "正在严格按照您的润色命令优化中文表达..."
            : "正在按高水平学术规范直接润色中文表达...",
    );
  }
  if (footer) {
    footer.hidden = true;
    footer.innerHTML = "";
  }
  applyMdAiStudioGeometry(snap);

  try {
    const activeTex =
      state.activeScope === "paper" && /\.tex$/i.test(state.activeFile || "")
        ? state.activeFile
        : pickDefaultEntryTex();

    const res = await fetch("/api/draft/transform", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        text: snap.text,
        inputKind,
        context: snap.context || undefined,
        enclosingHeading: snap.enclosingHeading || undefined,
        sourceFile: snap.sourceFile || undefined,
        activeTex: activeTex || undefined,
        sourceKind: snap.sourceKind || "other",
        userInstruction: userInstruction || undefined,
        modelSpec: getEffectiveRoleSpec("suggest"),
        allowOfflineFallback: true,
      }),
    });
    const data = await res.json();
    if (zhDraftBridgeState.runSerial !== run) return;
    if (!res.ok || !data.ok) throw Error(data.error || "生成失败");
    refreshSchedulerOverview(false);

    const options = Array.isArray(data.options) && data.options.length ? data.options : [];
    const targets = data.targets || {};
    zhDraftBridgeState.lastTargets = targets;
    let selectedIdx = 0;
    const isTranslate = action === "translate_en";

    const cardsHtml = options
      .map((opt, idx) => {
        const fc = opt.factCheck || { ok: true, warnings: [] };
        const badgeHtml = fc.ok
          ? '<span class="zh-fact-pill ok" title="公式、引用锚点、数值与正负号核对一致">✓ 事实与公式守恒</span>'
          : '<span class="zh-fact-pill warn" title="' +
            escapeHtml((fc.warnings || []).join("；")) +
            '">⚠ ' +
            escapeHtml((fc.warnings || [])[0] || "请核对数值与引用") +
            "</span>";
        return (
          '<div class="opt-card' +
          (idx === 0 ? " selected" : "") +
          '" data-zh-idx="' +
          idx +
          '">' +
          '<div class="opt-head">' +
          '<input type="radio" name="zhOptRadio" value="' +
          idx +
          '"' +
          (idx === 0 ? " checked" : "") +
          ' style="margin:0;accent-color:var(--accent);" />' +
          "<span>" +
          escapeHtml(opt.title || "方案 " + (idx + 1)) +
          "</span>" +
          badgeHtml +
          '<div class="spacer"></div>' +
          (action === "assist_write"
            ? '<button type="button" class="mini-btn ghost zh-opt-to-polish" data-topolish-idx="' +
              idx +
              '" title="将此生成稿送入「2. 中文润色」继续精修">润色 →</button>'
            : "") +
          (!isTranslate
            ? '<button type="button" class="mini-btn ghost zh-opt-to-en" data-toen-idx="' +
              idx +
              '" title="以此版中文继续翻译为学术英文 LaTeX">译英文 →</button>'
            : "") +
          '<button type="button" class="mini-btn ghost zh-opt-copy" data-copy-idx="' +
          idx +
          '">复制</button>' +
          '<button type="button" class="mini-btn ghost zh-opt-edit" data-edit-idx="' +
          idx +
          '">微调</button>' +
          "</div>" +
          (opt.rationale ? '<div class="opt-rationale">' + escapeHtml(opt.rationale) + "</div>" : "") +
          '<pre class="zh-opt-preview" data-zh-prev="' +
          idx +
          '">' +
          escapeHtml(opt.text || "") +
          "</pre>" +
          '<textarea class="opt-latex zh-opt-ta" data-zh-ta="' +
          idx +
          '" style="display:none;" rows="4" spellcheck="false">' +
          escapeHtml(opt.text || "") +
          "</textarea>" +
          "</div>"
        );
      })
      .join("");

    const insUi = renderThreeWayInsertionControlsHtml(targets, action, snap);
    const modelTag = data.modelLabel || data.agent || "";

    stage.innerHTML =
      '<div class="md-ai-diag-bar">' +
      (modelTag ? '<span class="fr-cat-pill">' + escapeHtml(modelTag) + "</span> " : "") +
      escapeHtml(data.diagnosis || "") +
      "</div>" +
      suggestionUsage(data) +
      (data.guideCount > 0
        ? '<div class="guide-source">' +
          escapeHtml(data.guideJournal || "目标期刊") +
          " · 已参考期刊写作指南（" +
          Number(data.guideCount) +
          " 篇样本）</div>"
        : "") +
      '<div id="zhOptCardsBox">' +
      cardsHtml +
      "</div>" +
      insUi.html;

    footer.hidden = false;
    footer.innerHTML =
      '<button type="button" id="mdAiRegenBtn" class="ghost" title="按上方提示词/命令重新生成候选">重新生成 ↻</button>' +
      '<div class="spacer"></div>' +
      '<button type="button" id="zhPreviewInsertBtn" class="ghost">预演位置</button>' +
      '<button type="button" id="zhConfirmInsertBtn" class="primary">确认应用 / 插入</button>';

    $("mdAiRegenBtn").onclick = () => void executeMdAiStudioTransform({ forceDefaultNoCmd });

    const cardEls = $("zhOptCardsBox").querySelectorAll(".opt-card");
    const selectIdx = (idx) => {
      selectedIdx = idx;
      cardEls.forEach((el, i) => {
        el.classList.toggle("selected", i === idx);
        const r = el.querySelector('input[type="radio"]');
        if (r) r.checked = i === idx;
      });
    };
    cardEls.forEach((el) => {
      el.addEventListener("click", (ev) => {
        if (ev.target.closest("button, textarea")) return;
        selectIdx(Number(el.dataset.zhIdx));
      });
    });

    $("zhOptCardsBox")
      .querySelectorAll(".zh-opt-edit")
      .forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const idx = Number(btn.dataset.editIdx);
          selectIdx(idx);
          const ta = $("zhOptCardsBox").querySelector('[data-zh-ta="' + idx + '"]');
          const prev = $("zhOptCardsBox").querySelector('[data-zh-prev="' + idx + '"]');
          const open = ta.style.display === "none";
          ta.style.display = open ? "block" : "none";
          if (prev) prev.style.display = open ? "none" : "block";
          btn.textContent = open ? "完成微调" : "微调";
          if (open) ta.focus();
        };
      });

    $("zhOptCardsBox")
      .querySelectorAll(".zh-opt-ta")
      .forEach((ta) => {
        ta.addEventListener("input", () => {
          const idx = Number(ta.dataset.zhTa);
          const prev = $("zhOptCardsBox").querySelector('[data-zh-prev="' + idx + '"]');
          if (prev) prev.textContent = ta.value;
        });
      });

    $("zhOptCardsBox")
      .querySelectorAll(".zh-opt-copy")
      .forEach((btn) => {
        btn.onclick = async (ev) => {
          ev.stopPropagation();
          const idx = Number(btn.dataset.copyIdx);
          const ta = $("zhOptCardsBox").querySelector('[data-zh-ta="' + idx + '"]');
          try {
            await navigator.clipboard.writeText(ta ? ta.value : options[idx]?.text || "");
            showToast("已复制到剪贴板", "ok", 1600);
          } catch {}
        };
      });

    $("zhOptCardsBox")
      .querySelectorAll(".zh-opt-to-polish")
      .forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const idx = Number(btn.dataset.topolishIdx);
          const ta = $("zhOptCardsBox").querySelector('[data-zh-ta="' + idx + '"]');
          const nextText = (ta ? ta.value : options[idx]?.text || "").trim();
          if (!nextText) return;
          openMdAiStudio({
            snap: { ...snap, text: nextText },
            mode: "polish_zh",
            autoRun: false,
          });
        };
      });

    $("zhOptCardsBox")
      .querySelectorAll(".zh-opt-to-en")
      .forEach((btn) => {
        btn.onclick = (ev) => {
          ev.stopPropagation();
          const idx = Number(btn.dataset.toenIdx);
          const ta = $("zhOptCardsBox").querySelector('[data-zh-ta="' + idx + '"]');
          const nextText = (ta ? ta.value : options[idx]?.text || "").trim();
          if (!nextText) return;
          openMdAiStudio({
            snap: { ...snap, text: nextText },
            mode: "translate_en",
            autoRun: true,
          });
        };
      });

    bindThreeWayInsertionEvents({
      getSelectedContent: () => {
        const ta = $("zhOptCardsBox")?.querySelector('[data-zh-ta="' + selectedIdx + '"]');
        return ta ? ta.value : options[selectedIdx]?.text || "";
      },
      getContentLang: () => {
        const chosen = options[selectedIdx];
        if (chosen?.lang === "en_latex" || chosen?.lang === "zh") return chosen.lang;
        return isTranslate ? "en_latex" : "zh";
      },
      snap,
      targets,
      initialTargetMode: insUi.defaultTarget,
      runId: run,
    });
  } catch (err) {
    if (zhDraftBridgeState.runSerial !== run) return;
    if (stage) {
      stage.innerHTML = '<div class="sug-issue">' + escapeHtml(err.message || String(err)) + "</div>";
    }
    if (footer) {
      footer.hidden = false;
      footer.innerHTML = '<button type="button" id="zhErrRetryBtn" class="primary">重试</button>';
      $("zhErrRetryBtn").onclick = () => void executeMdAiStudioTransform({ forceDefaultNoCmd });
    }
  } finally {
    if (zhDraftBridgeState.runSerial === run) {
      zhDraftBridgeState.busy = false;
      if (runBtn) runBtn.disabled = false;
    }
  }
}

// --- Drag & Resize Interactions for Morphing Floating Popup + Docked Sidebar Resizer ---
(() => {
  const studio = $("mdAiStudio");
  const hdr = $("mdAiHeader");
  const dockResizer = $("mdAiDockResizer");
  if (!studio || !hdr) return;

  let dragCtx = null;
  let floatResizeCtx = null;
  let dockResizeCtx = null;

  hdr.addEventListener("pointerdown", (e) => {
    if (
      e.button !== 0 ||
      !studio.classList.contains("is-floating") ||
      e.target.closest("button, select, input, textarea")
    )
      return;
    const r = studio.getBoundingClientRect();
    dragCtx = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origL: r.left,
      origT: r.top,
      w: r.width,
    };
    hdr.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  hdr.addEventListener("pointermove", (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.id) return;
    const nextL = Math.max(
      10 - dragCtx.w + 140,
      Math.min(window.innerWidth - 100, dragCtx.origL + (e.clientX - dragCtx.startX)),
    );
    const nextT = Math.max(
      8,
      Math.min(window.innerHeight - 64, dragCtx.origT + (e.clientY - dragCtx.startY)),
    );
    zhDraftBridgeState.floatX = Math.round(nextL);
    zhDraftBridgeState.floatY = Math.round(nextT);
    studio.style.left = zhDraftBridgeState.floatX + "px";
    studio.style.top = zhDraftBridgeState.floatY + "px";
  });

  const stopDrag = (e) => {
    if (!dragCtx || e.pointerId !== dragCtx.id) return;
    if (hdr.hasPointerCapture(e.pointerId)) hdr.releasePointerCapture(e.pointerId);
    dragCtx = null;
    saveMdAiPrefs();
  };
  hdr.addEventListener("pointerup", stopDrag);
  hdr.addEventListener("pointercancel", stopDrag);

  studio.querySelectorAll(".md-ai-float-resizer").forEach((handle) => {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !studio.classList.contains("is-floating")) return;
      const r = studio.getBoundingClientRect();
      floatResizeCtx = {
        id: e.pointerId,
        dir: handle.dataset.mdr || "se",
        startX: e.clientX,
        startY: e.clientY,
        origL: r.left,
        origT: r.top,
        origW: r.width,
        origH: r.height,
      };
      handle.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
    });

    handle.addEventListener("pointermove", (e) => {
      if (!floatResizeCtx || e.pointerId !== floatResizeCtx.id) return;
      const dx = e.clientX - floatResizeCtx.startX;
      const dy = e.clientY - floatResizeCtx.startY;
      const minW = 360;
      const minH = 260;
      const maxW = Math.max(minW, window.innerWidth - 16);
      const maxH = Math.max(minH, window.innerHeight - 16);
      let l = floatResizeCtx.origL;
      let w = floatResizeCtx.origW;
      let h = floatResizeCtx.origH;
      if (floatResizeCtx.dir.includes("e")) {
        w = Math.max(minW, Math.min(maxW, floatResizeCtx.origW + dx));
      }
      if (floatResizeCtx.dir.includes("w")) {
        const nextW = Math.max(minW, Math.min(maxW, floatResizeCtx.origW - dx));
        l = floatResizeCtx.origL + (floatResizeCtx.origW - nextW);
        w = nextW;
      }
      if (floatResizeCtx.dir.includes("s")) {
        h = Math.max(minH, Math.min(maxH, floatResizeCtx.origH + dy));
        zhDraftBridgeState.floatH = Math.round(h);
        studio.style.height = zhDraftBridgeState.floatH + "px";
      }
      zhDraftBridgeState.floatX = Math.round(l);
      zhDraftBridgeState.floatW = Math.round(w);
      studio.style.left = zhDraftBridgeState.floatX + "px";
      studio.style.width = zhDraftBridgeState.floatW + "px";
    });

    const endFloatResize = (e) => {
      if (!floatResizeCtx || e.pointerId !== floatResizeCtx.id) return;
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      floatResizeCtx = null;
      saveMdAiPrefs();
    };
    handle.addEventListener("pointerup", endFloatResize);
    handle.addEventListener("pointercancel", endFloatResize);
  });

  if (dockResizer) {
    dockResizer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !studio.classList.contains("is-docked")) return;
      dockResizeCtx = {
        id: e.pointerId,
        startX: e.clientX,
        origW: studio.getBoundingClientRect().width,
      };
      dockResizer.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    dockResizer.addEventListener("pointermove", (e) => {
      if (!dockResizeCtx || e.pointerId !== dockResizeCtx.id) return;
      const dx = dockResizeCtx.startX - e.clientX;
      const nextW = Math.max(330, Math.min(720, Math.round(dockResizeCtx.origW + dx)));
      zhDraftBridgeState.dockWidth = nextW;
      studio.style.width = nextW + "px";
      updateLineNumbers();
    });
    const endDockResize = (e) => {
      if (!dockResizeCtx || e.pointerId !== dockResizeCtx.id) return;
      if (dockResizer.hasPointerCapture(e.pointerId)) dockResizer.releasePointerCapture(e.pointerId);
      dockResizeCtx = null;
      saveMdAiPrefs();
    };
    dockResizer.addEventListener("pointerup", endDockResize);
    dockResizer.addEventListener("pointercancel", endDockResize);
  }
})();

// --- Wire Studio Controls & Multi-Surface Selection Listeners ---
$("selActionMenu")?.addEventListener("mousedown", (e) => {
  if (e.target.closest("#selZhActions")) {
    e.preventDefault();
  }
});

if ($("selAiAssistBtn")) {
  $("selAiAssistBtn").onclick = (e) => {
    e.stopPropagation();
    const snap = zhDraftBridgeState.activeSnap;
    if (snap) openMdAiStudio({ snap, autoRun: false });
  };
}
if ($("selZhSaveOutlineBtn")) {
  $("selZhSaveOutlineBtn").onclick = (e) => {
    e.stopPropagation();
    const snap = zhDraftBridgeState.activeSnap;
    if (snap) void openDirectSaveToOutlineInStudio(snap);
  };
}
if ($("selZhCopyBtn")) {
  $("selZhCopyBtn").onclick = async (e) => {
    e.stopPropagation();
    const text = zhDraftBridgeState.activeSnap?.text || currentSelectionCtx.text || "";
    try {
      await navigator.clipboard.writeText(text);
      hideSelectionPopovers();
      showToast("已复制选中文字", "ok", 1500);
    } catch {
      showToast("请按 Ctrl + C 复制", "warn", 1800);
    }
  };
}

if ($("mdAiDockToggleBtn")) {
  $("mdAiDockToggleBtn").onclick = () => {
    zhDraftBridgeState.docked = !zhDraftBridgeState.docked;
    saveMdAiPrefs();
    applyMdAiStudioGeometry(zhDraftBridgeState.activeSnap);
    showToast(
      zhDraftBridgeState.docked
        ? "已切换为右侧停靠侧边栏（划词选句将自动同步至侧边栏）"
        : "已切换为可自由拖拽与缩放的浮动弹窗",
      "ok",
      2200,
    );
  };
}
if ($("mdAiCloseBtn")) {
  $("mdAiCloseBtn").onclick = closeMdAiStudio;
}
if ($("mdAiEditQuoteBtn")) {
  $("mdAiEditQuoteBtn").onclick = () => {
    const prev = $("mdAiQuotePreview");
    const inp = $("mdAiQuoteInput");
    if (!prev || !inp) return;
    const editing = inp.hidden;
    inp.hidden = !editing;
    prev.hidden = editing;
    $("mdAiEditQuoteBtn").textContent = editing ? "完成选段编辑" : "编辑选段";
    if (editing) {
      inp.focus();
    } else if (zhDraftBridgeState.activeSnap && inp.value.trim()) {
      zhDraftBridgeState.activeSnap = {
        ...zhDraftBridgeState.activeSnap,
        text: inp.value.trim(),
        rawSelection: inp.value.trim(),
        selectionStart: undefined,
        selectionEnd: undefined,
      };
      prev.textContent = zhDraftBridgeState.activeSnap.text;
    }
  };
}

document.querySelectorAll("#mdAiModeSeg button").forEach((btn) => {
  btn.onclick = () => {
    const nextMode = btn.dataset.mdaimode || "assist_write";
    const curMode = zhDraftBridgeState.activeMode;
    if ($("mdAiCommandInput")) {
      zhDraftBridgeState.draftCommands[curMode] = $("mdAiCommandInput").value;
    }
    zhDraftBridgeState.activeMode = nextMode;
    saveMdAiPrefs();
    syncMdAiModeComposerUI();
    $("mdAiCommandInput")?.focus();
  };
});

if ($("mdAiCommandInput")) {
  $("mdAiCommandInput").addEventListener("input", () => {
    zhDraftBridgeState.draftCommands[zhDraftBridgeState.activeMode] = $("mdAiCommandInput").value;
    syncMdAiRunButtonsState();
  });
  $("mdAiCommandInput").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void executeMdAiStudioTransform({ forceDefaultNoCmd: false });
    }
  });
}

if ($("mdAiRunBtn")) {
  $("mdAiRunBtn").onclick = () => void executeMdAiStudioTransform({ forceDefaultNoCmd: false });
}
if ($("mdAiDefaultPolishBtn")) {
  $("mdAiDefaultPolishBtn").onclick = () => void executeMdAiStudioTransform({ forceDefaultNoCmd: true });
}

document.addEventListener("keydown", (e) => {
  if (
    e.key === "Escape" &&
    zhDraftBridgeState.studioOpen &&
    !zhDraftBridgeState.docked &&
    !document.querySelector("dialog[open], .modal-backdrop.open")
  ) {
    closeMdAiStudio();
  }
});

window.addEventListener("resize", () => {
  if (zhDraftBridgeState.studioOpen) applyMdAiStudioGeometry(zhDraftBridgeState.activeSnap);
});

$("editor")?.addEventListener("mouseup", (e) => {
  setTimeout(() => handleEditorChineseSelection(e), 15);
});
$("editor")?.addEventListener("keyup", (e) => {
  if (state.activeScope === "paper" && /\.tex$/i.test(state.activeFile || "")) {
    zhDraftBridgeState.lastTexCursor = {
      file: state.activeFile,
      offset: $("editor").selectionStart || 0,
    };
  }
  if (e.shiftKey || ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "End", "Home"].includes(e.key)) {
    setTimeout(() => handleEditorChineseSelection(null), 20);
  }
});

["idChatFeed", "aiFeed"].forEach((feedId) => {
  $(feedId)?.addEventListener("mouseup", () => {
    setTimeout(() => handleChatFeedChineseSelection($(feedId)), 20);
  });
});
