function formatPathDisplay(rawPath, maxLen = 38) {
  const s = String(rawPath || "");
  if (!s || s.length <= maxLen) return s || "-";
  const sep = s.includes("\\") ? "\\" : "/";
  const parts = s.split(/[\\/]+/).filter(Boolean);
  if (parts.length >= 3) {
    const head = parts[0] + sep + parts[1];
    const tail = parts[parts.length - 1];
    const mid = head + sep + "…" + sep + tail;
    if (mid.length <= maxLen + 6) return mid;
  }
  const keepTail = Math.max(14, maxLen - 14);
  return s.slice(0, 12) + "…" + s.slice(-keepTail);
}

function renderWorkspaceSelect() {
  const sel = $("workspaceSelect");
  sel.innerHTML = "";
  for (const w of store.workspaces) {
    const opt = document.createElement("option");
    opt.value = w.id;
    opt.textContent = w.name;
    if (w.id === store.activeId) opt.selected = true;
    sel.appendChild(opt);
  }
}

async function deleteFileByPath(relPath, scope) {
  if (!relPath) return;
  const label = (scope === "code" ? "[关联代码] " : "[论文] ") + relPath;
  if (!(await guardDraft())) return;
  const check = await fetch("/api/file?stat=1&scope=" + scope + "&path=" + encodeURIComponent(relPath));
  const info = await check.json();
  if (!check.ok || !info.version) return showToast(info.error || "无法读取版本", "err");
  if (!window.confirm("备份后删除文件 " + label + " 吗？")) return;

  const res = await fetch("/api/file/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: relPath, scope, version: info.version }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    showToast("删除失败：" + (data.error || ""), "err");
    return;
  }
  if (state.activeFile === relPath && state.activeScope === scope && !state.isDirty) {
    state.activeFile = "";
    state.savedContent = "";
    $("editor").value = "";
    $("currentFile").textContent = "未选择文件";
    updateLineNumbers();
    updateDirtyState();
  }
  if (state.activePdf === relPath) {
    state.activePdf = "";
    $("pdfFrame").src = "about:blank";
    $("pdfInteractiveView").innerHTML = "";
  }
  showToast("已删除 " + relPath, "ok");
  await loadInfo(false);
}

function getDotClass(f) {
  const l = f.toLowerCase();
  if (l.endsWith(".tex") || l.endsWith(".bib") || l.endsWith(".cls") || l.endsWith(".sty")) return "tex";
  if (l.endsWith(".md")) return "md";
  if (l.endsWith(".pdf") && !isFigureFile(f)) return "pdf";
  if (isFigureFile(f)) return "img";
  return "";
}

const EXPLORER_FIG_DIR_RE =
  /(?:^|\/)(?:fig(?:ure)?s?|supplementary[_-]?fig(?:ure)?s?|supp[_-]?fig(?:ure)?s?|img|images|plots?|assets|graphics|illustrations?)\//i;
const EXPLORER_TABLE_TEX_RE = /(?:^|\/)tables?\/|(?:^|\/)table[_.\-0-9s]/i;

