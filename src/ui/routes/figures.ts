import { statSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { type RouteContext, safeResolve } from "./context.js";
import { inspectFigure, previewPlan, confirmFigure } from "./illustrator.js";
import { planGroupedEdit, planLineStyle } from "../../tools/figureOperations.js";
import { inspectSavedFigure, originalFiles, previewImage } from "../../tools/illustratorWorkflow.js";
import { inside, AppError, fileVersion, resolveUnder, versionOf } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { walkFiles } from "../paperTree.js";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  ACADEMIC_COLOR_PALETTES,
  captureIllustratorViaOrcaComputer,
  createPublicationArtboardInIllustrator,
  serialIllustrator,
  boundIllustrator,
  exportActiveArtboardPreviewPng,
  getIllustratorStatus,
  harmonizeIllustratorAcademicStyle,
  JOURNAL_FIGURE_PRESETS,
  JournalFigurePresetId,
  openFigureInIllustrator,
} from "../../tools/illustratorBridge.js";
import {
  describeRegionPositionLabel,
  FigureRegionAnnotation,
  resolveFigureContextInPaper,
  resolveSelectedFigureContextForModel,
} from "../figureContext.js";
import {
  generateIllustratorExtendScriptPlan,
  launchNewAgentSession,
  resolveOrcaCli,
  sendToAgentSession,
} from "../orcaAgent.js";
import { TaskRoleModelSpec } from "../configManager.js";
import { taskScheduler } from "../scheduler.js";

