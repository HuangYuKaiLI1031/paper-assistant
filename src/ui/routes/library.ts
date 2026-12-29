import { MAX_DOMAIN_COLLECT_LIMIT } from "../contracts.js";
import type { JournalArticleType } from "../journalMatching.js";
import { type RouteContext, safeResolve } from "./context.js";
import { inspectFigure, previewPlan } from "./illustrator.js";
import { AppError, type UploadFile, type Attachment, fileVersion, versionOf } from "../../lib/files.js";
import { manuscriptSample as samplePaper } from "../reviewDocuments.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { walkFiles, entryFor, isManuscript } from "../paperTree.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  getJournalById,
  listJournalsCatalog,
  loadPaperProjectConfig,
  TaskRoleModelSpec,
  updatePaperProjectConfig,
} from "../configManager.js";
import {
  addUploadedFilesToCorpus,
  attachFullTextPdfToCorpusItem,
  CorpusTrack,
  crawlAcademicPapersIntoCorpus,
  deleteCorpusItem,
  distillCorpusTrackProfile,
  extractResearchDirectionsFromManuscript,
  generateCorpusItemOverview,
  getPaperCorporaRoot,
  loadCachedExtractedDirection,
  loadCorpusIndex,
  loadCorpusOverview,
  runJournalStudy,
  MAX_CORPUS_COLLECT_LIMIT,
} from "../referenceCorpus.js";
import {
  appendCorpusPaperToBib,
  applyCustomHexPaletteToIllustrator,
  generateJournalBooktabsLatex,
  listTabularDataFiles,
  MAX_TABULAR_FILE_BYTES,
  runNotationAndAcronymGuard,
  upgradeBibEntryInFile,
  verifyPaperBibFile,
} from "../academicTools.js";
import { buildReverseOutline, saveReverseOutlineNote, type ParagraphRole } from "../reverseOutline.js";
import {
  checkReferencePublicationNotices,
  inspectClaimEvidenceLedger,
  inspectCorpusSourcePages,
  restoreClaimEvidenceFromBackup,
  saveClaimEvidenceBinding,
  type EvidenceLevel,
  type EvidenceSupportDirection,
  type EvidenceTargetKind,
} from "../claimEvidence.js";
import {
  inspectDatasetWithDictionary,
  saveDatasetDictionary,
  type DataColumnSpec,
} from "../dataDictionary.js";
import {
  applyTrackedTableRefresh,
  collectAllLabelsInManuscript,
  insertTableIntoManuscriptFile,
  loadDataBindings,
  planTrackedTableRefresh,
  prepareTableInsertionInManuscript,
  scanDataImpactAcrossPaper,
  undoTrackedTableRefresh,
  type BoundDatasetSource,
  type TableGenerationParams,
  type TableRefreshMergeStrategy,
} from "../dataTraceability.js";
import {
  generateReproduciblePlot,
  listSavedReproduciblePlots,
  redrawSavedPlot,
  undoReproduciblePlotWrite,
  type ReproduciblePlotType,
} from "../reproduciblePlots.js";
import {
  inspectCompiledPdfFigures,
  saveConfirmedFigureKind,
  type ConfirmedFigureKind,
} from "../figureQualityCheck.js";
import { taskScheduler } from "../scheduler.js";

