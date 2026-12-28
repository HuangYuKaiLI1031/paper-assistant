// --- Interactive PDF Viewer ---
const pdfLayoutMap = Object.create(null);
const pdfObservers = new WeakMap();
const pdfRequests = new WeakMap();
const pdfResizeObserver = new ResizeObserver((entries) => {
  for (const entry of entries) {
    const card = entry.target;
    const baseW = Number(card.dataset.baseWidth) || 612;
    const renderedW = entry.contentRect.width;
    if (renderedW > 0) {
      card.style.setProperty("--pdf-scale", (renderedW / baseW).toFixed(4));
    }
  }
});

function setPreviewMode(mode) {
  state.previewMode = mode;
  $("tabPdf").classList.toggle("active", mode === "pdf");
  $("tabMd").classList.toggle("active", mode === "md");
  $("tabImg").classList.toggle("active", mode === "img");
  const showInteractive = mode === "pdf" && !state.rawPdfMode;
  const showRaw = mode === "pdf" && state.rawPdfMode;
  $("pdfSelectionModes").hidden = !showInteractive;
  if ($("togglePdfReviewMarksBtn")) $("togglePdfReviewMarksBtn").hidden = !showInteractive;
  if (!showInteractive) resetPdfSelection($("pdfInteractiveView"));
  $("pdfInteractiveView").style.display = showInteractive ? "flex" : "none";
  $("pdfFrame").style.display = showRaw ? "block" : "none";
  $("mdPreview").style.display = mode === "md" ? "block" : "none";
  $("imgPreview").style.display = mode === "img" ? "flex" : "none";

  const pdfCtrlDisplay = mode === "pdf" ? "inline-flex" : "none";
  $("pdfSelect").style.display = mode === "pdf" ? "inline-block" : "none";
  if ($("pdfColumnModeSelect")) {
    $("pdfColumnModeSelect").style.display = showInteractive ? "inline-block" : "none";
  }
  $("imgSelect").style.display = mode === "img" ? "inline-block" : "none";
  $("openFigLightboxBtn").style.display = mode === "img" ? "inline-flex" : "none";
  $("pdfZoomGroup").style.display = showInteractive ? "inline-flex" : "none";
  $("toggleRawPdfBtn").style.display = pdfCtrlDisplay;
  $("toggleRawPdfBtn").classList.toggle("toggle-on", state.rawPdfMode);
  $("refreshPdfBtn").style.display = pdfCtrlDisplay;
  $("popoutPdfBtn").style.display = pdfCtrlDisplay;
  if (mode === "md") {
    $("mdPreview").innerHTML = renderMarkdown($("editor").value);
  } else if (mode === "img" && !state.activeImage) {
    const figCandidates = getPreviewableFigureFiles();
    if (figCandidates.length) openFigurePreview(figCandidates[0], "paper", false);
  }
}

function detachPdfViewer(box) {
  resetPdfSelection(box);
  viewerIndexes.delete(box);
  box.classList.remove("pdf-pick-ready");
  pdfRequests.delete(box);
  pdfObservers.get(box)?.disconnect();
  pdfObservers.delete(box);
  box.querySelectorAll(".pdf-page-card").forEach((c) => pdfResizeObserver.unobserve(c));
  box.dataset.loadedPdf = "";
  box.replaceChildren();
}

