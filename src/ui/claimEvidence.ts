import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { doiId, normalizeTitle } from "../lib/citations.js";
import { AppError, fileVersion, resolveUnder, versionOf, withFileLocks, writeJson } from "../lib/files.js";
import { httpGetText } from "../tools/httpClient.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { extractPdfLayout } from "./pdfInteractive.js";
import { corpusFile, loadCorpusIndex, type CorpusPaperItem } from "./referenceCorpus.js";

export type EvidenceLevel = "abstract_only" | "excerpt" | "verified_source_location";
export type EvidenceTargetKind = "page" | "table" | "figure" | "paragraph";
export type EvidenceSupportDirection =
  "supports" | "partially_supports" | "contradicts" | "background_context";
export type PublicationNoticeKind = "retracted" | "expression_of_concern" | "corrected";

export interface PublicationNoticeRecord {
  id: string;
  doi?: string;
  titleNorm: string;
  kind: PublicationNoticeKind;
  source: string;
  noticeUrl?: string;
  detail: string;
  recordedAt: number;
}

export interface EvidenceAnchorRecord {
  evidenceId: string;
  corpusItemId: string;
  evidenceLevel: EvidenceLevel;
  targetKind: EvidenceTargetKind;
  pageNumber?: number | null;
  tableOrSectionRef?: string;
  quotedPassage: string;
  supportDirection: EvidenceSupportDirection;
  applicabilityCondition: string;
  boundTitle: string;
  boundDoi: string;
  boundPdfRel: string | null;
  boundPdfVersion: string | null;
  boundAt: number;
}

export interface ClaimEvidenceRecord {
  claimId: string;
  texFile: string;
  claimSnippet: string;
  boundLine: number;
  boundTexVersion: string;
  citeKeys: string[];
  evidences: EvidenceAnchorRecord[];
  updatedAt: number;
}

export interface StoredClaimEvidenceFile {
  schemaVersion: 1;
  updatedAt: number;
  claims: ClaimEvidenceRecord[];
}

export interface EvaluatedEvidenceAnchor extends EvidenceAnchorRecord {
  currentTitle: string | null;
  currentDoi: string | null;
  currentPdfRel: string | null;
  currentPdfVersion: string | null;
  openPageUrl: string | null;
  canOpenOriginalPage: boolean;
  needsReReview: boolean;
  staleReasons: string[];
  publicationAlerts: PublicationNoticeRecord[];
}

export type ClaimVerdict =
  | "verified_source_supported"
  | "abstract_or_excerpt_only"
  | "unsupported_no_evidence"
  | "contradicted_by_evidence"
  | "needs_re_review"
  | "publication_alert_blocked";

export interface EvaluatedClaimEvidence extends Omit<ClaimEvidenceRecord, "evidences"> {
  evidences: EvaluatedEvidenceAnchor[];
  claimTextStale: boolean;
  currentLine: number | null;
  verdict: ClaimVerdict;
  verdictLabel: string;
  canMarkClaimSubstantiated: boolean;
  reReviewReasons: string[];
  publicationAlerts: PublicationNoticeRecord[];
}

export interface CorpusPagePreview {
  page: number;
  wordCount: number;
  previewText: string;
  detectedTablesOrFigures: string[];
  paragraphs: Array<{ index: number; excerpt: string }>;
  openPageUrl: string;
}

export interface CorpusSourcePagesReport {
  corpusItemId: string;
  title: string;
  doi: string;
  hasLocalPdf: boolean;
  localPdfRel: string | null;
  pdfVersion: string | null;
  pageCount: number;
  pages: CorpusPagePreview[];
  abstract: string;
  textExcerpt: string;
  publicationAlerts: PublicationNoticeRecord[];
}

export interface ClaimEvidenceLedgerReport {
  checkedAt: number;
  updatedAt: number;
  claims: EvaluatedClaimEvidence[];
  unlinkedCitedSentences: Array<{
    texFile: string;
    line: number;
    sentence: string;
    citeKeys: string[];
  }>;
  summary: {
    totalClaims: number;
    substantiatedCount: number;
    abstractOrExcerptOnlyCount: number;
    unsupportedCount: number;
    needsReReviewCount: number;
    publicationAlertCount: number;
  };
}

function claimStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/claim-evidence.json", true);
}

function noticesStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/publication-notices.json", true);
}

export function loadPublicationNotices(paperDir: string): PublicationNoticeRecord[] {
  const fp = noticesStorePath(paperDir);
  if (!existsSync(fp)) return [];
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    return Array.isArray(parsed?.notices) ? parsed.notices : [];
  } catch {
    return [];
  }
}

