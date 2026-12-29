import { randomUUID } from "node:crypto";
import { AppError } from "../../lib/files.js";
import { listAcademicGuides, matchSectionGuideCard } from "../academicGuides.js";
import {
  buildChineseAcademicTransformPrompt,
  buildOfflineChineseTransformFallback,
  detectChineseInputKind,
  discoverDraftTargets,
  extractManuscriptContextTerms,
  insertBridgedDraft,
  parseChineseTransformReply,
  type ChineseTransformAction,
  type ChineseTransformOption,
  type DraftInsertTargetMode,
  type LatexPlacementMode,
} from "../chineseDraftBridge.js";
import {
  getJournalById,
  loadPaperProjectConfig,
  resolveEffectiveTaskRoleSpec,
  type TaskRoleModelSpec,
} from "../configManager.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { executeIdeationAgentTurn, executeTaskPromptWithRole, loadRoutingPolicy } from "../orcaAgent.js";
import {
  buildIdeationMentorPrompt,
  exportIdeationOutlineFile,
  IDEATION_STAGE_METAS,
  loadPaperIdeationState,
  parseIdeationAgentReply,
  runOfflineIdeationCoachTurn,
  savePaperIdeationState,
  scaffoldLatexFromIdeation,
  type IdeationBlueprint,
  type IdeationChatTurn,
  type IdeationStage,
} from "../paperIdeation.js";
import { loadCorpusIndex } from "../referenceCorpus.js";
import { taskScheduler } from "../scheduler.js";
import { getCachedPromptResult, makePromptCacheKey, setCachedPromptResult } from "../tokenOptimizer.js";
import type { RouteContext } from "./context.js";

function clampIdeationStage(val: unknown): IdeationStage | undefined {
  const n = Number(val);
  if (n === 1 || n === 2 || n === 3 || n === 4 || n === 5) return n;
  return undefined;
}

