// --- Figure Preview, Context Localization & Fullscreen Multi-Region Visual Annotation Studio ---
let lbState = {
  figurePath: "",
  scope: "paper",
  generation: 0,
  submitting: false,
  context: null,
  tool: "rect", // "rect" | "ellipse" | "pan"
  zoom: 1.0,
  baseWidthPx: 920,
  selectedAnnId: "",
  drawing: null,
  panning: null,
};

function getFigureAssetUrl(relPath, scope = "paper") {
  return assetUrl(
    "/api/asset?scope=" +
      encodeURIComponent(scope) +
      "&path=" +
      encodeURIComponent(relPath) +
      "&t=" +
      Date.now(),
  );
}

function getAnnsForFigure(figPath) {
  if (!figPath) return [];
  if (!Array.isArray(figureAnnotationsMap[figPath])) {
    figureAnnotationsMap[figPath] = [];
  }
  return figureAnnotationsMap[figPath];
}

function describePosShort(a) {
  const cx = a.xPct + a.wPct / 2;
  const cy = a.yPct + a.hPct / 2;
  const v = cy < 33 ? "上方" : cy > 67 ? "下方" : "中部";
  const h = cx < 33 ? "偏左" : cx > 67 ? "偏右" : "居中";
  return (
    v +
    h +
    " (" +
    Math.round(a.xPct) +
    "%~" +
    Math.round(a.xPct + a.wPct) +
    "%, " +
    Math.round(a.yPct) +
    "%~" +
    Math.round(a.yPct + a.hPct) +
    "%)"
  );
}

function findSiblingFigureAsset(relPath, preferredExts) {
  if (!relPath) return "";
  const raw = String(relPath);
  const dotIdx = raw.lastIndexOf(".");
  const stem = (dotIdx > 0 ? raw.slice(0, dotIdx) : raw).toLowerCase();
  const all = [...(state.assetFiles || []), ...(state.pdfFiles || [])];
  for (const ext of preferredExts) {
    const hit = all.find((f) => f.toLowerCase() === stem + ext);
    if (hit) return hit;
  }
  return "";
}

async function openFigurePreview(relPath, scope = "paper", switchTab = true) {
  if (!relPath) return;
  state.activeImage = relPath;
  state.activeImageScope = scope;
  if (switchTab) {
    if (!layout.showPreview) {
      layout.showPreview = true;
      applyLayout();
    }
    setPreviewMode("img");
    selectPane("previewPane");
  }
  renderLists();

  const imgUrl = getFigureAssetUrl(relPath, scope);
  const annCount = getAnnsForFigure(relPath).length;
  const vecMaster = findSiblingFigureAsset(relPath, [".ai", ".svg", ".eps", ".pdf"]);
  $("imgCtxName").textContent =
    relPath + (vecMaster && vecMaster !== relPath ? " · 矢量源: " + vecMaster : "");
  $("imgZoomAnnotBtn").textContent = "放大与批注" + (annCount > 0 ? " (" + annCount + ")" : "");
  $("openFigLightboxBtn").textContent = "放大与批注" + (annCount > 0 ? " (" + annCount + ")" : "");

  $("imgStageBox").innerHTML =
    '<img src="' +
    imgUrl +
    '" alt="' +
    escapeHtml(relPath) +
    '" />' +
    '<div class="fig-zoom-hint">点击图片放大并圈选修改' +
    (annCount > 0 ? "（已有 " + annCount + " 处批注）" : "") +
    "</div>";
  $("imgStageBox").onclick = () => openFigureLightbox(relPath, scope);
  scheduleSnapshotSave();
}

$("imgZoomAnnotBtn").onclick = () =>
  state.activeImage && openFigureLightbox(state.activeImage, state.activeImageScope);
$("imgOpenInAiBtn").onclick = () => {
  const targetToOpen =
    findSiblingFigureAsset(state.activeImage, [".ai", ".svg", ".eps", ".pdf"]) || state.activeImage;
  if (targetToOpen) openAssetInIllustrator(targetToOpen);
};
$("imgCopyLatexBtn").onclick = async () => {
  if (!state.activeImage) return;
  const preferredInclude = findSiblingFigureAsset(state.activeImage, [".pdf", ".eps"]) || state.activeImage;
  const snippet = "\\includegraphics[width=0.9\\linewidth]{" + preferredInclude + "}";
  try {
    await navigator.clipboard.writeText(snippet);
    showToast("已复制 LaTeX 插图引用命令：" + snippet, "ok", 2200);
  } catch {}
};

// --- Fullscreen Lightbox & SVG Multi-Region Visual Annotator ---
function applyLightboxZoom() {
  const w = Math.round(lbState.baseWidthPx * lbState.zoom);
  $("lbCanvasWrap").style.width = w + "px";
  $("lbZoomFitBtn").textContent = Math.round(lbState.zoom * 100) + "%";
}