export function recordPublicationNotice(
  paperDir: string,
  notice: Omit<PublicationNoticeRecord, "id" | "recordedAt" | "titleNorm"> & { title: string },
): PublicationNoticeRecord {
  const fp = noticesStorePath(paperDir);
  return withFileLocks([fp], () => {
    const current = loadPublicationNotices(paperDir);
    const normDoi = doiId(notice.doi || "").toLowerCase() || undefined;
    const titleNorm = normalizeTitle(notice.title || "");
    const item: PublicationNoticeRecord = {
      id: `pn-${randomUUID().slice(0, 8)}`,
      doi: normDoi,
      titleNorm,
      kind: notice.kind,
      source: notice.source,
      noticeUrl: notice.noticeUrl,
      detail: notice.detail,
      recordedAt: Date.now(),
    };
    const next = [
      ...current.filter(
        (x) =>
          !(
            x.kind === item.kind &&
            ((normDoi && x.doi === normDoi) || (titleNorm && x.titleNorm === titleNorm))
          ),
      ),
      item,
    ].slice(-500);
    writeJson(fp, { schemaVersion: 1, notices: next });
    return item;
  });
}

function findMatchingPublicationNotices(
  notices: PublicationNoticeRecord[],
  item: { doi?: string; title?: string },
): PublicationNoticeRecord[] {
  const normDoi = doiId(item.doi || "").toLowerCase();
  const titleNorm = normalizeTitle(item.title || "");
  return notices.filter(
    (n) => (normDoi && n.doi && n.doi === normDoi) || (titleNorm && n.titleNorm && n.titleNorm === titleNorm),
  );
}

/**
 * Checks online publication integrity status (Retraction, Expression of Concern, Correction/Erratum)
 * via OpenAlex & Crossref. When offline/unavailable, returns liveCheckStatus="service_unavailable"
 * while strictly preserving previously persisted notices!
 */