function isFigureFile(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const l = norm.toLowerCase();
  if (/\.(png|jpg|jpeg|svg|webp|gif|bmp|ai|eps|tif|tiff)$/.test(l)) return true;
  if (l.endsWith(".pdf")) {
    if (EXPLORER_FIG_DIR_RE.test(norm)) return true;
    const stem = l.slice(0, -4);
    const hasTex = (state.texFiles || []).some((t) => t.toLowerCase() === stem + ".tex");
    if (!hasTex) {
      const assets = state.assetFiles || [];
      if (
        assets.some((a) => {
          const al = a.toLowerCase();
          return (
            al === stem + ".ai" || al === stem + ".svg" || al === stem + ".eps" || al === stem + ".plot.json"
          );
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

function classifyExplorerPool(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/");
  const l = norm.toLowerCase();
  if (isFigureFile(norm)) return "figure";
  if (/\.(csv|tsv|xlsx|xlsm|xls|parquet|feather|json)$/.test(l)) return "table_data";
  if (l.endsWith(".tex") && EXPLORER_TABLE_TEX_RE.test(norm)) return "table_data";
  if (/\.(py|r|qmd|ipynb|sh|ps1|m)$/.test(l)) return "script";
  if (/\.(md|txt)$/.test(l)) return "draft";
  if (/\.(tex|bib|cls|sty|bst|clo|def|tikz|pgf)$/.test(l)) return "manuscript";
  return "other";
}

let activePoolFilter = "all";
document.querySelectorAll("#poolFilterSeg button").forEach((btn) => {
  btn.onclick = () => {
    activePoolFilter = btn.dataset.pool || "all";
    document
      .querySelectorAll("#poolFilterSeg button")
      .forEach((b) => b.classList.toggle("active", b === btn));
    visibleByScope.paper = visibleByScope.code = treePageSize;
    renderLists();
  };
});

function getPreviewableFigureFiles() {
  const all = [...(state.assetFiles || []), ...(state.pdfFiles || [])];
  return [...new Set(all.filter((f) => isFigureFile(f)))];
}

// Persisted expanded directory paths (e.g. "paper:sections", "paper:figures")
let expandedDirSet = null;
try {
  const rawDirs = JSON.parse(localStorage.getItem("pa_expanded_dirs") || "null");
  if (Array.isArray(rawDirs)) expandedDirSet = new Set(rawDirs);
} catch {}

function saveExpandedDirs() {
  if (!expandedDirSet) return;
  try {
    localStorage.setItem("pa_expanded_dirs", JSON.stringify([...expandedDirSet]));
  } catch {}
}

function buildHierarchyTree(folders, files) {
  const root = { name: "", fullPath: "", dirs: new Map(), files: [] };
  const ensureDir = (dirPath) => {
    const parts = dirPath.split("/").filter(Boolean);
    let cur = root;
    let acc = "";
    for (const p of parts) {
      acc = acc ? acc + "/" + p : p;
      if (!cur.dirs.has(p)) {
        cur.dirs.set(p, { name: p, fullPath: acc, dirs: new Map(), files: [] });
      }
      cur = cur.dirs.get(p);
    }
    return cur;
  };

  for (const dir of folders || []) ensureDir(dir);
  for (const fileRel of files || []) {
    const idx = fileRel.lastIndexOf("/");
    if (idx < 0) {
      root.files.push({ name: fileRel, fullPath: fileRel });
    } else {
      const dirNode = ensureDir(fileRel.slice(0, idx));
      dirNode.files.push({ name: fileRel.slice(idx + 1), fullPath: fileRel });
    }
  }
  return root;
}

function countSubtreeFiles(node) {
  let total = node.files.length;
  for (const child of node.dirs.values()) total += countSubtreeFiles(child);
  return total;
}

const treePageSize = 150;
const visibleByScope = { paper: treePageSize, code: treePageSize };
let treeSearchTimer;
$("treeFilter").addEventListener("input", () => {
  clearTimeout(treeSearchTimer);
  treeSearchTimer = setTimeout(() => {
    visibleByScope.paper = visibleByScope.code = treePageSize;
    renderLists();
  }, 100);
});
function renderExplorerTree(containerId, scope, folders, files, emptyHintText) {
  const box = $(containerId);
  box.innerHTML = "";
  if (!folders.length && !files.length) {
    box.innerHTML = '<div class="empty-hint">' + emptyHintText + "</div>";
    return;
  }

  // On very first visit, default top-level paper folders (sections, figures, reviews) to expanded!
  if (!expandedDirSet) {
    expandedDirSet = new Set();
    for (const f of folders) {
      if (!f.includes("/")) expandedDirSet.add("paper:" + f);
    }
    saveExpandedDirs();
  }

  const filter = $("treeFilter").value.trim().toLowerCase();
  const poolFiltered =
    activePoolFilter === "all" ? files : files.filter((f) => classifyExplorerPool(f) === activePoolFilter);
  const matches = filter ? poolFiltered.filter((f) => f.toLowerCase().includes(filter)) : poolFiltered;
  const matchedFolders =
    activePoolFilter !== "all"
      ? []
      : filter
        ? folders.filter((f) => f.toLowerCase().includes(filter))
        : folders;
  const limit = visibleByScope[scope];
  const shown = matches.slice(0, limit);
  const treeRoot = buildHierarchyTree(matchedFolders.slice(0, limit), shown);
  const limited = matches.length > limit || matchedFolders.length > limit;
  if (limited || filter || activePoolFilter !== "all" || limit > treePageSize) {
    const count = document.createElement("div");
    count.className = "empty-hint";
    count.setAttribute("role", "status");
    count.textContent =
      "文件 " +
      shown.length +
      " / " +
      matches.length +
      (activePoolFilter !== "all" ? " · 已按文件池筛选" : "") +
      (limited ? " · 可按路径筛选" : "");
    box.append(count);
  }

  const renderNodeInto = (node, parentEl) => {
    const sortedDirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (const dirNode of sortedDirs) {
      const dirKey = scope + ":" + dirNode.fullPath;
      const isOpen = Boolean(filter) || activePoolFilter !== "all" || expandedDirSet.has(dirKey);
      const fileCount = countSubtreeFiles(dirNode);

      const row = document.createElement("div");
      row.className = "tree-dir-row";
      row.title = dirNode.fullPath + "（点击展开/折叠文件夹）";

      const leftSpan = document.createElement("span");
      leftSpan.className = "file-label";
      leftSpan.innerHTML =
        '<span class="tree-chevron' +
        (isOpen ? " open" : "") +
        '">▸</span>' +
        '<span class="file-ext-dot dir"></span>' +
        '<span style="font-weight:600;">' +
        escapeHtml(dirNode.name) +
        "</span>" +
        '<span class="tree-count-badge">' +
        fileCount +
        "</span>";

      const rightActs = document.createElement("span");
      rightActs.style.cssText = "display:inline-flex;align-items:center;gap:2px;flex-shrink:0;";

      const addInDirBtn = document.createElement("button");
      addInDirBtn.type = "button";
      addInDirBtn.className = "tree-hover-act";
      addInDirBtn.dataset.icon = "plus";
      addInDirBtn.setAttribute("aria-label", "在目录中新建文件");
      addInDirBtn.title = "在 " + dirNode.fullPath + "/ 下新建文件";
      addInDirBtn.onclick = (ev) => {
        ev.stopPropagation();
        $("newFileScope").disabled = !(state.workspace && state.workspace.codeDir);
        $("newFileScope").value = scope;
        $("newFilePath").value = dirNode.fullPath + "/";
        $("newFileTemplate").value = "empty";
        $("newFileModal").classList.add("open");
        $("newFilePath").focus();
      };
      rightActs.appendChild(addInDirBtn);

      const renDirBtn = document.createElement("button");
      renDirBtn.type = "button";
      renDirBtn.className = "tree-hover-act";
      renDirBtn.dataset.icon = "pen";
      renDirBtn.setAttribute("aria-label", "重命名目录");
      renDirBtn.title = "重命名或移动目录 " + dirNode.fullPath;
      renDirBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (typeof openRenameFileModal === "function") openRenameFileModal(dirNode.fullPath, scope, true);
      };
      rightActs.appendChild(renDirBtn);

      const delDirBtn = document.createElement("button");
      delDirBtn.type = "button";
      delDirBtn.className = "file-del-btn";
      delDirBtn.dataset.icon = "close";
      delDirBtn.setAttribute("aria-label", "删除目录");
      delDirBtn.title = "删除文件夹 " + dirNode.fullPath;
      delDirBtn.onclick = async (ev) => {
        ev.stopPropagation();
        if (!window.confirm("确定删除文件夹 " + dirNode.fullPath + " 吗？")) return;
        let res = await fetch("/api/folder/delete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: dirNode.fullPath, scope }),
        });
        let data = await res.json();
        if (res.status === 409 && String(data.error || "").includes("非空")) {
          if (
            !window.confirm(
              "文件夹 " +
                dirNode.fullPath +
                " 非空。是否先将其内部所有文件自动备份到备份中心，再递归删除该目录？",
            )
          ) {
            return;
          }
          res = await fetch("/api/folder/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: dirNode.fullPath, scope, recursive: true }),
          });
          data = await res.json();
        }
        if (!res.ok || data.error) {
          showToast(data.error || "目录删除失败", "err");
          return;
        }
        showToast("已删除文件夹 " + dirNode.fullPath + (data.backupId ? "（已自动备份）" : ""), "ok");
        await loadInfo(false);
      };
      rightActs.appendChild(delDirBtn);

      row.appendChild(leftSpan);
      row.appendChild(rightActs);

      const childrenWrap = document.createElement("div");
      childrenWrap.className = "tree-children" + (isOpen ? " open" : "");

      row.onclick = () => {
        const nowOpen = !expandedDirSet.has(dirKey);
        if (nowOpen) expandedDirSet.add(dirKey);
        else expandedDirSet.delete(dirKey);
        saveExpandedDirs();
        leftSpan.querySelector(".tree-chevron").classList.toggle("open", nowOpen);
        childrenWrap.classList.toggle("open", nowOpen);
      };

      parentEl.appendChild(row);
      renderNodeInto(dirNode, childrenWrap);
      parentEl.appendChild(childrenWrap);
    }

    const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));
    for (const fObj of sortedFiles) {
      const f = fObj.fullPath;
      const isFig = isFigureFile(f);
      const isPdfDoc = scope === "paper" && f.toLowerCase().endsWith(".pdf") && !isFig;
      const isSelected =
        (isFig &&
          state.previewMode === "img" &&
          state.activeImage === f &&
          (state.activeImageScope || "paper") === scope) ||
        (isPdfDoc && state.previewMode === "pdf" && state.activePdf === f) ||
        (state.activeScope === scope && state.activeFile === f);

      const div = document.createElement("div");
      div.className = "file-item" + (isSelected ? " active" : "");
      div.title = f;

      const span = document.createElement("span");
      span.className = "file-label";
      span.innerHTML =
        '<span class="file-ext-dot ' +
        getDotClass(f) +
        '"></span>' +
        "<span>" +
        escapeHtml(fObj.name) +
        "</span>";

      div.appendChild(span);

      const rightBtns = document.createElement("span");
      rightBtns.style.cssText = "display:inline-flex;align-items:center;gap:2px;flex-shrink:0;";

      if (scope === "code" && ["figure", "table_data"].includes(classifyExplorerPool(f))) {
        const syncBtn = document.createElement("button");
        syncBtn.type = "button";
        syncBtn.className = "tree-hover-act";
        syncBtn.dataset.icon = "swap";
        syncBtn.setAttribute("aria-label", "同步入论文目录");
        syncBtn.title = "将代码工程产物 " + f + " 同步至论文对应文件池（同名覆盖前自动备份）";
        syncBtn.onclick = (ev) => {
          ev.stopPropagation();
          if (typeof syncCodePoolFileToPaper === "function") void syncCodePoolFileToPaper(f);
        };
        rightBtns.appendChild(syncBtn);
      }

      if (isFig) {
        const zoomAnnotBtn = document.createElement("button");
        zoomAnnotBtn.type = "button";
        zoomAnnotBtn.className = "tree-hover-act";
        zoomAnnotBtn.dataset.icon = "zoom";
        zoomAnnotBtn.setAttribute("aria-label", "放大与批注");
        zoomAnnotBtn.title =
          scope === "paper" ? "全屏放大并在图上圈选批注 " + f : "全屏放大检视代码目录图稿 " + f;
        zoomAnnotBtn.onclick = (ev) => {
          ev.stopPropagation();
          openFigureLightbox(f, scope);
        };
        rightBtns.appendChild(zoomAnnotBtn);

        if (scope === "paper" && /\.(ai|svg|eps|pdf|png|jpg|jpeg)$/i.test(f)) {
          const aiOpenBtn = document.createElement("button");
          aiOpenBtn.type = "button";
          aiOpenBtn.className = "ai-badge-btn";
          aiOpenBtn.textContent = "Ai";
          aiOpenBtn.title = "在 Adobe Illustrator 2026 中打开并编辑 " + f;
          aiOpenBtn.onclick = (ev) => {
            ev.stopPropagation();
            openAssetInIllustrator(f);
          };
          rightBtns.appendChild(aiOpenBtn);
        }
      }

      const curMain = (cfgState.paperConfig && cfgState.paperConfig.mainTexFile) || "";
      const isPinnedMain = scope === "paper" && (curMain || state.entryTex) === f;
      const isFragmentSubPath =
        /(?:^|\/)(?:sections?|chapters?|tables?|figs?|figures?|supplementary[_-]?figures?|appendix|appendices|macros?)\//i.test(
          f,
        ) || /^table[_.\-0-9s]/i.test(fObj.name);
      const isRootMainCandidate =
        scope === "paper" &&
        f.toLowerCase().endsWith(".tex") &&
        !/(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\.tex$/i.test(f) &&
        (isPinnedMain || !f.includes("/") || !isFragmentSubPath);
      if (isRootMainCandidate) {
        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.className = "main-pin-btn" + (isPinnedMain ? " pinned" : "");
        pinBtn.textContent = isPinnedMain ? "★主稿" : "☆设主稿";
        pinBtn.title = isPinnedMain
          ? "当前主论文入口文件: " + f
          : "将 " + f + " 设为本论文默认主稿（编译、换刊、全文审阅默认以此为准）";
        pinBtn.onclick = async (ev) => {
          ev.stopPropagation();
          const res = await fetch("/api/config/paper", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ mainTexFile: f }),
          });
          const data = await res.json();
          if (!res.ok || !data.paperConfig) return showToast(data.error || "设定主稿失败", "err");
          if (res.ok && data.paperConfig) {
            cfgState.paperConfig = data.paperConfig;
            renderLists();
            showToast("已将 " + f + " 设为主稿入口文件 ★", "ok", 2000);
          }
        };
        rightBtns.appendChild(pinBtn);
      }

      const renBtn = document.createElement("button");
      renBtn.type = "button";
      renBtn.className = "tree-hover-act";
      renBtn.dataset.icon = "pen";
      renBtn.setAttribute("aria-label", "重命名或移动文件");
      renBtn.title = "重命名或移动 " + f;
      renBtn.onclick = (ev) => {
        ev.stopPropagation();
        if (typeof openRenameFileModal === "function") openRenameFileModal(f, scope, false);
      };
      rightBtns.appendChild(renBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "file-del-btn";
      delBtn.dataset.icon = "close";
      delBtn.setAttribute("aria-label", "删除文件");
      delBtn.title = "删除 " + f;
      delBtn.onclick = (ev) => {
        ev.stopPropagation();
        deleteFileByPath(f, scope);
      };
      rightBtns.appendChild(delBtn);

      div.appendChild(rightBtns);
      div.onclick = () => {
        if (isFig) {
          openFigurePreview(f, scope, true);
        } else if (isPdfDoc) {
          if (!layout.showPreview && layout.showCompare) openComparePdf(f);
          else openPdf(f, true);
        } else {
          handleAssetOrTextClick(f, scope);
        }
      };
      parentEl.appendChild(div);
    }
  };

  renderNodeInto(treeRoot, box);
  if (limited) {
    const more = document.createElement("button");
    more.textContent = "显示更多";
    more.className = "tree-more";
    more.onclick = () => {
      visibleByScope[scope] += treePageSize;
      renderLists();
    };
    box.append(more);
  }
}