async function renderInteractivePdfInto(containerId, relPath, forceReload = false) {
  const box = $(containerId);
  if (relPath && !forceReload && box.dataset.loadedPdf === relPath && pdfLayoutMap[relPath]) {
    applyZoomToContainer(box);
    return;
  }
  detachPdfViewer(box);
  if (!relPath) {
    if (containerId !== "pdfInteractiveView") {
      box.innerHTML = '<div class="empty-hint">暂无 PDF 文件，点击顶部「编译 PDF」生成。</div>';
      return;
    }
    const hasTex = Array.isArray(state.texFiles) && state.texFiles.length > 0;
    box.innerHTML =
      '<div class="pdf-empty-welcome">' +
      '<div class="pew-badge">交互式论文预览画布</div>' +
      "<h4>暂无 PDF 文件 · 编译后即可在此单击选句润色、批注与反查源码</h4>" +
      "<p>" +
      (hasTex
        ? "当前项目已载入 LaTeX 源码。点击顶部「编译 PDF」（或按 Ctrl+Enter）即可生成高分辨率可划词预览。"
        : "从零开启新论文？推荐先通过「论文构思」5 步多轮对话锁定方向与图表大纲，再一键落盘可编译 LaTeX 骨架。") +
      "</p>" +
      '<div class="pew-steps">' +
      '<div class="pew-step"><b>① 论文构思</b><span>多轮对话定方向、假设翻转与核心图表</span></div>' +
      '<div class="pew-step"><b>② 编写制表</b><span>模块化 .tex、三线表与各节写作锦囊</span></div>' +
      '<div class="pew-step"><b>③ 编译预览</b><span>Ctrl+Enter 离线编译，缺字自动诊断</span></div>' +
      '<div class="pew-step"><b>④ 选句精修</b><span>PDF 单击选句直接润色、审阅或定位源码</span></div>' +
      "</div>" +
      '<div class="pew-actions">' +
      '<button type="button" class="primary" data-pew-act="ideation">💡 多轮对话构思新论文</button>' +
      (hasTex
        ? '<button type="button" data-pew-act="compile">▶ 编译主稿 PDF (Ctrl+Enter)</button>' +
          '<button type="button" class="ghost" data-pew-act="guides">📖 章节写作与绘图锦囊</button>'
        : '<button type="button" data-pew-act="starter-en">📄 创建英文示例</button>' +
          '<button type="button" data-pew-act="starter-zh">🀄 创建中文示例 (XeLaTeX)</button>') +
      "</div></div>";
    box.querySelectorAll("button[data-pew-act]").forEach((btn) => {
      btn.onclick = () => {
        const act = btn.dataset.pewAct;
        if (act === "ideation" && typeof setWorkspaceTaskMode === "function") {
          setWorkspaceTaskMode("ideation");
        } else if (act === "compile") {
          $("compileBtn")?.click();
        } else if (act === "guides" && typeof openAcademicGuidesModal === "function") {
          void openAcademicGuidesModal("all", "");
        } else if (act === "starter-en") {
          $("starterEnBtn")?.click();
        } else if (act === "starter-zh") {
          $("starterZhBtn")?.click();
        }
      };
    });
    return;
  }
  const request = Symbol();
  pdfRequests.set(box, request);
  box.innerHTML =
    '<div style="width:88%;max-width:680px;padding:28px;background:var(--panel);border-radius:10px;border:1px solid var(--border);margin-top:20px;">' +
    '<div class="skeleton-bar" style="width:45%;height:18px;"></div>' +
    '<div class="skeleton-bar" style="width:85%;"></div>' +
    '<div class="skeleton-bar" style="width:72%;"></div>' +
    "</div>";
  try {
    const colMode = state.pdfColumnMode || "auto";
    const res = await fetch(
      "/api/pdf/layout?path=" +
        encodeURIComponent(relPath) +
        "&columnMode=" +
        encodeURIComponent(colMode) +
        "&t=" +
        Date.now(),
    );
    if (!res.ok) throw new Error("PDF 页面解析失败");
    const docLayout = await res.json();
    if (pdfRequests.get(box) !== request) return;
    pdfLayoutMap[relPath] = docLayout;
    for (const old of Object.keys(pdfLayoutMap))
      if (![state.activePdf, state.cmpPdf, relPath].includes(old)) delete pdfLayoutMap[old];
    const draw = new WeakMap();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const layer = entry.target.querySelector(".pdf-text-layer");
          if (entry.isIntersecting) {
            if (layer && !layer.childElementCount) draw.get(entry.target)?.();
          } else if (layer && !layer.contains(window.getSelection()?.anchorNode)) layer.replaceChildren();
        }
      },
      { root: box, rootMargin: "100% 0px" },
    );
    pdfObservers.set(box, observer);
    box.dataset.loadedPdf = relPath;
    attachPdfIndex(box, docLayout);
    box.innerHTML = "";

    for (const p of docLayout.pages || []) {
      const card = document.createElement("div");
      card.className = "pdf-page-card";
      card.dataset.page = String(p.page);
      card.dataset.baseWidth = String(p.width);
      card.style.aspectRatio = p.width + " / " + p.height;
      card.style.width = Math.round(94 * state.pdfZoom) + "%";

      const img = document.createElement("img");
      img.className = "pdf-page-img";
      img.loading = "lazy";
      img.draggable = false;
      img.alt = "Page " + p.page;
      img.src = assetUrl(
        "/api/pdf/page-image?path=" +
          encodeURIComponent(relPath) +
          "&page=" +
          p.page +
          "&k=" +
          encodeURIComponent(docLayout.cacheKey),
      );

      const textLayer = document.createElement("div");
      textLayer.className = "pdf-text-layer";
      textLayer.dataset.page = String(p.page);
      textLayer.dataset.pdf = relPath;

      img.onerror = () => {
        img.alt = "此页未载入，PDF 可能已更新，请刷新";
      };
      draw.set(card, () => {
        const frag = document.createDocumentFragment();
        for (const w of p.words || []) {
          const span = document.createElement("span");
          span.className = "pdf-word";
          span.style.left = ((w.x / p.width) * 100).toFixed(3) + "%";
          span.style.top = ((w.y / p.height) * 100).toFixed(3) + "%";
          span.style.width = ((w.w / p.width) * 100).toFixed(3) + "%";
          span.style.height = ((w.h / p.height) * 100).toFixed(3) + "%";
          span.style.setProperty("--wh", String(w.h));
          span.textContent = w.t + (w.eol ? "\n" : w.join ? "" : " ");
          frag.appendChild(span);
        }
        textLayer.appendChild(frag);
      });

      const annotLayer = document.createElement("div");
      annotLayer.className = "pdf-annot-layer";
      annotLayer.dataset.page = String(p.page);
      annotLayer.dataset.pdf = relPath;

      const badge = document.createElement("div");
      badge.className = "pdf-page-badge";
      const meta = p.layoutMeta;
      const metaTag =
        meta && meta.layoutKind === "sparse_two_column"
          ? " · 稀疏双栏(中)"
          : meta && meta.confidence === "low"
            ? " · 低置信分栏"
            : meta && meta.layoutKind === "mixed_spanning" && meta.confidence === "medium"
              ? " · 跨栏混排"
              : "";
      badge.textContent = p.page + " / " + docLayout.pageCount + metaTag;
      if (meta?.note) badge.title = meta.note;

      card.appendChild(img);
      card.appendChild(annotLayer);
      card.appendChild(textLayer);
      card.appendChild(badge);
      box.appendChild(card);
      pdfResizeObserver.observe(card);
      observer.observe(card);
    }
    renderPdfAnnotationHighlights();
  } catch (err) {
    if (pdfRequests.get(box) !== request) return;
    detachPdfViewer(box);
    box.innerHTML =
      '<div class="empty-hint" style="color:var(--err);">加载交互式 PDF 失败：' +
      escapeHtml(String(err)) +
      "</div>";
  }
}