export async function checkReferencePublicationNotices(params: {
  paperDir: string;
  doi?: string;
  title: string;
  signal?: AbortSignal;
}): Promise<{
  liveCheckStatus: "checked" | "service_unavailable";
  notices: PublicationNoticeRecord[];
  error?: string;
}> {
  if (params.signal?.aborted) throw new AppError(499, "出版状态检查已取消");
  const normDoi = doiId(params.doi || "").toLowerCase();
  const existing = findMatchingPublicationNotices(loadPublicationNotices(params.paperDir), {
    doi: normDoi,
    title: params.title,
  });

  const discovered: Array<Omit<PublicationNoticeRecord, "id" | "recordedAt" | "titleNorm">> = [];
  let anyOnlineSuccess = false;
  let lastError = "";

  // 1. OpenAlex check (retraction + type erratum/correction + title cues)
  try {
    const query = normDoi
      ? `filter=doi:${encodeURIComponent(normDoi)}`
      : `search=${encodeURIComponent(params.title)}`;
    const raw = await httpGetText(`https://api.openalex.org/works?${query}&per-page=3`, 10, params.signal);
    const parsed = JSON.parse(raw) as {
      results?: Array<{
        title?: string;
        doi?: string;
        is_retracted?: boolean;
        type?: string;
      }>;
    };
    anyOnlineSuccess = true;
    for (const w of parsed.results || []) {
      const wDoi = doiId(w.doi || "").toLowerCase();
      const matched =
        (normDoi && wDoi === normDoi) ||
        (w.title && normalizeTitle(w.title) === normalizeTitle(params.title));
      if (!matched) continue;
      if (w.is_retracted === true) {
        discovered.push({
          doi: wDoi || normDoi || undefined,
          kind: "retracted",
          source: "OpenAlex (is_retracted)",
          noticeUrl: wDoi ? `https://doi.org/${wDoi}` : undefined,
          detail: "OpenAlex 标记该文献已撤稿 (Retracted)，引用的论断须立即核查原撤稿公告。",
        });
      }
      if (w.type === "erratum" || /\b(?:corrigendum|erratum|correction)\b/i.test(w.title || "")) {
        discovered.push({
          doi: wDoi || normDoi || undefined,
          kind: "corrected",
          source: "OpenAlex (correction/erratum)",
          noticeUrl: wDoi ? `https://doi.org/${wDoi}` : undefined,
          detail: "检测到勘误或更正记录 (Correction / Erratum)，请核实所引数值或图表是否已修正。",
        });
      }
      if (/\bexpression\s+of\s+concern\b/i.test(w.title || "")) {
        discovered.push({
          doi: wDoi || normDoi || undefined,
          kind: "expression_of_concern",
          source: "OpenAlex (expression of concern)",
          noticeUrl: wDoi ? `https://doi.org/${wDoi}` : undefined,
          detail: "期刊已发布关注声明 (Expression of Concern)，请谨慎评估该论断可靠性。",
        });
      }
    }
  } catch (err) {
    params.signal?.throwIfAborted();
    lastError = err instanceof Error ? err.message : String(err);
  }

  // 2. Crossref check (update-to / updated-by / relation for retraction, expression_of_concern, correction)
  if (normDoi) {
    try {
      const raw = await httpGetText(
        `https://api.crossref.org/works/${encodeURIComponent(normDoi)}`,
        10,
        params.signal,
      );
      const parsed = JSON.parse(raw) as {
        message?: {
          "updated-by"?: Array<{ type?: string; label?: string; DOI?: string }>;
          "update-to"?: Array<{ type?: string; label?: string; DOI?: string }>;
          relation?: Record<string, Array<{ id?: string; "id-type"?: string }>>;
        };
      };
      anyOnlineSuccess = true;
      const msg = parsed.message || {};
      const updates = [...(msg["updated-by"] || []), ...(msg["update-to"] || [])];
      for (const u of updates) {
        const tag = `${u.type || ""} ${u.label || ""}`.toLowerCase();
        if (/retract/.test(tag)) {
          discovered.push({
            doi: normDoi,
            kind: "retracted",
            source: "Crossref (updated-by retraction)",
            noticeUrl: u.DOI ? `https://doi.org/${u.DOI}` : undefined,
            detail: `Crossref 关联撤稿通告${u.DOI ? ` (${u.DOI})` : ""}，请勿继续作为已证实证据。`,
          });
        } else if (/concern/.test(tag)) {
          discovered.push({
            doi: normDoi,
            kind: "expression_of_concern",
            source: "Crossref (expression of concern)",
            noticeUrl: u.DOI ? `https://doi.org/${u.DOI}` : undefined,
            detail: `Crossref 关联关注声明 (Expression of Concern${u.DOI ? `: ${u.DOI}` : ""})，请复核相关结论。`,
          });
        } else if (/correct|errat|corrigend/.test(tag)) {
          discovered.push({
            doi: normDoi,
            kind: "corrected",
            source: "Crossref (correction/erratum)",
            noticeUrl: u.DOI ? `https://doi.org/${u.DOI}` : undefined,
            detail: `Crossref 关联更正/勘误通知${u.DOI ? ` (${u.DOI})` : ""}，请复核引用的数据与原文页。`,
          });
        }
      }
      if (msg.relation?.["is-retracted-by"]?.length) {
        discovered.push({
          doi: normDoi,
          kind: "retracted",
          source: "Crossref (is-retracted-by)",
          detail: "Crossref 关系索引显示存在撤稿通告。",
        });
      }
      if (msg.relation?.["has-expression-of-concern"]?.length) {
        discovered.push({
          doi: normDoi,
          kind: "expression_of_concern",
          source: "Crossref (has-expression-of-concern)",
          detail: "Crossref 关系索引显示存在编辑部关注声明。",
        });
      }
      if (msg.relation?.["is-corrected-by"]?.length || msg.relation?.["has-erratum"]?.length) {
        discovered.push({
          doi: normDoi,
          kind: "corrected",
          source: "Crossref (is-corrected-by)",
          detail: "Crossref 关系索引显示存在正式更正/勘误，请核查改动内容。",
        });
      }
    } catch (err) {
      params.signal?.throwIfAborted();
      if (!lastError) lastError = err instanceof Error ? err.message : String(err);
    }
  }

  for (const d of discovered) {
    recordPublicationNotice(params.paperDir, { ...d, title: params.title });
  }

  const merged = findMatchingPublicationNotices(loadPublicationNotices(params.paperDir), {
    doi: normDoi,
    title: params.title,
  });

  if (!anyOnlineSuccess) {
    return {
      liveCheckStatus: "service_unavailable",
      notices: merged.length ? merged : existing,
      error: lastError || "文献出版状态在线服务不可用，已保留既有本地告警记录",
    };
  }
  return {
    liveCheckStatus: "checked",
    notices: merged,
  };
}

