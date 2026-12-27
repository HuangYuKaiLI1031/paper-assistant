import type { RouteContext } from "./context.js";
import { existsSync } from "node:fs";
import { AppError, fileVersion, publish, resolveUnder } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import type { SubmissionArticleType, SubmissionStage, TaskRoleModelSpec } from "../configManager.js";
import { getJournalById, loadPaperProjectConfig } from "../configManager.js";
import { executeTaskPromptWithRole } from "../orcaAgent.js";
import { manuscriptSample } from "../reviewDocuments.js";
import { writingContext } from "../writingContext.js";
import {
  restorePreflightExceptionsFromBackup,
  runSubmissionPreflight,
  savePreflightRuleException,
} from "../submissionPreflight.js";
import {
  buildAndVerifySubmissionBundle,
  loadBundleConfig,
  planSubmissionBundle,
  restoreBundleConfigFromBackup,
  saveBundleConfig,
} from "../submissionBundle.js";
import {
  inspectSubmissionMaterials,
  restoreSubmissionMaterialsFromBackup,
  saveSubmissionMaterialsState,
  type ExternalAiPurpose,
  type ExternalAiToolRecord,
} from "../submissionMaterials.js";
import {
  bindAndSaveRevisionItem,
  exportSynchronizedRevisionTriplet,
  importRevisionDecisionLetter,
  inspectRevisionTracker,
  restoreRevisionTrackerFromBackup,
  resyncStaleRevisionLocations,
  type RevisionResolutionMode,
  type SubQuestionStoredStatus,
} from "../revisionTracker.js";