export async function ideationRoute({ req, res, url, active, bindSession }: RouteContext) {
  if (req.method === "GET" && url.pathname === "/api/guides") {
    const kindParam = url.searchParams.get("kind");
    const kind = kindParam === "section" || kindParam === "figure" ? kindParam : undefined;
    const hint = url.searchParams.get("hint") || "";
    sendJson(res, 200, {
      ok: true,
      cards: listAcademicGuides(kind),
      matchedSectionCard: matchSectionGuideCard(hint),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ideation/state") {
    const cfg = loadPaperProjectConfig(active.paperDir, active.name);
    const journal = getJournalById(cfg.targetJournalId) || null;
    const state = loadPaperIdeationState(active.paperDir);
    sendJson(res, 200, {
      ok: true,
      state,
      stages: IDEATION_STAGE_METAS,
      targetJournal: journal
        ? { id: journal.id, name: journal.name, shortName: journal.shortName, edition: journal.edition }
        : null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ideation/save") {
    const body = await readRequestBody(req);
    const stage = clampIdeationStage(body.stage);
    const language = body.language === "zh" ? "zh" : body.language === "en" ? "en" : undefined;
    const blueprintPatch =
      body.blueprintPatch && typeof body.blueprintPatch === "object"
        ? (body.blueprintPatch as Partial<Record<keyof IdeationBlueprint, unknown>>)
        : undefined;
    const saved = savePaperIdeationState({
      paperDir: active.paperDir,
      stage,
      language,
      blueprintPatch,
      reset: body.reset === true,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, { ok: true, state: saved, stages: IDEATION_STAGE_METAS });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ideation/turn") {
    const body = await readRequestBody(req);
    const userMessage = String(body.message ?? "").trim();
    if (!userMessage) throw new AppError(400, "请输入本轮构思想法或问题");

    const targetStage = clampIdeationStage(body.stage);
    const language = body.language === "zh" ? "zh" : body.language === "en" ? "en" : undefined;
    const mode = body.mode === "offline" ? "offline" : "auto";
    const allowOfflineFallback = body.allowOfflineFallback !== false;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;

    const current = loadPaperIdeationState(active.paperDir);
    if (language && language !== current.language) {
      current.language = language;
    }
    if (targetStage) {
      current.stage = targetStage;
    }

    const cfg = loadPaperProjectConfig(active.paperDir, active.name);
    const journal = getJournalById(cfg.targetJournalId) || null;
    let corpusTitles: string[] = [];
    try {
      corpusTitles = loadCorpusIndex(active.paperDir)
        .map((it) => it.title)
        .filter(Boolean)
        .slice(0, 8);
    } catch {}

    const userTurn: IdeationChatTurn = {
      id: "u-" + randomUUID().slice(0, 8),
      role: "user",
      text: userMessage,
      stage: current.stage,
      createdAt: Date.now(),
    };

    if (mode === "offline") {
      const coached = runOfflineIdeationCoachTurn({
        state: current,
        userMessage,
        targetStage: current.stage,
        journal,
      });
      const assistantTurn: IdeationChatTurn = {
        id: "a-" + randomUUID().slice(0, 8),
        role: "assistant",
        text: coached.replyMarkdown,
        stage: coached.nextStage,
        source: "offline_coach",
        modelLabel: "本地结构化构思向导",
        suggestedReplies: coached.suggestedReplies,
        createdAt: Date.now(),
      };
      const updated = savePaperIdeationState({
        paperDir: active.paperDir,
        stage: coached.nextStage,
        language: current.language,
        blueprintPatch: coached.blueprintPatch,
        appendMessages: [userTurn, assistantTurn],
      });
      sendJson(res, 200, {
        ok: true,
        source: "offline_coach",
        state: updated,
        assistantTurn,
      });
      return;
    }

    const sessionToReuse = preferredSessionId || current.sessionId || undefined;
    const { task, promise } = taskScheduler.enqueue({
      kind: "ideation-turn",
      title: `论文构思第 ${current.stage}/5 步 · ${userMessage.slice(0, 22)}${userMessage.length > 22 ? "…" : ""}`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "deep",
      runner: async ({ signal, updateMeta }) => {
        try {
          const hasExisting = Boolean(sessionToReuse && sessionToReuse !== "auto");
          const promptWithHistory = buildIdeationMentorPrompt({
            state: current,
            userMessage,
            targetStage: current.stage,
            journal,
            corpusTitles,
            hasExistingSession: hasExisting,
          });
          const turnRes = await executeIdeationAgentTurn({
            prompt: promptWithHistory,
            fallbackFullPrompt: hasExisting
              ? () =>
                  buildIdeationMentorPrompt({
                    state: current,
                    userMessage,
                    targetStage: current.stage,
                    journal,
                    corpusTitles,
                    hasExistingSession: false,
                  })
              : undefined,
            preferredSessionId: sessionToReuse,
            preferredAgent,
            inlineModelSpec: inlineModelSpec ?? resolveEffectiveTaskRoleSpec("chat", active.paperDir),
            workspaceId: active.id,
            paperDir: active.paperDir,
            signal,
          });
          if (turnRes.sessionId) bindSession(turnRes.sessionId);
          updateMeta({
            agent: turnRes.agent,
            modelLabel: turnRes.modelLabel,
            sessionId: turnRes.sessionId,
            promptTokens: turnRes.promptTokens,
            completionTokens: turnRes.completionTokens,
          });

          const parsed = parseIdeationAgentReply(turnRes.replyText, current.stage);
          const assistantTurn: IdeationChatTurn = {
            id: "a-" + randomUUID().slice(0, 8),
            role: "assistant",
            text: parsed.replyMarkdown,
            stage: parsed.nextStage,
            source: "agent",
            modelLabel: turnRes.modelLabel || turnRes.agent,
            suggestedReplies: parsed.suggestedReplies,
            createdAt: Date.now(),
          };
          const updated = savePaperIdeationState({
            paperDir: active.paperDir,
            stage: parsed.nextStage,
            language: current.language,
            sessionId: turnRes.sessionId,
            blueprintPatch: parsed.blueprintPatch,
            appendMessages: [userTurn, assistantTurn],
          });
          return {
            source: "agent" as const,
            state: updated,
            assistantTurn,
            agent: turnRes.agent,
            modelLabel: turnRes.modelLabel,
            sessionId: turnRes.sessionId,
          };
        } catch (err) {
          if (!allowOfflineFallback || signal.aborted) throw err;
          const coached = runOfflineIdeationCoachTurn({
            state: current,
            userMessage,
            targetStage: current.stage,
            journal,
          });
          const errHint = err instanceof Error ? err.message : String(err);
          const assistantTurn: IdeationChatTurn = {
            id: "a-" + randomUUID().slice(0, 8),
            role: "assistant",
            text:
              `> *注：本机 Orca Agent 当前未就绪（${errHint.slice(0, 80)}），已自动切换至本地结构化构思向导继续保存你的构思进度；连接 Orca 后可随时无缝切换为 AI 深度对谈。*\n\n` +
              coached.replyMarkdown,
            stage: coached.nextStage,
            source: "offline_coach",
            modelLabel: "本地结构化构思向导（离线回退）",
            suggestedReplies: coached.suggestedReplies,
            createdAt: Date.now(),
          };
          const updated = savePaperIdeationState({
            paperDir: active.paperDir,
            stage: coached.nextStage,
            language: current.language,
            blueprintPatch: coached.blueprintPatch,
            appendMessages: [userTurn, assistantTurn],
          });
          return {
            source: "offline_coach" as const,
            fallbackReason: errHint,
            state: updated,
            assistantTurn,
          };
        }
      },
    });

    const out = await promise;
    sendJson(res, 200, { ok: true, taskId: task.id, ...out });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ideation/export-outline") {
    const body = await readRequestBody(req);
    const exported = exportIdeationOutlineFile({
      paperDir: active.paperDir,
      writeRootCopy: body.writeRootCopy !== false,
    });
    sendJson(res, 200, { ok: true, ...exported });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ideation/scaffold") {
    const body = await readRequestBody(req);
    const resScaffold = scaffoldLatexFromIdeation({
      paperDir: active.paperDir,
      previewOnly: body.previewOnly === true,
      overwriteExisting: body.overwrite === true,
    });
    sendJson(res, 200, resScaffold);
    return;
  }

  // --- Chinese Outline / Draft -> Polish & Academic English LaTeX Bridge ---
  if (url.pathname === "/api/draft/targets") {
    const body = req.method === "POST" ? await readRequestBody(req) : {};
    const targets = discoverDraftTargets({
      paperDir: active.paperDir,
      selectedText: typeof body.selectedText === "string" ? body.selectedText : undefined,
      enclosingHeading: typeof body.enclosingHeading === "string" ? body.enclosingHeading : undefined,
      sourceFile: typeof body.sourceFile === "string" ? body.sourceFile : undefined,
      activeTex: typeof body.activeTex === "string" ? body.activeTex : undefined,
    });
    sendJson(res, 200, { ok: true, targets });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/draft/transform") {
    const body = await readRequestBody(req);
    const action: ChineseTransformAction =
      body.action === "assist_write"
        ? "assist_write"
        : body.action === "polish_zh"
          ? "polish_zh"
          : "translate_en";
    const text = String(body.text ?? "").trim();
    if (!text) throw new AppError(400, "缺少待处理的文本");

    const inputKindOverride =
      body.inputKind === "outline" || body.inputKind === "paragraph" ? body.inputKind : "auto";
    const inputKind = detectChineseInputKind(text, inputKindOverride);
    const context = typeof body.context === "string" ? body.context : undefined;
    const enclosingHeading = typeof body.enclosingHeading === "string" ? body.enclosingHeading : undefined;
    const sourceFile = typeof body.sourceFile === "string" ? body.sourceFile : undefined;
    const activeTex = typeof body.activeTex === "string" ? body.activeTex : undefined;
    const userInstruction =
      typeof body.userInstruction === "string" ? body.userInstruction.trim() : undefined;
    const mode = body.mode === "offline" ? "offline" : "auto";
    const allowOfflineFallback = body.allowOfflineFallback !== false;
    const preferredSessionId = body.sessionId ? String(body.sessionId) : undefined;
    const preferredAgent = body.agent ? String(body.agent) : undefined;
    const inlineModelSpec =
      body.modelSpec && typeof body.modelSpec === "object"
        ? (body.modelSpec as Partial<TaskRoleModelSpec>)
        : undefined;

    const targets = discoverDraftTargets({
      paperDir: active.paperDir,
      selectedText: text,
      enclosingHeading,
      sourceFile,
      activeTex,
    });

    if (mode === "offline") {
      const offline = buildOfflineChineseTransformFallback({
        sourceText: text,
        action,
        inputKind,
        userInstruction,
      });
      sendJson(res, 200, {
        ok: true,
        source: "offline_helper",
        action,
        inputKind,
        modelLabel: "本地结构化模板（离线模式）",
        ...offline,
        targets,
      });
      return;
    }

    const { prompt, guideCount, guideJournal } = buildChineseAcademicTransformPrompt({
      paperDir: active.paperDir,
      action,
      text,
      inputKind,
      context,
      enclosingHeading,
      userInstruction,
    });

    const effectiveRoleSpec = resolveEffectiveTaskRoleSpec("suggest", active.paperDir, inlineModelSpec);
    const cacheKey = makePromptCacheKey([
      "zh-draft-transform.v1",
      active.id,
      active.binding,
      action,
      inputKind,
      JSON.stringify(effectiveRoleSpec),
      JSON.stringify(loadRoutingPolicy()),
      preferredAgent,
      preferredSessionId,
      prompt,
    ]);

    if (!preferredSessionId || preferredSessionId === "auto") {
      const hit = getCachedPromptResult<{
        diagnosis: string;
        options: ChineseTransformOption[];
        agent: string;
        modelLabel: string;
      }>(cacheKey, "balanced");
      if (hit.hit) {
        sendJson(res, 200, {
          ok: true,
          source: "agent",
          cached: true,
          action,
          inputKind,
          guideCount,
          guideJournal,
          ...hit.value,
          promptTokens: 0,
          completionTokens: 0,
          targets,
        });
        return;
      }
    }

    const titlePrefix =
      action === "assist_write" ? "AI辅助写作" : action === "translate_en" ? "学术英文转译" : "中文学术润色";
    const knownCiteKeys = extractManuscriptContextTerms(active.paperDir).citeKeys;
    const { task, promise } = taskScheduler.enqueue({
      kind: "suggest",
      title: `${titlePrefix}「${text.replace(/\s+/g, " ").slice(0, 22)}${text.length > 22 ? "…" : ""}」`,
      workspaceId: active.id,
      workspaceName: active.name,
      tier: "balanced",
      dedupKey: cacheKey,
      runner: async ({ signal, updateMeta }) => {
        try {
          const turn = await executeTaskPromptWithRole({
            tier: "balanced",
            taskRole: "suggest",
            prompt,
            inlineModelSpec,
            preferredSessionId,
            preferredAgent,
            workspaceId: active.id,
            paperDir: active.paperDir,
            timeoutMs: 85_000,
            signal,
          });
          if (turn.sessionId) bindSession(turn.sessionId);
          updateMeta({
            agent: turn.agent,
            modelLabel: turn.modelLabel,
            sessionId: turn.sessionId,
            promptTokens: turn.promptTokens,
            completionTokens: turn.completionTokens,
          });
          const parsed = parseChineseTransformReply({
            rawReply: turn.replyText,
            sourceText: text,
            action,
            inputKind,
            userInstruction,
            allowedCiteKeys: knownCiteKeys,
          });
          const payload = {
            diagnosis: parsed.diagnosis,
            options: parsed.options,
            agent: turn.agent,
            modelLabel: turn.modelLabel,
            sessionId: turn.sessionId,
            promptTokens: turn.promptTokens,
            completionTokens: turn.completionTokens,
          };
          setCachedPromptResult(
            cacheKey,
            {
              diagnosis: parsed.diagnosis,
              options: parsed.options,
              agent: turn.agent,
              modelLabel: turn.modelLabel,
            },
            turn.promptTokens + turn.completionTokens,
          );
          return {
            source: "agent" as const,
            ...payload,
          };
        } catch (err) {
          const isUnavailable = err instanceof AppError && (err.status === 503 || err.status === 502);
          if (!allowOfflineFallback || !isUnavailable || signal.aborted) throw err;
          const offline = buildOfflineChineseTransformFallback({
            sourceText: text,
            action,
            inputKind,
            userInstruction,
          });
          return {
            source: "offline_helper" as const,
            fallbackReason: err instanceof Error ? err.message : String(err),
            agent: "offline",
            modelLabel: "本地结构化模板（离线回退）",
            sessionId: "",
            promptTokens: 0,
            completionTokens: 0,
            ...offline,
          };
        }
      },
    });

    const out = await promise;
    sendJson(res, 200, {
      ok: true,
      taskId: task.id,
      action,
      inputKind,
      guideCount,
      guideJournal,
      ...out,
      targets,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/draft/insert") {
    const body = await readRequestBody(req);
    const inserted = insertBridgedDraft({
      paperDir: active.paperDir,
      targetMode: body.targetMode as DraftInsertTargetMode,
      content: String(body.content ?? ""),
      contentLang: body.contentLang === "zh" ? "zh" : "en_latex",
      sourceText: typeof body.sourceText === "string" ? body.sourceText : undefined,
      sourceFile: typeof body.sourceFile === "string" ? body.sourceFile : undefined,
      sourceVersion: typeof body.sourceVersion === "string" ? body.sourceVersion : undefined,
      selectionStart: typeof body.selectionStart === "number" ? body.selectionStart : undefined,
      selectionEnd: typeof body.selectionEnd === "number" ? body.selectionEnd : undefined,
      outlineFile: typeof body.outlineFile === "string" ? body.outlineFile : undefined,
      outlineSectionId: typeof body.outlineSectionId === "string" ? body.outlineSectionId : undefined,
      includeSourceZh: body.includeSourceZh === true,
      targetTexFile: typeof body.targetTexFile === "string" ? body.targetTexFile : undefined,
      targetSectionId: typeof body.targetSectionId === "string" ? body.targetSectionId : undefined,
      placementMode: body.placementMode as LatexPlacementMode | undefined,
      cursorOffset: typeof body.cursorOffset === "number" ? body.cursorOffset : undefined,
      keepZhComment: body.keepZhComment === true,
      highlightChange: body.highlightChange === true,
      confirmFactWarning: body.confirmFactWarning === true,
      previewOnly: body.previewOnly === true,
    });
    sendJson(res, 200, inserted);
    return;
  }

  res.writeHead(404);
  res.end("Not found");
}
