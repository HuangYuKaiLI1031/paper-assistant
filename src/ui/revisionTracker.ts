import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  AppError,
  ensurePaperTmp,
  fileVersion,
  resolveUnder,
  versionOf,
  withFileLocks,
  writeJson,
} from "../lib/files.js";
import { compileLatex, type CompileLatexInput } from "../tools/compileLatex.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { extractPdfLayout } from "./pdfInteractive.js";
import { unwrapParevInString } from "./revisionHighlight.js";

export type RevisionResolutionMode = "manuscript_change" | "no_change_with_reason";
export type SubQuestionStoredStatus = "open" | "in_progress" | "resolved";
export type SubQuestionEffectiveStatus = "open" | "in_progress" | "stale_location" | "resolved";

export interface RevisionEvidenceLocation {
  id: string;
  texFile: string;
  anchorSnippet: string;
  boundLineStart: number;
  boundLineEnd: number;
  boundTexVersion: string;
  boundPdfPath?: string | null;
  boundPdfPage?: number | null;
  boundPdfVersion?: string | null;
  sectionOrLabel?: string;
}

export interface EvaluatedEvidenceLocation extends RevisionEvidenceLocation {
  locationStale: boolean;
  freshness: "valid" | "line_shifted" | "pdf_page_shifted" | "anchor_missing" | "ambiguous_after_edit";
  currentLineStart: number | null;
  currentLineEnd: number | null;
  currentTexVersion: string | null;
  currentPdfPage: number | null;
  currentPdfVersion: string | null;
  staleReason?: string;
}

export interface RevisionSubQuestionRecord {
  subId: string;
  promptExcerpt: string;
  assignee: string;
  resolutionMode: RevisionResolutionMode;
  changeSummary: string;
  authorReply: string;
  noChangeReason: string;
  evidenceLocations: RevisionEvidenceLocation[];
  status: SubQuestionStoredStatus;
  updatedAt: number;
}

export interface EvaluatedSubQuestion extends Omit<RevisionSubQuestionRecord, "evidenceLocations"> {
  evidenceLocations: EvaluatedEvidenceLocation[];
  effectiveStatus: SubQuestionEffectiveStatus;
  blockingIssue?: string;
}

export interface ReviewerCommentRecord {
  commentId: string;
  reviewerLabel: string;
  verbatimText: string;
  subQuestions: RevisionSubQuestionRecord[];
  closedAt: number | null;
}

export interface EvaluatedReviewerComment extends Omit<ReviewerCommentRecord, "subQuestions"> {
  subQuestions: EvaluatedSubQuestion[];
  totalSubQuestions: number;
  resolvedSubQuestions: number;
  canClose: boolean;
  effectiveStatus: "open" | "partial" | "stale_location" | "resolved";
}

export interface RevisionExportRecord {
  exportId: string;
  exportedAt: number;
  round: number;
  sourceSnapshotHash: string;
  exportDirRel: string;
  cleanEntryRel: string;
  markedEntryRel: string;
  responseMdRel: string;
  responseTexRel: string;
  compiledPdfs: {
    cleanPdfRel?: string | null;
    markedPdfRel?: string | null;
    responsePdfRel?: string | null;
  };
}

export interface RevisionRoundRecord {
  round: number;
  decisionType: "major_revision" | "minor_revision" | "reject_resubmit" | "conditional_accept";
  rawDecisionLetter: string;
  rawDecisionLetterSha256: string;
  importedAt: number;
  comments: ReviewerCommentRecord[];
  frozenExports: RevisionExportRecord[];
}

export interface StoredRevisionTrackerFile {
  schemaVersion: 1;
  updatedAt: number;
  activeRound: number;
  rounds: RevisionRoundRecord[];
}

export interface EvaluatedRevisionRound {
  round: number;
  decisionType: RevisionRoundRecord["decisionType"];
  rawDecisionLetter: string;
  rawDecisionLetterSha256: string;
  importedAt: number;
  comments: EvaluatedReviewerComment[];
  frozenExports: RevisionExportRecord[];
  summary: {
    totalComments: number;
    resolvedComments: number;
    totalSubQuestions: number;
    resolvedSubQuestions: number;
    staleSubQuestions: number;
    readyForTripletExport: boolean;
  };
}

export interface RevisionTrackerInspection {
  updatedAt: number;
  activeRound: number;
  availableRounds: number[];
  currentRound: EvaluatedRevisionRound | null;
}

export interface SynchronizedRevisionTripletResult {
  exportId: string;
  round: number;
  exportedAt: number;
  sourceSnapshotHash: string;
  deliverable: boolean;
  exportDirRel: string;
  exportDirAbs: string;
  manifestPathAbs: string;
  clean: {
    sourceSnapshotHash: string;
    entryTexAbs: string;
    pdfAbs: string | null;
    strippedParevCount: number;
  };
  marked: {
    sourceSnapshotHash: string;
    entryTexAbs: string;
    pdfAbs: string | null;
    activeHighlightSpans: number;
  };
  responseLetter: {
    sourceSnapshotHash: string;
    markdownAbs: string;
    texAbs: string;
    pdfAbs: string | null;
  };
}

function trackerStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/revision-tracker.json", true);
}

export function loadRevisionTrackerStore(paperDir: string): StoredRevisionTrackerFile {
  const fp = trackerStorePath(paperDir);
  if (!existsSync(fp)) {
    return {
      schemaVersion: 1,
      updatedAt: 0,
      activeRound: 1,
      rounds: [],
    };
  }
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    activeRound: typeof parsed?.activeRound === "number" && parsed.activeRound >= 1 ? parsed.activeRound : 1,
    rounds: Array.isArray(parsed?.rounds) ? parsed.rounds : [],
  };
}

export function restoreRevisionTrackerFromBackup(paperDir: string): {
  ok: true;
  store: StoredRevisionTrackerFile;
} {
  const fp = trackerStorePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到返修跟踪记录备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, store: loadRevisionTrackerStore(paperDir) };
  });
}

function lineRangeOfSnippet(
  fullText: string,
  snippet: string,
): { count: number; lineStart: number | null; lineEnd: number | null } {
  const needle = snippet.replace(/\r\n?/g, "\n").trim();
  if (!needle) return { count: 0, lineStart: null, lineEnd: null };
  const hay = fullText.replace(/\r\n?/g, "\n");
  let count = 0;
  let firstIdx = -1;
  let pos = 0;
  while (pos <= hay.length - needle.length) {
    const idx = hay.indexOf(needle, pos);
    if (idx === -1) break;
    if (count === 0) firstIdx = idx;
    count++;
    pos = idx + Math.max(1, needle.length);
  }
  if (count === 0) return { count: 0, lineStart: null, lineEnd: null };
  let lineStart = 1;
  for (let i = 0; i < firstIdx; i++) {
    if (hay[i] === "\n") lineStart++;
  }
  const lineEnd = lineStart + (needle.match(/\n/g)?.length ?? 0);
  return { count, lineStart, lineEnd };
}