function setLightboxTool(tool) {
  lbState.tool = tool;
  document.querySelectorAll("#lbToolSeg button").forEach((b) => {
    b.classList.toggle("active", b.dataset.lbtool === tool);
    b.setAttribute("aria-pressed", String(b.dataset.lbtool === tool));
  });
  $("lbCanvasWrap").classList.toggle("draw-mode", tool !== "pan");
  $("lbCanvasWrap").classList.toggle("pan-mode", tool === "pan");
}

document.querySelectorAll("#lbToolSeg button").forEach((b) => {
  b.onclick = () => setLightboxTool(b.dataset.lbtool);
});

$("lbZoomOutBtn").onclick = () => {
  lbState.zoom = Math.max(0.35, Number((lbState.zoom - 0.15).toFixed(2)));
  applyLightboxZoom();
};
$("lbZoomInBtn").onclick = () => {
  lbState.zoom = Math.min(4.0, Number((lbState.zoom + 0.15).toFixed(2)));
  applyLightboxZoom();
};
$("lbZoomFitBtn").onclick = () => {
  lbState.zoom = 1.0;
  applyLightboxZoom();
};

$("lbStageScroll").addEventListener(
  "wheel",
  (e) => {
    if (e.ctrlKey || e.metaKey || lbState.tool === "pan") {
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.12 : -0.12;
      lbState.zoom = Math.max(0.35, Math.min(4.0, Number((lbState.zoom + delta).toFixed(2))));
      applyLightboxZoom();
    }
  },
  { passive: false },
);

function renderLightboxOverlays(draftShape = null) {
  const anns = getAnnsForFigure(lbState.figurePath);
  const svgParts = [];
  const pinParts = [];

  anns.forEach((a, idx) => {
    const num = idx + 1;
    a.index = num;
    const isSelected = a.id === lbState.selectedAnnId;
    const strokeCol = isSelected ? "#00877A" : "#E05749";
    const fillCol = isSelected ? "rgba(0, 135, 122, 0.12)" : "rgba(224, 87, 73, 0.1)";

    if (a.shape === "ellipse") {
      const cx = (a.xPct + a.wPct / 2).toFixed(2);
      const cy = (a.yPct + a.hPct / 2).toFixed(2);
      const rx = Math.max(0.5, a.wPct / 2).toFixed(2);
      const ry = Math.max(0.5, a.hPct / 2).toFixed(2);
      svgParts.push(
        '<ellipse cx="' +
          cx +
          '" cy="' +
          cy +
          '" rx="' +
          rx +
          '" ry="' +
          ry +
          '" fill="' +
          fillCol +
          '" stroke="' +
          strokeCol +
          '" stroke-width="0.45" vector-effect="non-scaling-stroke" style="stroke-width:2.5px;" />',
      );
    } else {
      svgParts.push(
        '<rect x="' +
          a.xPct.toFixed(2) +
          '" y="' +
          a.yPct.toFixed(2) +
          '" width="' +
          Math.max(0.8, a.wPct).toFixed(2) +
          '" height="' +
          Math.max(0.8, a.hPct).toFixed(2) +
          '" rx="0.6" fill="' +
          fillCol +
          '" stroke="' +
          strokeCol +
          '" style="stroke-width:2.5px;" vector-effect="non-scaling-stroke" />',
      );
    }

    pinParts.push(
      '<div class="lb-pin-badge' +
        (isSelected ? " active" : "") +
        '" data-pin-id="' +
        escapeHtml(a.id) +
        '" style="left:' +
        a.xPct.toFixed(2) +
        "%;top:" +
        a.yPct.toFixed(2) +
        '%;" title="' +
        escapeHtml(a.note || "批注 #" + num) +
        '">#' +
        num +
        "</div>",
    );
  });

  if (draftShape) {
    if (draftShape.shape === "ellipse") {
      const cx = (draftShape.xPct + draftShape.wPct / 2).toFixed(2);
      const cy = (draftShape.yPct + draftShape.hPct / 2).toFixed(2);
      svgParts.push(
        '<ellipse cx="' +
          cx +
          '" cy="' +
          cy +
          '" rx="' +
          (draftShape.wPct / 2).toFixed(2) +
          '" ry="' +
          (draftShape.hPct / 2).toFixed(2) +
          '" fill="rgba(245, 158, 11, 0.16)" stroke="#f59e0b" stroke-dasharray="4 3" style="stroke-width:2.2px;" vector-effect="non-scaling-stroke" />',
      );
    } else {
      svgParts.push(
        '<rect x="' +
          draftShape.xPct.toFixed(2) +
          '" y="' +
          draftShape.yPct.toFixed(2) +
          '" width="' +
          draftShape.wPct.toFixed(2) +
          '" height="' +
          draftShape.hPct.toFixed(2) +
          '" fill="rgba(245, 158, 11, 0.16)" stroke="#f59e0b" stroke-dasharray="4 3" style="stroke-width:2.2px;" vector-effect="non-scaling-stroke" />',
      );
    }
  }

  $("lbSvgOverlay").innerHTML = svgParts.join("");
  $("lbPinsLayer").innerHTML = pinParts.join("");

  $("lbPinsLayer")
    .querySelectorAll("[data-pin-id]")
    .forEach((pin) => {
      pin.onclick = (ev) => {
        ev.stopPropagation();
        lbState.selectedAnnId = pin.dataset.pinId;
        renderLightboxOverlays();
        renderLightboxAnnotList(pin.dataset.pinId);
      };
    });
}

