import type { SuggestionInput } from "../suggestionPrompt.js";
import { makeSourceReader, selectSource, type SourceChoice } from "../suggestionSource.js";
import { type RouteContext } from "./context.js";
import { loadReviewDocuments } from "../reviewDocuments.js";
import { analyzeFactChanges } from "../suggestionAlignment.js";
import { AppError, resolveUnder, versionOf } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { isManuscript, redactTexComments } from "../paperTree.js";
import { existsSync } from "node:fs";
import {
  askFullReviewFollowup,
  writingContext,
  BatchIterateInputItem,
  generateBatchAnnotationSuggestions,
  generateContextualSuggestions,
  generateFullPaperReview,
  iterateBatchReviewItems,
  iterateSingleReviewItem,
  loadRoutingPolicy,
  StashedAnnotationEnrichedItem,
  translateSelectionWithCheapestAgent,
} from "../orcaAgent.js";
import {
  getJournalById,
  loadPaperProjectConfig,
  TaskRoleModelSpec,
  resolveEffectiveTaskRoleSpec,
} from "../configManager.js";
import { taskScheduler } from "../scheduler.js";
import { saveWorkspaceSnapshot } from "../store.js";
import { estimateTokens, makePromptCacheKey, TaskTier } from "../tokenOptimizer.js";

// Capture the same venue and instructions for all chunks of a queued task.
// A switch while queued or in flight must not label older feedback as current.
function captureReviewContext(paperDir: string, expectedId: unknown, focus = "") {
  const { targetJournalId: id } = loadPaperProjectConfig(paperDir);
  const profile = getJournalById(id);
  const verify = (actual: unknown) => {
    if (actual !== id) throw new AppError(409, "目标期刊已改变，请核对当前期刊并重新发起审阅。");
  };
  if (expectedId !== undefined) verify(expectedId);
  if (id && !profile) throw new AppError(409, "目标期刊已不可用，请重新选择或解除绑定。");
  const { styleGuide, guideCount } = writingContext(paperDir, true, focus);
  const reviewJournal = {
    id,
    guideCount,
    name: profile?.name || "通用审阅",
    shortName: profile?.shortName || "通用审阅",
  };
  const check = () => verify(loadPaperProjectConfig(paperDir).targetJournalId);
  return {
    reviewJournal,
    styleGuide,
    check,
    finish<T extends object>(result: T) {
      check();
      return { ...result, reviewJournal };
    },
  };
}