function plainProbeFromLatex(snippet: string): string {
  return snippet
    .replace(/\\parev(?:\[[^\]]*\])?\{/g, " ")
    .replace(/\\(?:cite|citep|citet|ref|autoref|cref|Cref|eqref|label)\*?(?:\[[^\]]*\])?\{[^}]*\}/g, " ")
    .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, " ")
    .replace(/[{}~$^&_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function locateSnippetPageInPdf(pdfAbsPath: string, anchorSnippet: string): Promise<number | null> {
  if (!existsSync(pdfAbsPath) || !statSync(pdfAbsPath).isFile()) return null;
  const probe = plainProbeFromLatex(anchorSnippet);
  if (probe.length < 4) return null;
  try {
    const layout = await extractPdfLayout(pdfAbsPath);
    const normProbe = probe.toLowerCase();
    const shortProbe = normProbe.slice(0, Math.min(normProbe.length, 48));
    const matchedPages: number[] = [];
    for (const pg of layout.pages) {
      const normPage = pg.fullText.replace(/\s+/g, " ").toLowerCase();
      if (normPage.includes(normProbe) || (shortProbe.length >= 14 && normPage.includes(shortProbe))) {
        matchedPages.push(pg.page);
      }
    }
    return matchedPages.length === 1 ? matchedPages[0] : (matchedPages[0] ?? null);
  } catch {
    return null;
  }
}

export function splitSingleCommentIntoSubPrompts(verbatim: string): string[] {
  const clean = verbatim.replace(/\r\n?/g, "\n").trim();
  if (!clean) return [];

  // 1. Explicit inline sub-numbering like (a) ... (b) ... or (1) ... (2) ...
  const parenParts = clean
    .split(/(?=(?:^|\s)[(（](?:[a-d]|[1-4]|[ivx]+)[)）]\s+)/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
  if (parenParts.length >= 2) return parenParts;

  // 2. Multi-question marks (? / ？) where at least two substantive questions appear
  const questionSentences = clean
    .split(/(?<=[?？])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8);
  if (questionSentences.length >= 2) return questionSentences;

  // 3. Compound imperative tasks ("Please clarify X, and add/provide/compare/evaluate Y." or Chinese "请...，并(且)?(补充|说明|增加|对比|分析|提供|解释)...")
  const zhSplit = clean.match(
    /^([\s\S]{6,}?)[，,；;]\s*(?:并(?:且)?|同时|另外|此外)\s*((?:请)?(?:补充|说明|增加|对比|分析|提供|解释|讨论|核对|验证)[\s\S]{4,})$/,
  );
  if (zhSplit) {
    return [zhSplit[1].trim() + "。", zhSplit[2].trim()];
  }

  const enSplit = clean.match(
    /^([\s\S]{10,}?)(?:,\s*and|;\s*(?:also|furthermore|in addition|moreover)?|(?:\.\s+(?:Also|In addition|Furthermore|Moreover|Second),?))\s+((?:please\s+)?(?:add|provide|include|clarify|explain|compare|evaluate|justify|report|discuss|validate|show)\b[\s\S]{6,})$/i,
  );
  if (enSplit) {
    const first = /[.!?]$/.test(enSplit[1].trim()) ? enSplit[1].trim() : enSplit[1].trim() + ".";
    return [first, enSplit[2].trim()];
  }

  return [clean];
}

export function parseDecisionLetterText(rawLetter: string): Array<{
  commentId: string;
  reviewerLabel: string;
  verbatimText: string;
  subPrompts: string[];
}> {
  const norm = rawLetter.replace(/\r\n?/g, "\n").trim();
  if (!norm) throw new AppError(400, "决定信原文不能为空");

  const lines = norm.split("\n");
  let currentReviewerPrefix = "E";
  let currentReviewerLabel = "Editor";
  const counters = new Map<string, number>();
  const rawBlocks: Array<{ prefix: string; reviewerLabel: string; explicitId?: string; text: string }> = [];

  const reviewerHeaderRe =
    /^(?:#+\s*)?(?:(Associate\s+Editor|Academic\s+Editor|Editor(?:-in-Chief)?|编辑|主编)|(?:Reviewer|Referee|审稿人)\s*#?\s*([0-9]+|[A-Z]))\s*[:：\-—]?\s*$/i;
  const itemStartRe =
    /^\s*(?:\[?(R\d+\.\d+|E\.\d+)\]?[:：.)\s]+|(?:Comment|Point|Q|意见|问题)\s*#?\s*(\d+)[:：.)\s]+|(\d+)[.)、]\s+|[-*•]\s+)(.+)$/i;

  let pendingBlock: { prefix: string; reviewerLabel: string; explicitId?: string; lines: string[] } | null =
    null;
  const flushPending = () => {
    if (!pendingBlock) return;
    const joined = pendingBlock.lines.join("\n").trim();
    if (joined) {
      rawBlocks.push({
        prefix: pendingBlock.prefix,
        reviewerLabel: pendingBlock.reviewerLabel,
        explicitId: pendingBlock.explicitId,
        text: joined,
      });
    }
    pendingBlock = null;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (pendingBlock) pendingBlock.lines.push("");
      continue;
    }
    const revM = trimmed.match(reviewerHeaderRe);
    if (revM) {
      flushPending();
      if (revM[1]) {
        currentReviewerPrefix = "E";
        currentReviewerLabel = revM[1].trim();
      } else {
        const tag = revM[2].toUpperCase();
        currentReviewerPrefix = `R${tag}`;
        currentReviewerLabel = `Reviewer #${tag}`;
      }
      continue;
    }
    const itemM = line.match(itemStartRe);
    if (itemM) {
      flushPending();
      pendingBlock = {
        prefix: currentReviewerPrefix,
        reviewerLabel: currentReviewerLabel,
        explicitId: itemM[1] ? itemM[1].toUpperCase() : undefined,
        lines: [itemM[4].trim()],
      };
      continue;
    }
    if (pendingBlock) {
      pendingBlock.lines.push(trimmed);
    } else {
      // Intro paragraph before numbered bullets: ignore generic salutations like "Dear Authors,"
      if (!/^(?:Dear\s+|Thank\s+you\s+for\s+submitting|We\s+have\s+received|尊敬的)/i.test(trimmed)) {
        pendingBlock = {
          prefix: currentReviewerPrefix,
          reviewerLabel: currentReviewerLabel,
          lines: [trimmed],
        };
      }
    }
  }
  flushPending();

  if (rawBlocks.length === 0) {
    rawBlocks.push({
      prefix: "R1",
      reviewerLabel: "Reviewer #1",
      text: norm,
    });
  }

  return rawBlocks.map((blk) => {
    const nextIdx = (counters.get(blk.prefix) ?? 0) + 1;
    counters.set(blk.prefix, nextIdx);
    const commentId = blk.explicitId || `${blk.prefix}.${nextIdx}`;
    const subPrompts = splitSingleCommentIntoSubPrompts(blk.text);
    return {
      commentId,
      reviewerLabel: blk.reviewerLabel,
      verbatimText: blk.text,
      subPrompts: subPrompts.length > 0 ? subPrompts : [blk.text],
    };
  });
}

function makeSubId(commentId: string, index: number, total: number): string {
  if (total <= 1 && /[a-z]$/i.test(commentId)) return commentId;
  const suffix = String.fromCharCode(97 + (index % 26));
  return `${commentId}${suffix}`;
}

export function importRevisionDecisionLetter(params: {
  paperDir: string;
  round?: number;
  decisionType?: RevisionRoundRecord["decisionType"];
  rawDecisionLetter: string;
  replaceExistingRound?: boolean;
  ifUpdatedAt?: number;
}): { ok: true; roundRecord: RevisionRoundRecord; updatedAt: number } {
  const fp = trackerStorePath(params.paperDir);
  return withFileLocks([fp], () => {
    const store = loadRevisionTrackerStore(params.paperDir);
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "返修记录已被其他操作修改，请刷新后重试");
    }
    const parsedComments = parseDecisionLetterText(params.rawDecisionLetter);
    const targetRound =
      params.round ?? (store.rounds.length === 0 ? 1 : Math.max(...store.rounds.map((r) => r.round)) + 1);
    const existingIdx = store.rounds.findIndex((r) => r.round === targetRound);
    if (existingIdx >= 0 && !params.replaceExistingRound) {
      throw new AppError(
        409,
        `第 ${targetRound} 轮返修记录已存在；如需重新导入覆盖请显式确认 replaceExistingRound`,
      );
    }

    const now = Date.now();
    const roundRecord: RevisionRoundRecord = {
      round: targetRound,
      decisionType: params.decisionType ?? "major_revision",
      rawDecisionLetter: params.rawDecisionLetter.replace(/\r\n?/g, "\n"),
      rawDecisionLetterSha256: versionOf(params.rawDecisionLetter.replace(/\r\n?/g, "\n")),
      importedAt: now,
      frozenExports: existingIdx >= 0 ? store.rounds[existingIdx].frozenExports : [],
      comments: parsedComments.map((c) => ({
        commentId: c.commentId,
        reviewerLabel: c.reviewerLabel,
        verbatimText: c.verbatimText,
        closedAt: null,
        subQuestions: c.subPrompts.map((prompt, idx) => ({
          subId: makeSubId(c.commentId, idx, c.subPrompts.length),
          promptExcerpt: prompt,
          assignee: "",
          resolutionMode: "manuscript_change",
          changeSummary: "",
          authorReply: "",
          noChangeReason: "",
          evidenceLocations: [],
          status: "open",
          updatedAt: now,
        })),
      })),
    };

    if (existingIdx >= 0) store.rounds[existingIdx] = roundRecord;
    else store.rounds.push(roundRecord);
    store.rounds.sort((a, b) => a.round - b.round);
    store.activeRound = targetRound;
    store.updatedAt = Math.max(now, store.updatedAt + 1);
    writeJson(fp, store);
    return { ok: true, roundRecord, updatedAt: store.updatedAt };
  });
}

async function evaluateEvidenceLocation(params: {
  paperDir: string;
  loc: RevisionEvidenceLocation;
  unsavedBuffers?: Record<string, string>;
  defaultPdfRel?: string | null;
}): Promise<EvaluatedEvidenceLocation> {
  const rel = params.loc.texFile.replace(/\\/g, "/");
  let currentTex: string | null = null;
  let currentTexVersion: string | null = null;

  if (params.unsavedBuffers && rel in params.unsavedBuffers) {
    currentTex = params.unsavedBuffers[rel].replace(/\r\n?/g, "\n");
    currentTexVersion = versionOf(params.unsavedBuffers[rel]);
  } else {
    try {
      const abs = resolveUnder(params.paperDir, rel);
      if (existsSync(abs) && statSync(abs).isFile()) {
        const rawBuf = readFileSync(abs);
        currentTex = rawBuf.toString("utf8").replace(/\r\n?/g, "\n");
        currentTexVersion = versionOf(rawBuf);
      }
    } catch {
      currentTex = null;
    }
  }

  if (currentTex === null) {
    return {
      ...params.loc,
      locationStale: true,
      freshness: "anchor_missing",
      currentLineStart: null,
      currentLineEnd: null,
      currentTexVersion: null,
      currentPdfPage: null,
      currentPdfVersion: null,
      staleReason: `找不到绑定的源文件 ${rel}，旧位置已失效`,
    };
  }

  const found = lineRangeOfSnippet(currentTex, params.loc.anchorSnippet);
  if (found.count === 0) {
    return {
      ...params.loc,
      locationStale: true,
      freshness: "anchor_missing",
      currentLineStart: null,
      currentLineEnd: null,
      currentTexVersion,
      currentPdfPage: null,
      currentPdfVersion: null,
      staleReason: `源文件 ${rel} 中原证据片段已变更或被移除，原行号 L${params.loc.boundLineStart} 已失效`,
    };
  }
  if (found.count > 1 && found.lineStart !== params.loc.boundLineStart) {
    return {
      ...params.loc,
      locationStale: true,
      freshness: "ambiguous_after_edit",
      currentLineStart: found.lineStart,
      currentLineEnd: found.lineEnd,
      currentTexVersion,
      currentPdfPage: null,
      currentPdfVersion: null,
      staleReason: `源文件 ${rel} 中出现 ${found.count} 处相同片段且原行号 L${params.loc.boundLineStart} 已移动，请人工消歧`,
    };
  }

  let currentPdfPage: number | null = null;
  let currentPdfVersion: string | null = null;
  const pdfRel = params.loc.boundPdfPath || params.defaultPdfRel || null;
  if (pdfRel) {
    try {
      const pdfAbs = resolveUnder(params.paperDir, pdfRel);
      if (existsSync(pdfAbs) && statSync(pdfAbs).isFile()) {
        currentPdfVersion = fileVersion(pdfAbs);
        if (params.loc.boundPdfPage !== undefined && params.loc.boundPdfPage !== null) {
          currentPdfPage = await locateSnippetPageInPdf(pdfAbs, params.loc.anchorSnippet);
        }
      }
    } catch {
      currentPdfPage = null;
    }
  }

  if (found.lineStart !== params.loc.boundLineStart || found.lineEnd !== params.loc.boundLineEnd) {
    return {
      ...params.loc,
      locationStale: true,
      freshness: "line_shifted",
      currentLineStart: found.lineStart,
      currentLineEnd: found.lineEnd,
      currentTexVersion,
      currentPdfPage,
      currentPdfVersion,
      staleReason: `稿件重排后 ${rel} 证据位置从 L${params.loc.boundLineStart}–L${params.loc.boundLineEnd} 变为 L${found.lineStart}–L${found.lineEnd}，旧位置已失效`,
    };
  }

  if (
    params.loc.boundPdfPage !== undefined &&
    params.loc.boundPdfPage !== null &&
    params.loc.boundPdfVersion &&
    currentPdfVersion &&
    currentPdfVersion !== params.loc.boundPdfVersion &&
    currentPdfPage !== params.loc.boundPdfPage
  ) {
    return {
      ...params.loc,
      locationStale: true,
      freshness: "pdf_page_shifted",
      currentLineStart: found.lineStart,
      currentLineEnd: found.lineEnd,
      currentTexVersion,
      currentPdfPage,
      currentPdfVersion,
      staleReason: `PDF 重排后证据页码从第 ${params.loc.boundPdfPage} 页变为第 ${currentPdfPage ?? "?"} 页，旧页码已失效`,
    };
  }

  return {
    ...params.loc,
    locationStale: false,
    freshness: "valid",
    currentLineStart: found.lineStart,
    currentLineEnd: found.lineEnd,
    currentTexVersion,
    currentPdfPage: currentPdfPage ?? params.loc.boundPdfPage ?? null,
    currentPdfVersion: currentPdfVersion ?? params.loc.boundPdfVersion ?? null,
  };
}

export async function inspectRevisionTracker(params: {
  paperDir: string;
  round?: number;
  entryTex?: string;
  unsavedBuffers?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<RevisionTrackerInspection> {
  if (params.signal?.aborted) throw new AppError(499, "返修状态检查已取消");
  const store = loadRevisionTrackerStore(params.paperDir);
  const availableRounds = store.rounds.map((r) => r.round);
  const activeRound = params.round ?? store.activeRound;
  const roundRec = store.rounds.find((r) => r.round === activeRound) ?? store.rounds.at(-1) ?? null;
  if (!roundRec) {
    return {
      updatedAt: store.updatedAt,
      activeRound,
      availableRounds,
      currentRound: null,
    };
  }

  const cfg = loadPaperProjectConfig(params.paperDir);
  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  let defaultPdfRel: string | null = null;
  if (texFiles.length > 0) {
    try {
      const entry = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
      const candPdf = entry.replace(/\.tex$/i, ".pdf");
      if (existsSync(resolveUnder(params.paperDir, candPdf))) defaultPdfRel = candPdf;
    } catch {
      defaultPdfRel = null;
    }
  }

  const evaluatedComments: EvaluatedReviewerComment[] = [];
  for (const comment of roundRec.comments) {
    const evalSubs: EvaluatedSubQuestion[] = [];
    for (const sub of comment.subQuestions) {
      const evalLocs: EvaluatedEvidenceLocation[] = [];
      for (const loc of sub.evidenceLocations) {
        evalLocs.push(
          await evaluateEvidenceLocation({
            paperDir: params.paperDir,
            loc,
            unsavedBuffers: params.unsavedBuffers,
            defaultPdfRel,
          }),
        );
      }

      const anyStale = evalLocs.some((l) => l.locationStale);
      let effectiveStatus: SubQuestionEffectiveStatus = sub.status;
      let blockingIssue: string | undefined;

      if (sub.resolutionMode === "manuscript_change" && anyStale) {
        effectiveStatus = "stale_location";
        blockingIssue = evalLocs.find((l) => l.locationStale)?.staleReason;
      } else if (sub.status === "resolved") {
        if (!sub.authorReply.trim()) {
          effectiveStatus = "in_progress";
          blockingIssue = "缺少作者点对点答复正文";
        } else if (sub.resolutionMode === "manuscript_change" && evalLocs.length === 0) {
          effectiveStatus = "in_progress";
          blockingIssue = "选择“修改稿件”时必须至少绑定一处原稿证据位置";
        } else if (sub.resolutionMode === "no_change_with_reason" && !sub.noChangeReason.trim()) {
          effectiveStatus = "in_progress";
          blockingIssue = "选择“不修改原稿”时必须填写具体的学术解释或理由";
        }
      } else {
        blockingIssue = "尚未完成答复并标记解决";
      }

      evalSubs.push({
        ...sub,
        evidenceLocations: evalLocs,
        effectiveStatus,
        ...(blockingIssue ? { blockingIssue } : {}),
      });
    }

    const resolvedCount = evalSubs.filter((s) => s.effectiveStatus === "resolved").length;
    const anySubStale = evalSubs.some((s) => s.effectiveStatus === "stale_location");
    const canClose = evalSubs.length > 0 && resolvedCount === evalSubs.length;
    const commentEffective: EvaluatedReviewerComment["effectiveStatus"] = canClose
      ? "resolved"
      : anySubStale
        ? "stale_location"
        : resolvedCount > 0
          ? "partial"
          : "open";

    evaluatedComments.push({
      commentId: comment.commentId,
      reviewerLabel: comment.reviewerLabel,
      verbatimText: comment.verbatimText,
      closedAt: canClose ? comment.closedAt : null,
      subQuestions: evalSubs,
      totalSubQuestions: evalSubs.length,
      resolvedSubQuestions: resolvedCount,
      canClose,
      effectiveStatus: commentEffective,
    });
  }

  const totalSubQuestions = evaluatedComments.reduce((acc, c) => acc + c.totalSubQuestions, 0);
  const resolvedSubQuestions = evaluatedComments.reduce((acc, c) => acc + c.resolvedSubQuestions, 0);
  const staleSubQuestions = evaluatedComments.reduce(
    (acc, c) => acc + c.subQuestions.filter((s) => s.effectiveStatus === "stale_location").length,
    0,
  );
  const resolvedComments = evaluatedComments.filter((c) => c.effectiveStatus === "resolved").length;

  return {
    updatedAt: store.updatedAt,
    activeRound: roundRec.round,
    availableRounds,
    currentRound: {
      round: roundRec.round,
      decisionType: roundRec.decisionType,
      rawDecisionLetter: roundRec.rawDecisionLetter,
      rawDecisionLetterSha256: roundRec.rawDecisionLetterSha256,
      importedAt: roundRec.importedAt,
      comments: evaluatedComments,
      frozenExports: roundRec.frozenExports,
      summary: {
        totalComments: evaluatedComments.length,
        resolvedComments,
        totalSubQuestions,
        resolvedSubQuestions,
        staleSubQuestions,
        readyForTripletExport:
          evaluatedComments.length > 0 &&
          resolvedSubQuestions === totalSubQuestions &&
          staleSubQuestions === 0,
      },
    },
  };
}

export async function bindAndSaveRevisionItem(params: {
  paperDir: string;
  round?: number;
  ifUpdatedAt?: number;
  commentId: string;
  splitSubPrompts?: string[];
  subId?: string;
  promptExcerpt?: string;
  assignee?: string;
  resolutionMode?: RevisionResolutionMode;
  changeSummary?: string;
  authorReply?: string;
  noChangeReason?: string;
  status?: SubQuestionStoredStatus;
  bindEvidence?: {
    texFile: string;
    anchorSnippet: string;
    sectionOrLabel?: string;
    pdfRelPath?: string;
  };
  clearEvidenceIds?: string[];
  closeParentComment?: boolean;
}): Promise<{ ok: true; updatedAt: number; inspection: RevisionTrackerInspection }> {
  const fp = trackerStorePath(params.paperDir);

  // Pre-compute PDF page binding outside the synchronous file lock if bindEvidence is requested
  let precomputedBinding: RevisionEvidenceLocation | null = null;
  if (params.bindEvidence) {
    const texRel = params.bindEvidence.texFile.trim().replace(/\\/g, "/");
    const texAbs = resolveUnder(params.paperDir, texRel);
    if (!existsSync(texAbs) || !statSync(texAbs).isFile()) {
      throw new AppError(404, `找不到要绑定证据的源文件: ${texRel}`);
    }
    const rawBuf = readFileSync(texAbs);
    const texText = rawBuf.toString("utf8").replace(/\r\n?/g, "\n");
    const snippet = params.bindEvidence.anchorSnippet.replace(/\r\n?/g, "\n").trim();
    if (!snippet) throw new AppError(400, "证据锚点文本 anchorSnippet 不能为空");
    const range = lineRangeOfSnippet(texText, snippet);
    if (range.count === 0) {
      throw new AppError(422, `在 ${texRel} 中未找到指定的证据片段，请先保存最新稿件后再绑定`);
    }
    if (range.count > 1) {
      throw new AppError(
        422,
        `在 ${texRel} 中检测到 ${range.count} 处重复片段，请扩大锚点选区以唯一绑定位置`,
      );
    }

    let boundPdfPath: string | null = null;
    let boundPdfPage: number | null = null;
    let boundPdfVersion: string | null = null;
    const pdfCand = params.bindEvidence.pdfRelPath?.trim() || "main.pdf";
    try {
      const pdfAbs = resolveUnder(params.paperDir, pdfCand);
      if (existsSync(pdfAbs) && statSync(pdfAbs).isFile()) {
        boundPdfPath = pdfCand;
        boundPdfVersion = fileVersion(pdfAbs);
        boundPdfPage = await locateSnippetPageInPdf(pdfAbs, snippet);
      }
    } catch {
      boundPdfPath = null;
    }

    precomputedBinding = {
      id: `ev-${randomUUID().slice(0, 8)}`,
      texFile: texRel,
      anchorSnippet: snippet,
      boundLineStart: range.lineStart!,
      boundLineEnd: range.lineEnd!,
      boundTexVersion: versionOf(rawBuf),
      boundPdfPath,
      boundPdfPage,
      boundPdfVersion,
      sectionOrLabel: params.bindEvidence.sectionOrLabel?.trim() || undefined,
    };
  }

  // Validate freshness of existing locations before locking if closing/resolving
  const preInspect = await inspectRevisionTracker({
    paperDir: params.paperDir,
    round: params.round,
  });

  const targetRoundNum = params.round ?? preInspect.activeRound;
  let nextUpdatedAt = 0;

  withFileLocks([fp], () => {
    const store = loadRevisionTrackerStore(params.paperDir);
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "返修记录已被其他操作修改，请刷新后重试");
    }
    const roundRec = store.rounds.find((r) => r.round === targetRoundNum);
    if (!roundRec) throw new AppError(404, `找不到第 ${targetRoundNum} 轮返修记录`);
    const comment = roundRec.comments.find((c) => c.commentId === params.commentId);
    if (!comment) throw new AppError(404, `找不到审稿意见 ${params.commentId}`);

    const now = Date.now();

    // Support manual re-splitting of a multi-part comment while strictly preserving comment.verbatimText
    if (params.splitSubPrompts && params.splitSubPrompts.length > 0) {
      const cleaned = params.splitSubPrompts.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length === 0) throw new AppError(400, "拆分子问题列表不能为空");
      comment.subQuestions = cleaned.map((prompt, idx) => {
        const subId = makeSubId(comment.commentId, idx, cleaned.length);
        const prev = comment.subQuestions.find((s) => s.subId === subId);
        return prev
          ? { ...prev, promptExcerpt: prompt, updatedAt: now }
          : {
              subId,
              promptExcerpt: prompt,
              assignee: "",
              resolutionMode: "manuscript_change",
              changeSummary: "",
              authorReply: "",
              noChangeReason: "",
              evidenceLocations: [],
              status: "open",
              updatedAt: now,
            };
      });
      comment.closedAt = null;
    }

    if (params.subId) {
      const sub = comment.subQuestions.find((s) => s.subId === params.subId);
      if (!sub) throw new AppError(404, `找不到子问题 ${params.subId}`);
      if (params.promptExcerpt !== undefined) sub.promptExcerpt = params.promptExcerpt.trim();
      if (params.assignee !== undefined) sub.assignee = params.assignee.trim();
      if (params.resolutionMode !== undefined) sub.resolutionMode = params.resolutionMode;
      if (params.changeSummary !== undefined) sub.changeSummary = params.changeSummary.trim();
      if (params.authorReply !== undefined) sub.authorReply = params.authorReply.trim();
      if (params.noChangeReason !== undefined) sub.noChangeReason = params.noChangeReason.trim();
      if (params.clearEvidenceIds?.length) {
        const rm = new Set(params.clearEvidenceIds);
        sub.evidenceLocations = sub.evidenceLocations.filter((l) => !rm.has(l.id));
      }
      if (precomputedBinding) {
        sub.evidenceLocations.push(precomputedBinding);
      }

      if (params.status !== undefined) {
        if (params.status === "resolved") {
          if (!sub.authorReply.trim()) {
            throw new AppError(422, `子问题 ${sub.subId} 尚未填写作者答复，不能标记为已解决`);
          }
          if (sub.resolutionMode === "manuscript_change") {
            if (sub.evidenceLocations.length === 0) {
              throw new AppError(
                422,
                `子问题 ${sub.subId} 选择了“修改稿件”，必须关联至少一处原稿修改证据位置才能标记已解决`,
              );
            }
            const preEvalComment = preInspect.currentRound?.comments.find(
              (c) => c.commentId === comment.commentId,
            );
            const preEvalSub = preEvalComment?.subQuestions.find((s) => s.subId === sub.subId);
            const staleExisting = preEvalSub?.evidenceLocations.find(
              (el) => sub.evidenceLocations.some((cur) => cur.id === el.id) && el.locationStale,
            );
            if (staleExisting) {
              throw new AppError(
                422,
                `子问题 ${sub.subId} 存在重排后已失效的旧位置（${staleExisting.staleReason}），请先重新同步位置`,
              );
            }
          } else {
            // no_change_with_reason
            if (!sub.noChangeReason.trim()) {
              throw new AppError(
                422,
                `子问题 ${sub.subId} 选择了“无原稿改动”，必须附上具体解释理由 (noChangeReason) 才能标记已解决`,
              );
            }
          }
        }
        sub.status = params.status;
      }
      sub.updatedAt = now;
    }

    if (params.closeParentComment) {
      // Enforce B15 invariant: A multi-question comment answered only halfway CANNOT close!
      const preEvalComment = preInspect.currentRound?.comments.find((c) => c.commentId === comment.commentId);
      const unfinished: string[] = [];
      for (const s of comment.subQuestions) {
        if (s.status !== "resolved" || !s.authorReply.trim()) {
          unfinished.push(s.subId);
          continue;
        }
        if (s.resolutionMode === "manuscript_change") {
          if (s.evidenceLocations.length === 0) {
            unfinished.push(s.subId);
            continue;
          }
          const preSub = preEvalComment?.subQuestions.find((ps) => ps.subId === s.subId);
          const hasStale = s.evidenceLocations.some((loc) => {
            if (precomputedBinding && loc.id === precomputedBinding.id) return false;
            return preSub?.evidenceLocations.find((pl) => pl.id === loc.id)?.locationStale === true;
          });
          if (hasStale) unfinished.push(`${s.subId}(位置已过期)`);
        } else if (!s.noChangeReason.trim()) {
          unfinished.push(s.subId);
        }
      }
      if (unfinished.length > 0) {
        throw new AppError(
          422,
          `审稿意见 ${comment.commentId} 共拆分为 ${comment.subQuestions.length} 个子问题，尚有未完成项（${unfinished.join("、")}），不能结束该条意见`,
        );
      }
      comment.closedAt = now;
    }

    store.updatedAt = Math.max(now, store.updatedAt + 1);
    nextUpdatedAt = store.updatedAt;
    writeJson(fp, store);
  });

  const inspection = await inspectRevisionTracker({
    paperDir: params.paperDir,
    round: targetRoundNum,
  });
  return { ok: true, updatedAt: nextUpdatedAt, inspection };
}