export function loadClaimEvidenceStore(paperDir: string): StoredClaimEvidenceFile {
  const fp = claimStorePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, updatedAt: 0, claims: [] };
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    claims: Array.isArray(parsed?.claims) ? parsed.claims : [],
  };
}

export function restoreClaimEvidenceFromBackup(paperDir: string): {
  ok: true;
  store: StoredClaimEvidenceFile;
} {
  const fp = claimStorePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到论断证据记录备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, store: loadClaimEvidenceStore(paperDir) };
  });
}

function getLivePdfInfoForCorpusItem(
  paperDir: string,
  item: CorpusPaperItem | undefined,
): { pdfRel: string | null; pdfAbs: string | null; pdfVersion: string | null } {
  if (!item?.localFileRel || !/\.pdf$/i.test(item.localFileRel)) {
    return { pdfRel: null, pdfAbs: null, pdfVersion: null };
  }
  try {
    const abs = corpusFile(paperDir, item.localFileRel);
    if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
      return { pdfRel: item.localFileRel, pdfAbs: null, pdfVersion: null };
    }
    return { pdfRel: item.localFileRel, pdfAbs: abs, pdfVersion: fileVersion(abs) };
  } catch {
    return { pdfRel: item.localFileRel, pdfAbs: null, pdfVersion: null };
  }
}

export function buildCorpusOpenPageUrl(pdfRel: string | null, pageNumber?: number | null): string | null {
  if (!pdfRel || !/\.pdf$/i.test(pdfRel)) return null;
  const base = `/api/corpora/pdf?path=${encodeURIComponent(pdfRel)}`;
  return Number.isInteger(pageNumber) && (pageNumber as number) >= 1 ? `${base}#page=${pageNumber}` : base;
}

export async function inspectCorpusSourcePages(params: {
  paperDir: string;
  corpusItemId: string;
  signal?: AbortSignal;
}): Promise<CorpusSourcePagesReport> {
  if (params.signal?.aborted) throw new AppError(499, "读取参考库原文页已取消");
  const item = loadCorpusIndex(params.paperDir).find((x) => x.id === params.corpusItemId);
  if (!item) throw new AppError(404, `参考库中找不到指定文献 (${params.corpusItemId})`);

  const livePdf = getLivePdfInfoForCorpusItem(params.paperDir, item);
  const alerts = findMatchingPublicationNotices(loadPublicationNotices(params.paperDir), {
    doi: item.doi,
    title: item.title,
  });

  const pages: CorpusPagePreview[] = [];
  if (livePdf.pdfAbs) {
    try {
      const layout = await extractPdfLayout(livePdf.pdfAbs);
      for (const pg of layout.pages) {
        const text = pg.fullText || "";
        const detectedTablesOrFigures = [
          ...new Set(
            [...text.matchAll(/\b(?:Table|Tab\.|Figure|Fig\.|Equation|Eq\.)\s*\d+[a-zA-Z]?\b/gi)].map((m) =>
              m[0].trim(),
            ),
          ),
        ].slice(0, 12);

        const paraMap = new Map<number, string[]>();
        for (const w of pg.words) {
          if (w.marginal) continue;
          const arr = paraMap.get(w.paragraph) ?? [];
          arr.push(w.t);
          paraMap.set(w.paragraph, arr);
        }
        const paragraphs = [...paraMap.entries()]
          .map(([idx, words]) => ({ index: idx, excerpt: words.join(" ").trim() }))
          .filter((p) => p.excerpt.length >= 20)
          .slice(0, 20);

        pages.push({
          page: pg.page,
          wordCount: pg.words.filter((w) => !w.marginal).length,
          previewText: text.slice(0, 1600),
          detectedTablesOrFigures,
          paragraphs,
          openPageUrl: buildCorpusOpenPageUrl(livePdf.pdfRel, pg.page)!,
        });
      }
    } catch {
      // Fallback: PDF exists so page 1 can still be opened even if pdftotext fails
      pages.push({
        page: 1,
        wordCount: 0,
        previewText: item.textExcerpt || item.abstract || "",
        detectedTablesOrFigures: [],
        paragraphs: [],
        openPageUrl: buildCorpusOpenPageUrl(livePdf.pdfRel, 1)!,
      });
    }
  }

  return {
    corpusItemId: item.id,
    title: item.title,
    doi: doiId(item.doi || ""),
    hasLocalPdf: Boolean(livePdf.pdfAbs),
    localPdfRel: livePdf.pdfRel,
    pdfVersion: livePdf.pdfVersion,
    pageCount: pages.length,
    pages,
    abstract: item.abstract || "",
    textExcerpt: item.textExcerpt || "",
    publicationAlerts: alerts,
  };
}