export async function libraryRoute({ req, res, url, active, signal }: RouteContext) {
  // --- Dual-Track Reference Corpora (Stored inside `<paperDir>/corpora/`, Git-excluded!) ---
  if (req.method === "GET" && url.pathname === "/api/corpora/overview") {
    const paperConfig = loadPaperProjectConfig(active.paperDir, active.name);
    sendJson(res, 200, {
      ok: true,
      corporaDir: getPaperCorporaRoot(active.paperDir),
      maxCollectLimit: MAX_CORPUS_COLLECT_LIMIT,
      maxDomainCollectLimit: MAX_DOMAIN_COLLECT_LIMIT,
      journals: listJournalsCatalog(),
      ...loadCorpusOverview(active.paperDir, paperConfig.targetJournalId),
      paperConfig,
      targetJournal: getJournalById(paperConfig.targetJournalId) || null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/extract-direction") {
    const body = await readRequestBody(req);
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const sample = samplePaper(active.paperDir, 4500);
    const extracted = await extractResearchDirectionsFromManuscript({
      signal,
      paperDir: active.paperDir,
      workspaceId: active.id,
      manuscriptSample: sample,
      inlineModelSpec,
    });
    sendJson(res, 200, {
      ok: true,
      extractedDirection: extracted,
      paperConfig: loadPaperProjectConfig(active.paperDir, active.name),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/upload") {
    const body = await readRequestBody(req);
    const track: CorpusTrack = body.track === "journal" ? "journal" : "domain";
    const files = Array.isArray(body.files) ? (body.files as UploadFile[]) : [];
    if (!files.length) {
      sendJson(res, 400, { error: "请选择要导入到参考库的 PDF 或 LaTeX 文件" });
      return;
    }
    const added = await addUploadedFilesToCorpus({
      paperDir: active.paperDir,
      track,
      files,
    });
    sendJson(res, 200, { ok: true, added, items: loadCorpusIndex(active.paperDir) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/attach-pdf") {
    const body = await readRequestBody(req);
    const itemId = String(body.itemId ?? "").trim();
    const fileName = String(body.fileName ?? "paper.pdf").trim();
    const source = body as Attachment;
    const updatedItem = await attachFullTextPdfToCorpusItem({
      paperDir: active.paperDir,
      itemId,
      fileName,
      base64: source.base64,
      staged: source.staged,
    });
    sendJson(res, 200, {
      ok: true,
      item: updatedItem,
      items: loadCorpusIndex(active.paperDir),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/item-overview") {
    const body = await readRequestBody(req);
    const itemId = String(body.itemId ?? "").trim();
    const forceRefresh = body.forceRefresh === true;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    if (!itemId) {
      sendJson(res, 400, { error: "缺少文献条目 ID" });
      return;
    }
    const updatedItem = await generateCorpusItemOverview({
      signal,
      paperDir: active.paperDir,
      workspaceId: active.id,
      itemId,
      forceRefresh,
      inlineModelSpec,
    });
    sendJson(res, 200, {
      ok: true,
      item: updatedItem,
      items: loadCorpusIndex(active.paperDir),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/journal-study") {
    const body = await readRequestBody(req);
    const before = loadPaperProjectConfig(active.paperDir, active.name);
    const yearsBack = Number(body.yearsBack ?? before.journalYearsBack);
    const { promise } = taskScheduler.enqueue({
      kind: "suggest",
      title: body.retry ? "重新分析期刊写作样本" : `采集并分析近 ${yearsBack} 年同类期刊写作样本`,
      tier: "balanced",
      workspaceId: active.id,
      workspaceName: active.name,
      runner: async ({ signal, updateMeta }) => {
        const result = await runJournalStudy({
          paperDir: active.paperDir,
          workspaceId: active.id,
          mainTex: active.mainTex,
          journalId: body.journalId as string | undefined,
          broadField: body.broadField as string | undefined,
          yearsBack,
          articleType: body.articleType as JournalArticleType | undefined,
          limit: body.limit as number | undefined,
          retry: body.retry === true,
          studyId: body.studyId as string | undefined,
          inlineModelSpec: body.modelSpec as Partial<TaskRoleModelSpec> | undefined,
          signal,
        });
        if ("agent" in result) updateMeta({ agent: result.agent, modelLabel: result.modelLabel });
        return result;
      },
    });
    const result = await promise;
    let paperConfig = loadPaperProjectConfig(active.paperDir, active.name);
    if (!body.retry && before.updatedAt === paperConfig.updatedAt && yearsBack !== before.journalYearsBack)
      paperConfig = updatePaperProjectConfig(
        active.paperDir,
        { journalYearsBack: yearsBack },
        undefined,
        before.updatedAt,
      );
    return sendJson(res, 200, { ok: true, ...result, paperConfig, items: loadCorpusIndex(active.paperDir) });
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/crawl") {
    const body = await readRequestBody(req);
    const track: CorpusTrack = body.track === "journal" ? "journal" : "domain";
    const query = body.query ? String(body.query).trim() : undefined;
    const journalId = body.journalId ? String(body.journalId).trim() : undefined;
    const yearsBack = body.yearsBack ? Number(body.yearsBack) : track === "journal" ? 2 : 5;
    const before = loadPaperProjectConfig(active.paperDir, active.name);
    const domain = track === "domain";
    if (!domain && (body.maxLimit !== undefined || body.journalIds !== undefined))
      throw new AppError(400, "多刊范围与自定义篇数上限仅适用于领域参考库。");
    const journalIds = domain
      ? ((body.journalIds as string[] | undefined) ?? before.domainJournalIds)
      : undefined;
    const maxLimit = domain ? Number(body.maxLimit ?? before.domainMaxLimit) : MAX_CORPUS_COLLECT_LIMIT;
    const limit = Number(body.limit ?? (domain ? Math.min(before.domainCollectLimit, maxLimit) : 8));
    if (limit > maxLimit) throw new AppError(400, `收录篇数不能超过当前上限 ${maxLimit} 篇。`);
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;

    let manuscriptFallback = "";
    if (domain && !query) manuscriptFallback = samplePaper(active.paperDir, 4500);
    const crawlRes = await crawlAcademicPapersIntoCorpus({
      signal,
      paperDir: active.paperDir,
      workspaceId: active.id,
      track,
      query,
      autoFromManuscriptSample: manuscriptFallback || undefined,
      journalId,
      journalIds,
      yearsBack,
      limit,
      maxLimit: domain ? maxLimit : undefined,
      inlineModelSpec,
    });
    const extractedDirection = loadCachedExtractedDirection(active.paperDir) || null;
    const topic = query || (manuscriptFallback && extractedDirection?.primaryPrompt) || before.domainTopic;
    // Do not overwrite a newer choice made in another tab while the search was running.
    let paperConfig = loadPaperProjectConfig(active.paperDir, active.name);
    if (
      domain &&
      before.updatedAt === paperConfig.updatedAt &&
      (limit !== before.domainCollectLimit ||
        maxLimit !== before.domainMaxLimit ||
        JSON.stringify(journalIds) !== JSON.stringify(before.domainJournalIds) ||
        topic !== before.domainTopic)
    ) {
      paperConfig = updatePaperProjectConfig(
        active.paperDir,
        {
          domainTopic: topic,
          domainJournalIds: journalIds,
          domainCollectLimit: limit,
          domainMaxLimit: maxLimit,
        },
        undefined,
        before.updatedAt,
      );
    }
    sendJson(res, 200, {
      ok: true,
      ...crawlRes,
      paperConfig,
      extractedDirection,
      items: loadCorpusIndex(active.paperDir),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/distill") {
    const body = await readRequestBody(req);
    const track: CorpusTrack = body.track === "journal" ? "journal" : "domain";
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;

    const manuscriptSample =
      track === "domain" && walkFiles(active.paperDir).some(isManuscript)
        ? samplePaper(active.paperDir, 3200)
        : "";
    const { promise } = taskScheduler.enqueue({
      kind: "suggest",
      title: track === "domain" ? "提炼领域参考库风格与防撞车报告" : "分析期刊写作样本",
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      runner: async ({ signal, updateMeta }) => {
        const resDistill = await distillCorpusTrackProfile({
          paperDir: active.paperDir,
          workspaceId: active.id,
          track,
          currentManuscriptSample: manuscriptSample,
          inlineModelSpec,
          signal,
        });
        updateMeta({ agent: resDistill.agent, modelLabel: resDistill.modelLabel });
        return resDistill;
      },
    });

    const out = await promise;
    sendJson(res, 200, { ok: true, ...out });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/corpora/delete") {
    const body = await readRequestBody(req);
    const itemId = String(body.id ?? "").trim();
    const deleted = deleteCorpusItem(active.paperDir, itemId);
    sendJson(res, 200, { ok: true, deleted, items: loadCorpusIndex(active.paperDir) });
    return;
  }

  // --- Academic Tools (#3 Bib Verifier, #4 CSV->Booktabs Table, #5 Palette->Illustrator, #6 Notation Guard) ---
  if (req.method === "POST" && url.pathname === "/api/tools/bib-verify") {
    const body = await readRequestBody(req);
    const bibFile = String(body.bibFile ?? "").trim();
    if (!bibFile) {
      sendJson(res, 400, { error: "请选择要核验的 .bib 参考文献文件" });
      return;
    }
    const report = await verifyPaperBibFile(active.paperDir, bibFile, signal);
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/bib-add-from-corpus") {
    const body = await readRequestBody(req);
    const corpusItemId = String(body.corpusItemId ?? "").trim();
    const bibFile = body.bibFile ? String(body.bibFile).trim() : undefined;
    const added = appendCorpusPaperToBib({
      paperDir: active.paperDir,
      corpusItemId,
      confirmed: body.confirmed === true,
      metadata: body.metadata as Parameters<typeof appendCorpusPaperToBib>[0]["metadata"],
      bibRelPath: bibFile,
    });
    sendJson(res, 200, { ok: true, ...added });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/bib-upgrade-entry") {
    const body = await readRequestBody(req);
    const bibFile = String(body.bibFile ?? "").trim();
    const citeKey = String(body.citeKey ?? "").trim();
    const newBibtex = String(body.newBibtex ?? "").trim();
    const upgraded = upgradeBibEntryInFile({
      paperDir: active.paperDir,
      bibRelPath: bibFile,
      citeKey,
      version: String(body.version ?? ""),
      newBibtex,
    });
    sendJson(res, 200, upgraded);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tools/tabular-files") {
    const files = listTabularDataFiles(active.paperDir, active.codeDir);
    sendJson(res, 200, { ok: true, files });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tools/tabular-file-stat") {
    const scope = url.searchParams.get("scope") === "code" ? "code" : "paper";
    const rel = (url.searchParams.get("path") ?? "").trim();
    if (!rel) throw new AppError(400, "缺少数据文件路径");
    if (scope === "code" && (!active.codeDir || !existsSync(active.codeDir))) {
      sendJson(res, 200, {
        ok: true,
        exists: false,
        scope,
        fileRelPath: rel,
        reason: "关联代码目录已切换或未配置",
      });
      return;
    }
    const base = scope === "code" ? (active.codeDir ?? "") : active.paperDir;
    const abs = safeResolve(base, rel);
    if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
      sendJson(res, 200, {
        ok: true,
        exists: false,
        scope,
        fileRelPath: rel,
        reason: "数据文件已被移除或更名",
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      exists: true,
      scope,
      fileRelPath: rel,
      version: fileVersion(abs),
      codeDir: scope === "code" ? active.codeDir : undefined,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/generate-table") {
    const body = await readRequestBody(req);
    let rawDataText = String(body.rawDataText ?? "");
    let sourceFile:
      | {
          scope: "paper" | "code";
          fileRelPath: string;
          version: string;
          codeDir?: string;
        }
      | undefined;
    if (rawDataText.trim() && body.fileRelPath) throw new AppError(400, "请只指定一种数据来源");
    if (body.fileRelPath) {
      const scope = body.scope === "code" ? "code" : "paper";
      const base = scope === "code" ? (active.codeDir ?? "") : active.paperDir;
      const fileRelPath = String(body.fileRelPath);
      const abs = safeResolve(base, fileRelPath);
      if (!abs || !existsSync(abs) || !statSync(abs).isFile()) throw new AppError(404, "未找到指定数据文件");
      if (statSync(abs).size > MAX_TABULAR_FILE_BYTES) throw new AppError(413, "表格文件超过 4 MiB 上限");
      const rawBytes = readFileSync(abs);
      try {
        rawDataText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
      } catch (err) {
        if (err instanceof TypeError) throw new AppError(415, "表格必须使用 UTF-8 编码");
        throw err;
      }
      sourceFile = {
        scope,
        fileRelPath,
        version: versionOf(rawBytes),
        ...(scope === "code" && active.codeDir ? { codeDir: active.codeDir } : {}),
      };
    }
    const datasetKey = body.datasetKey
      ? String(body.datasetKey)
      : sourceFile
        ? `${sourceFile.scope}:${sourceFile.fileRelPath}`
        : undefined;
    const generated = generateJournalBooktabsLatex({
      paperDir: active.paperDir,
      rawDataText,
      datasetKey,
      caption: body.caption ? String(body.caption) : undefined,
      label: body.label ? String(body.label) : undefined,
      doubleColumn: body.doubleColumn !== undefined ? Boolean(body.doubleColumn) : undefined,
      highlightBest: body.highlightBest !== false,
      directions: body.directions as Record<string, "min" | "max" | "none"> | undefined,
      decimals: body.decimals !== undefined && body.decimals !== "" ? Number(body.decimals) : undefined,
    });
    const existingProjectLabels = [...collectAllLabelsInManuscript(active.paperDir)];
    sendJson(res, 200, {
      ok: true,
      ...generated,
      existingProjectLabels,
      ...(sourceFile ? { sourceFile } : {}),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/data-dictionary") {
    const body = await readRequestBody(req);
    const rawDataText = String(body.rawDataText ?? "");
    if (rawDataText.trim() && body.fileRelPath) throw new AppError(400, "请只指定一种数据来源");
    const report = inspectDatasetWithDictionary({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      scope: body.scope === "code" ? "code" : "paper",
      fileRelPath: body.fileRelPath ? String(body.fileRelPath) : undefined,
      rawDataText: body.fileRelPath ? undefined : rawDataText,
      datasetKey: body.datasetKey ? String(body.datasetKey) : undefined,
    });
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/data-dictionary-save") {
    const body = await readRequestBody(req);
    const saved = saveDatasetDictionary({
      paperDir: active.paperDir,
      datasetKey: String(body.datasetKey ?? ""),
      columns: (body.columns as Array<Omit<DataColumnSpec, "colIndex">>) ?? [],
    });
    sendJson(res, 200, saved);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/table-insert-plan") {
    const body = await readRequestBody(req);
    const reg =
      body.registerBinding && typeof body.registerBinding === "object"
        ? (body.registerBinding as {
            source?: BoundDatasetSource;
            params?: TableGenerationParams;
            sourceRows?: string[][];
            bestSummary?: Record<string, { winner: string; value: string }>;
          })
        : undefined;
    if (body.writeToDisk === true) {
      const inserted = insertTableIntoManuscriptFile({
        paperDir: active.paperDir,
        targetTexFile: String(body.targetTexFile),
        cursorOffset: typeof body.cursorOffset === "number" ? body.cursorOffset : undefined,
        entryTex: body.entryTex ? String(body.entryTex) : undefined,
        tableLatex: String(body.tableLatex),
        expectedTargetVersion: body.expectedTargetVersion ? String(body.expectedTargetVersion) : undefined,
        registerBinding: reg,
      });
      sendJson(res, 200, inserted);
      return;
    }
    const unsavedBuffers =
      body.unsavedBuffers && typeof body.unsavedBuffers === "object"
        ? (body.unsavedBuffers as Record<string, string>)
        : undefined;
    const plan = prepareTableInsertionInManuscript({
      paperDir: active.paperDir,
      targetTexFile: String(body.targetTexFile),
      targetTexContent: body.targetTexContent !== undefined ? String(body.targetTexContent) : undefined,
      cursorOffset: typeof body.cursorOffset === "number" ? body.cursorOffset : undefined,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      tableLatex: String(body.tableLatex),
      unsavedBuffers,
      persistBinding: body.persistBinding !== false,
      registerBinding: reg,
    });
    sendJson(res, 200, { ok: true, ...plan });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/data-impact-scan") {
    const body = await readRequestBody(req);
    const unsavedBuffers =
      body.unsavedBuffers && typeof body.unsavedBuffers === "object"
        ? (body.unsavedBuffers as Record<string, string>)
        : undefined;
    const report = scanDataImpactAcrossPaper({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      unsavedBuffers,
    });
    const bindings = loadDataBindings(active.paperDir);
    sendJson(res, 200, {
      ok: true,
      ...report,
      trackedTableCount: bindings.tables.length,
      trackedFigureCount: bindings.figures.length,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/table-refresh-plan") {
    const body = await readRequestBody(req);
    const unsavedBuffers =
      body.unsavedBuffers && typeof body.unsavedBuffers === "object"
        ? (body.unsavedBuffers as Record<string, string>)
        : undefined;
    const plan = planTrackedTableRefresh({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      bindingId: String(body.bindingId),
      unsavedBuffers,
    });
    sendJson(res, 200, { ok: true, ...plan });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/table-refresh-apply") {
    const body = await readRequestBody(req);
    const applied = applyTrackedTableRefresh({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      bindingId: String(body.bindingId),
      strategy: body.strategy as TableRefreshMergeStrategy,
      expectedFileVersion: body.expectedFileVersion ? String(body.expectedFileVersion) : undefined,
      expectedSourceVersion: body.expectedSourceVersion ? String(body.expectedSourceVersion) : undefined,
    });
    sendJson(res, 200, applied);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/table-refresh-undo") {
    const body = await readRequestBody(req);
    const restored = await undoTrackedTableRefresh({
      paperDir: active.paperDir,
      backupId: String(body.backupId),
      bindingId: body.bindingId ? String(body.bindingId) : undefined,
    });
    sendJson(res, 200, restored);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tools/plot-list") {
    const plots = listSavedReproduciblePlots(active.paperDir, active.codeDir);
    sendJson(res, 200, { ok: true, plots });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/plot-generate") {
    const body = await readRequestBody(req);
    const out = generateReproduciblePlot({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      scope: body.scope === "code" ? "code" : "paper",
      fileRelPath: body.fileRelPath ? String(body.fileRelPath) : undefined,
      rawDataText: body.rawDataText ? String(body.rawDataText) : undefined,
      datasetKey: body.datasetKey ? String(body.datasetKey) : undefined,
      expectedSourceVersion: body.expectedSourceVersion ? String(body.expectedSourceVersion) : undefined,
      plotType: body.plotType as ReproduciblePlotType,
      figureBaseName: body.figureBaseName ? String(body.figureBaseName) : undefined,
      subDir: body.subDir ? String(body.subDir) : undefined,
      xCol: body.xCol ? String(body.xCol) : undefined,
      yCol: body.yCol ? String(body.yCol) : undefined,
      groupCol: body.groupCol ? String(body.groupCol) : undefined,
      pairCol: body.pairCol ? String(body.pairCol) : undefined,
      errCol: body.errCol ? String(body.errCol) : undefined,
      lowCol: body.lowCol ? String(body.lowCol) : undefined,
      highCol: body.highCol ? String(body.highCol) : undefined,
      title: body.title ? String(body.title) : undefined,
      xLabel: body.xLabel ? String(body.xLabel) : undefined,
      yLabel: body.yLabel ? String(body.yLabel) : undefined,
      caption: body.caption ? String(body.caption) : undefined,
      label: body.label ? String(body.label) : undefined,
      uncertaintyNote: body.uncertaintyNote ? String(body.uncertaintyNote) : undefined,
      widthPt: typeof body.widthPt === "number" ? body.widthPt : undefined,
      heightPt: typeof body.heightPt === "number" ? body.heightPt : undefined,
      lockedSeriesColors:
        body.lockedSeriesColors && typeof body.lockedSeriesColors === "object"
          ? (body.lockedSeriesColors as Record<string, string>)
          : undefined,
      previewOnly: body.previewOnly === true,
      allowOverwrite: body.allowOverwrite === true,
    });
    sendJson(res, 200, out);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/plot-redraw") {
    const body = await readRequestBody(req);
    const out = redrawSavedPlot({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      bindingId: body.bindingId ? String(body.bindingId) : undefined,
      specRelPath: body.specRelPath ? String(body.specRelPath) : undefined,
      overrideSpec: {
        ...(body.caption !== undefined ? { caption: String(body.caption) } : {}),
        ...(body.title !== undefined ? { title: String(body.title) } : {}),
        ...(body.xLabel !== undefined ? { xLabel: String(body.xLabel) } : {}),
        ...(body.yLabel !== undefined ? { yLabel: String(body.yLabel) } : {}),
      },
    });
    sendJson(res, 200, out);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/plot-undo") {
    const body = await readRequestBody(req);
    const restored = await undoReproduciblePlotWrite(active.paperDir, String(body.backupId));
    sendJson(res, 200, restored);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/pdf-figure-check") {
    const body = await readRequestBody(req);
    const report = await inspectCompiledPdfFigures({
      paperDir: active.paperDir,
      pdfRelPath: body.pdfRelPath ? String(body.pdfRelPath) : undefined,
    });
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/pdf-figure-kind-save") {
    const body = await readRequestBody(req);
    const saved = saveConfirmedFigureKind({
      paperDir: active.paperDir,
      figureKey: String(body.figureKey),
      figureKind: body.figureKind as ConfirmedFigureKind,
    });
    sendJson(res, 200, saved);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/illustrator-apply-palette") {
    const body = await readRequestBody(req);
    const hexColors = Array.isArray(body.hexColors) ? (body.hexColors as string[]) : [];
    const fontFamily = body.fontFamily ? String(body.fontFamily) : undefined;
    const { target } = await inspectFigure(active.paperDir);
    return sendJson(res, 200, {
      ok: true,
      ...previewPlan(active, target, {
        summary: "应用配色 " + hexColors.join("、"),
        run: () => applyCustomHexPaletteToIllustrator({ hexColors, fontFamily }),
      }),
    });
  }

  if (req.method === "POST" && url.pathname === "/api/tools/reverse-outline") {
    const body = await readRequestBody(req);
    const unsavedBuffers =
      body.unsavedBuffers && typeof body.unsavedBuffers === "object"
        ? (body.unsavedBuffers as Record<string, string>)
        : undefined;
    const report = buildReverseOutline({
      paperDir: active.paperDir,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      unsavedBuffers,
    });
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/reverse-outline-save") {
    const body = await readRequestBody(req);
    const saved = saveReverseOutlineNote({
      paperDir: active.paperDir,
      paragraphId: body.paragraphId ? String(body.paragraphId) : undefined,
      gist: body.gist !== undefined ? String(body.gist) : undefined,
      role: body.role as ParagraphRole | undefined,
      confirmed: body.confirmed !== undefined ? Boolean(body.confirmed) : undefined,
      confirmedHash: body.confirmedHash ? String(body.confirmedHash) : undefined,
      claimId: body.claimId ? String(body.claimId) : undefined,
      linkedParagraphIds: Array.isArray(body.linkedParagraphIds)
        ? (body.linkedParagraphIds as string[])
        : undefined,
      linkedLabels: Array.isArray(body.linkedLabels) ? (body.linkedLabels as string[]) : undefined,
    });
    sendJson(res, 200, saved);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/notation-guard") {
    const body = await readRequestBody(req);
    const entry = entryFor(active.paperDir, undefined, loadPaperProjectConfig(active.paperDir).mainTexFile);
    const deepAiMathCheck = body.deepAiMathCheck === true;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const unsavedBuffers =
      body.unsavedBuffers && typeof body.unsavedBuffers === "object"
        ? (body.unsavedBuffers as Record<string, string>)
        : undefined;
    const report = await runNotationAndAcronymGuard({
      signal,
      paperDir: active.paperDir,
      workspaceId: active.id,
      texFiles: [],
      entry,
      unsavedBuffers,
      deepAiMathCheck,
      inlineModelSpec,
    });
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/tools/claim-evidence") {
    const body = req.method === "POST" ? await readRequestBody(req) : {};
    const ledger = inspectClaimEvidenceLedger({
      paperDir: active.paperDir,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      unsavedBuffers:
        body.unsavedBuffers && typeof body.unsavedBuffers === "object"
          ? (body.unsavedBuffers as Record<string, string>)
          : undefined,
      signal,
    });
    const corpusItems = loadCorpusIndex(active.paperDir).map((c) => ({
      id: c.id,
      title: c.title,
      authors: c.authors,
      year: c.year,
      venue: c.venue,
      doi: c.doi || "",
      hasLocalPdf: Boolean(c.localFileRel && /\.pdf$/i.test(c.localFileRel)),
      localFileRel: c.localFileRel || "",
    }));
    sendJson(res, 200, { ok: true, ledger, corpusItems });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/claim-evidence-pages") {
    const body = await readRequestBody(req);
    const pages = await inspectCorpusSourcePages({
      paperDir: active.paperDir,
      corpusItemId: String(body.corpusItemId ?? ""),
      signal,
    });
    sendJson(res, 200, { ok: true, pages });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/claim-evidence-status") {
    const body = await readRequestBody(req);
    const out = await checkReferencePublicationNotices({
      paperDir: active.paperDir,
      doi: body.doi ? String(body.doi) : undefined,
      title: String(body.title ?? ""),
      signal,
    });
    sendJson(res, 200, { ok: true, ...out });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tools/claim-evidence-save") {
    const body = await readRequestBody(req);
    if (body.restoreBackup === true) {
      const restored = restoreClaimEvidenceFromBackup(active.paperDir);
      const ledger = inspectClaimEvidenceLedger({ paperDir: active.paperDir, signal });
      sendJson(res, 200, { ...restored, ledger });
      return;
    }
    const saved = saveClaimEvidenceBinding({
      paperDir: active.paperDir,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      previewOnly: body.previewOnly === true,
      claimId: body.claimId ? String(body.claimId) : undefined,
      texFile: String(body.texFile ?? ""),
      claimSnippet: String(body.claimSnippet ?? ""),
      citeKeys: Array.isArray(body.citeKeys) ? (body.citeKeys as string[]) : undefined,
      addEvidence:
        body.addEvidence && typeof body.addEvidence === "object"
          ? (body.addEvidence as {
              corpusItemId: string;
              evidenceLevel: EvidenceLevel;
              targetKind: EvidenceTargetKind;
              pageNumber?: number | null;
              tableOrSectionRef?: string;
              quotedPassage: string;
              supportDirection: EvidenceSupportDirection;
              applicabilityCondition?: string;
            })
          : undefined,
      removeEvidenceId: body.removeEvidenceId ? String(body.removeEvidenceId) : undefined,
      confirmReReviewEvidenceId: body.confirmReReviewEvidenceId
        ? String(body.confirmReReviewEvidenceId)
        : undefined,
      deleteClaimId: body.deleteClaimId ? String(body.deleteClaimId) : undefined,
    });
    const ledger = inspectClaimEvidenceLedger({ paperDir: active.paperDir, signal });
    sendJson(res, 200, { ...saved, ledger });
    return;
  }

  throw new AppError(404, "未知的工作台请求");
}