export async function resyncStaleRevisionLocations(params: {
  paperDir: string;
  round?: number;
  subId?: string;
  ifUpdatedAt?: number;
}): Promise<{
  ok: true;
  resyncedCount: number;
  unresolvable: Array<{ subId: string; texFile: string; reason: string }>;
  inspection: RevisionTrackerInspection;
}> {
  const pre = await inspectRevisionTracker({ paperDir: params.paperDir, round: params.round });
  if (!pre.currentRound) throw new AppError(404, "当前尚无返修轮次记录");
  const targetRound = pre.activeRound;

  const updates = new Map<
    string,
    {
      lineStart: number;
      lineEnd: number;
      texVersion: string;
      pdfPage: number | null;
      pdfVersion: string | null;
    }
  >();
  const unresolvable: Array<{ subId: string; texFile: string; reason: string }> = [];

  for (const c of pre.currentRound.comments) {
    for (const s of c.subQuestions) {
      if (params.subId && s.subId !== params.subId) continue;
      for (const loc of s.evidenceLocations) {
        if (!loc.locationStale) continue;
        if (
          (loc.freshness === "line_shifted" || loc.freshness === "pdf_page_shifted") &&
          loc.currentLineStart !== null &&
          loc.currentLineEnd !== null &&
          loc.currentTexVersion
        ) {
          updates.set(loc.id, {
            lineStart: loc.currentLineStart,
            lineEnd: loc.currentLineEnd,
            texVersion: loc.currentTexVersion,
            pdfPage: loc.currentPdfPage,
            pdfVersion: loc.currentPdfVersion,
          });
        } else {
          unresolvable.push({
            subId: s.subId,
            texFile: loc.texFile,
            reason: loc.staleReason || "锚点文本已变更，需人工重新选取绑定",
          });
        }
      }
    }
  }

  const fp = trackerStorePath(params.paperDir);
  if (updates.size > 0) {
    withFileLocks([fp], () => {
      const store = loadRevisionTrackerStore(params.paperDir);
      if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
        throw new AppError(409, "返修记录已被其他操作修改，请刷新后重试");
      }
      const roundRec = store.rounds.find((r) => r.round === targetRound);
      if (!roundRec) return;
      for (const c of roundRec.comments) {
        for (const s of c.subQuestions) {
          for (const loc of s.evidenceLocations) {
            const u = updates.get(loc.id);
            if (u) {
              loc.boundLineStart = u.lineStart;
              loc.boundLineEnd = u.lineEnd;
              loc.boundTexVersion = u.texVersion;
              if (u.pdfVersion) {
                loc.boundPdfPage = u.pdfPage;
                loc.boundPdfVersion = u.pdfVersion;
              }
            }
          }
        }
      }
      store.updatedAt = Math.max(Date.now(), store.updatedAt + 1);
      writeJson(fp, store);
    });
  }

  const inspection = await inspectRevisionTracker({ paperDir: params.paperDir, round: targetRound });
  return {
    ok: true,
    resyncedCount: updates.size,
    unresolvable,
    inspection,
  };
}