function findSnippetLine(texText: string, snippet: string): number | null {
  const hay = texText.replace(/\r\n?/g, "\n");
  const needle = snippet.replace(/\r\n?/g, "\n").trim();
  if (!needle) return null;
  const idx = hay.indexOf(needle);
  if (idx < 0) return null;
  let line = 1;
  for (let i = 0; i < idx; i++) if (hay[i] === "\n") line++;
  return line;
}

function extractCitedSentencesFromManuscript(
  paperDir: string,
  entryTex?: string,
  unsavedBuffers?: Record<string, string>,
): Array<{ texFile: string; line: number; sentence: string; citeKeys: string[] }> {
  const cfg = loadPaperProjectConfig(paperDir);
  const allFiles = walkFiles(paperDir);
  const texFiles = allFiles.filter(isManuscript);
  if (!texFiles.length) return [];

  const readFile = (rel: string): string => {
    if (unsavedBuffers && rel in unsavedBuffers) return unsavedBuffers[rel];
    const abs = resolveUnder(paperDir, rel);
    return existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8") : "";
  };

  let ordered: string[] = [];
  try {
    const entry = entryFor(paperDir, entryTex, cfg.mainTexFile, texFiles);
    ordered = dependencyGraph(paperDir, entry, (abs) => {
      const rel = path.relative(paperDir, abs).replace(/\\/g, "/");
      return readFile(rel);
    }).files;
  } catch {
    ordered = texFiles.slice(0, 10);
  }

  const hits: Array<{ texFile: string; line: number; sentence: string; citeKeys: string[] }> = [];
  for (const rel of ordered) {
    const raw = readFile(rel).replace(/\r\n?/g, "\n");
    const masked = maskTex(raw);
    const lines = raw.split("\n");
    const maskedLines = masked.split("\n");
    for (let i = 0; i < maskedLines.length; i++) {
      const ml = maskedLines[i];
      const citeMatches = [...ml.matchAll(/\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])?\{([^}]+)\}/g)];
      if (!citeMatches.length) continue;
      const citeKeys = citeMatches
        .flatMap((m) => m[1].split(","))
        .map((k) => k.trim())
        .filter(Boolean);
      const sentence = lines[i].trim();
      if (sentence.length >= 10) {
        hits.push({ texFile: rel, line: i + 1, sentence, citeKeys: [...new Set(citeKeys)] });
      }
    }
  }
  return hits;
}

