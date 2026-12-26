import { MAX_DOMAIN_COLLECT_LIMIT } from "../contracts.js";
import type { JournalArticleType } from "../journalMatching.js";
import { type RouteContext, safeResolve } from "./context.js";
import { inspectFigure, previewPlan } from "./illustrator.js";
import { AppError, type UploadFile, type Attachment } from "../../lib/files.js";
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
  runNotationAndAcronymGuard,
  upgradeBibEntryInFile,
  verifyPaperBibFile,
} from "../academicTools.js";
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

  if (req.method === "POST" && url.pathname === "/api/tools/generate-table") {
    const body = await readRequestBody(req);
    let rawDataText = String(body.rawDataText ?? "");
    if (rawDataText.trim() && body.fileRelPath) throw new AppError(400, "请只指定一种数据来源");
    if (body.fileRelPath) {
      const scope = body.scope === "code" ? "code" : "paper";
      const base = scope === "code" ? (active.codeDir ?? "") : active.paperDir;
      const abs = safeResolve(base, String(body.fileRelPath));
      if (!abs || !existsSync(abs) || !statSync(abs).isFile()) throw new AppError(404, "未找到指定数据文件");
      if (statSync(abs).size > 4 * 1024 * 1024) throw new AppError(413, "表格文件超过 4 MiB 上限");
      try {
        rawDataText = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(abs));
      } catch (err) {
        if (err instanceof TypeError) throw new AppError(415, "表格必须使用 UTF-8 编码");
        throw err;
      }
    }
    const generated = generateJournalBooktabsLatex({
      paperDir: active.paperDir,
      rawDataText,
      caption: body.caption ? String(body.caption) : undefined,
      label: body.label ? String(body.label) : undefined,
      doubleColumn: body.doubleColumn !== undefined ? Boolean(body.doubleColumn) : undefined,
      highlightBest: body.highlightBest !== false,
      directions: body.directions as Record<string, "min" | "max" | "none"> | undefined,
      decimals: body.decimals !== undefined && body.decimals !== "" ? Number(body.decimals) : undefined,
    });
    sendJson(res, 200, { ok: true, ...generated });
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

  if (req.method === "POST" && url.pathname === "/api/tools/notation-guard") {
    const body = await readRequestBody(req);
    const entry = entryFor(active.paperDir, undefined, loadPaperProjectConfig(active.paperDir).mainTexFile);
    const deepAiMathCheck = body.deepAiMathCheck === true;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const report = await runNotationAndAcronymGuard({
      signal,
      paperDir: active.paperDir,
      workspaceId: active.id,
      texFiles: [],
      entry,
      deepAiMathCheck,
      inlineModelSpec,
    });
    sendJson(res, 200, { ok: true, ...report });
    return;
  }

  throw new AppError(404, "未知的工作台请求");
}
