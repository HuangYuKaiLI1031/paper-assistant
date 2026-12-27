import { type RouteContext } from "./context.js";
import { revise } from "./revisions.js";
import { AppError, type UploadFile } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import path from "node:path";
import { listAgentModels, listInstalledAgents, resetRoleSessionPool } from "../orcaAgent.js";
import {
  evaluateVenueSubmissionRules,
  getJournalById,
  listJournalsCatalog,
  loadGlobalSettings,
  loadPaperBindings,
  loadPaperProjectConfig,
  PLUGIN_CONFIG_DIR,
  PLUGIN_ROOT_DIR,
  PLUGIN_TEMPLATES_DIR,
  type SubmissionArticleType,
  type SubmissionStage,
  TASK_ROLE_METAS,
  TaskRoleId,
  TaskRoleModelSpec,
  updateGlobalSettings,
  updatePaperProjectConfig,
  upsertCustomJournal,
} from "../configManager.js";
import { countOrStripAllRevisionHighlights } from "../revisionHighlight.js";
import {
  listAllTemplatesStatus,
  prepareJournalTemplateInPluginDir,
  saveUploadedTemplateFiles,
  switchPaperToJournalTemplate,
} from "../templateManager.js";
import { getPaperCorporaRoot } from "../referenceCorpus.js";
import { taskScheduler } from "../scheduler.js";