function renderLightboxAnnotList(focusAnnId = "") {
  const anns = getAnnsForFigure(lbState.figurePath);
  $("lbAnnotCountTitle").textContent = "圈选区域 · " + anns.length;
  $("lbClearAnnotsBtn").hidden = !anns.length;
  if (state.activeImage === lbState.figurePath) {
    $("imgZoomAnnotBtn").textContent = "放大与批注" + (anns.length > 0 ? " (" + anns.length + ")" : "");
    $("openFigLightboxBtn").textContent = "放大与批注" + (anns.length > 0 ? " (" + anns.length + ")" : "");
  }

  // Quick-insert reference chips (#1, #2, #3...) above the overall textarea
  const chipsBox = $("lbPinQuickChips");
  if (chipsBox) {
    if (anns.length > 0) {
      chipsBox.innerHTML = anns
        .map((_, idx) => {
          const n = idx + 1;
          return (
            '<button type="button" class="mini-btn ghost" data-insert-pinref="#' +
            n +
            '" title="点击在总体要求框插入 #' +
            n +
            '" style="padding:1px 6px;font-size:11px;font-weight:700;">#' +
            n +
            "</button>"
          );
        })
        .join("");
      chipsBox.querySelectorAll("[data-insert-pinref]").forEach((b) => {
        b.onclick = () => {
          const ta = $("lbGlobalNoteInput");
          const token = b.dataset.insertPinref;
          const s = ta.selectionStart ?? ta.value.length;
          const e = ta.selectionEnd ?? ta.value.length;
          const needSpace = s > 0 && !/\s/.test(ta.value[s - 1]);
          const insertStr = (needSpace ? " " : "") + token + " ";
          ta.value = ta.value.slice(0, s) + insertStr + ta.value.slice(e);
          figureGlobalNotesMap[lbState.figurePath] = ta.value;
          ta.focus();
          ta.selectionStart = ta.selectionEnd = s + insertStr.length;
          scheduleSnapshotSave();
        };
      });
    } else {
      chipsBox.innerHTML = "";
    }
  }

  const box = $("lbAnnotList");
  if (!anns.length) {
    box.innerHTML =
      '<div class="lb-hint">在图上拖动即可圈选。每处可以单独写要求，也可以在下方用 #1、#2 一起说明。移动编组时请框住整个组。</div>';
    return;
  }
  box.innerHTML = anns
    .map((a, idx) => {
      a.index = idx + 1;
      const id = escapeHtml(a.id);
      return `<div class="lb-ann-item${a.id === lbState.selectedAnnId ? " active" : ""}" data-ann-card="${id}" title="${escapeHtml(describePosShort(a))}">
      <span class="lb-num-pill">#${a.index}</span>
      <input type="text" data-input-figann="${id}" value="${escapeHtml(a.note || "")}" aria-label="区域 #${a.index} 的修改要求" placeholder="此处怎么改（选填）">
      <button type="button" class="ghost" data-del-figann="${id}" title="删除圈选 #${a.index}" aria-label="删除圈选 #${a.index}">×</button>
    </div>`;
    })
    .join("");

  const syncSelectedCardVisual = (selId) => {
    lbState.selectedAnnId = selId;
    renderLightboxOverlays();
    box.querySelectorAll("[data-ann-card]").forEach((c) => {
      const isAct = c.dataset.annCard === selId;
      c.classList.toggle("active", isAct);
    });
  };

  box.querySelectorAll("[data-ann-card]").forEach((card) => {
    card.onclick = () => {
      if (lbState.selectedAnnId !== card.dataset.annCard) {
        syncSelectedCardVisual(card.dataset.annCard);
      }
    };
  });

  box.querySelectorAll("[data-del-figann]").forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation();
      const idToDel = btn.dataset.delFigann;
      figureAnnotationsMap[lbState.figurePath] = getAnnsForFigure(lbState.figurePath).filter(
        (x) => x.id !== idToDel,
      );
      if (lbState.selectedAnnId === idToDel) lbState.selectedAnnId = "";
      renderLightboxOverlays();
      renderLightboxAnnotList();
      scheduleSnapshotSave();
    };
  });

  box.querySelectorAll("[data-input-figann]").forEach((inp) => {
    inp.addEventListener("focus", () => {
      if (lbState.selectedAnnId !== inp.dataset.inputFigann) {
        syncSelectedCardVisual(inp.dataset.inputFigann);
      }
    });
    inp.addEventListener("input", () => {
      const hit = getAnnsForFigure(lbState.figurePath).find((x) => x.id === inp.dataset.inputFigann);
      if (hit) {
        hit.note = inp.value;
        scheduleSnapshotSave();
      }
    });
  });

  if (focusAnnId) {
    const targetInp = box.querySelector('[data-input-figann="' + focusAnnId + '"]');
    if (targetInp) {
      targetInp.focus();
      targetInp.scrollIntoView({ block: "nearest" });
    }
  }
}