export function saveClaimEvidenceBinding(params: {
  paperDir: string;
  ifUpdatedAt?: number;
  previewOnly?: boolean;
  claimId?: string;
  texFile: string;
  claimSnippet: string;
  citeKeys?: string[];
  addEvidence?: {
    corpusItemId: string;
    evidenceLevel: EvidenceLevel;
    targetKind: EvidenceTargetKind;
    pageNumber?: number | null;
    tableOrSectionRef?: string;
    quotedPassage: string;
    supportDirection: EvidenceSupportDirection;
    applicabilityCondition?: string;
  };
  removeEvidenceId?: string;
  confirmReReviewEvidenceId?: string;
  deleteClaimId?: string;
}): {
  ok: true;
  previewOnly: boolean;
  claimId: string;
  updatedAt: number;
  changedSummary: string;
} {
  const fp = claimStorePath(params.paperDir);
  return withFileLocks([fp], () => {
    let store: StoredClaimEvidenceFile;
    try {
      store = loadClaimEvidenceStore(params.paperDir);
    } catch {
      throw new AppError(409, "论断证据配置已损坏，请从 .bak 备份恢复");
    }
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "论断证据记录已被其他操作更新，请刷新后重试");
    }

    if (params.deleteClaimId) {
      const nextClaims = store.claims.filter((c) => c.claimId !== params.deleteClaimId);
      const updatedAt = Math.max(Date.now(), store.updatedAt + 1);
      if (!params.previewOnly) writeJson(fp, { schemaVersion: 1, updatedAt, claims: nextClaims });
      return {
        ok: true,
        previewOnly: Boolean(params.previewOnly),
        claimId: params.deleteClaimId,
        updatedAt,
        changedSummary: `已删除论断记录 ${params.deleteClaimId}`,
      };
    }

    const rel = params.texFile.trim().replace(/\\/g, "/");
    const texAbs = resolveUnder(params.paperDir, rel);
    if (!existsSync(texAbs) || !statSync(texAbs).isFile()) {
      throw new AppError(404, `找不到目标源文件: ${rel}`);
    }
    const rawBuf = readFileSync(texAbs);
    const texText = rawBuf.toString("utf8").replace(/\r\n?/g, "\n");
    const snippet = params.claimSnippet.replace(/\r\n?/g, "\n").trim();
    if (!snippet) throw new AppError(400, "论断原句 claimSnippet 不能为空");
    const foundLine = findSnippetLine(texText, snippet);
    if (foundLine === null) {
      throw new AppError(422, `在 ${rel} 中未找到对应论断原句，请先保存最新稿件后再绑定`);
    }

    const now = Date.now();
    const nextClaims = structuredClone(store.claims);
    let claim = params.claimId
      ? nextClaims.find((c) => c.claimId === params.claimId)
      : nextClaims.find((c) => c.texFile === rel && c.claimSnippet === snippet);

    if (!claim) {
      const detectedCites = [...snippet.matchAll(/\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])?\{([^}]+)\}/g)]
        .flatMap((m) => m[1].split(","))
        .map((k) => k.trim())
        .filter(Boolean);
      claim = {
        claimId: params.claimId || `clm-${randomUUID().slice(0, 8)}`,
        texFile: rel,
        claimSnippet: snippet,
        boundLine: foundLine,
        boundTexVersion: versionOf(rawBuf),
        citeKeys: params.citeKeys?.length ? params.citeKeys : [...new Set(detectedCites)],
        evidences: [],
        updatedAt: now,
      };
      nextClaims.push(claim);
    } else {
      claim.boundLine = foundLine;
      claim.boundTexVersion = versionOf(rawBuf);
      if (params.citeKeys?.length) claim.citeKeys = params.citeKeys;
      claim.updatedAt = now;
    }

    const corpus = loadCorpusIndex(params.paperDir);
    let changedSummary = `已更新论断 ${claim.claimId}`;

    if (params.addEvidence) {
      const evIn = params.addEvidence;
      const corpusItem = corpus.find((x) => x.id === evIn.corpusItemId);
      if (!corpusItem) throw new AppError(404, `参考库中找不到指定文献 (${evIn.corpusItemId})`);
      const livePdf = getLivePdfInfoForCorpusItem(params.paperDir, corpusItem);
      const quoted = evIn.quotedPassage.trim();
      if (!quoted) throw new AppError(400, "绑定证据时必须填写原文摘录或对应依据内容");

      if (evIn.evidenceLevel === "verified_source_location") {
        if (!livePdf.pdfAbs && !corpusItem.textExcerpt?.trim()) {
          throw new AppError(
            422,
            "该参考库条目尚无本地原文 PDF 或全文内容，不能标为「指定原文出处 (verified_source_location)」；请先补充 PDF 或改选「仅摘要 (abstract_only)」",
          );
        }
        if (
          evIn.targetKind === "page" &&
          (!Number.isInteger(evIn.pageNumber) || (evIn.pageNumber as number) < 1)
        ) {
          throw new AppError(422, "选择按原文页定位时必须填写有效页码 (>= 1)");
        }
      }

      claim.evidences.push({
        evidenceId: `ev-${randomUUID().slice(0, 8)}`,
        corpusItemId: corpusItem.id,
        evidenceLevel: evIn.evidenceLevel,
        targetKind: evIn.targetKind,
        pageNumber:
          Number.isInteger(evIn.pageNumber) && (evIn.pageNumber as number) >= 1
            ? (evIn.pageNumber as number)
            : null,
        tableOrSectionRef: evIn.tableOrSectionRef?.trim() || undefined,
        quotedPassage: quoted,
        supportDirection: evIn.supportDirection,
        applicabilityCondition: (evIn.applicabilityCondition || "").trim(),
        boundTitle: corpusItem.title,
        boundDoi: doiId(corpusItem.doi || "").toLowerCase(),
        boundPdfRel: livePdf.pdfRel,
        boundPdfVersion: livePdf.pdfVersion,
        boundAt: now,
      });
      changedSummary = `已为论断 ${claim.claimId} 绑定证据（级别: ${evIn.evidenceLevel}，方向: ${evIn.supportDirection}）`;
    }

    if (params.removeEvidenceId) {
      claim.evidences = claim.evidences.filter((e) => e.evidenceId !== params.removeEvidenceId);
      changedSummary = `已从论断 ${claim.claimId} 移除证据 ${params.removeEvidenceId}`;
    }

    if (params.confirmReReviewEvidenceId) {
      const targetEv = claim.evidences.find((e) => e.evidenceId === params.confirmReReviewEvidenceId);
      if (!targetEv) throw new AppError(404, "找不到要确认复核的证据记录");
      const corpusItem = corpus.find((x) => x.id === targetEv.corpusItemId);
      if (!corpusItem) throw new AppError(404, "对应参考库文献已不存在，无法确认复核");
      const livePdf = getLivePdfInfoForCorpusItem(params.paperDir, corpusItem);
      targetEv.boundTitle = corpusItem.title;
      targetEv.boundDoi = doiId(corpusItem.doi || "").toLowerCase();
      targetEv.boundPdfRel = livePdf.pdfRel;
      targetEv.boundPdfVersion = livePdf.pdfVersion;
      targetEv.boundAt = now;
      changedSummary = `作者已复核并更新证据 ${targetEv.evidenceId} 的最新 DOI 与 PDF 版本快照`;
    }

    const updatedAt = Math.max(now, store.updatedAt + 1);
    if (!params.previewOnly) {
      writeJson(fp, { schemaVersion: 1, updatedAt, claims: nextClaims } satisfies StoredClaimEvidenceFile);
    }
    return {
      ok: true,
      previewOnly: Boolean(params.previewOnly),
      claimId: claim.claimId,
      updatedAt,
      changedSummary,
    };
  });
}