function escapeLatexText(plain: string): string {
  return plain
    .replace(/\\/g, "\\textbackslash{}")
    .replace(/([#$%&_{}])/g, "\\$1")
    .replace(/~/g, "\\textasciitilde{}")
    .replace(/\^/g, "\\textasciicircum{}");
}

function isBalancedPlainBraces(snippet: string): boolean {
  let depth = 0;
  for (let i = 0; i < snippet.length; i++) {
    if (snippet[i] === "\\") {
      i++;
      continue;
    }
    if (snippet[i] === "{") depth++;
    else if (snippet[i] === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function buildMarkedTexFromCleanOrParev(
  rawTex: string,
  isEntry: boolean,
  boundSnippetsForFile: Array<{ subId: string; snippet: string }>,
): { markedTex: string; highlightSpans: number } {
  let working = rawTex.replace(/\r\n?/g, "\n");
  let existingSpans = maskTex(working).match(/\\parev(?:\[[^\]]*\])?\{/g)?.length ?? 0;

  // For bound evidence snippets not yet wrapped in \parev, wrap safe inline prose snippets so the marked manuscript highlights them
  for (const item of boundSnippetsForFile) {
    const s = item.snippet.trim();
    if (
      !s ||
      s.includes("\\parev") ||
      /\\(?:documentclass|begin\s*\{(?:document|figure|table|equation|align|tabular)|end\s*\{(?:document|figure|table|equation|align|tabular)|section|subsection)/.test(
        s,
      ) ||
      s.includes("\n\n") ||
      !isBalancedPlainBraces(s)
    ) {
      continue;
    }
    const idx = working.indexOf(s);
    if (idx >= 0 && working.indexOf(s, idx + s.length) === -1) {
      // Ensure not already inside a \parev{...} header immediately preceding idx
      const beforeSlice = working.slice(Math.max(0, idx - 24), idx);
      if (!/\\parev(?:\[[^\]]*\])?\{$/.test(beforeSlice)) {
        working = working.slice(0, idx) + `\\parev[${item.subId}]{${s}}` + working.slice(idx + s.length);
        existingSpans++;
      }
    }
  }

  if (isEntry && working.includes("\\begin{document}")) {
    // Strip any disabled \parev block and inject active colored \parev macro block before \begin{document}
    const startTag = "% [PA-REV-HIGHLIGHT-START]";
    const endTag = "% [PA-REV-HIGHLIGHT-END]";
    const sIdx = working.indexOf(startTag);
    const eIdx = working.indexOf(endTag);
    if (sIdx >= 0 && eIdx > sIdx) {
      working = working.slice(0, sIdx) + working.slice(eIdx + endTag.length).replace(/^\n/, "");
    }
    const hasXcolor = /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bxcolor\b/.test(maskTex(working));
    const macroBlock = [
      startTag,
      ...(hasXcolor ? [] : ["\\usepackage{xcolor}"]),
      "\\definecolor{paRevColor}{RGB}{29,78,216}",
      "\\providecommand{\\parev}[2][1]{{\\color{paRevColor}#2}}",
      endTag,
    ].join("\n");
    const docIdx = maskTex(working).indexOf("\\begin{document}");
    if (docIdx >= 0) {
      working = working.slice(0, docIdx).trimEnd() + "\n\n" + macroBlock + "\n\n" + working.slice(docIdx);
    }
  }

  return { markedTex: working, highlightSpans: existingSpans };
}

export async function exportSynchronizedRevisionTriplet(params: {
  paperDir: string;
  round?: number;
  entryTex?: string;
  compilePdf?: boolean;
  engine?: CompileLatexInput["engine"];
  allowIncompleteDraft?: boolean;
  signal?: AbortSignal;
}): Promise<SynchronizedRevisionTripletResult> {
  if (params.signal?.aborted) throw new AppError(499, "返修三件套导出已取消");
  const inspection = await inspectRevisionTracker({
    paperDir: params.paperDir,
    round: params.round,
    entryTex: params.entryTex,
    signal: params.signal,
  });
  const roundView = inspection.currentRound;
  if (!roundView) {
    throw new AppError(422, "尚未导入审稿决定信或创建返修轮次，无法导出返修三件套");
  }

  if (!roundView.summary.readyForTripletExport && !params.allowIncompleteDraft) {
    const staleSubs = roundView.comments.flatMap((c) =>
      c.subQuestions.filter((s) => s.effectiveStatus === "stale_location"),
    );
    if (staleSubs.length > 0) {
      throw new AppError(
        422,
        `检测到 ${staleSubs.length} 处因稿件重排已失效的旧位置引用（首项 ${staleSubs[0].subId}: ${staleSubs[0].blockingIssue}），请先同步最新行号/页码后再导出`,
      );
    }
    const openSubs = roundView.comments.flatMap((c) =>
      c.subQuestions.filter((s) => s.effectiveStatus !== "resolved"),
    );
    throw new AppError(
      422,
      `第 ${roundView.round} 轮尚有 ${openSubs.length} 个子问题未完成答复或证据绑定（如 ${openSubs
        .slice(0, 4)
        .map((s) => s.subId)
        .join("、")}），不能导出终版返修三件套`,
    );
  }

  const cfg = loadPaperProjectConfig(params.paperDir);
  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  if (!texFiles.length) throw new AppError(422, "当前论文目录没有可导出的 .tex 源文件");
  const entryFile = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
  const graph = dependencyGraph(params.paperDir, entryFile);
  if (graph.missing.length > 0) {
    throw new AppError(422, `主稿存在未解析的子文件依赖: ${graph.missing.join(", ")}`);
  }

  // Freeze an atomic in-memory snapshot of all active manuscript files & project assets
  const activeTexSet = new Set(graph.files);
  const frozenTextMap = new Map<string, string>();
  const frozenAssetVersions = new Map<string, string>();
  const bblRel = entryFile.replace(/\.tex$/i, ".bbl");
  const copyCandidates = [...allFiles];
  if (existsSync(resolveUnder(params.paperDir, bblRel)) && !copyCandidates.includes(bblRel)) {
    copyCandidates.push(bblRel);
  }

  for (const rel of copyCandidates) {
    if (/\.pdf$/i.test(rel) && rel.toLowerCase() === entryFile.replace(/\.tex$/i, ".pdf").toLowerCase()) {
      continue;
    }
    const abs = resolveUnder(params.paperDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    if (activeTexSet.has(rel)) {
      const raw = readFileSync(abs, "utf8");
      frozenTextMap.set(rel, raw);
      frozenAssetVersions.set(rel, versionOf(raw));
    } else {
      frozenAssetVersions.set(rel, fileVersion(abs)!);
    }
  }

  // Compute deterministic sourceSnapshotHash over all frozen inputs
  const hashManifest = [...frozenAssetVersions.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, sha]) => `${rel}:${sha}`)
    .join("\n");
  const sourceSnapshotHash = versionOf(hashManifest);

  ensurePaperTmp(params.paperDir);
  const exportsBase = resolveUnder(params.paperDir, "tmp/revision-exports", true);
  mkdirSync(exportsBase, { recursive: true });
  const exportsIgnore = path.join(exportsBase, ".gitignore");
  if (!existsSync(exportsIgnore)) {
    writeFileSync(exportsIgnore, "*\n", "utf8");
  }

  const exportId = `r${roundView.round}-${sourceSnapshotHash.slice(0, 8)}-${randomUUID().slice(0, 6)}`;
  const exportDirRel = `tmp/revision-exports/${exportId}`;
  const exportDirAbs = resolveUnder(params.paperDir, exportDirRel, true);
  const cleanDirAbs = path.join(exportDirAbs, "clean");
  const markedDirAbs = path.join(exportDirAbs, "marked");
  const responseDirAbs = path.join(exportDirAbs, "response");
  mkdirSync(cleanDirAbs, { recursive: true });
  mkdirSync(markedDirAbs, { recursive: true });
  mkdirSync(responseDirAbs, { recursive: true });

  try {
    let strippedParevCount = 0;
    let activeHighlightSpans = 0;

    // Map bound evidence snippets per file for marked manuscript highlighting
    const snippetsByFile = new Map<string, Array<{ subId: string; snippet: string }>>();
    for (const c of roundView.comments) {
      for (const s of c.subQuestions) {
        if (s.resolutionMode !== "manuscript_change") continue;
        for (const loc of s.evidenceLocations) {
          const arr = snippetsByFile.get(loc.texFile) ?? [];
          arr.push({ subId: s.subId, snippet: loc.anchorSnippet });
          snippetsByFile.set(loc.texFile, arr);
        }
      }
    }

    // Write Clean & Marked trees strictly from the SAME frozen snapshot
    for (const [rel, expectedSha] of frozenAssetVersions.entries()) {
      if (params.signal?.aborted) throw new AppError(499, "返修三件套导出已取消");
      const cleanDest = resolveUnder(cleanDirAbs, rel);
      const markedDest = resolveUnder(markedDirAbs, rel);
      mkdirSync(path.dirname(cleanDest), { recursive: true });
      mkdirSync(path.dirname(markedDest), { recursive: true });

      if (frozenTextMap.has(rel)) {
        const raw = frozenTextMap.get(rel)!;
        const cleanUnwrapped = unwrapParevInString(raw.replace(/\r\n?/g, "\n"));
        strippedParevCount += cleanUnwrapped.count;
        writeFileSync(cleanDest, cleanUnwrapped.text, "utf8");

        const markedBuilt = buildMarkedTexFromCleanOrParev(
          raw,
          rel === entryFile,
          snippetsByFile.get(rel) ?? [],
        );
        activeHighlightSpans += markedBuilt.highlightSpans;
        writeFileSync(markedDest, markedBuilt.markedTex, "utf8");
      } else {
        const srcAbs = resolveUnder(params.paperDir, rel);
        if (fileVersion(srcAbs) !== expectedSha) {
          throw new AppError(409, `导出期间资产文件发生变化 (${rel})，已中止本次同步导出`);
        }
        copyFileSync(srcAbs, cleanDest);
        copyFileSync(srcAbs, markedDest);
      }
    }

    // Verify no manuscript .tex file mutated on disk during snapshot staging
    for (const [rel, raw] of frozenTextMap.entries()) {
      const srcAbs = resolveUnder(params.paperDir, rel);
      if (fileVersion(srcAbs) !== versionOf(raw)) {
        throw new AppError(409, `导出期间原稿文件发生变化 (${rel})，已中止以保证三件套同源一致`);
      }
    }

    const cleanEntryAbs = resolveUnder(cleanDirAbs, entryFile);
    const markedEntryAbs = resolveUnder(markedDirAbs, entryFile);
    let cleanPdfAbs: string | null = null;
    let markedPdfAbs: string | null = null;
    let pdfsDeliverable = true;
    const engine = params.engine ?? "xelatex";

    if (params.compilePdf) {
      const cleanComp = await compileLatex({
        texFile: cleanEntryAbs,
        engine,
        useLatexmk: true,
        isolated: true,
        signal: params.signal,
      });
      if (!cleanComp.success || !cleanComp.pdfPath) {
        throw new AppError(422, `清稿编译失败：${cleanComp.errors[0] || "未知错误"}`);
      }
      if (cleanComp.deliverable === false) pdfsDeliverable = false;
      cleanPdfAbs = cleanComp.pdfPath;

      const markedComp = await compileLatex({
        texFile: markedEntryAbs,
        engine,
        useLatexmk: true,
        isolated: true,
        signal: params.signal,
      });
      if (!markedComp.success || !markedComp.pdfPath) {
        throw new AppError(422, `标记稿编译失败：${markedComp.errors[0] || "未知错误"}`);
      }
      if (markedComp.deliverable === false) pdfsDeliverable = false;
      markedPdfAbs = markedComp.pdfPath;
    }

    // Compute exact line numbers in clean manuscript (and exact page numbers in cleanPdfAbs if compiled!) for Response Letter
    const cleanLineLookup = new Map<string, string>();
    for (const c of roundView.comments) {
      for (const s of c.subQuestions) {
        for (const loc of s.evidenceLocations) {
          const cleanTexPath = resolveUnder(cleanDirAbs, loc.texFile);
          const cleanTex = existsSync(cleanTexPath)
            ? readFileSync(cleanTexPath, "utf8")
            : (frozenTextMap.get(loc.texFile) ?? "");
          const cleanSnippet = unwrapParevInString(loc.anchorSnippet).text;
          const lr = lineRangeOfSnippet(cleanTex, cleanSnippet);
          const lineLabel =
            lr.lineStart !== null
              ? lr.lineStart === lr.lineEnd
                ? `L${lr.lineStart}`
                : `L${lr.lineStart}--L${lr.lineEnd}`
              : `L${loc.boundLineStart}`;
          let pageLabel = "";
          if (cleanPdfAbs) {
            const pg = await locateSnippetPageInPdf(cleanPdfAbs, cleanSnippet);
            if (pg !== null) pageLabel = `Page ${pg}, `;
          } else if (loc.currentPdfPage !== null) {
            pageLabel = `Page ${loc.currentPdfPage}, `;
          }
          const secPrefix = loc.sectionOrLabel ? `${loc.sectionOrLabel}, ` : "";
          cleanLineLookup.set(loc.id, `${secPrefix}${pageLabel}${loc.texFile}:${lineLabel}`);
        }
      }
    }

    // Build Point-by-Point Response Letter (Markdown & LaTeX) from the EXACT same frozen snapshot
    const mdLines: string[] = [
      `# Point-by-Point Response to Reviewers (Round ${roundView.round})`,
      "",
      `- **Synchronized Source Snapshot SHA-256**: \`${sourceSnapshotHash}\``,
      `- **Decision Letter SHA-256**: \`${roundView.rawDecisionLetterSha256}\``,
      `- **Artifacts Generated Together**: Clean Manuscript + Marked Manuscript + Point-by-Point Response Letter`,
      "",
      "---",
      "",
    ];

    const texLines: string[] = [
      "\\documentclass[11pt]{article}",
      "\\usepackage[margin=1in]{geometry}",
      "\\usepackage{xcolor}",
      "\\definecolor{revQuote}{RGB}{71,85,105}",
      "\\definecolor{ansBlue}{RGB}{29,78,216}",
      "\\setlength{\\parskip}{0.55em}",
      "\\setlength{\\parindent}{0pt}",
      "\\begin{document}",
      `\\section*{Point-by-Point Response to Reviewers (Round ${roundView.round})}`,
      `\\small\\texttt{Snapshot SHA-256: ${sourceSnapshotHash.slice(0, 24)}}\\normalsize\\par\\bigskip`,
    ];

    for (const c of roundView.comments) {
      mdLines.push(`## ${c.commentId} (${c.reviewerLabel})`);
      mdLines.push(`> ${c.verbatimText.replace(/\n/g, "\n> ")}`);
      mdLines.push("");

      texLines.push(`\\subsection*{${escapeLatexText(`${c.commentId} (${c.reviewerLabel})`)}}`);
      texLines.push("{\\color{revQuote}\\textit{``" + escapeLatexText(c.verbatimText) + "''}}\\par");

      for (const s of c.subQuestions) {
        if (c.subQuestions.length > 1) {
          mdLines.push(`### Sub-question ${s.subId}`);
          mdLines.push(`- **Reviewer Point**: ${s.promptExcerpt}`);
          texLines.push(
            `\\paragraph{${escapeLatexText(`Sub-question ${s.subId}:`)}} ${escapeLatexText(s.promptExcerpt)}\\par`,
          );
        }
        mdLines.push(`- **Author Response**: ${s.authorReply || "(Pending)"}`);
        texLines.push(
          `{\\color{ansBlue}\\textbf{Response (${escapeLatexText(s.subId)}):}} ${escapeLatexText(s.authorReply || "(Pending)")}\\par`,
        );

        if (s.resolutionMode === "no_change_with_reason") {
          mdLines.push(`- **Manuscript Action (No Text Change — Reasoned)**: ${s.noChangeReason}`);
          texLines.push(`\\textbf{Manuscript Action (No Change):} ${escapeLatexText(s.noChangeReason)}\\par`);
        } else {
          if (s.changeSummary) {
            mdLines.push(`- **Change Summary**: ${s.changeSummary}`);
            texLines.push(`\\textbf{Change Summary:} ${escapeLatexText(s.changeSummary)}\\par`);
          }
          for (const loc of s.evidenceLocations) {
            const citeLoc = cleanLineLookup.get(loc.id) || `${loc.texFile}:L${loc.boundLineStart}`;
            const cleanExcerpt = unwrapParevInString(loc.anchorSnippet).text.replace(/\s+/g, " ").trim();
            mdLines.push(`- **Revised Location (${citeLoc})**: \`${cleanExcerpt}\``);
            texLines.push(
              `\\textbf{Revised Manuscript (${escapeLatexText(citeLoc)}):} \\texttt{${escapeLatexText(cleanExcerpt.slice(0, 220))}}\\par`,
            );
          }
        }
        mdLines.push("");
      }
    }

    texLines.push("\\end{document}", "");
    const joinedRespTex = texLines.join("\n");
    const respHasCjk = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/.test(joinedRespTex);
    const respEngine = respHasCjk && engine === "pdflatex" ? "xelatex" : engine;
    const finalRespTex = respHasCjk
      ? joinedRespTex.replace("\\usepackage{xcolor}", "\\usepackage[UTF8]{ctex}\n\\usepackage{xcolor}")
      : joinedRespTex;

    const responseMdAbs = path.join(responseDirAbs, "response_letter.md");
    const responseTexAbs = path.join(responseDirAbs, "response_letter.tex");
    writeFileSync(responseMdAbs, mdLines.join("\n"), "utf8");
    writeFileSync(responseTexAbs, finalRespTex, "utf8");

    let responsePdfAbs: string | null = null;
    if (params.compilePdf) {
      const respComp = await compileLatex({
        texFile: responseTexAbs,
        engine: respEngine,
        useLatexmk: true,
        isolated: true,
        signal: params.signal,
      });
      if (!respComp.success || !respComp.pdfPath) {
        throw new AppError(422, `回复信 PDF 编译失败：${respComp.errors[0] || "未知错误"}`);
      }
      if (respComp.deliverable === false) pdfsDeliverable = false;
      responsePdfAbs = respComp.pdfPath;
    }

    const deliverable = roundView.summary.readyForTripletExport && pdfsDeliverable;
    const manifestPathAbs = path.join(exportDirAbs, "revision-manifest.json");
    writeJson(manifestPathAbs, {
      schemaVersion: 1,
      exportId,
      round: roundView.round,
      exportedAt: Date.now(),
      deliverable,
      sourceSnapshotHash,
      rawDecisionLetterSha256: roundView.rawDecisionLetterSha256,
      clean: {
        sourceSnapshotHash,
        entryTex: `clean/${entryFile}`,
        pdfSha256: cleanPdfAbs ? fileVersion(cleanPdfAbs) : null,
        strippedParevCount,
      },
      marked: {
        sourceSnapshotHash,
        entryTex: `marked/${entryFile}`,
        pdfSha256: markedPdfAbs ? fileVersion(markedPdfAbs) : null,
        activeHighlightSpans,
      },
      responseLetter: {
        sourceSnapshotHash,
        markdown: "response/response_letter.md",
        tex: "response/response_letter.tex",
        pdfSha256: responsePdfAbs ? fileVersion(responsePdfAbs) : null,
      },
    });

    // Record frozen export metadata in revision-tracker.json
    const fp = trackerStorePath(params.paperDir);
    withFileLocks([fp], () => {
      const store = loadRevisionTrackerStore(params.paperDir);
      const rRec = store.rounds.find((r) => r.round === roundView.round);
      if (rRec) {
        rRec.frozenExports.push({
          exportId,
          exportedAt: Date.now(),
          round: roundView.round,
          sourceSnapshotHash,
          exportDirRel,
          cleanEntryRel: `${exportDirRel}/clean/${entryFile}`,
          markedEntryRel: `${exportDirRel}/marked/${entryFile}`,
          responseMdRel: `${exportDirRel}/response/response_letter.md`,
          responseTexRel: `${exportDirRel}/response/response_letter.tex`,
          compiledPdfs: {
            cleanPdfRel: cleanPdfAbs ? `${exportDirRel}/clean/${entryFile.replace(/\.tex$/i, ".pdf")}` : null,
            markedPdfRel: markedPdfAbs
              ? `${exportDirRel}/marked/${entryFile.replace(/\.tex$/i, ".pdf")}`
              : null,
            responsePdfRel: responsePdfAbs ? `${exportDirRel}/response/response_letter.pdf` : null,
          },
        });
        store.updatedAt = Math.max(Date.now(), store.updatedAt + 1);
        writeJson(fp, store);
      }
    });

    return {
      exportId,
      round: roundView.round,
      exportedAt: Date.now(),
      sourceSnapshotHash,
      deliverable,
      exportDirRel,
      exportDirAbs,
      manifestPathAbs,
      clean: {
        sourceSnapshotHash,
        entryTexAbs: cleanEntryAbs,
        pdfAbs: cleanPdfAbs,
        strippedParevCount,
      },
      marked: {
        sourceSnapshotHash,
        entryTexAbs: markedEntryAbs,
        pdfAbs: markedPdfAbs,
        activeHighlightSpans,
      },
      responseLetter: {
        sourceSnapshotHash,
        markdownAbs: responseMdAbs,
        texAbs: responseTexAbs,
        pdfAbs: responsePdfAbs,
      },
    };
  } catch (err) {
    if (existsSync(exportDirAbs)) {
      rmSync(exportDirAbs, { recursive: true, force: true, maxRetries: 3 });
    }
    throw err;
  }
}