// A captured pointer keeps drawing and panning consistent for mouse, touch and pen.
(() => {
  const wrap = $("lbCanvasWrap");
  const scroller = $("lbStageScroll");

  function fitFigureCanvas() {
    const img = $("lbImg");
    if (!scroller.clientWidth || !img.naturalHeight) return;
    lbState.baseWidthPx = Math.max(
      120,
      Math.floor(
        Math.min(
          scroller.clientWidth - 56,
          ((scroller.clientHeight - 56) * img.naturalWidth) / img.naturalHeight,
        ),
      ),
    );
    applyLightboxZoom();
  }
  new ResizeObserver(fitFigureCanvas).observe(scroller);
  $("lbImg").addEventListener("load", fitFigureCanvas);
  wrap.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0 || e.target.closest(".lb-pin-badge")) return;
    wrap.setPointerCapture(e.pointerId);
    if (lbState.tool === "pan") {
      lbState.panning = {
        startX: e.clientX,
        startY: e.clientY,
        scrollL: scroller.scrollLeft,
        scrollT: scroller.scrollTop,
      };
      e.preventDefault();
      return;
    }

    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x0 = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
    const y0 = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));
    lbState.drawing = { startX: x0, startY: y0, curX: x0, curY: y0, shape: lbState.tool };
    e.preventDefault();
  });

  wrap.addEventListener("pointermove", (e) => {
    if (!e.isPrimary) return;
    if (lbState.panning) {
      scroller.scrollLeft = lbState.panning.scrollL - (e.clientX - lbState.panning.startX);
      scroller.scrollTop = lbState.panning.scrollT - (e.clientY - lbState.panning.startY);
      return;
    }
    if (!lbState.drawing) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    lbState.drawing.curX = Math.max(0, Math.min(100, ((e.clientX - rect.left) / rect.width) * 100));
    lbState.drawing.curY = Math.max(0, Math.min(100, ((e.clientY - rect.top) / rect.height) * 100));

    const xPct = Math.min(lbState.drawing.startX, lbState.drawing.curX);
    const yPct = Math.min(lbState.drawing.startY, lbState.drawing.curY);
    const wPct = Math.abs(lbState.drawing.curX - lbState.drawing.startX);
    const hPct = Math.abs(lbState.drawing.curY - lbState.drawing.startY);
    renderLightboxOverlays({ shape: lbState.drawing.shape, xPct, yPct, wPct, hPct });
  });

  wrap.addEventListener("lostpointercapture", () => {
    lbState.panning = null;
    if (lbState.drawing) {
      lbState.drawing = null;
      renderLightboxOverlays();
    }
  });
  wrap.addEventListener("pointerup", (e) => {
    if (!e.isPrimary) return;
    if (lbState.panning) {
      lbState.panning = null;
      return;
    }
    if (!lbState.drawing) return;
    const d = lbState.drawing;
    lbState.drawing = null;

    let xPct = Math.min(d.startX, d.curX);
    let yPct = Math.min(d.startY, d.curY);
    let wPct = Math.abs(d.curX - d.startX);
    let hPct = Math.abs(d.curY - d.startY);

    // Even a quick click places a clean 8%x8% spotlight pin so single-click marking works too!
    if (wPct < 1.5 && hPct < 1.5) {
      xPct = Math.max(0, Math.min(92, d.startX - 4));
      yPct = Math.max(0, Math.min(92, d.startY - 4));
      wPct = 8;
      hPct = 8;
    } else if (wPct < 1.5) {
      // A drag directly along a vertical/horizontal line still needs a positive area.
      xPct = Math.max(0, Math.min(98.5, xPct + wPct / 2 - 0.75));
      wPct = 1.5;
    } else if (hPct < 1.5) {
      yPct = Math.max(0, Math.min(98.5, yPct + hPct / 2 - 0.75));
      hPct = 1.5;
    }

    const anns = getAnnsForFigure(lbState.figurePath);
    const newAnn = {
      id: "fann-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 5),
      index: anns.length + 1,
      shape: d.shape === "ellipse" ? "ellipse" : "rect",
      xPct: Number(xPct.toFixed(2)),
      yPct: Number(yPct.toFixed(2)),
      wPct: Number(wPct.toFixed(2)),
      hPct: Number(hPct.toFixed(2)),
      note: "",
    };
    anns.push(newAnn);
    lbState.selectedAnnId = newAnn.id;
    renderLightboxOverlays();
    renderLightboxAnnotList(newAnn.id);
    scheduleSnapshotSave();
  });
})();