export async function reviewRoute({ req, res, url, active }: RouteContext) {
  const { readSource, suggestionDocs } = makeSourceReader(active.paperDir);
  if (req.method === "GET" && url.pathname === "/api/ai/review-scope-preview") {
    const scopeMode = url.searchParams.get("scopeMode") === "all" ? "all" : "main";
    const entryTex = (url.searchParams.get("entryTex") ?? "").trim();
    const loaded = loadReviewDocuments(active.paperDir, scopeMode, entryTex);
    const totalChars = loaded.texDocuments.reduce((sum, d) => sum + d.content.length, 0);
    const samplePreview = loaded.texDocuments
      .slice(0, 3)
      .map((d) => `=== ${d.file} ===\n${d.content.slice(0, 900)}${d.content.length > 900 ? "\n…" : ""}`)
      .join("\n\n");
    sendJson(res, 200, {
      ok: true,
      scopeMode,
      entryTex: loaded.entryTex,
      paperDir: active.paperDir,
      codeDir: active.codeDir || null,
      source: loaded.source,
      scopeVerified: loaded.scopeVerified,
      verificationNote: loaded.scopeVerified
        ? "已与最新成功编译记录 (.fls) 交叉核实实际参与编译的章节"
        : "尚未检测到最新成功编译的 .fls 记录，当前按源码静态解析，建议先编译核实发送范围",
      files: loaded.perFileStats,
      excludedFiles: loaded.excludedFiles,
      unreferencedFiles: loaded.unreferencedFiles,
      missing: loaded.missing,
      totalChars,
      redactedCommentCount: loaded.redactedCommentCount,
      samplePreview,
    });
    return;
  }
  // --- Tier-1 Flash Translation (Scheduled + Deduplicated + Cached + Role-Routed) ---
  if (req.method === "POST" && url.pathname === "/api/ai/translate") {
    const body = await readRequestBody(req);
    const text = String(body.text ?? "").trim();
    const context = body.context ? String(body.context) : undefined;
    const customSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    if (!text) {
      sendJson(res, 400, { error: "Missing text to translate" });
      return;
    }

    const dedupKey = makePromptCacheKey([
      "translate",
      active.id,
      active.binding,
      context,
      String(body.version ?? ""),
      JSON.stringify(resolveEffectiveTaskRoleSpec("translate", active.paperDir, inlineModelSpec)),
      JSON.stringify(loadRoutingPolicy()),
      text,
      customSessionId,
      inlineModelSpec ? JSON.stringify(inlineModelSpec) : "",
    ]);
    const { task, promise } = taskScheduler.enqueue({
      kind: "translate",
      title: `极速翻译「${text.slice(0, 24)}${text.length > 24 ? "…" : ""}」`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "flash",
      dedupKey,
      runner: async ({ signal, updateMeta }) => {
        const resTrans = await translateSelectionWithCheapestAgent({
          text,
          context,
          workspaceId: active.id,
          version: String(body.version ?? ""),
          paperDir: active.paperDir,
          customSessionId,
          inlineModelSpec,
          signal,
        });
        updateMeta({
          agent: resTrans.agent,
          modelLabel: resTrans.modelLabel,
          sessionId: resTrans.sessionId,
          cached: resTrans.cached,
          promptTokens: resTrans.promptTokens,
          completionTokens: resTrans.completionTokens,
        });
        return resTrans;
      },
    });

    const result = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...result });
    return;
  }

  // --- Tier-2 Balanced Multi-Option Suggestion (Smart Single-File Tight Windowing) ---
  if (req.method === "POST" && url.pathname === "/api/ai/suggest") {
    const body = await readRequestBody(req);
    const selectedText = String(body.selectedText ?? "").trim();
    const pdfFile = String(body.pdfFile ?? "").trim();
    const activeTex = String(body.activeTex ?? "").trim();
    const userInstruction = body.userInstruction ? String(body.userInstruction).trim() : undefined;
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const previousOptions = Array.isArray(body.previousOptions)
      ? (body.previousOptions as SuggestionInput["previousOptions"])
      : undefined;

    if (!selectedText) {
      sendJson(res, 400, { error: "Missing selectedText" });
      return;
    }

    const choice = body.sourceChoice as SourceChoice | undefined;
    const docs = suggestionDocs(choice);
    const source = selectSource(docs, selectedText, choice, [activeTex, pdfFile.replace(/\.pdf$/i, ".tex")]);
    const savedByWindowing = Math.max(
      0,
      estimateTokens(docs.find((d) => d.file === source.file)!.content.slice(0, 2200)) -
        estimateTokens(source.snippet),
    );
    const { styleGuide, guideCount, guideJournal } = writingContext(
      active.paperDir,
      false,
      [source.section, source.anchor, userInstruction].join(" "),
    );
    const dedupKey = makePromptCacheKey([
      "suggest",
      styleGuide,
      active.id,
      active.binding,
      JSON.stringify(source),
      pdfFile,
      preferredSessionId,
      preferredAgent,
      JSON.stringify(resolveEffectiveTaskRoleSpec("suggest", active.paperDir, inlineModelSpec)),
      JSON.stringify(loadRoutingPolicy()),
      selectedText,
      userInstruction,
      previousOptions ? JSON.stringify(previousOptions) : "",
    ]);

    const { task, promise } = taskScheduler.enqueue({
      kind: "suggest",
      title: `多方案改写「${selectedText.slice(0, 22)}${selectedText.length > 22 ? "…" : ""}」`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      dedupKey,
      runner: async ({ signal, updateMeta }) => {
        const suggestion = await generateContextualSuggestions({
          styleGuide,
          selectedText,
          source,
          savedByWindowing,
          userInstruction,
          previousOptions,
          preferredSessionId,
          preferredAgent,
          inlineModelSpec,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({
          agent: suggestion.agent,
          modelLabel: suggestion.modelLabel,
          sessionId: suggestion.sessionId,
          cached: suggestion.cached,
          promptTokens: suggestion.promptTokens,
          completionTokens: suggestion.completionTokens,
          savedTokens: suggestion.savedTokens,
        });
        return {
          ...suggestion,
          guideCount,
          guideJournal,
          guideTokens: guideCount && !suggestion.cached ? estimateTokens(styleGuide) : 0,
        };
      },
    });

    const suggestion = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...suggestion });
    return;
  }

  // --- Batch Stashed Annotations -> Unified Suggestions for Review & Batch Apply ---
  if (req.method === "POST" && url.pathname === "/api/ai/batch-annotate-suggest") {
    const body = await readRequestBody(req);
    const rawList = Array.isArray(body.annotations)
      ? (body.annotations as Array<Record<string, unknown>>)
      : [];
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const runAsync = body.async === true;

    if (!rawList.length) {
      sendJson(res, 400, { error: "批注篮为空，请先在论文中添加至少一处修改批注" });
      return;
    }

    const docs = suggestionDocs();
    if (!docs.length) throw new AppError(400, "当前论文目录下没有可匹配的 .tex 源文件");
    const fullManuscriptTokens = docs.reduce((n, d) => n + estimateTokens(d.content), 0);
    let actualWindowTokens = 0;
    const enrichedAnnotations: StashedAnnotationEnrichedItem[] = rawList.map((rawItem, idx) => {
      const selectedText = String(rawItem.selectedText ?? "").trim();
      const authorNote = String(rawItem.authorNote ?? "").trim() || "结合上下文优化该处的学术表达与清晰度";
      let source;
      try {
        source = selectSource(docs, selectedText);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        throw new AppError(422, `第 ${idx + 1} 条批注未能唯一定位，请重新选取完整原句。未调用模型。`);
      }
      const snippet = [
        source.before && "前文 " + source.before,
        "原句 " + source.anchor,
        source.after && "后文 " + source.after,
      ]
        .filter(Boolean)
        .join("\n");
      actualWindowTokens += estimateTokens(snippet);
      return {
        id: String(rawItem.id ?? `ann-${idx + 1}`),
        selectedText,
        authorNote,
        candidateTexFile: source.file,
        texWindowSnippet: snippet,
        originalLatex: source.anchor,
        version: source.version,
      };
    });

    const savedByWindowing = Math.max(0, fullManuscriptTokens - actualWindowTokens);
    const tierUsed: TaskTier = enrichedAnnotations.length >= 4 ? "deep" : "balanced";

    const review = captureReviewContext(
      active.paperDir,
      body.journalId,
      enrichedAnnotations.map((a) => a.originalLatex + " " + a.authorNote).join(" "),
    );
    const { task, promise } = taskScheduler.enqueue({
      kind: "batch-annotate-suggest",
      title: `批量批注统一生成建议 (${enrichedAnnotations.length} 处)`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: tierUsed,
      runner: async ({ signal, updateMeta }) => {
        review.check();
        const batchRes = await generateBatchAnnotationSuggestions({
          styleGuide: review.styleGuide,
          annotations: enrichedAnnotations,
          savedByWindowing,
          preferredSessionId,
          preferredAgent,
          inlineModelSpec,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({
          agent: batchRes.agent,
          modelLabel: batchRes.modelLabel,
          sessionId: batchRes.sessionId,
          promptTokens: batchRes.promptTokens,
          completionTokens: batchRes.completionTokens,
          savedTokens: batchRes.savedTokens,
        });
        return review.finish(batchRes);
      },
    });

    if (runAsync) {
      saveWorkspaceSnapshot(active.id, { activeReviewTaskId: task.id }, active.binding);
      sendJson(res, 200, { ok: true, async: true, taskId: task.id, task });
      return;
    }

    const batchRes = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...batchRes });
    return;
  }

  // --- Tier-3 Deep Full-Paper Review (Supports Async Background Execution + Delta Compaction) ---
  if (req.method === "POST" && url.pathname === "/api/ai/full-review") {
    const body = await readRequestBody(req);
    const requirement = String(body.requirement ?? "").trim();
    const scopeMode = String(body.scopeMode ?? "main");
    const entryTex = String(body.entryTex ?? "").trim();
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const runAsync = body.async === true;

    const { texDocuments, missing, source, excludedFiles, redactedCommentCount, scopeVerified } =
      loadReviewDocuments(active.paperDir, scopeMode, entryTex);
    const confidentialMode = body.confidentialMode === true;
    const reviewMode = body.reviewMode === "file" || body.reviewMode === "auto" ? body.reviewMode : "chunks";
    if (confidentialMode && reviewMode === "chunks") {
      throw new AppError(
        422,
        "保密模式下默认禁止源码分块群发，请切换为「智能审阅」或「仅读文件」，或关闭保密模式",
      );
    }
    const targetFiles = texDocuments.map((d) => [d.file, d.version]);
    const review = captureReviewContext(active.paperDir, body.journalId);
    const { task, promise } = taskScheduler.enqueue({
      kind: "full-review",
      title: `全文审阅 · ${review.reviewJournal.shortName} (${targetFiles.length} 个文件)`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "deep",
      dedupKey: makePromptCacheKey([
        "full-review",
        reviewMode,
        String(confidentialMode),
        String(body.forceFullContext === true),
        active.id,
        active.binding,
        review.reviewJournal.id,
        review.styleGuide,
        requirement,
        scopeMode,
        entryTex,
        preferredSessionId,
        preferredAgent,
        JSON.stringify(resolveEffectiveTaskRoleSpec("full_review", active.paperDir, inlineModelSpec)),
        JSON.stringify(loadRoutingPolicy()),
        JSON.stringify(targetFiles),
        JSON.stringify(missing),
      ]),
      runner: async ({ signal, updateMeta }) => {
        review.check();
        const reviewResult = await generateFullPaperReview({
          reviewMode,
          confidentialMode,
          onSession: (sessionId, agent) => updateMeta({ sessionId, agent }),
          workspaceBinding: active.binding,
          forceFullContext: body.forceFullContext === true,
          styleGuide: review.styleGuide,
          requirement,
          texDocuments,
          missing,
          preferredSessionId,
          preferredAgent,
          inlineModelSpec,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({
          agent: reviewResult.agent,
          modelLabel: reviewResult.modelLabel,
          sessionId: reviewResult.sessionId,
          promptTokens: reviewResult.promptTokens,
          completionTokens: reviewResult.completionTokens,
          savedTokens: reviewResult.savedTokens,
        });
        return review.finish({
          ...reviewResult,
          source,
          excludedFiles,
          redactedCommentCount,
          scopeVerified,
        });
      },
    });

    if (runAsync) {
      saveWorkspaceSnapshot(active.id, { activeReviewTaskId: task.id }, active.binding);
      sendJson(res, 200, { ok: true, async: true, taskId: task.id, task });
      return;
    }

    const reviewResult = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...reviewResult });
    return;
  }

  // --- Per-Item Author Feedback & Iteration API ---
  if (req.method === "POST" && url.pathname === "/api/ai/review-item-iterate") {
    const body = await readRequestBody(req);
    const targetTexFile = String(body.targetTexFile ?? "").trim();
    const originalLatex = String(body.originalLatex ?? "");
    const currentProposedLatex = String(body.currentProposedLatex ?? "");
    const currentIssue = String(body.currentIssue ?? "");
    const authorFeedback = String(body.authorFeedback ?? "").trim();
    const reviewRequirement = body.reviewRequirement ? String(body.reviewRequirement) : undefined;
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;

    if (!authorFeedback) {
      sendJson(res, 400, { error: "请输入你对这条修改建议的意见或要求" });
      return;
    }

    const abs = resolveUnder(active.paperDir, targetTexFile);
    if (!isManuscript(targetTexFile) || !existsSync(abs)) throw new AppError(404, "批注目标文件不存在");
    const data = readSource(abs),
      version = versionOf(data),
      raw = redactTexComments(data.replace(/\r\n?/g, "\n")).text;
    const normOrig = originalLatex.replace(/\r\n?/g, "\n");
    const hit = raw.indexOf(normOrig);
    if (hit < 0 || (body.version && body.version !== version))
      throw new AppError(409, "批注对应的原文已变化，请刷新审阅建议");
    const surroundingTexContext = raw.slice(Math.max(0, hit - 550), hit + normOrig.length + 550);

    const review = captureReviewContext(
      active.paperDir,
      body.journalId,
      originalLatex + " " + authorFeedback,
    );
    const { task, promise } = taskScheduler.enqueue({
      kind: "review-item-iterate",
      title: `单条批注迭代 (${targetTexFile})`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      runner: async ({ signal, updateMeta }) => {
        review.check();
        const resIter = await iterateSingleReviewItem({
          workspaceBinding: active.binding,
          id: body.id as string | undefined,
          version,
          inlineModelSpec: body.modelSpec as Partial<TaskRoleModelSpec> | undefined,
          styleGuide: review.styleGuide,
          targetTexFile,
          surroundingTexContext,
          originalLatex,
          currentProposedLatex,
          currentIssue,
          authorFeedback,
          reviewRequirement,
          preferredSessionId,
          preferredAgent,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({ agent: resIter.agent, sessionId: resIter.sessionId });
        return review.finish(resIter);
      },
    });

    const iterated = await promise;
    const iterFact = analyzeFactChanges(originalLatex, iterated.proposedLatex || "");
    sendJson(res, 200, {
      ok: true,
      taskId: task.id,
      ...iterated,
      ...(iterFact.reasons.length ? { factWarnings: iterFact.reasons } : {}),
      version,
    });
    return;
  }

  // --- Batch Round Iteration API (Supports Async Background + Delta-Only .tex Context) ---
  if (req.method === "POST" && url.pathname === "/api/ai/review-batch-iterate") {
    const body = await readRequestBody(req);
    const rawItems = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
    const round = Math.max(2, Number(body.round) || 2);
    const reviewRequirement = body.reviewRequirement ? String(body.reviewRequirement) : undefined;
    const globalFollowupPrompt = body.globalFollowupPrompt
      ? String(body.globalFollowupPrompt).trim()
      : undefined;
    const scopeMode = String(body.scopeMode ?? "main");
    const entryTex = String(body.entryTex ?? "").trim();
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const runAsync = body.async === true;

    if (!rawItems.length && !globalFollowupPrompt) {
      sendJson(res, 400, { error: "没有需要继续迭代的批注项或底部补充要求" });
      return;
    }

    const enrichedItems: BatchIterateInputItem[] = rawItems.map((it, idx) => {
      const targetTexFile = String(it.targetTexFile ?? "").trim();
      const originalLatex = String(it.originalLatex ?? "");
      const abs = resolveUnder(active.paperDir, targetTexFile);
      if (!isManuscript(targetTexFile) || !existsSync(abs)) throw new AppError(404, "批注目标文件不存在");
      const data = readSource(abs),
        version = versionOf(data),
        raw = redactTexComments(data.replace(/\r\n?/g, "\n")).text;
      const hit = raw.indexOf(originalLatex);
      if (hit < 0 || !originalLatex || (it.version && it.version !== version))
        throw new AppError(409, "批注对应的原文已变化，请刷新审阅建议");
      const surroundingTexContext = raw.slice(Math.max(0, hit - 520), hit + originalLatex.length + 520);

      return {
        id: String(it.id ?? `item-${idx + 1}`),
        targetTexFile,
        version,
        category: it.category ? String(it.category) : undefined,
        surroundingTexContext,
        originalLatex,
        currentProposedLatex: String(it.currentProposedLatex ?? ""),
        currentIssue: String(it.currentIssue ?? ""),
        authorFeedback: String(it.authorFeedback ?? "").trim(),
      };
    });

    const context =
      globalFollowupPrompt || body.forceFullContext === true
        ? loadReviewDocuments(active.paperDir, scopeMode, entryTex)
        : undefined;
    if (context?.missing.length)
      throw new AppError(422, "主稿依赖不全，请先检查 " + context.missing.join("、"));
    const texDocuments = context?.texDocuments;

    const review = captureReviewContext(
      active.paperDir,
      body.journalId,
      globalFollowupPrompt || enrichedItems.map((i) => i.originalLatex + " " + i.authorFeedback).join(" "),
    );
    const { task, promise } = taskScheduler.enqueue({
      kind: "review-batch-iterate",
      title: `全文审阅第 ${round} 轮批注迭代 (${enrichedItems.length} 项)`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "deep",
      runner: async ({ signal, updateMeta }) => {
        review.check();
        const batchRes = await iterateBatchReviewItems({
          workspaceBinding: active.binding,
          forceFullContext: body.forceFullContext === true,
          inlineModelSpec: body.modelSpec as Partial<TaskRoleModelSpec> | undefined,
          styleGuide: review.styleGuide,
          items: enrichedItems,
          round,
          reviewRequirement,
          globalFollowupPrompt,
          texDocuments,
          preferredSessionId,
          preferredAgent,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({
          agent: batchRes.agent,
          modelLabel: batchRes.modelLabel,
          sessionId: batchRes.sessionId,
          promptTokens: batchRes.promptTokens,
          completionTokens: batchRes.completionTokens,
          savedTokens: batchRes.savedTokens,
        });
        return review.finish(batchRes);
      },
    });

    if (runAsync) {
      saveWorkspaceSnapshot(active.id, { activeReviewTaskId: task.id }, active.binding);
      sendJson(res, 200, { ok: true, async: true, taskId: task.id, task });
      return;
    }

    const batchRes = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...batchRes });
    return;
  }

  // --- Full-Paper Review Bottom Follow-up Q&A API (Delta-Deduplicated .tex Context!) ---
  if (req.method === "POST" && url.pathname === "/api/ai/review-followup") {
    const body = await readRequestBody(req);
    const question = String(body.question ?? "").trim();
    const reviewSummary = body.reviewSummary ? String(body.reviewSummary) : undefined;
    const activeItemsSummary = body.activeItemsSummary ? String(body.activeItemsSummary) : undefined;
    const scopeMode = String(body.scopeMode ?? "main");
    const entryTex = String(body.entryTex ?? "").trim();
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;

    if (!question) {
      sendJson(res, 400, { error: "请输入追问内容" });
      return;
    }

    const { texDocuments, missing } = loadReviewDocuments(active.paperDir, scopeMode, entryTex);
    if (missing.length) throw new AppError(422, "主稿依赖不全，请先检查 " + missing.join("、"));

    const review = captureReviewContext(active.paperDir, body.journalId, question);
    const { task, promise } = taskScheduler.enqueue({
      kind: "review-followup",
      title: `审阅追问「${question.slice(0, 22)}${question.length > 22 ? "…" : ""}」`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      runner: async ({ signal, updateMeta }) => {
        review.check();
        const reply = await askFullReviewFollowup({
          workspaceBinding: active.binding,
          forceFullContext: body.forceFullContext === true,
          inlineModelSpec: body.modelSpec as Partial<TaskRoleModelSpec> | undefined,
          styleGuide: review.styleGuide,
          question,
          reviewSummary,
          activeItemsSummary,
          texDocuments,
          preferredSessionId,
          preferredAgent,
          workspaceId: active.id,
          paperDir: active.paperDir,
          signal,
        });
        updateMeta({
          agent: reply.agent,
          modelLabel: reply.modelLabel,
          sessionId: reply.sessionId,
          promptTokens: reply.promptTokens,
          completionTokens: reply.completionTokens,
          savedTokens: reply.savedTokens,
        });
        return review.finish(reply);
      },
    });

    const reply = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...reply });
    return;
  }

  throw new AppError(404, "未知的工作台请求");
}