function applyZoomToContainer(box) {
  const pct = Math.round(94 * state.pdfZoom) + "%";
  $("pdfZoomResetBtn").textContent = Math.round(state.pdfZoom * 100) + "%";
  box.querySelectorAll(".pdf-page-card").forEach((c) => {
    c.style.width = pct;
  });
}

// Smooth Ctrl + Mouse Wheel PDF Zoom
["pdfInteractiveView", "cmpPdfInteractiveView"].forEach((id) => {
  $(id).addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.08 : -0.08;
        state.pdfZoom = Math.max(0.55, Math.min(2.2, Number((state.pdfZoom + delta).toFixed(2))));
        applyZoomToContainer($("pdfInteractiveView"));
        applyZoomToContainer($("cmpPdfInteractiveView"));
      }
    },
    { passive: false },
  );
});

async function setCompareMode(mode) {
  state.cmpMode = mode;
  $("cmpPickMode").hidden = mode !== "pdf";
  if (mode !== "pdf") resetPdfSelection($("cmpPdfInteractiveView"));
  $("cmpTabPdf").classList.toggle("active", mode === "pdf");
  $("cmpTabMd").classList.toggle("active", mode === "md");
  $("cmpPdfInteractiveView").style.display = mode === "pdf" ? "flex" : "none";
  $("cmpPdfFrame").style.display = "none";
  $("cmpMdPreview").style.display = mode === "md" ? "block" : "none";
  $("cmpPdfSelect").style.display = mode === "pdf" ? "inline-block" : "none";
  $("cmpMdSelect").style.display = mode === "md" ? "inline-block" : "none";
  $("cmpPopoutBtn").style.display = mode === "pdf" ? "inline-flex" : "none";

  if (mode === "pdf") {
    if (!state.cmpPdf && state.pdfFiles.length) {
      const second = state.pdfFiles.find((f) => f !== state.activePdf) || state.pdfFiles[0];
      openComparePdf(second);
    } else if (state.cmpPdf) {
      await renderInteractivePdfInto("cmpPdfInteractiveView", state.cmpPdf, false);
    }
  } else {
    if (!state.cmpMd && state.mdFiles.length) state.cmpMd = state.mdFiles[0];
    if (state.cmpMd) await loadCompareMarkdown(state.cmpMd);
    else $("cmpMdPreview").innerHTML = "<p style='color:var(--muted);'>当前目录下没有 Markdown 文件。</p>";
  }
}

function openComparePdf(relPath) {
  if (!relPath) return;
  state.cmpPdf = relPath;
  renderInteractivePdfInto("cmpPdfInteractiveView", relPath, true);
  renderLists();
}

async function loadCompareMarkdown(relPath) {
  if (!relPath) return;
  state.cmpMd = relPath;
  const res = await fetch("/api/file?scope=paper&path=" + encodeURIComponent(relPath));
  if (!res.ok) return;
  const data = await res.json();
  $("cmpMdPreview").innerHTML = renderMarkdown(data.content || "");
  renderLists();
}

function popoutPdf(relPath) {
  if (!relPath) return;
  window.open(
    assetUrl("/pdf/" + relPath.split("/").map(encodeURIComponent).join("/") + "?t=" + Date.now()),
    "_blank",
    "noopener,width=980,height=1100",
  );
}

if ($("pdfColumnModeSelect")) {
  $("pdfColumnModeSelect").value = state.pdfColumnMode || "auto";
  $("pdfColumnModeSelect").addEventListener("change", () => {
    state.pdfColumnMode = $("pdfColumnModeSelect").value || "auto";
    if (state.activePdf && state.previewMode === "pdf" && !state.rawPdfMode) {
      renderInteractivePdfInto("pdfInteractiveView", state.activePdf, true);
    }
    if (layout.showCompare && state.cmpPdf && state.cmpMode === "pdf") {
      renderInteractivePdfInto("cmpPdfInteractiveView", state.cmpPdf, true);
    }
  });
}