function annotationStatus(message, error = false) {
  $("lbSourceStatus").textContent = message;
  $("lbSourceStatus").toggleAttribute("data-error", error);
  $("lbReloadBtn").hidden = !error;
}

function annotationBusy(busy) {
  lbState.submitting = busy;
  for (const id of ["lbCanvasWrap", "lbAnnotList", "lbPinQuickChips"]) $(id).inert = busy;
  for (const id of [
    "lbGlobalNoteInput",
    "lbClearAnnotsBtn",
    "lbOpenInAiBtn",
    "lbReloadBtn",
    "lbCloseBtn",
    "lbBindingSelect",
  ])
    if ($(id)) $(id).disabled = busy;
  for (const id of ["lbSubmitChatAgentBtn", "lbSubmitIllustratorBtn", "lbSaveMode"])
    $(id).disabled = busy || !lbState.context?.sourceVersion;
  if ($("lbSendToAgentChatBtn")) {
    $("lbSendToAgentChatBtn").disabled = busy || lbState.scope !== "paper";
  }
}

function renderLightboxFigureBinding(ctx) {
  const box = $("lbBindingBox");
  const sum = $("lbBindingSummary");
  const sel = $("lbBindingSelect");
  if (!box || !sum || !sel) return;
  if (!ctx) {
    box.style.display = "none";
    sel.hidden = true;
    sel.replaceChildren();
    return;
  }
  if (ctx.ambiguousBinding) {
    box.style.display = "flex";
    sum.innerHTML =
      '<span style="color:var(--warn);font-weight:700;">⚠ 检测到多候选图注绑定：</span>' +
      escapeHtml(ctx.ambiguityReason || "请先选择对应的分图与图注，避免误送错误图注给模型");
    sel.hidden = false;
    sel.replaceChildren(new Option("-- 请选择实际对应的子图与图注 --", ""));
    for (const c of ctx.candidateBindings || []) {
      const label =
        (c.panelId ? "图 " + c.panelId + " · " : "") +
        (c.label ? "[" + c.label + "] " : "") +
        (c.caption || "(无图注)").slice(0, 80);
      sel.add(new Option(label, c.id));
    }
    sel.add(new Option("不附带任何图注（仅按圈选要求修改）", "omit"));
    return;
  }
  sel.hidden = true;
  sel.replaceChildren();
  const occ = ctx.occurrences?.[0];
  if (!occ) {
    box.style.display = "none";
    return;
  }
  box.style.display = "flex";
  const parts = [];
  if (occ.panelId) {
    parts.push("<b>图 " + escapeHtml(occ.panelId) + (occ.isCrossColumn ? " (跨栏)" : "") + "</b>");
  }
  if (occ.caption) {
    parts.push((occ.subLetter ? "分图注: " : "图注: ") + escapeHtml(occ.caption.slice(0, 68)));
  }
  if (occ.parentCaption && occ.parentCaption !== occ.caption) {
    parts.push("总图注: " + escapeHtml(occ.parentCaption.slice(0, 48)));
  }
  const subCnt = ctx.subMentions?.length || 0;
  const parCnt = ctx.parentMentions?.length || 0;
  if (subCnt || parCnt) {
    parts.push("引用: 子图 " + subCnt + " / 总图 " + parCnt);
  } else if (ctx.proseMentions?.length) {
    parts.push("引用: " + ctx.proseMentions.length + " 处");
  }
  sum.innerHTML = parts.join(" · ");
}

function figureSaveHint(select, hint, paths) {
  for (const option of select.options) option.disabled = option.value !== "copy" && !paths;
  if (!paths) select.value = "copy";
  const mode = select.value;
  hint.toggleAttribute("data-alert", mode === "overwrite");
  hint.title = paths?.join("\n") || "";
  hint.textContent =
    mode === "copy"
      ? paths
        ? "生成新的 AI、PDF 和 PNG，原图保持不变。"
        : "仅另存副本。覆盖需要可安全替换的同名 AI 源稿。"
      : mode === "backup"
        ? "覆盖同名 AI、PDF 和 PNG，原文件备份至 tmp/backups/。"
        : "覆盖同名 AI、PDF 和 PNG，不留备份。";
}

function updateSaveMode() {
  figureSaveHint($("lbSaveMode"), $("lbSaveHint"), lbState.context?.overwritePaths);
}
$("lbSaveMode").onchange = updateSaveMode;