export async function settingsRoute({ req, res, url, active }: RouteContext) {
  // =========================================================================
  // --- Configuration Center, Journal Switcher, Highlight Toggle, Corpora & Tools ---
  // =========================================================================

  if (req.method === "GET" && url.pathname === "/api/config/overview") {
    const [installed, modelsCatalog, templatesStatus] = await Promise.all([
      listInstalledAgents(false).catch(() => []),
      listAgentModels(false).catch(() => []),
      listAllTemplatesStatus().catch(() => []),
    ]);
    const globalSettings = loadGlobalSettings();
    const paperConfig = loadPaperProjectConfig(active.paperDir, active.name);
    const journals = listJournalsCatalog();
    const highlightStats = countOrStripAllRevisionHighlights(active.paperDir, false);

    sendJson(res, 200, {
      ok: true,
      pluginRootDir: PLUGIN_ROOT_DIR,
      pluginConfigDir: PLUGIN_CONFIG_DIR,
      pluginTemplatesDir: PLUGIN_TEMPLATES_DIR,
      paperLocalConfigDir: path.join(active.paperDir, ".paper-assistant"),
      paperCorporaDir: getPaperCorporaRoot(active.paperDir),
      globalSettings,
      paperConfig,
      targetJournal: getJournalById(paperConfig.targetJournalId) || null,
      journals,
      templatesStatus,
      bindings: loadPaperBindings(),
      taskRoleMetas: TASK_ROLE_METAS,
      installed,
      modelsCatalog,
      highlightSpanCount: highlightStats.totalSpans,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config/global") {
    const body = await readRequestBody(req);
    const updated = updateGlobalSettings({
      ifUpdatedAt: body.ifUpdatedAt as number | undefined,
      taskRoles: body.taskRoles as Partial<Record<TaskRoleId, Partial<TaskRoleModelSpec>>>,
      defaultRevisionHighlight: body.defaultRevisionHighlight as Partial<
        ReturnType<typeof loadGlobalSettings>["defaultRevisionHighlight"]
      >,
    });
    if (body.resetPool === true) {
      resetRoleSessionPool(active.id);
    }
    sendJson(res, 200, { ok: true, globalSettings: updated });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config/paper") {
    const body = await readRequestBody(req);
    if (
      Array.isArray(body.domainJournalIds) &&
      body.domainJournalIds.some((journalId) => !getJournalById(journalId))
    )
      throw new AppError(400, "指定的期刊未在期刊目录中找到。");
    const updated = updatePaperProjectConfig(
      active.paperDir,
      {
        mainTexFile: body.mainTexFile !== undefined ? String(body.mainTexFile) : undefined,
        targetJournalId: body.targetJournalId !== undefined ? String(body.targetJournalId) : undefined,
        activeTemplateId: body.activeTemplateId !== undefined ? String(body.activeTemplateId) : undefined,
        submissionStage: body.submissionStage as SubmissionStage | undefined,
        submissionArticleType: body.submissionArticleType as SubmissionArticleType | undefined,
        domainTopic: body.domainTopic !== undefined ? String(body.domainTopic) : undefined,
        domainJournalIds: body.domainJournalIds as string[] | undefined,
        domainCollectLimit: body.domainCollectLimit as number | undefined,
        domainMaxLimit: body.domainMaxLimit as number | undefined,
        journalYearsBack: body.journalYearsBack as number | undefined,
        revisionHighlight: body.revisionHighlight as ReturnType<
          typeof loadPaperProjectConfig
        >["revisionHighlight"],
        taskRoleOverrides: body.taskRoleOverrides as Partial<Record<TaskRoleId, TaskRoleModelSpec>>,
        injectJournalStyle:
          body.injectJournalStyle !== undefined ? Boolean(body.injectJournalStyle) : undefined,
        injectDomainCorpus:
          body.injectDomainCorpus !== undefined ? Boolean(body.injectDomainCorpus) : undefined,
      },
      {
        workspaceId: active.id,
        paperName: active.name,
        codeDir: active.codeDir,
      },
      body.ifUpdatedAt as number | undefined,
    );
    sendJson(res, 200, {
      ok: true,
      paperConfig: updated,
      targetJournal: getJournalById(updated.targetJournalId) || null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config/journal-create") {
    const body = await readRequestBody(req);
    const name = String(body.name ?? "").trim();
    if (!name) {
      sendJson(res, 400, { error: "请输入期刊或会议名称" });
      return;
    }
    const created = upsertCustomJournal({
      name,
      shortName: body.shortName ? String(body.shortName) : undefined,
      publisher: body.publisher ? String(body.publisher) : undefined,
      category: body.category === "conference" ? "conference" : "journal",
      issn: body.issn ? String(body.issn) : undefined,
      edition: body.edition ? String(body.edition) : undefined,
      columns: Number(body.columns) === 1 ? 1 : 2,
      maxPages: typeof body.maxPages === "number" && body.maxPages > 0 ? body.maxPages : undefined,
      abstractMaxWords:
        typeof body.abstractMaxWords === "number" && body.abstractMaxWords > 0
          ? body.abstractMaxWords
          : undefined,
      officialSourceUrl: body.officialSourceUrl ? String(body.officialSourceUrl) : undefined,
      texClass: body.texClass ? String(body.texClass) : "article",
      texClassOptions: body.texClassOptions ? String(body.texClassOptions) : undefined,
      bibStyle: body.bibStyle ? String(body.bibStyle) : "unsrt",
    });
    sendJson(res, 200, { ok: true, journal: created, journals: listJournalsCatalog() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config/venue-check") {
    const body = await readRequestBody(req);
    const evaluation = evaluateVenueSubmissionRules({
      journal: String(body.journalId ?? ""),
      stage: body.stage as SubmissionStage | undefined,
      articleType: body.articleType as SubmissionArticleType | undefined,
      pageCount: typeof body.pageCount === "number" ? body.pageCount : undefined,
      totalPages: typeof body.totalPages === "number" ? body.totalPages : undefined,
      mainTextPages: typeof body.mainTextPages === "number" ? body.mainTextPages : undefined,
      referencePages: typeof body.referencePages === "number" ? body.referencePages : undefined,
      abstractWords: typeof body.abstractWords === "number" ? body.abstractWords : undefined,
    });
    sendJson(res, 200, { ok: true, evaluation });
    return;
  }

  // --- Journal Template Discovery, Upload & 1-Click Switcher ---
  if (req.method === "POST" && url.pathname === "/api/templates/prepare") {
    const body = await readRequestBody(req);
    const journalId = String(body.journalId ?? "").trim();
    const status = await prepareJournalTemplateInPluginDir(journalId);
    sendJson(res, 200, { ok: true, status });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/templates/upload") {
    const body = await readRequestBody(req);
    const journalId = String(body.journalId ?? "").trim();
    const files = Array.isArray(body.files) ? (body.files as UploadFile[]) : [];
    if (!journalId || !files.length) {
      sendJson(res, 400, { error: "请选择目标期刊并上传模板文件 (.cls/.sty/.bst)" });
      return;
    }
    const saved = saveUploadedTemplateFiles(journalId, files);
    const status = await prepareJournalTemplateInPluginDir(journalId);
    sendJson(res, 200, { ok: true, saved, status });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/templates/switch") {
    const body = await readRequestBody(req);
    const targetJournalId = String(body.targetJournalId ?? "").trim();
    const entryTex = String(body.entryTex ?? "").trim();
    if (body.preview !== true && !body.planVersion) throw new AppError(400, "请先预览换刊变更");
    const mode = body.mode === "inplace" ? "inplace" : "newfile";
    const autoCompile = body.autoCompile !== false;
    const engine = (body.engine as "pdflatex" | "xelatex" | "lualatex") ?? "xelatex";

    if (!targetJournalId || !entryTex) {
      sendJson(res, 400, { error: "请选择目标期刊与主论文 .tex 文件" });
      return;
    }

    const { promise } = taskScheduler.enqueue({
      kind: "compile",
      title: `一键切换目标期刊模板 (${targetJournalId})`,
      workspaceId: active.id,
      workspaceName: active.name,
      runner: async ({ signal }) =>
        switchPaperToJournalTemplate({
          signal,
          preview: body.preview === true,
          planVersion: body.planVersion ? String(body.planVersion) : undefined,
          activate: body.activate === true,
          allowDraftStyle: body.allowDraftStyle === true,
          affiliationCountry:
            typeof body.affiliationCountry === "string" ? body.affiliationCountry : undefined,
          paperDir: active.paperDir,
          workspaceId: active.id,
          paperName: active.name,
          codeDir: active.codeDir,
          entryTex,
          targetJournalId,
          mode,
          autoCompile,
          engine,
        }),
    });

    const out = await promise;
    sendJson(res, out.ok ? 200 : 422, out);
    return;
  }

  if (
    req.method === "POST" &&
    ["/api/revision-highlight/toggle", "/api/revision-highlight/strip"].includes(url.pathname)
  ) {
    const body = await readRequestBody(req),
      strip = url.pathname.endsWith("/strip");
    if (strip && body.preview !== true && !body.planVersion) throw new AppError(400, "请先预览清理范围");
    const { promise } = taskScheduler.enqueue({
      kind: "compile",
      workspaceId: active.id,
      workspaceName: active.name,
      title: strip ? "预检并清理修订标记" : "更新修订显示",
      runner: ({ signal }) => revise(active, body, strip, signal),
    });
    return sendJson(res, 200, await promise);
  }

  throw new AppError(404, "未知的工作台请求");
}