export async function submissionRoute({ req, res, url, active, signal }: RouteContext) {
  if (req.method === "POST" && url.pathname === "/api/submission/preflight") {
    const body = await readRequestBody(req);
    const report = await runSubmissionPreflight({
      paperDir: active.paperDir,
      journalId: body.journalId ? String(body.journalId) : undefined,
      stage: body.stage as SubmissionStage | undefined,
      articleType: body.articleType as SubmissionArticleType | undefined,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      pdfRelPath: body.pdfRelPath ? String(body.pdfRelPath) : undefined,
      unsavedBuffers:
        body.unsavedBuffers && typeof body.unsavedBuffers === "object"
          ? (body.unsavedBuffers as Record<string, string>)
          : undefined,
      signal,
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/preflight-exception") {
    const body = await readRequestBody(req);
    if (body.restoreBackup === true) {
      const restored = restorePreflightExceptionsFromBackup(active.paperDir);
      sendJson(res, 200, restored);
      return;
    }
    const saved = savePreflightRuleException({
      paperDir: active.paperDir,
      ruleId: String(body.ruleId ?? ""),
      reason: body.reason !== undefined ? String(body.reason) : undefined,
      clear: body.clear === true,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, saved);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/submission/bundle-config") {
    sendJson(res, 200, { ok: true, config: loadBundleConfig(active.paperDir) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/bundle-config") {
    const body = await readRequestBody(req);
    if (body.restoreBackup === true) {
      sendJson(res, 200, restoreBundleConfigFromBackup(active.paperDir));
      return;
    }
    const saved = saveBundleConfig({
      paperDir: active.paperDir,
      watchTerms: Array.isArray(body.watchTerms) ? (body.watchTerms as string[]) : undefined,
      anonymousMode: typeof body.anonymousMode === "boolean" ? body.anonymousMode : undefined,
      requireBbl: typeof body.requireBbl === "boolean" ? body.requireBbl : undefined,
      supplementaryFiles: Array.isArray(body.supplementaryFiles)
        ? (body.supplementaryFiles as string[])
        : undefined,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, saved);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/bundle-plan") {
    const body = await readRequestBody(req);
    const plan = await planSubmissionBundle({
      paperDir: active.paperDir,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      journalId: body.journalId ? String(body.journalId) : undefined,
      stage: body.stage as SubmissionStage | undefined,
      articleType: body.articleType as SubmissionArticleType | undefined,
      anonymousMode: typeof body.anonymousMode === "boolean" ? body.anonymousMode : undefined,
      requireBbl: typeof body.requireBbl === "boolean" ? body.requireBbl : undefined,
      watchTerms: Array.isArray(body.watchTerms) ? (body.watchTerms as string[]) : undefined,
      supplementaryFiles: Array.isArray(body.supplementaryFiles)
        ? (body.supplementaryFiles as string[])
        : undefined,
      pdfRelPath: body.pdfRelPath ? String(body.pdfRelPath) : undefined,
      signal,
    });
    sendJson(res, 200, { ok: true, plan });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/bundle-build") {
    const body = await readRequestBody(req);
    const result = await buildAndVerifySubmissionBundle({
      paperDir: active.paperDir,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      expectedEntryVersion: body.expectedEntryVersion ? String(body.expectedEntryVersion) : undefined,
      journalId: body.journalId ? String(body.journalId) : undefined,
      stage: body.stage as SubmissionStage | undefined,
      articleType: body.articleType as SubmissionArticleType | undefined,
      anonymousMode: typeof body.anonymousMode === "boolean" ? body.anonymousMode : undefined,
      requireBbl: typeof body.requireBbl === "boolean" ? body.requireBbl : undefined,
      watchTerms: Array.isArray(body.watchTerms) ? (body.watchTerms as string[]) : undefined,
      supplementaryFiles: Array.isArray(body.supplementaryFiles)
        ? (body.supplementaryFiles as string[])
        : undefined,
      engine: body.engine as "pdflatex" | "xelatex" | "lualatex" | undefined,
      allowBuildWithWarnings: body.allowBuildWithWarnings === true,
      signal,
    });
    sendJson(res, 200, { ok: true, result });
    return;
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/submission/materials") {
    const body = req.method === "POST" ? await readRequestBody(req) : {};
    const report = inspectSubmissionMaterials({
      paperDir: active.paperDir,
      workspaceId: active.id,
      journalId: body.journalId ? String(body.journalId) : undefined,
      stage: body.stage as SubmissionStage | undefined,
      articleType: body.articleType as SubmissionArticleType | undefined,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      signal,
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/materials-save") {
    const body = await readRequestBody(req);
    if (body.restoreBackup === true) {
      const restored = restoreSubmissionMaterialsFromBackup(active.paperDir);
      const report = inspectSubmissionMaterials({
        paperDir: active.paperDir,
        workspaceId: active.id,
        signal,
      });
      sendJson(res, 200, { ...restored, report });
      return;
    }
    const saved = saveSubmissionMaterialsState({
      paperDir: active.paperDir,
      workspaceId: active.id,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      previewOnly: body.previewOnly === true,
      autoFillFromSystemLogs: body.autoFillFromSystemLogs === true,
      separateTitlePageRequired:
        typeof body.separateTitlePageRequired === "boolean" ? body.separateTitlePageRequired : undefined,
      authors: Array.isArray(body.authors)
        ? (body.authors as Parameters<typeof saveSubmissionMaterialsState>[0]["authors"])
        : undefined,
      competingInterestsText:
        body.competingInterestsText !== undefined ? String(body.competingInterestsText) : undefined,
      fundingStatementText:
        body.fundingStatementText !== undefined ? String(body.fundingStatementText) : undefined,
      ethicsStatementText:
        body.ethicsStatementText !== undefined ? String(body.ethicsStatementText) : undefined,
      reportingChecklistName:
        body.reportingChecklistName !== undefined ? String(body.reportingChecklistName) : undefined,
      addExternalAiTool:
        body.addExternalAiTool && typeof body.addExternalAiTool === "object"
          ? (body.addExternalAiTool as {
              toolName: string;
              modelOrVersion?: string;
              usagePurpose?: ExternalAiPurpose;
              sectionsAffected?: string;
              humanVerificationNote?: string;
            })
          : undefined,
      removeExternalAiToolId: body.removeExternalAiToolId ? String(body.removeExternalAiToolId) : undefined,
      externalAiTools: Array.isArray(body.externalAiTools)
        ? (body.externalAiTools as ExternalAiToolRecord[])
        : undefined,
      confirmAllAuthorsApproved:
        body.confirmAllAuthorsApproved && typeof body.confirmAllAuthorsApproved === "object"
          ? (body.confirmAllAuthorsApproved as {
              confirmed: boolean;
              confirmedByName?: string;
              note?: string;
            })
          : undefined,
      updateAiDeclaration:
        body.updateAiDeclaration && typeof body.updateAiDeclaration === "object"
          ? (body.updateAiDeclaration as {
              choice?: "unselected" | "used_ai_disclosed" | "no_ai_used";
              confirmedByAuthor?: boolean;
              confirmedByName?: string;
              statementText?: string;
            })
          : undefined,
    });
    const report = inspectSubmissionMaterials({
      paperDir: active.paperDir,
      workspaceId: active.id,
      signal,
    });
    sendJson(res, 200, { ...saved, report });
    return;
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/submission/revision-state") {
    const body = req.method === "POST" ? await readRequestBody(req) : {};
    const roundParam =
      typeof body.round === "number"
        ? body.round
        : url.searchParams.get("round")
          ? Number(url.searchParams.get("round"))
          : undefined;
    const inspection = await inspectRevisionTracker({
      paperDir: active.paperDir,
      round: roundParam,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      unsavedBuffers:
        body.unsavedBuffers && typeof body.unsavedBuffers === "object"
          ? (body.unsavedBuffers as Record<string, string>)
          : undefined,
      signal,
    });
    sendJson(res, 200, { ok: true, inspection });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/revision-import") {
    const body = await readRequestBody(req);
    if (body.restoreBackup === true) {
      const restored = restoreRevisionTrackerFromBackup(active.paperDir);
      const inspection = await inspectRevisionTracker({ paperDir: active.paperDir, signal });
      sendJson(res, 200, { ...restored, inspection });
      return;
    }
    const imported = importRevisionDecisionLetter({
      paperDir: active.paperDir,
      round: typeof body.round === "number" ? body.round : undefined,
      decisionType: body.decisionType as
        "major_revision" | "minor_revision" | "reject_resubmit" | "conditional_accept" | undefined,
      rawDecisionLetter: String(body.rawDecisionLetter ?? ""),
      replaceExistingRound: body.replaceExistingRound === true,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    const inspection = await inspectRevisionTracker({
      paperDir: active.paperDir,
      round: imported.roundRecord.round,
      signal,
    });
    sendJson(res, 200, { ...imported, inspection });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/revision-item-save") {
    const body = await readRequestBody(req);
    const out = await bindAndSaveRevisionItem({
      paperDir: active.paperDir,
      round: typeof body.round === "number" ? body.round : undefined,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      commentId: String(body.commentId ?? ""),
      splitSubPrompts: Array.isArray(body.splitSubPrompts) ? (body.splitSubPrompts as string[]) : undefined,
      subId: body.subId ? String(body.subId) : undefined,
      promptExcerpt: body.promptExcerpt !== undefined ? String(body.promptExcerpt) : undefined,
      assignee: body.assignee !== undefined ? String(body.assignee) : undefined,
      resolutionMode: body.resolutionMode as RevisionResolutionMode | undefined,
      changeSummary: body.changeSummary !== undefined ? String(body.changeSummary) : undefined,
      authorReply: body.authorReply !== undefined ? String(body.authorReply) : undefined,
      noChangeReason: body.noChangeReason !== undefined ? String(body.noChangeReason) : undefined,
      status: body.status as SubQuestionStoredStatus | undefined,
      bindEvidence:
        body.bindEvidence && typeof body.bindEvidence === "object"
          ? (body.bindEvidence as {
              texFile: string;
              anchorSnippet: string;
              sectionOrLabel?: string;
              pdfRelPath?: string;
            })
          : undefined,
      clearEvidenceIds: Array.isArray(body.clearEvidenceIds)
        ? (body.clearEvidenceIds as string[])
        : undefined,
      closeParentComment: body.closeParentComment === true,
    });
    sendJson(res, 200, out);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/revision-resync") {
    const body = await readRequestBody(req);
    const out = await resyncStaleRevisionLocations({
      paperDir: active.paperDir,
      round: typeof body.round === "number" ? body.round : undefined,
      subId: body.subId ? String(body.subId) : undefined,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, out);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/revision-export") {
    const body = await readRequestBody(req);
    const result = await exportSynchronizedRevisionTriplet({
      paperDir: active.paperDir,
      round: typeof body.round === "number" ? body.round : undefined,
      entryTex: body.entryTex ? String(body.entryTex) : undefined,
      compilePdf: body.compilePdf === true,
      engine: body.engine as "pdflatex" | "xelatex" | "lualatex" | undefined,
      allowIncompleteDraft: body.allowIncompleteDraft === true,
      signal,
    });
    sendJson(res, 200, { ok: true, result });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/material-write") {
    const body = await readRequestBody(req);
    const rel = String(body.fileName ?? "")
      .trim()
      .replace(/\\/g, "/");
    const content = String(body.content ?? "");
    const abs = resolveUnder(active.paperDir, rel);
    const before = fileVersion(abs);
    if (before && body.overwrite !== true) {
      throw new AppError(409, `文件 ${rel} 已存在；如需覆盖请在界面明确确认覆盖写入`);
    }
    publish([{ file: abs, before, data: content }], `保存投稿材料 ${rel}`, { paperDir: active.paperDir });
    sendJson(res, 200, {
      ok: true,
      fileName: rel,
      version: fileVersion(abs),
      existedBefore: Boolean(before),
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/submission/ai-assist") {
    const body = await readRequestBody(req);
    const task = String(body.task ?? "");
    const cfg = loadPaperProjectConfig(active.paperDir, active.name);
    const journalId = body.journalId ? String(body.journalId) : cfg.targetJournalId;
    const journal = getJournalById(journalId);
    const stage = (body.stage as SubmissionStage | undefined) ?? cfg.submissionStage ?? "initial";
    const articleType =
      (body.articleType as SubmissionArticleType | undefined) ?? cfg.submissionArticleType ?? "regular";
    const venueLabel = journal
      ? `${journal.name}${journal.edition ? " " + journal.edition : ""}`
      : journalId || "目标刊会";
    const { styleGuide } = writingContext(active.paperDir, true);
    let sample = "";
    try {
      sample = manuscriptSample(active.paperDir, 9000);
    } catch {
      sample = "";
    }
    const extraNote = body.customInstruction
      ? `\n作者补充要求：${String(body.customInstruction).trim()}`
      : "";

    let prompt = "";
    let suggestedFileName = "";
    if (task === "preflight_fix") {
      const rep = await runSubmissionPreflight({
        paperDir: active.paperDir,
        journalId,
        stage,
        articleType,
        signal,
      });
      const issues = rep.rules
        .filter((r) => r.status !== "pass" && r.status !== "unknown")
        .map(
          (r) =>
            `- [${r.strength}/${r.status}] ${r.title}: ${r.measurement.summary} | 定位: ${r.location?.file || ""} | 依据: ${r.basis.description}`,
        )
        .join("\n");
      prompt = [
        `你是学术投稿合规顾问。针对目标「${venueLabel}」（阶段: ${stage}，稿型: ${articleType}），请基于以下确定性检查发现的未通过/待核对项，给出最小化、可落地的修改建议与可直接参考的 LaTeX 片段。`,
        "硬性约束：严禁编造实验指标、严禁替作者宣称“未使用 AI”或“全体作者同意”、勿调用外部工具。",
        styleGuide,
        "当前投稿前核查未通过/待核对条目：\n" +
          (issues || "（当前所有硬性规则已通过，请给出终投前可读性与表达收口建议）"),
        sample ? "论文关键内容节选：\n" + sample : "",
        extraNote,
      ]
        .filter(Boolean)
        .join("\n\n");
    } else if (task === "anonymity_prose_audit") {
      const plan = await planSubmissionBundle({
        paperDir: active.paperDir,
        journalId,
        stage,
        articleType,
        signal,
      });
      prompt = [
        `你是双盲投稿隐私审查助手。当前目标「${venueLabel}」（审稿机制: ${plan.anonymityPolicy.reviewModel}，阶段: ${stage}）。`,
        '请通读下方稿件节选，排查正则表达式难以捕获的语义自暴露线索，例如：以第一人称指代自己过往实名工作（"In our previous work [12]..."）、暴露所属医院/实验室内部专有数据集名称、隐晦基金/伦理审批编号、项目代号等。',
        "逐条输出【原句定位 + 泄露风险 + 第三人称匿名改写建议】；若未发现隐蔽自暴露则明确说明。勿调用工具。",
        sample ? "论文内容节选：\n" + sample : "（当前目录未提取到正文）",
        extraNote,
      ]
        .filter(Boolean)
        .join("\n\n");
    } else if (task === "draft_material") {
      const kind = String(body.materialKind ?? "cover_letter");
      if (kind === "highlights") {
        suggestedFileName = "highlights.txt";
        prompt = [
          `请根据下方论文节选，为「${venueLabel}」起草独立 Highlights 草稿。`,
          "严格要求：输出 3 到 5 条英文要点（每行以 `- ` 开头），**每条含空格绝对不超过 85 个字符**，忠实于文中已有结论，严禁编造任何未出现的数据或指标。勿调用工具。",
          sample,
          extraNote,
        ]
          .filter(Boolean)
          .join("\n\n");
      } else if (kind === "significance") {
        suggestedFileName = "significance.md";
        prompt = [
          `请根据下方论文节选，为「${venueLabel}」起草 Statement of Significance（研究意义说明）英文草稿，分段清晰回答：1) What is the problem? 2) What is the main methodological/clinical advance? 3) How does it differ from prior work?`,
          "严格忠实于原文数据，不得捏造数字或夸大结论；文首标明 `[Draft for Author Review]`。勿调用工具。",
          sample,
          extraNote,
        ]
          .filter(Boolean)
          .join("\n\n");
      } else {
        suggestedFileName = "cover_letter.md";
        prompt = [
          `请根据下方论文节选，为「${venueLabel}」（阶段: ${stage}）起草一封专业、克制的英文 Cover Letter 草稿。`,
          "要求：1) 准确概括研究动机、方法亮点与主要验证发现；2) 预留 `[AUTHOR TO CONFIRM: All authors have read and approved...]` 和 `[AUTHOR TO CONFIRM: AI usage & competing interests]` 占位符，绝不可替作者自动勾选声明；3) 严禁虚构指标。勿调用工具。",
          styleGuide,
          sample,
          extraNote,
        ]
          .filter(Boolean)
          .join("\n\n");
      }
    } else if (task === "draft_revision_reply") {
      const insp = await inspectRevisionTracker({
        paperDir: active.paperDir,
        round: typeof body.round === "number" ? body.round : undefined,
        signal,
      });
      const cid = String(body.commentId ?? "");
      const sid = String(body.subId ?? "");
      const comment = insp.currentRound?.comments.find((c) => c.commentId === cid);
      const sub = comment?.subQuestions.find((s) => s.subId === sid) ?? comment?.subQuestions[0];
      if (!comment || !sub) {
        throw new AppError(404, "找不到指定的审稿意见或子问题，请先导入决定信");
      }
      const evBlock = sub.evidenceLocations
        .map((e) => `[${e.texFile}:L${e.boundLineStart}] ${e.anchorSnippet}`)
        .join("\n");
      prompt = [
        `你是顶刊返修回复信起草助手（目标: ${venueLabel}）。请针对审稿人子问题起草礼貌、专业、直击要点的英文 Point-by-Point 回复草稿（只输出可直接填入回复框的答复正文，勿加多余寒暄，勿编造未在证据中出现的数值，勿调用工具）。`,
        `审稿意见原文 (${comment.commentId} · ${comment.reviewerLabel})：\n${comment.verbatimText}`,
        `当前聚焦子问题 (${sub.subId})：\n${sub.promptExcerpt}`,
        `处理模式：${sub.resolutionMode === "no_change_with_reason" ? "不修改原稿（附学术理由）" : "已修改原稿并附证据"}`,
        sub.changeSummary ? `作者修改摘要：${sub.changeSummary}` : "",
        sub.noChangeReason ? `作者不改稿理由：${sub.noChangeReason}` : "",
        evBlock
          ? `已绑定的原稿修改证据：\n${evBlock}`
          : "（作者尚未绑定具体修改片段，请用 [INSERT REVISED LOCATION] 标注需核对之处）",
        extraNote,
      ]
        .filter(Boolean)
        .join("\n\n");
    } else {
      throw new AppError(400, "未知的投稿 AI 辅助任务类型");
    }

    const turn = await executeTaskPromptWithRole({
      tier: "balanced",
      taskRole: "full_review",
      prompt,
      inlineModelSpec: body.modelSpec as Partial<TaskRoleModelSpec> | undefined,
      preferredSessionId: body.sessionId ? String(body.sessionId) : undefined,
      preferredAgent: body.agent ? String(body.agent) : undefined,
      workspaceId: active.id,
      paperDir: active.paperDir,
      timeoutMs: 90_000,
      signal,
    });
    sendJson(res, 200, {
      ok: true,
      task,
      draftText: turn.replyText,
      suggestedFileName: suggestedFileName || undefined,
      fileExists: suggestedFileName ? existsSync(resolveUnder(active.paperDir, suggestedFileName)) : false,
      sessionId: turn.sessionId,
      agent: turn.agent,
      modelLabel: turn.modelLabel,
      promptTokens: turn.promptTokens,
      completionTokens: turn.completionTokens,
    });
    return;
  }

  throw new AppError(404, "未知的投稿与返修接口");
}