async function openFigureLightbox(relPath, scope = "paper") {
  if (lbState.submitting) {
    showToast("上一张图稿的修改方案仍在生成，请稍后再试", "warn");
    return;
  }
  const generation = ++lbState.generation;
  setLightboxTool("rect");
  lbState.figurePath = relPath;
  lbState.scope = scope;
  lbState.context = null;
  renderLightboxFigureBinding(null);
  $("lbSaveMode").value = "copy";
  $("lbSaveHint").textContent = "";
  lbState.selectedAnnId = "";
  lbState.zoom = 1.0;
  annotationBusy(false);
  annotationStatus("正在核对矢量源文件…");

  const stageW = Math.max(640, Math.min(1120, Math.round(window.innerWidth * 0.56)));
  lbState.baseWidthPx = stageW;
  applyLightboxZoom();

  $("lbFigTitle").textContent = relPath;
  $("lbFigTitle").title = relPath;
  const imgEl = $("lbImg");
  imgEl.src = getFigureAssetUrl(relPath, scope);
  $("lbGlobalNoteInput").value = figureGlobalNotesMap[relPath] || "";

  renderLightboxOverlays();
  renderLightboxAnnotList();
  $("figLightboxModal").classList.add("open");
  try {
    if (scope !== "paper") throw Error("关联代码目录中的图稿可全屏查看；如需圈选改图请先点同步入论文目录");
    const res = await fetch("/api/figure/context?path=" + encodeURIComponent(relPath));
    const data = await res.json();
    if (generation !== lbState.generation) return;
    if (!res.ok || !data.ok) throw Error(data.error || "无法核对图稿");
    if (!data.imageVersion) throw Error("插图文件已移动，请重新选择");
    await imgEl.decode();
    if (generation !== lbState.generation) return;
    lbState.context = data;
    renderLightboxFigureBinding(data.context);
    updateSaveMode();
    annotationBusy(lbState.submitting);
    if (!data.sourceVersion) {
      annotationStatus(
        "未找到同名 AI/SVG/EPS/矢量 PDF 源稿（可直接点下方「发给 Agent 改绘图脚本」或放入矢量源稿后重载）",
        true,
      );
      return;
    }
    annotationStatus("源稿 · " + data.context.masterVectorPath);
  } catch (err) {
    if (generation === lbState.generation)
      annotationStatus(
        err.name === "EncodingError"
          ? "无法预览图稿。请保存为兼容 PDF 的 AI，或将完整画板导出为同名 PNG，再重新载入。"
          : err.message,
        true,
      );
  }
}

$("lbReloadBtn").onclick = () => openFigureLightbox(lbState.figurePath, lbState.scope);

$("lbGlobalNoteInput").addEventListener("input", () => {
  if (lbState.figurePath) {
    figureGlobalNotesMap[lbState.figurePath] = $("lbGlobalNoteInput").value;
    scheduleSnapshotSave();
  }
});

$("lbCloseBtn").onclick = () => {
  if (lbState.submitting) return;
  ++lbState.generation;
  $("figLightboxModal").classList.remove("open");
};
$("lbOpenInAiBtn").onclick = () => {
  const target =
    lbState.context?.context.masterVectorPath ||
    findSiblingFigureAsset(lbState.figurePath, [".ai", ".svg", ".eps", ".pdf"]) ||
    lbState.figurePath;
  if (target) {
    $("figLightboxModal").classList.remove("open");
    openAssetInIllustrator(target);
  }
};
$("lbClearAnnotsBtn").onclick = () => {
  figureAnnotationsMap[lbState.figurePath] = [];
  lbState.selectedAnnId = "";
  renderLightboxOverlays();
  renderLightboxAnnotList();
  scheduleSnapshotSave();
};