$("expandAllDirsBtn").onclick = () => {
  if (!expandedDirSet) expandedDirSet = new Set();
  for (const f of state.paperFolders || []) expandedDirSet.add("paper:" + f);
  for (const f of state.codeFolders || []) expandedDirSet.add("code:" + f);
  saveExpandedDirs();
  renderLists();
};
$("collapseAllDirsBtn").onclick = () => {
  expandedDirSet = new Set();
  saveExpandedDirs();
  renderLists();
};

function renderLists() {
  if (state.workspace) {
    $("paperDirText").textContent = formatPathDisplay(state.workspace.paperDir, 38);
    $("paperDirText").title = state.workspace.paperDir;
    if (state.workspace.codeDir) {
      $("codeDirText").textContent = formatPathDisplay(state.workspace.codeDir, 30);
      $("codeDirText").title = state.workspace.codeDir;
      $("openCodeDirBtn").style.display = "inline";
      $("copyCodeDirBtn").style.display = "inline";
    } else {
      $("codeDirText").textContent = "未关联（点「论文库」配置）";
      $("codeDirText").title = "可关联实验代码仓库以供智能体核对公式、配置与超参数";
      $("openCodeDirBtn").style.display = "none";
      $("copyCodeDirBtn").style.display = "none";
    }
  }

  const allPaperFiles = [
    ...(state.texFiles || []),
    ...(state.bibFiles || []),
    ...(state.mdFiles || []),
    ...(state.pdfFiles || []),
    ...(state.assetFiles || []),
  ];
  renderExplorerTree("paperTreeList", "paper", state.paperFolders || [], allPaperFiles, "暂无论文文件");

  const hasLinkedCode = Boolean(state.workspace && state.workspace.codeDir);
  $("codeTreeTitle").style.display = hasLinkedCode ? "flex" : "none";
  $("codeTreeList").style.display = hasLinkedCode ? "block" : "none";
  if (hasLinkedCode) {
    renderExplorerTree(
      "codeTreeList",
      "code",
      state.codeFolders || [],
      state.codeFiles || [],
      "关联代码目录为空",
    );
  }

  const fillSelect = (selId, items, activeVal) => {
    const sel = $(selId);
    if (!sel) return;
    sel.innerHTML = "";
    for (const f of items) {
      const opt = document.createElement("option");
      opt.value = f;
      opt.textContent = f;
      if (f === activeVal) opt.selected = true;
      sel.appendChild(opt);
    }
  };

  fillSelect("pdfSelect", state.pdfFiles, state.activePdf);
  fillSelect("cmpPdfSelect", state.pdfFiles, state.cmpPdf);
  fillSelect("cmpMdSelect", state.mdFiles, state.cmpMd);
  fillSelect("imgSelect", getPreviewableFigureFiles(), state.activeImage);
}

async function handleAssetOrTextClick(relPath, scope = "paper") {
  const lower = relPath.toLowerCase();
  if (isFigureFile(relPath)) {
    await openFigurePreview(relPath, scope, true);
    return;
  }
  if (/\.xlsx?m?$/i.test(lower)) {
    await $("openToolsBtn").onclick();
    switchToolsTab("p2");
    switchP2SubTab("workbook");
    if ($("p2WbScopeSelect")) $("p2WbScopeSelect").value = scope;
    $("p2WbFileInput").value = relPath;
    $("p2WbSheetSelect").innerHTML = "";
    await runP2WorkbookInspect(0);
    showToast("已在无宏工作簿检视器中打开 " + relPath + "（可一键导出为 CSV 数据池）", "ok", 2600);
    return;
  }
  if (scope === "code" && lower.endsWith(".pdf")) {
    await openFigurePreview(relPath, scope, true);
    return;
  }
  const isArchive = /\.(zip|tar|gz|7z|rar|exe|dll|bin|npy|npz|pt|pth|ckpt|safetensors|h5)$/i.test(lower);
  if (isArchive) {
    showToast("二进制或权重归档文件不支持直接文本编辑：" + relPath, "warn");
    return;
  }
  await openFile(relPath, scope);
}