export function inspectClaimEvidenceLedger(params: {
  paperDir: string;
  entryTex?: string;
  unsavedBuffers?: Record<string, string>;
  signal?: AbortSignal;
}): ClaimEvidenceLedgerReport {
  if (params.signal?.aborted) throw new AppError(499, "引用证据检查已取消");
  const store = loadClaimEvidenceStore(params.paperDir);
  const corpus = loadCorpusIndex(params.paperDir);
  const corpusById = new Map(corpus.map((c) => [c.id, c]));
  const notices = loadPublicationNotices(params.paperDir);

  const texCache = new Map<string, string | null>();
  const readTex = (rel: string): string | null => {
    if (texCache.has(rel)) return texCache.get(rel)!;
    if (params.unsavedBuffers && rel in params.unsavedBuffers) {
      const val = params.unsavedBuffers[rel].replace(/\r\n?/g, "\n");
      texCache.set(rel, val);
      return val;
    }
    try {
      const abs = resolveUnder(params.paperDir, rel);
      const val =
        existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8").replace(/\r\n?/g, "\n") : null;
      texCache.set(rel, val);
      return val;
    } catch {
      texCache.set(rel, null);
      return null;
    }
  };

  const evaluatedClaims: EvaluatedClaimEvidence[] = [];
  for (const claim of store.claims) {
    const curTex = readTex(claim.texFile);
    const currentLine = curTex !== null ? findSnippetLine(curTex, claim.claimSnippet) : null;
    const claimTextStale = currentLine === null;

    const evalAnchors: EvaluatedEvidenceAnchor[] = [];
    const claimAlerts: PublicationNoticeRecord[] = [];
    const reReviewReasons: string[] = [];

    if (claimTextStale) {
      reReviewReasons.push(`源稿 ${claim.texFile} 中的原论断句子已修改或移除，请重新核对绑定`);
    }

    for (const ev of claim.evidences) {
      const liveItem = corpusById.get(ev.corpusItemId);
      const livePdf = getLivePdfInfoForCorpusItem(params.paperDir, liveItem);
      const staleReasons: string[] = [];

      if (!liveItem) {
        staleReasons.push(`关联文献条目「${ev.boundTitle}」已从参考库删除，请重新绑定证据`);
      } else {
        const curDoi = doiId(liveItem.doi || "").toLowerCase();
        if (curDoi !== ev.boundDoi) {
          staleReasons.push(
            `文献 DOI 已更新（原「${ev.boundDoi || "空"}」→ 现「${curDoi || "空"}」），相关句子必须重新复核`,
          );
        }
        if (livePdf.pdfVersion !== ev.boundPdfVersion) {
          staleReasons.push(
            livePdf.pdfVersion
              ? `参考文献 PDF 文件已替换（版本摘要变更），原${ev.pageNumber ? `第 ${ev.pageNumber} 页` : "锚点"}内容可能变化，需重新复核`
              : "原绑定的参考文献 PDF 文件已移除或不可读，需重新复核",
          );
        }
      }

      const itemAlerts = findMatchingPublicationNotices(notices, {
        doi: liveItem?.doi || ev.boundDoi,
        title: liveItem?.title || ev.boundTitle,
      });
      for (const al of itemAlerts) {
        if (!claimAlerts.some((x) => x.id === al.id)) claimAlerts.push(al);
        if (al.kind === "corrected") {
          staleReasons.push(`文献存在更正/勘误通知（${al.source}），请复核引用数据是否已变更`);
        }
      }

      const needsReReview = staleReasons.length > 0;
      for (const r of staleReasons) {
        if (!reReviewReasons.includes(r)) reReviewReasons.push(r);
      }

      const openPageUrl = livePdf.pdfAbs ? buildCorpusOpenPageUrl(livePdf.pdfRel, ev.pageNumber) : null;
      evalAnchors.push({
        ...ev,
        currentTitle: liveItem?.title ?? null,
        currentDoi: liveItem ? doiId(liveItem.doi || "").toLowerCase() : null,
        currentPdfRel: livePdf.pdfRel,
        currentPdfVersion: livePdf.pdfVersion,
        openPageUrl,
        canOpenOriginalPage: Boolean(openPageUrl),
        needsReReview,
        staleReasons,
        publicationAlerts: itemAlerts,
      });
    }

    const hasSevereAlert = claimAlerts.some(
      (a) => a.kind === "retracted" || a.kind === "expression_of_concern",
    );
    const hasContradiction = evalAnchors.some((e) => e.supportDirection === "contradicts");
    const hasVerifiedSource = evalAnchors.some(
      (e) =>
        e.evidenceLevel === "verified_source_location" &&
        (e.supportDirection === "supports" || e.supportDirection === "partially_supports"),
    );

    let verdict: ClaimVerdict;
    let verdictLabel: string;
    let canMarkClaimSubstantiated = false;

    if (evalAnchors.length === 0) {
      verdict = "unsupported_no_evidence";
      verdictLabel = "无证据（未绑定参考库原文出处，不得标为“论断已证实”）";
    } else if (hasSevereAlert) {
      verdict = "publication_alert_blocked";
      verdictLabel = "🚨 文献命中撤稿或关注声明，当前论断已阻断证实，请核查原通告";
    } else if (claimTextStale || reReviewReasons.length > 0) {
      verdict = "needs_re_review";
      verdictLabel = "⚠ DOI 更新、PDF 替换或存在更正通知，相关句子需重新复核";
    } else if (hasContradiction) {
      verdict = "contradicted_by_evidence";
      verdictLabel = "✕ 所绑定原文与本句主张存在冲突或反例，请修改表述";
    } else if (!hasVerifiedSource) {
      verdict = "abstract_or_excerpt_only";
      verdictLabel = "ℹ 仅对应摘要或二手节选（尚未核对原文指定页/表，不可等同于全文证实）";
    } else {
      verdict = "verified_source_supported";
      verdictLabel = "✓ 已对应原文指定页/表/段落证据（含版本与适用条件）";
      canMarkClaimSubstantiated = true;
    }

    evaluatedClaims.push({
      ...claim,
      evidences: evalAnchors,
      claimTextStale,
      currentLine,
      verdict,
      verdictLabel,
      canMarkClaimSubstantiated,
      reReviewReasons,
      publicationAlerts: claimAlerts,
    });
  }

  const allCited = extractCitedSentencesFromManuscript(
    params.paperDir,
    params.entryTex,
    params.unsavedBuffers,
  );
  const unlinkedCitedSentences = allCited.filter(
    (s) =>
      !evaluatedClaims.some(
        (c) =>
          c.texFile === s.texFile && (c.claimSnippet === s.sentence || s.sentence.includes(c.claimSnippet)),
      ),
  );

  return {
    checkedAt: Date.now(),
    updatedAt: store.updatedAt,
    claims: evaluatedClaims,
    unlinkedCitedSentences,
    summary: {
      totalClaims: evaluatedClaims.length,
      substantiatedCount: evaluatedClaims.filter((c) => c.verdict === "verified_source_supported").length,
      abstractOrExcerptOnlyCount: evaluatedClaims.filter((c) => c.verdict === "abstract_or_excerpt_only")
        .length,
      unsupportedCount:
        evaluatedClaims.filter((c) => c.verdict === "unsupported_no_evidence").length +
        unlinkedCitedSentences.length,
      needsReReviewCount: evaluatedClaims.filter((c) => c.verdict === "needs_re_review").length,
      publicationAlertCount: evaluatedClaims.filter((c) => c.publicationAlerts.length > 0).length,
    },
  };
}