// A plan and its proof are single-use handles. Previewing never requests a second plan.
async function reviewAnnotation(plan, saveMode, render) {
  const dialog = $("lbPlan"),
    select = $("lbPlanMode"),
    apply = $("lbPlanApply"),
    preview = $("lbPlanPreview"),
    cancel = $("lbPlanCancel"),
    image = $("lbPlanImage"),
    status = $("lbPlanStatus");
  select.replaceChildren(...[...$("lbSaveMode").options].map((o) => o.cloneNode(true)));
  select.value = saveMode;
  image.hidden = true;
  preview.hidden = false;
  status.textContent = "";
  status.removeAttribute("data-error");
  $("lbPlanTitle").textContent = "修改方案";
  $("lbPlanSummary").textContent = plan.summary;
  let paths = plan.overwritePaths;
  select.onchange = () => {
    figureSaveHint(select, $("lbPlanHint"), paths);
    apply.textContent = image.hidden ? "确认并修改" : select.selectedOptions[0].textContent;
  };
  select.onchange();
  let failure;
  const lock = (busy) => {
    for (const el of [cancel, apply, select, preview]) el.disabled = busy;
  };
  lock(false);
  dialog.oncancel = (e) => {
    if (cancel.disabled) e.preventDefault();
  };
  // Escape, browser dismissal and programmatic closes never authorize publication.
  let choice = "cancel";
  cancel.onclick = () => dialog.close();
  apply.onclick = () => {
    if (!["copy", "backup", "overwrite"].includes(select.value)) return;
    choice = select.value;
    dialog.close();
  };
  preview.onclick = async () => {
    lock(true);
    status.textContent = "正在 Illustrator 临时副本中生成预览…";
    try {
      const proof = await render();
      image.src = assetUrl("/api/illustrator/preview-image?previewId=" + encodeURIComponent(proof.previewId));
      await image.decode();
      image.hidden = false;
      preview.hidden = true;
      $("lbPlanTitle").textContent = "修改预览";
      status.textContent = paths && !proof.overwritePaths ? "图稿引用了同名导出文件，只能另存副本。" : "";
      paths = proof.overwritePaths;
      select.onchange();
    } catch (err) {
      failure = err;
      dialog.close();
    } finally {
      lock(false);
    }
  };
  try {
    await new Promise((resolve) => {
      dialog.onclose = resolve;
      dialog.showModal();
      cancel.focus();
    });
    if (failure) throw failure;
    return choice;
  } finally {
    image.removeAttribute("src");
    preview.onclick =
      apply.onclick =
      cancel.onclick =
      dialog.onclose =
      dialog.oncancel =
      select.onchange =
        null;
  }
}

async function requestAnnotationPlan(source, request) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch("/api/figure/apply-annotations", {
      method: "POST",
      body: JSON.stringify(request),
    });
    const data = await res.json();
    refreshSchedulerOverview(false);
    if (res.ok && data.ok) return data;
    if (
      attempt ||
      res.status !== 409 ||
      data.details?.code !== "FIGURE_UNSAVED" ||
      data.details.sourceVersion !== source.sourceVersion
    )
      throw Error(data.error || "生成方案失败");
    const accepted = await reviewDialog({
      title: "Illustrator 中有未保存的修改",
      note:
        data.error +
        "\n只能用上次保存的版本另存副本。若要包含当前修改，请返回 Illustrator 保存，再载入图稿核对圈选位置。",
      accept: "使用上次保存的版本",
      cancel: "返回批注",
    });
    if (!accepted) {
      annotationStatus("圈选和意见已保留。请先在 Illustrator 中保存，再重新载入图稿。", true);
      return;
    }
    request.useSavedVersion = source.sourceVersion;
    $("lbSaveMode").value = "copy";
    updateSaveMode();
  }
}