export async function figuresRoute({ req, res, url, active, studio, bindSession }: RouteContext) {
  // --- Resolve Figure Identity, Manuscript Location & Semantic Role in Paper ---
  if (req.method === "GET" && url.pathname === "/api/figure/context") {
    const rel = (url.searchParams.get("path") ?? "").trim();
    if (!rel) {
      sendJson(res, 400, { error: "Missing figure path" });
      return;
    }
    const allPaperFiles = walkFiles(active.paperDir);
    const ctx = resolveFigureContextInPaper(active.paperDir, rel, allPaperFiles);
    const imageVersion = fileVersion(resolveUnder(active.paperDir, ctx.figurePath));
    const sourceVersion = ctx.masterVectorPath
      ? ctx.masterVectorPath === ctx.figurePath
        ? imageVersion
        : fileVersion(resolveUnder(active.paperDir, ctx.masterVectorPath))
      : undefined;
    const originals =
      ctx.masterVectorPath && /\.(ai|png|pdf)$/i.test(ctx.figurePath)
        ? originalFiles(active.paperDir, resolveUnder(active.paperDir, ctx.masterVectorPath))
        : undefined;
    sendJson(res, 200, {
      ok: true,
      context: ctx,
      sourceVersion,
      imageVersion,
      overwritePaths: originals?.paths,
      overwriteVersion: originals ? versionOf(JSON.stringify(originals)) : undefined,
    });
    return;
  }

  // --- Submit Multi-Region Visual Figure Annotations to Illustrator OR Chat Agent ---
  if (req.method === "POST" && url.pathname === "/api/figure/apply-annotations") {
    const body = await readRequestBody(req);
    const figurePath = String(body.figurePath ?? "").trim();
    const targetMode = String(body.mode ?? "illustrator"); // "illustrator" | "chat"
    const rawAnns = Array.isArray(body.annotations) ? (body.annotations as FigureRegionAnnotation[]) : [];
    const globalNote = body.globalNote ? String(body.globalNote).trim() : "";
    if (new Set(rawAnns.map((a, i) => a.index || i + 1)).size !== rawAnns.length)
      throw new AppError(400, "圈选编号重复，请重新核对批注");
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;

    if (!figurePath) {
      sendJson(res, 400, { error: "缺少目标插图路径" });
      return;
    }
    const hasAnyPinNote = rawAnns.some((a) => String(a.note ?? "").trim().length > 0);
    if (!hasAnyPinNote && !globalNote) {
      sendJson(res, 400, {
        error:
          rawAnns.length > 0
            ? "请在批注框或下方「总体要求 / 多处合并意见」中输入修改要求"
            : "请先在图上圈选批注或填写总体修改要求",
      });
      return;
    }

    const allPaperFiles = walkFiles(active.paperDir);
    const figCtx = resolveFigureContextInPaper(active.paperDir, figurePath, allPaperFiles);
    const selectedBindingId = body.selectedBindingId ? String(body.selectedBindingId).trim() : undefined;
    const confirmedCtx = resolveSelectedFigureContextForModel(figCtx, selectedBindingId);

    // Mode B: Send silent paper context + per-pin / merged overall annotations to Chat/Coding Agent
    if (targetMode === "chat") {
      const regionLines = rawAnns.map((a, i) => {
        const num = a.index || i + 1;
        const posDesc = describeRegionPositionLabel(a);
        const itemNote = String(a.note ?? "").trim();
        const noteLine = itemNote
          ? `   - 单处修改意见：「${itemNote}」`
          : `   - 单处修改意见：（仅圈选标记位置 #${num}，请结合下方「总体要求 / 多处批注合并意见」统一修改）`;
        return `${i + 1}. **[批注 #${num} · ${
          a.shape === "ellipse" ? "椭圆圈选" : "矩形框选"
        } · 位于图面${posDesc}]**\n${noteLine}`;
      });

      const fullBrief = [
        "仅给出修改方案和操作说明，未经作者审阅确认不要运行代码、调用工具或写入文件。",
        rawAnns.length > 0
          ? `请根据我在论文插图上标记的 **${rawAnns.length} 处圈选批注**${
              globalNote ? " 及 **总体/合并修改要求**" : ""
            } 修改该插图（及相关绘图脚本 / LaTeX 代码）：`
          : `请根据我的 **总体修改要求** 修改该论文插图（及相关绘图脚本 / LaTeX 代码）：`,
        "",
        "### 1. 目标插图与论文上下文（系统自动定位）",
        `- **当前插图文件**：\`${active.paperDir}/${figCtx.figurePath}\``,
        figCtx.masterVectorPath
          ? `- **关联矢量源文件**：\`${active.paperDir}/${figCtx.masterVectorPath}\``
          : "",
        active.codeDir ? `- **关联实验代码工程**：\`${active.codeDir}\`` : "",
        `- **正文位置**：${confirmedCtx.locationSummary}`,
        `- **文中作用**：${confirmedCtx.purposeSummary}`,
        rawAnns.length > 0
          ? `\n### 2. 图上圈选位置与单处意见（共 ${rawAnns.length} 处，坐标原点为插图左上角 0%,0%）`
          : "",
        ...regionLines,
        globalNote
          ? `\n### ${rawAnns.length > 0 ? "3" : "2"}. ★ 总体修改要求 / 多处批注合并意见\n「${globalNote}」`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      let sid = preferredSessionId || "";
      if (!sid) {
        const chosen = preferredAgent && preferredAgent !== "all" ? preferredAgent : "codex";
        const launched = await launchNewAgentSession({
          agent: chosen,
          prompt: fullBrief,
          paperDir: active.paperDir,
        });
        sid = launched.sessionId || "";
        if (sid) {
          bindSession(sid);
        }
      } else {
        const release = await taskScheduler.acquireSessionLock(sid);
        try {
          await sendToAgentSession(sid, fullBrief);
        } finally {
          release();
        }
      }

      sendJson(res, 200, {
        ok: true,
        mode: "chat",
        sessionId: sid,
        sentBrief: fullBrief,
      });
      return;
    }

    // Mode A: Direct Adobe Illustrator Vector Modification with Spatial Element Hit-Testing!
    const vectorRelToOpen = figCtx.masterVectorPath;
    if (!vectorRelToOpen)
      throw new AppError(
        422,
        "找不到同名的矢量源文件。请在图片所在目录放入同名 AI、SVG、EPS 或矢量 PDF，再重新打开批注。",
      );
    if (body.sourcePath && body.sourcePath !== vectorRelToOpen)
      throw new AppError(409, "关联的矢量源文件已变化，请重新打开插图并核对圈选位置");
    const image = resolveUnder(active.paperDir, figCtx.figurePath);
    if (!existsSync(image) || (body.imageVersion && fileVersion(image) !== body.imageVersion))
      throw new AppError(409, "圈选的图片已变化，请重新打开插图并核对圈选位置");
    const vectorAbsToOpen = safeResolve(active.paperDir, vectorRelToOpen);
    if (!vectorAbsToOpen || !existsSync(vectorAbsToOpen)) {
      sendJson(res, 404, { error: `找不到可在 Illustrator 中打开的插图文件: ${vectorRelToOpen}` });
      return;
    }

    const { task, promise } = taskScheduler.enqueue({
      kind: "illustrator-edit",
      title:
        rawAnns.length > 0
          ? `按图上 ${rawAnns.length} 处圈选批注修改 ${path.posix.basename(figCtx.figurePath)}`
          : `按总体意见修改 ${path.posix.basename(figCtx.figurePath)}`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "deep",
      runner: async ({ signal, updateMeta }) => {
        const { docSummary, target, hitReports } = await inspectSavedFigure(
          active.paperDir,
          vectorAbsToOpen,
          rawAnns.map((a, idx) => ({
            index: a.index || idx + 1,
            shape: a.shape,
            xPct: a.xPct,
            yPct: a.yPct,
            wPct: a.wPct,
            hPct: a.hPct,
          })),
          body.sourceVersion as string | undefined,
          body.useSavedVersion as string | undefined,
        );
        signal.throwIfAborted();

        // Page one in the browser and the active Illustrator artboard may differ.
        if ((docSummary.artboardCount ?? 1) > 1)
          throw new AppError(
            422,
            "该图稿包含多个画板，请先将目标画板另存为单画板 AI，再圈选修改。一个画板内可以有多个分组。",
          );
        const [width, height] =
          (body.previewSize as [number, number] | undefined) ??
          (/\.(png|jpe?g)$/i.test(figCtx.figurePath) ? [figCtx.pixelWidth, figCtx.pixelHeight] : []);
        if (
          rawAnns.length &&
          width &&
          height &&
          docSummary.widthPt &&
          docSummary.heightPt &&
          Math.abs((width * docSummary.heightPt) / (height * docSummary.widthPt) - 1) >
            Math.max(0.02, 2 / Math.min(width, height))
        )
          throw new AppError(
            409,
            "预览图和源稿画板比例不一致，圈选可能错位。请直接打开 AI 源稿，或重新导出完整画板再圈选。",
          );
        if (!target.originals?.paths.includes(figCtx.figurePath) || !body.overwriteVersion)
          target.originals = undefined;
        if (
          !body.useSavedVersion &&
          body.overwriteVersion &&
          (!target.originals || body.overwriteVersion !== versionOf(JSON.stringify(target.originals)))
        )
          throw new AppError(409, "同名 AI、PDF 或 PNG 已变化，请重新载入图稿核对后再修改");
        const localStyle =
          planGroupedEdit(globalNote, rawAnns, hitReports) ?? planLineStyle(globalNote, rawAnns, hitReports);
        if (localStyle) return { mode: "illustrator", ...previewPlan(active, target, localStyle) };

        // 2. Build pinpoint spatial prompt mapping every circled region to exact pt/mm coordinates & hit vector items!
        const detailedRegionsBlock = rawAnns
          .map((a, idx) => {
            const num = a.index || idx + 1;
            const hit = hitReports.find((h) => h.index === num) || hitReports[idx];
            const itemNote = String(a.note ?? "").trim();
            const location = (item: { name?: string; layerPath?: string; groupPath?: string }) =>
              JSON.stringify([item.layerPath, item.groupPath, item.name].filter(Boolean));
            const textsDesc =
              hit && hit.hitTexts.length
                ? hit.hitTexts
                    .map(
                      (t) =>
                        `textFrames[${t.textFrameIndex}] ${location(t)} ${JSON.stringify(t.contents)} (${t.fontSize}pt at x=${t.xPt}pt, y=${t.yPt}pt)`,
                    )
                    .join("; ")
                : "(该圈选区内无独立文本框)";
            const pathsDesc =
              hit && hit.hitPaths.length
                ? hit.hitPaths
                    .map(
                      (p) =>
                        `pathItems[${p.pathItemIndex}] ${location(p)} ${p.compound ? "复合路径" : ""}${p.filled ? "有填充" : "无填充"} (${p.wPt}×${p.hPt}pt at x=${p.xPt}pt, y=${p.yPt}pt, ${p.stroked ? "有描边" : "无描边"}，${p.closed ? "闭合" : "开放"}${p.arrowhead ? "，带三角箭头" : ""})`,
                    )
                    .join("; ")
                : "(该圈选区内无独立路径框)";

            return [
              `--- 图上圈选批注 #${num} (${describeRegionPositionLabel(a)}) ---`,
              hit
                ? `• 画板精确坐标范围 (左上角原点 pt)：X = ${hit.xMinPt} ~ ${hit.xMaxPt} pt (${hit.xMinMm}~${hit.xMaxMm} mm), Y = ${hit.yMinPt} ~ ${hit.yMaxPt} pt (${hit.yMinMm}~${hit.yMaxMm} mm)`
                : "",
              `• 圈选区内命中的现有文本框：${textsDesc}`,
              `• 圈选区内命中的现有矢量图形：${pathsDesc}`,
              `• 可整体移动的完整编组：${hit?.hitGroups?.map((g) => `groupItems[${g.groupItemIndex}] ${location(g)} (${g.itemCount} 个对象，${g.wPt}×${g.hPt}pt at x=${g.xPt}pt, y=${g.yPt}pt)`).join("; ") || "无"}`,
              hit?.truncated ? "该区域对象太多，列表不完整，请缩小圈选范围。" : "",
              itemNote
                ? `• ★ 作者针对批注 #${num} 的单处修改意见：「${itemNote}」`
                : `• 单处修改意见：（未单独填写，仅圈选标记位置 #${num}，请严格按下方「总体修改要求 / 多处批注合并意见」统一修改）`,
            ]
              .filter(Boolean)
              .join("\n");
          })
          .join("\n\n");

        const surgicalInstruction = [
          `目标插图：${figCtx.figurePath}`,
          `论文位置（供理解上下文）：${confirmedCtx.locationSummary}`,
          `文中作用（供理解上下文）：${confirmedCtx.purposeSummary}`,
          "",
          rawAnns.length > 0
            ? `作者在放大检视该插图时，圈选标记了以下 ${rawAnns.length} 处区域（#1 ~ #${rawAnns.length}）。请在**保留未涉及区域完好**的前提下，结合每处单条意见与最下方的「总体修改要求 / 多处批注合并意见」，精准修改对应矢量对象（按下方各区的 textFrames[i] / pathItems[i] 索引修改原有文字或线条，不能在上方覆盖新箭头代替改线）：`
            : `请根据下方的「总体修改要求」精准修改当前插图的矢量对象：`,
          "",
          detailedRegionsBlock,
          globalNote
            ? `\n★ 总体修改要求 / 多处批注合并意见（可同时作用于整幅图或合并指导上方标记的 #1/#2/#3...）：\n「${globalNote}」`
            : "",
        ]
          .filter(Boolean)
          .join("\n");

        const plan = await generateIllustratorExtendScriptPlan({
          instruction: surgicalInstruction,
          inlineModelSpec: body.modelSpec as TaskRoleModelSpec | undefined,
          regions: hitReports,
          docSummaryJson: JSON.stringify(docSummary, null, 2),
          preferredSessionId,
          preferredAgent,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        signal.throwIfAborted();
        updateMeta({
          agent: plan.agent,
          modelLabel: plan.modelLabel,
          sessionId: plan.sessionId,
          promptTokens: plan.promptTokens,
          completionTokens: plan.completionTokens,
        });
        return { mode: "illustrator", ...previewPlan(active, target, plan) };
      },
    });

    const out = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...out });
    return;
  }

  // --- Adobe Illustrator 2026 Academic Figure Studio Endpoints ---
  if (req.method === "GET" && url.pathname === "/api/illustrator/status") {
    const launch = url.searchParams.get("launch") === "1";
    const refreshPreview = url.searchParams.get("preview") === "1";
    const status = await serialIllustrator(() => getIllustratorStatus(launch));
    if (!status.activeDoc?.fullPath || !inside(active.paperDir, status.activeDoc.fullPath)) {
      status.activeDoc = { hasDocument: false };
      studio.preview = "";
      studio.window = "";
    }
    const sourcePath = status.activeDoc?.fullPath
      ? path.relative(active.paperDir, status.activeDoc.fullPath).replace(/\\/g, "/")
      : "";
    if (sourcePath !== studio.source) {
      studio.preview = "";
      studio.window = "";
      studio.source = sourcePath;
    }
    if (refreshPreview && status.running && status.activeDoc?.hasDocument) {
      const prev = await serialIllustrator(() =>
        boundIllustrator(status.activeDoc!.fullPath!, () => exportActiveArtboardPreviewPng()),
      );
      if (prev?.pngPath) studio.preview = prev.pngPath;
    }
    sendJson(res, 200, {
      ok: true,
      status,
      sourcePath,
      presets: JOURNAL_FIGURE_PRESETS,
      palettes: ACADEMIC_COLOR_PALETTES,
      hasPreview: Boolean(studio.preview && existsSync(studio.preview)),
      hasWindowShot: Boolean(studio.window && existsSync(studio.window)),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/illustrator/preview-image") {
    const srcType = url.searchParams.get("source") === "window" ? "window" : "artboard";
    const imgPath = url.searchParams.has("previewId")
      ? previewImage(active.binding!, url.searchParams.get("previewId")!)
      : srcType === "window"
        ? studio.window
        : studio.preview;
    if (!imgPath || !existsSync(imgPath)) {
      res.writeHead(404);
      res.end("No Illustrator preview available yet");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Cache-Control": "no-store",
    });
    await pipeline(createReadStream(imgPath), res);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/illustrator/window-capture") {
    const cap = await serialIllustrator(async () => {
      await inspectFigure(active.paperDir);
      return captureIllustratorViaOrcaComputer(resolveOrcaCli());
    });
    if (cap.captured && cap.screenshotPath) {
      studio.window = cap.screenshotPath;
    }
    sendJson(res, 200, { ok: true, ...cap });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/illustrator/open") {
    const body = await readRequestBody(req);
    const rel = String(body.path ?? "").trim();
    const target = safeResolve(active.paperDir, rel);
    if (!rel || !target || !existsSync(target)) {
      sendJson(res, 404, { error: `插图文件不存在: ${rel}` });
      return;
    }
    if (!statSync(target).isFile()) throw new AppError(400, "请选择一个图稿文件");
    const opened = await serialIllustrator(() => openFigureInIllustrator(target));
    studio.preview = opened.previewPngPath;
    studio.source = rel;
    studio.window = "";
    sendJson(res, 200, {
      ok: true,
      doc: opened.doc,
      hasPreview: true,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/illustrator/create") {
    const body = await readRequestBody(req);
    const rawName = String(body.fileName ?? "architecture").trim() || "architecture";
    const cleanStem = rawName
      .replace(/\.(ai|pdf|png|svg|eps)$/i, "")
      .replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_");
    const relAi = `figures/${cleanStem}.ai`;
    const absAi = safeResolve(active.paperDir, relAi);
    if (!absAi) {
      sendJson(res, 400, { error: "非法文件名" });
      return;
    }
    const created = await serialIllustrator(() =>
      createPublicationArtboardInIllustrator({
        saveAiAbsPath: absAi,
        presetId: (body.presetId as JournalFigurePresetId) || "cvpr-double",
        widthMm: body.widthMm ? Number(body.widthMm) : undefined,
        heightMm: body.heightMm ? Number(body.heightMm) : undefined,
        subPanelsCols: body.subPanelsCols ? Number(body.subPanelsCols) : 0,
      }),
    );
    studio.preview = created.previewPngPath;
    studio.source = relAi;
    studio.window = "";
    sendJson(res, 200, {
      ok: true,
      relAi,
      doc: created.doc,
      hasPreview: true,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/illustrator/harmonize") {
    const body = await readRequestBody(req);
    const { target, docSummary } = await inspectFigure(active.paperDir);
    const paletteId = String(body.paletteId || "none");
    const pal = paletteId !== "none" ? ACADEMIC_COLOR_PALETTES[paletteId] : undefined;
    if (paletteId !== "none" && !pal) throw new AppError(400, "未知的学术配色方案");
    const lockedColors = Array.isArray(body.lockedColors)
      ? (body.lockedColors as string[]).map((s) => String(s).trim()).filter(Boolean)
      : undefined;
    const lockedSeriesNames = Array.isArray(body.lockedSeriesNames)
      ? (body.lockedSeriesNames as string[]).map((s) => String(s).trim()).filter(Boolean)
      : undefined;
    const params = {
      fontFamily: String(body.fontFamily || "ArialMT"),
      minPt: Number(body.minPt ?? 7),
      maxPt: Number(body.maxPt ?? 10.5),
      paletteId,
      ...(lockedColors?.length ? { lockedColors } : {}),
      ...(lockedSeriesNames?.length ? { lockedSeriesNames } : {}),
    };
    const textCount = docSummary.textFrameCount ?? 0;
    const fillCount = docSummary.filledPathCount ?? 0;
    const strokeCount = docSummary.strokedPathCount ?? 0;
    const preservedBars = docSummary.preservedColorbarCount ?? 0;
    const lockDesc =
      lockedColors?.length || lockedSeriesNames?.length
        ? `；已启用系列锁色 (${[...(lockedSeriesNames ?? []), ...(lockedColors ?? [])].join("、")})`
        : "";
    const recolorRequested = Boolean(pal);
    const summary = pal
      ? `统一字体为 ${params.fontFamily}（${params.minPt}–${params.maxPt} pt）并按系列应用「${pal.label}」全局换色（涉及文本框 ${textCount} 处、填充对象 ${fillCount} 处、描边路径 ${strokeCount} 处` +
        (preservedBars ? `；自动保留色标/渐变 ${preservedBars} 处` : "") +
        lockDesc +
        "）"
      : `仅统一字体为 ${params.fontFamily}（${params.minPt}–${params.maxPt} pt），保留原图全部数据与图例颜色（涉及文本框 ${textCount} 处，图形换色 0 处）`;
    const affectedObjects = recolorRequested
      ? docSummary.recolorCandidates?.length
        ? docSummary.recolorCandidates
        : [`共 ${docSummary.pathItemCount ?? 0} 条路径（填充 ${fillCount} 处，描边 ${strokeCount} 处）`]
      : [];
    const action = {
      summary,
      run: () => harmonizeIllustratorAcademicStyle(params),
    };
    return sendJson(res, 200, {
      ok: true,
      recolorRequested,
      affectedObjects,
      ...previewPlan(active, target, action),
    });
  }
  if (req.method === "POST" && url.pathname === "/api/illustrator/ai-edit") {
    const body = await readRequestBody(req);
    const instruction = String(body.instruction ?? "").trim();
    const activeTex = String(body.activeTex ?? "").trim();
    const attachPaperCtx = body.attachPaperCtx !== false;
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;

    if (!instruction) {
      sendJson(res, 400, { error: "请输入绘图或改图指令" });
      return;
    }

    let paperContextSnippet = "";
    if (attachPaperCtx && activeTex) {
      const texAbs = safeResolve(active.paperDir, activeTex);
      if (texAbs && existsSync(texAbs)) {
        try {
          paperContextSnippet = readFileSync(texAbs, "utf8").slice(0, 6000);
        } catch {}
      }
    }

    const { task, promise } = taskScheduler.enqueue({
      kind: "illustrator-edit",
      title: `Illustrator 绘图「${instruction.slice(0, 22)}${instruction.length > 22 ? "…" : ""}」`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      runner: async ({ signal, updateMeta }) => {
        const { target, docSummary } = await inspectFigure(active.paperDir);
        const docSummaryJson = JSON.stringify(docSummary);
        const plan = await generateIllustratorExtendScriptPlan({
          advancedJsx: body.advancedJsx === true,
          instruction,
          docSummaryJson,
          paperContextSnippet,
          preferredSessionId,
          preferredAgent,
          inlineModelSpec,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        signal.throwIfAborted();
        updateMeta({
          agent: plan.agent,
          modelLabel: plan.modelLabel,
          sessionId: plan.sessionId,
          promptTokens: plan.promptTokens,
          completionTokens: plan.completionTokens,
        });
        return previewPlan(active, target, { ...plan, advanced: body.advancedJsx === true });
      },
    });
    return sendJson(res, 200, { ok: true, taskId: task.id, ...(await promise) });
  }

  if (req.method === "POST" && url.pathname === "/api/illustrator/export-latex") {
    const body = await readRequestBody(req);
    const { target } = await inspectFigure(active.paperDir);
    return sendJson(res, 200, {
      ok: true,
      ...previewPlan(active, target, { summary: "导出独立的 AI、PDF 和 PNG 副本" }, body),
    });
  }
  if (
    req.method === "POST" &&
    ["/api/illustrator/preview", "/api/illustrator/publish", "/api/illustrator/discard"].includes(
      url.pathname,
    )
  ) {
    const result = await confirmFigure(active, await readRequestBody(req), url.pathname.split("/").at(-1)!);
    return sendJson(res, 200, { ok: true, ...result });
  }

  throw new AppError(404, "未知的工作台请求");
}