async function submitFigureVisualAnnotations(review) {
  const source = lbState.context;
  if (lbState.submitting || !source?.sourceVersion) return;
  const annotations = getAnnsForFigure(lbState.figurePath);
  const globalNote = $("lbGlobalNoteInput").value.trim();
  if (!globalNote && !annotations.some((a) => a.note?.trim())) {
    showToast("请在圈选区域或整体要求中写明想怎么改", "warn", 3200);
    $("lbGlobalNoteInput").focus();
    return;
  }
  let selectedBindingId;
  if (source.context?.ambiguousBinding) {
    selectedBindingId = $("lbBindingSelect")?.value || "";
    if (!selectedBindingId) {
      showToast("请先选择该图对应的分图与图注候选，未经选择不会向模型发送可能错误的图注", "warn", 3800);
      $("lbBindingSelect")?.focus();
      return;
    }
  }
  annotationBusy(true);
  annotationStatus("正在定位图稿中的对象并生成修改方案…");
  let handle;
  try {
    const plan = await requestAnnotationPlan(source, {
      figurePath: lbState.figurePath,
      mode: "illustrator",
      ...(selectedBindingId ? { selectedBindingId } : {}),
      annotations,
      globalNote: globalNote || undefined,
      agent: aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined,
      modelSpec: getEffectiveRoleSpec("illustrator"),
      sourcePath: source.context.masterVectorPath,
      sourceVersion: source.sourceVersion,
      imageVersion: source.imageVersion,
      overwriteVersion: source.overwriteVersion,
      previewSize: [$("lbImg").naturalWidth, $("lbImg").naturalHeight],
    });
    if (!plan) return;
    handle = plan.planId;
    if (!handle || plan.advanced || !plan.fromSavedFile || plan.sourceVersion !== source.sourceVersion)
      throw Error("图稿与方案不匹配，请重新载入图稿。");
    let saveMode = $("lbSaveMode").value;
    if (saveMode !== "copy" && !plan.overwritePaths) throw Error("无法安全覆盖，请重新核对源稿或另存副本。");
    let proof;
    const render = async () => {
      if (!proof) {
        annotationStatus("正在 Illustrator 临时副本中修改图稿…");
        proof = await runFigureStep("preview", handle);
        handle = proof.previewId;
      }
      return proof;
    };
    if (review) {
      annotationStatus("方案已生成，待确认。");
      saveMode = await reviewAnnotation(plan, saveMode, render);
      if (saveMode === "cancel") {
        annotationStatus("已取消，图稿未改动。圈选和意见已保留。");
        return;
      }
    }
    await render();
    if (saveMode !== "copy" && !proof.overwritePaths) {
      const copy = await reviewDialog({
        title: "无法覆盖图稿引用的文件",
        note: "该图稿使用了同名的链接文件。可以保留原图，将这次预览另存为副本。",
        accept: "另存副本",
        cancel: "返回批注",
      });
      if (!copy) {
        annotationStatus("图稿未改动。圈选和意见已保留。");
        return;
      }
      saveMode = "copy";
    }
    if (
      saveMode !== "copy" &&
      (!source.overwritePaths ||
        JSON.stringify(proof.overwritePaths) !== JSON.stringify(source.overwritePaths))
    )
      throw Error("待覆盖的文件已变化，请重新载入图稿。");
    annotationStatus("正在保存图稿…");
    let result;
    try {
      result = await runFigureStep("publish", handle, { saveMode });
    } catch (err) {
      if (saveMode === "copy" || !err.canSaveCopy) throw err;
      const copy = await reviewDialog({
        title: "无法覆盖原图",
        note: err.message + "。可直接另存当前预览。",
        accept: "另存副本",
        cancel: "返回批注",
      });
      if (!copy) {
        annotationStatus("图稿未改动。圈选和意见已保留。", true);
        return;
      }
      result = await runFigureStep("publish", handle, { saveMode: "copy" });
    }
    handle = null;
    if (result.overwritten) {
      figureAnnotationsMap[lbState.figurePath] = [];
      figureGlobalNotesMap[lbState.figurePath] = "";
      scheduleSnapshotSave();
    }
    $("figLightboxModal").classList.remove("open");
    const message =
      (result.overwritten ? "已覆盖 " : "已另存 ") +
      result.aiRelPath +
      (result.backupDir ? "，备份位于 " + result.backupDir : "");
    $("ilLastSummary").textContent = message;
    try {
      await loadInfo(false);
      await openFigurePreview(result.pngRelPath, "paper", true);
      showToast(
        result.warning ? message + "。" + result.warning : message,
        result.warning ? "warn" : "ok",
        5500,
      );
    } catch {
      showToast(message + "。界面未刷新，请重新载入工作台。", "warn", 6000);
    }
  } catch (err) {
    annotationStatus(
      err.name === "EncodingError" ? "预览加载失败，图稿未保存。" : err.message || String(err),
      true,
    );
  } finally {
    if (handle) await runFigureStep("discard", handle).catch(() => {});
    annotationBusy(false);
  }
}

$("lbSubmitIllustratorBtn").onclick = () => submitFigureVisualAnnotations(false);
$("lbSubmitChatAgentBtn").onclick = () => submitFigureVisualAnnotations(true);

if ($("lbSendToAgentChatBtn")) {
  $("lbSendToAgentChatBtn").onclick = async () => {
    if (lbState.submitting || lbState.scope !== "paper" || !lbState.figurePath) return;
    const annotations = getAnnsForFigure(lbState.figurePath);
    const globalNote = $("lbGlobalNoteInput").value.trim();
    if (!globalNote && !annotations.some((a) => a.note?.trim())) {
      showToast("请在圈选区域或整体要求中写明修改意见", "warn", 3200);
      $("lbGlobalNoteInput").focus();
      return;
    }
    let selectedBindingId;
    if (lbState.context?.context?.ambiguousBinding) {
      selectedBindingId = $("lbBindingSelect")?.value || "";
      if (!selectedBindingId) {
        showToast("请先选择该图对应的分图与图注候选", "warn", 3600);
        $("lbBindingSelect")?.focus();
        return;
      }
    }
    annotationBusy(true);
    annotationStatus("正在整理圈选坐标、图注与关联代码工程并发送给对话 Agent…");
    try {
      const res = await fetch("/api/figure/apply-annotations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          figurePath: lbState.figurePath,
          mode: "chat",
          ...(selectedBindingId ? { selectedBindingId } : {}),
          annotations,
          globalNote: globalNote || undefined,
          sessionId: aiState.activeSessionId || undefined,
          agent: aiState.selectedAgent !== "all" ? aiState.selectedAgent : undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "发送给对话 Agent 失败");
      $("figLightboxModal").classList.remove("open");
      switchAiSubTab("chat");
      if (!layout.showAi) toggleAiPane(true);
      if (data.sessionId) {
        aiState.activeSessionId = data.sessionId;
      }
      await loadAgentsAndSessions(true);
      showToast("已将图稿圈选位置、图注与代码库路径发送至对话 Agent", "ok", 3200);
    } catch (err) {
      annotationStatus(err.message || String(err), true);
    } finally {
      annotationBusy(false);
    }
  };
}
