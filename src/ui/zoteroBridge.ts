import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { buildBibtexEntry, doiId, normalizeTitle, parseBibEntries, texText } from "../lib/citations.js";
import { AppError, fileVersion, publish, resolveUnder, versionOf } from "../lib/files.js";
import { loadCorpusIndex } from "./referenceCorpus.js";

function localHttpGetText(rawUrl: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AppError(499, "Zotero 读取已取消"));
      return;
    }
    const parsed = new URL(rawUrl);
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.request(
      parsed,
      {
        method: "GET",
        timeout: timeoutMs,
        headers: {
          Accept: "application/json",
          "Zotero-API-Version": "3",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 16 * 1024 * 1024) {
            req.destroy(new Error("Zotero 响应体积超过 16 MiB 上限"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 120)}`));
            return;
          }
          resolve(text);
        });
        res.on("error", reject);
      },
    );
    const onAbort = () => req.destroy(new AppError(499, "Zotero 读取已取消"));
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => req.destroy(new Error("连接 Zotero 本地接口超时")));
    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    req.on("close", () => {
      signal?.removeEventListener("abort", onAbort);
    });
    req.end();
  });
}

export type ExternalRefSource = "zotero_local" | "bibtex_file" | "csl_json_file";

export interface ExternalRefAttachment {
  title: string;
  contentType?: string;
  path?: string;
  linkMode?: string;
}

export interface ExternalRefCandidate {
  externalId: string;
  zoteroKey?: string;
  collectionKeys: string[];
  source: ExternalRefSource;
  itemType: string;
  citeKey: string;
  title: string;
  authors: string;
  authorNames: string[];
  year: number | null;
  venue: string;
  doi: string;
  arxivId: string;
  url: string;
  abstract: string;
  notes: string[];
  attachments: ExternalRefAttachment[];
  isPreprint: boolean;
  rawBibtex?: string;
}

export interface ZoteroCollectionSummary {
  key: string;
  name: string;
  parentCollection: string | null;
  itemCount?: number;
}

export interface ZoteroLocalFetchResult {
  connected: boolean;
  readOnly: true;
  endpoint: string;
  collections: ZoteroCollectionSummary[];
  items: ExternalRefCandidate[];
  fallbackSuggested: boolean;
  fallbackFormats: Array<"bibtex" | "csl-json">;
  message: string;
}

export type ExternalComparisonStatus =
  "new_entry" | "exact_duplicate" | "preprint_vs_published_pair" | "same_title_different_paper";

export interface ExternalRefComparisonRow {
  candidate: ExternalRefCandidate;
  status: ExternalComparisonStatus;
  canMerge: boolean;
  canImportAsSeparate: boolean;
  matchedLocalSource?: "bib" | "corpus";
  matchedLocalKeyOrId?: string;
  matchedLocalTitle?: string;
  matchedLocalDoi?: string;
  matchedLocalYear?: number | null;
  matchedLocalVenue?: string;
  reason: string;
}

export interface ExternalRefComparisonReport {
  comparedAt: number;
  targetBibRel: string;
  targetBibVersion: string;
  totalCandidates: number;
  summary: {
    newCount: number;
    exactDuplicateCount: number;
    preprintPublishedPairCount: number;
    sameTitleDifferentPaperCount: number;
  };
  rows: ExternalRefComparisonRow[];
}

const PREPRINT_VENUE_RE =
  /\b(?:arxiv|biorxiv|medrxiv|chemrxiv|ssrn|preprint|techrxiv|engrxiv|research\s+square|openreview\s+preprint)\b/i;

function isPreprintMeta(meta: {
  venue?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  itemType?: string;
}): boolean {
  const d = doiId(meta.doi);
  if (meta.arxivId && !d) return true;
  if (/^10\.48550\/arxiv\./i.test(d)) return true;
  if (/^10\.1101\//i.test(d) && PREPRINT_VENUE_RE.test(meta.venue || "biorxiv")) return true;
  if (/arxiv\.org\/abs\//i.test(meta.url || "") && !d) return true;
  if (meta.itemType && /preprint/i.test(meta.itemType)) return true;
  if (meta.venue && PREPRINT_VENUE_RE.test(meta.venue)) return true;
  return false;
}

function extractFirstAuthorSurname(authorNames: string[], authorsStr: string): string {
  const first = (authorNames[0] || authorsStr.split(/\s+and\s+|,|;/i)[0] || "").trim();
  if (!first) return "";
  if (first.includes(",")) {
    return first
      .split(",")[0]
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  }
  const parts = first.split(/\s+/).filter(Boolean);
  return (parts.at(-1) || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function normalizeArxivId(raw?: string): string {
  return (raw || "")
    .trim()
    .replace(/^arxiv:\s*/i, "")
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, "")
    .replace(/\.pdf$/i, "")
    .replace(/v\d+$/i, "")
    .toLowerCase();
}

function validateLocalZoteroEndpoint(rawUrl?: string): string {
  const endpoint = (rawUrl || "http://127.0.0.1:23119").trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new AppError(400, "Zotero 本地地址格式无效");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new AppError(400, "Zotero 本地接口仅允许 HTTP/HTTPS 协议");
  }
  const host = parsed.hostname.toLowerCase();
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    throw new AppError(
      403,
      "出于安全限制，Zotero 本地只读连接仅允许访问本机回环地址 (127.0.0.1 / localhost)",
    );
  }
  return endpoint;
}

function parseYear(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1800 && raw <= 2100) return raw;
  const m = String(raw ?? "").match(/\b(1[89]\d{2}|20\d{2}|2100)\b/);
  return m ? Number(m[1]) : null;
}

/**
 * Strictly READ-ONLY connection to Zotero Desktop Local API (127.0.0.1:23119).
 * Only sends HTTP GET requests. Never writes to or modifies the user's Zotero library.
 * When Zotero local API is closed/unreachable, explicitly returns offline file import fallback guidance.
 */
export async function fetchZoteroLocalLibrary(params?: {
  baseUrl?: string;
  collectionKey?: string;
  limit?: number;
  signal?: AbortSignal;
}): Promise<ZoteroLocalFetchResult> {
  const endpoint = validateLocalZoteroEndpoint(params?.baseUrl);
  const limit = Math.max(1, Math.min(300, Math.floor(params?.limit ?? 150)));
  if (params?.signal?.aborted) throw new AppError(499, "Zotero 读取已取消");

  try {
    const colRaw = await localHttpGetText(
      `${endpoint}/api/users/0/collections?limit=100`,
      3500,
      params?.signal,
    );
    const colParsed = JSON.parse(colRaw) as Array<{
      key?: string;
      data?: { key?: string; name?: string; parentCollection?: string | false };
      meta?: { numItems?: number };
    }>;
    const collections: ZoteroCollectionSummary[] = (Array.isArray(colParsed) ? colParsed : [])
      .map((c) => ({
        key: String(c.key || c.data?.key || "").trim(),
        name: String(c.data?.name || "未命名收藏夹").trim(),
        parentCollection:
          typeof c.data?.parentCollection === "string" && c.data.parentCollection
            ? c.data.parentCollection
            : null,
        itemCount: typeof c.meta?.numItems === "number" ? c.meta.numItems : undefined,
      }))
      .filter((c) => Boolean(c.key));

    const itemsPath = params?.collectionKey
      ? `/api/users/0/collections/${encodeURIComponent(params.collectionKey)}/items?limit=${limit}`
      : `/api/users/0/items?limit=${limit}`;
    const itemsRaw = await localHttpGetText(`${endpoint}${itemsPath}`, 5000, params?.signal);
    const rawItems = JSON.parse(itemsRaw) as Array<{
      key?: string;
      data?: Record<string, unknown>;
    }>;
    const list = Array.isArray(rawItems) ? rawItems : [];

    // Separate child attachments & notes by parentItem key
    const attachmentsByParent = new Map<string, ExternalRefAttachment[]>();
    const notesByParent = new Map<string, string[]>();
    for (const row of list) {
      const d = row.data || {};
      const parentKey = String(d.parentItem || "").trim();
      const itemType = String(d.itemType || "");
      if (!parentKey) continue;
      if (itemType === "attachment") {
        const arr = attachmentsByParent.get(parentKey) ?? [];
        arr.push({
          title: String(d.title || d.filename || "Attachment").trim(),
          contentType: typeof d.contentType === "string" ? d.contentType : undefined,
          path: typeof d.path === "string" ? d.path : typeof d.url === "string" ? d.url : undefined,
          linkMode: typeof d.linkMode === "string" ? d.linkMode : undefined,
        });
        attachmentsByParent.set(parentKey, arr);
      } else if (itemType === "note") {
        const stripped = String(d.note || "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (stripped) {
          const arr = notesByParent.get(parentKey) ?? [];
          arr.push(stripped.slice(0, 600));
          notesByParent.set(parentKey, arr);
        }
      }
    }

    const candidates: ExternalRefCandidate[] = [];
    for (const row of list) {
      const d = row.data || {};
      const itemType = String(d.itemType || "journalArticle");
      if (itemType === "attachment" || itemType === "note" || itemType === "annotation") continue;
      const zKey = String(row.key || d.key || "").trim();
      const title = String(d.title || "").trim();
      if (!title) continue;
      const creators = Array.isArray(d.creators)
        ? (d.creators as Array<{ firstName?: string; lastName?: string; name?: string }>)
        : [];
      const authorNames = creators
        .map((cr) =>
          cr.name
            ? cr.name.trim()
            : [cr.firstName?.trim(), cr.lastName?.trim()].filter(Boolean).join(" ").trim(),
        )
        .filter(Boolean);
      const authors = authorNames.join(", ");
      const venue = String(
        d.publicationTitle || d.proceedingsTitle || d.conferenceName || d.repository || d.publisher || "",
      ).trim();
      const extra = String(d.extra || "");
      const arxivMatch =
        extra.match(/arXiv:\s*([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i) ||
        String(d.url || "").match(/arxiv\.org\/abs\/([^/?#]+)/i);
      const arxivId = normalizeArxivId(arxivMatch?.[1] || "");
      const doi = doiId(String(d.DOI || ""));
      const year = parseYear(d.date);
      const url = String(d.url || "").trim();
      const isPreprint = isPreprintMeta({ venue, doi, arxivId, url, itemType });
      const citeKey = makeCleanCiteKey(authorNames, year, title, doi || arxivId || zKey);

      candidates.push({
        externalId: `zotero:${zKey || citeKey}`,
        zoteroKey: zKey || undefined,
        collectionKeys: Array.isArray(d.collections) ? d.collections.map(String) : [],
        source: "zotero_local",
        itemType,
        citeKey,
        title,
        authors,
        authorNames,
        year,
        venue,
        doi,
        arxivId,
        url,
        abstract: String(d.abstractNote || "").trim(),
        notes: notesByParent.get(zKey) ?? [],
        attachments: attachmentsByParent.get(zKey) ?? [],
        isPreprint,
      });
    }

    return {
      connected: true,
      readOnly: true,
      endpoint,
      collections,
      items: candidates,
      fallbackSuggested: false,
      fallbackFormats: ["bibtex", "csl-json"],
      message: `已只读连接本机 Zotero（${collections.length} 个收藏夹，${candidates.length} 条文献，绝不修改用户 Zotero 库）`,
    };
  } catch (err) {
    if (err instanceof AppError && err.status === 499) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    return {
      connected: false,
      readOnly: true,
      endpoint,
      collections: [],
      items: [],
      fallbackSuggested: true,
      fallbackFormats: ["bibtex", "csl-json"],
      message: `未检测到本机 Zotero 本地只读接口 (${endpoint})，已切换至离线文件导入回退（支持 BibTeX .bib 与 CSL-JSON .json，不修改您的 Zotero 库）。详情：${detail.slice(0, 140)}`,
    };
  }
}

function makeCleanCiteKey(authorNames: string[], year: number | null, title: string, seed: string): string {
  const surname =
    extractFirstAuthorSurname(authorNames, "")
      .replace(/[^a-z0-9]/g, "")
      .slice(0, 14) || "ref";
  const word = title.toLowerCase().match(/[a-z]{4,}/)?.[0] || "item";
  const suffix = versionOf(seed || title).slice(0, 5);
  return `${surname}${year || ""}${word}${suffix}`;
}

export function parseBibtexCandidates(bibText: string): ExternalRefCandidate[] {
  const parsed = parseBibEntries(bibText);
  return parsed
    .filter((e) => e.title.trim())
    .map((e, idx) => {
      const authorNames = e.author
        .split(/\s+and\s+/i)
        .map((s) => s.trim())
        .filter(Boolean);
      const arxivId = normalizeArxivId(e.arxiv);
      const doi = doiId(e.doi);
      const year = parseYear(e.year);
      const url = e.fields.url || "";
      const notes = [e.fields.note, e.fields.annote].filter(Boolean);
      const attachments: ExternalRefAttachment[] = [];
      if (e.fields.file) {
        for (const seg of e.fields.file.split(";")) {
          const clean = seg.trim();
          if (!clean) continue;
          const parts = clean.split(":");
          attachments.push({
            title: parts[0] || clean,
            path: parts[1] || clean,
            contentType: parts[2] || undefined,
          });
        }
      }
      return {
        externalId: `bib:${e.key || idx}`,
        collectionKeys: [],
        source: "bibtex_file" as const,
        itemType: e.entryType,
        citeKey: e.key,
        title: e.title.replace(/[{}]/g, "").trim(),
        authors: authorNames.join(", "),
        authorNames,
        year,
        venue: e.venue.replace(/[{}]/g, "").trim(),
        doi,
        arxivId,
        url,
        abstract: (e.fields.abstract || "").replace(/[{}]/g, "").trim(),
        notes,
        attachments,
        isPreprint: isPreprintMeta({
          venue: e.venue,
          doi,
          arxivId,
          url,
          itemType: e.entryType,
        }),
        rawBibtex: e.rawBlock,
      };
    });
}

export function parseCslJsonCandidates(cslJsonText: string): ExternalRefCandidate[] {
  let raw: unknown;
  try {
    raw = JSON.parse(cslJsonText);
  } catch {
    throw new AppError(400, "CSL-JSON 解析失败，请确认导入的是有效的 JSON 文件");
  }
  const arr = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown[] }).items)
      ? (raw as { items: unknown[] }).items
      : null;
  if (!arr) throw new AppError(400, "CSL-JSON 顶层必须为文献数组或包含 items 数组的对象");

  const out: ExternalRefCandidate[] = [];
  for (let idx = 0; idx < arr.length; idx++) {
    const it = arr[idx] as Record<string, unknown>;
    if (!it || typeof it !== "object") continue;
    const title = String(it.title || "").trim();
    if (!title) continue;
    const rawAuthors = Array.isArray(it.author)
      ? (it.author as Array<{ family?: string; given?: string; literal?: string }>)
      : [];
    const authorNames = rawAuthors
      .map((a) =>
        a.literal ? a.literal.trim() : [a.given?.trim(), a.family?.trim()].filter(Boolean).join(" ").trim(),
      )
      .filter(Boolean);
    const issued = it.issued as { "date-parts"?: unknown[][]; raw?: string } | undefined;
    const year = parseYear(issued?.["date-parts"]?.[0]?.[0] ?? issued?.raw ?? it.year);
    const venue = String(it["container-title"] || it.publisher || it.archive || "").trim();
    const doi = doiId(String(it.DOI || it.doi || ""));
    const url = String(it.URL || it.url || "").trim();
    const noteStr = String(it.note || "").trim();
    const arxivMatch =
      noteStr.match(/arXiv:\s*([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i) || url.match(/arxiv\.org\/abs\/([^/?#]+)/i);
    const arxivId = normalizeArxivId(String(it.eprint || arxivMatch?.[1] || ""));
    const itemType = String(it.type || "article-journal");
    const extKey = String(it.id || `csl-${idx + 1}`).trim();
    const citeKey = /^[A-Za-z][A-Za-z0-9_:-]{1,48}$/.test(extKey)
      ? extKey
      : makeCleanCiteKey(authorNames, year, title, doi || arxivId || extKey);

    out.push({
      externalId: `csl:${extKey}`,
      zoteroKey: typeof it["citation-key"] === "string" ? it["citation-key"] : undefined,
      collectionKeys: [],
      source: "csl_json_file",
      itemType,
      citeKey,
      title,
      authors: authorNames.join(", "),
      authorNames,
      year,
      venue,
      doi,
      arxivId,
      url,
      abstract: String(it.abstract || "").trim(),
      notes: noteStr ? [noteStr] : [],
      attachments: [],
      isPreprint: isPreprintMeta({ venue, doi, arxivId, url, itemType }),
    });
  }
  return out;
}

interface LocalRefRecord {
  source: "bib" | "corpus";
  keyOrId: string;
  title: string;
  titleNorm: string;
  firstAuthorSurname: string;
  year: number | null;
  venue: string;
  doi: string;
  arxivId: string;
  isPreprint: boolean;
}

function collectLocalReferences(
  paperDir: string,
  targetBibRel: string,
): {
  records: LocalRefRecord[];
  bibVersion: string;
  existingBibKeys: Set<string>;
} {
  const records: LocalRefRecord[] = [];
  const existingBibKeys = new Set<string>();
  const bibAbs = resolveUnder(paperDir, targetBibRel);
  let bibVersion = "";
  if (existsSync(bibAbs) && statSync(bibAbs).isFile()) {
    const raw = readFileSync(bibAbs, "utf8");
    bibVersion = versionOf(raw);
    for (const e of parseBibEntries(raw)) {
      existingBibKeys.add(e.key);
      const authorNames = e.author
        .split(/\s+and\s+/i)
        .map((s) => s.trim())
        .filter(Boolean);
      const doi = doiId(e.doi);
      const arxivId = normalizeArxivId(e.arxiv);
      records.push({
        source: "bib",
        keyOrId: e.key,
        title: e.title.replace(/[{}]/g, "").trim(),
        titleNorm: normalizeTitle(e.title),
        firstAuthorSurname: extractFirstAuthorSurname(authorNames, e.author),
        year: parseYear(e.year),
        venue: e.venue.replace(/[{}]/g, "").trim(),
        doi,
        arxivId,
        isPreprint: isPreprintMeta({
          venue: e.venue,
          doi,
          arxivId,
          url: e.fields.url,
          itemType: e.entryType,
        }),
      });
    }
  }

  try {
    for (const c of loadCorpusIndex(paperDir)) {
      const doi = doiId(c.doi);
      const arxivId = normalizeArxivId(c.arxivId);
      records.push({
        source: "corpus",
        keyOrId: c.id,
        title: c.title,
        titleNorm: normalizeTitle(c.title),
        firstAuthorSurname: extractFirstAuthorSurname(c.authorNames || [], c.authors || ""),
        year: parseYear(c.year),
        venue: c.venue || "",
        doi,
        arxivId,
        isPreprint: isPreprintMeta({ venue: c.venue, doi, arxivId, url: c.url }),
      });
    }
  } catch {
    // Broken corpus index should not block read-only Zotero / Bib comparison
  }

  return { records, bibVersion, existingBibKeys };
}

/**
 * Compares external candidates against the paper's local .bib & reference corpus.
 * Strictly prevents merging:
 * 1. Preprint vs Published versions (flagged as `preprint_vs_published_pair`)
 * 2. Same-title different papers (conflicting DOI, authors, or distant years -> `same_title_different_paper`)
 */
export function compareExternalReferencesWithPaper(params: {
  paperDir: string;
  candidates: ExternalRefCandidate[];
  targetBibRel?: string;
}): ExternalRefComparisonReport {
  const targetBibRel = (params.targetBibRel || "references.bib").trim().replace(/\\/g, "/");
  const { records, bibVersion } = collectLocalReferences(params.paperDir, targetBibRel);

  const rows: ExternalRefComparisonRow[] = [];
  for (const cand of params.candidates) {
    const cTitleNorm = normalizeTitle(cand.title);
    const cSurname = extractFirstAuthorSurname(cand.authorNames, cand.authors);

    // 1. Exact identifier match (same formal DOI or same arXiv ID when preprint status matches)
    const exactIdMatch = records.find(
      (r) =>
        (cand.doi && r.doi && cand.doi === r.doi) ||
        (cand.arxivId && r.arxivId && cand.arxivId === r.arxivId && cand.isPreprint === r.isPreprint),
    );
    if (exactIdMatch) {
      rows.push({
        candidate: cand,
        status: "exact_duplicate",
        canMerge: false,
        canImportAsSeparate: false,
        matchedLocalSource: exactIdMatch.source,
        matchedLocalKeyOrId: exactIdMatch.keyOrId,
        matchedLocalTitle: exactIdMatch.title,
        matchedLocalDoi: exactIdMatch.doi || undefined,
        matchedLocalYear: exactIdMatch.year,
        matchedLocalVenue: exactIdMatch.venue || undefined,
        reason: `与本地已有文献 (${exactIdMatch.source}:${exactIdMatch.keyOrId}) 标识完全一致，无需重复导入`,
      });
      continue;
    }

    // 2. Same title analysis (or same arXiv ID across preprint vs published!)
    const titleOrArxivHits = records.filter(
      (r) =>
        (cTitleNorm && r.titleNorm && cTitleNorm === r.titleNorm) ||
        (cand.arxivId && r.arxivId && cand.arxivId === r.arxivId),
    );

    if (titleOrArxivHits.length > 0) {
      // Check for preprint vs published pair first
      const preprintPair = titleOrArxivHits.find((r) => {
        const oppositePreprint = r.isPreprint !== cand.isPreprint;
        const sameAuthorOrEmpty = !cSurname || !r.firstAuthorSurname || cSurname === r.firstAuthorSurname;
        return oppositePreprint && sameAuthorOrEmpty;
      });
      if (preprintPair) {
        rows.push({
          candidate: cand,
          status: "preprint_vs_published_pair",
          canMerge: false,
          canImportAsSeparate: true,
          matchedLocalSource: preprintPair.source,
          matchedLocalKeyOrId: preprintPair.keyOrId,
          matchedLocalTitle: preprintPair.title,
          matchedLocalDoi: preprintPair.doi || undefined,
          matchedLocalYear: preprintPair.year,
          matchedLocalVenue: preprintPair.venue || undefined,
          reason: `检测到预印本与正式出版版本对应关系（本地为${preprintPair.isPreprint ? "预印本" : "正式版"}，待导入为${cand.isPreprint ? "预印本" : "正式版"}），不自动合并；可保留独立条目或由作者核实后手动升级`,
        });
        continue;
      }

      // Check for same-title different paper (conflicting DOI, conflicting first author, or year gap >= 2)
      const conflictingHit = titleOrArxivHits.find((r) => {
        const doiConflict = Boolean(cand.doi && r.doi && cand.doi !== r.doi);
        const authorConflict = Boolean(cSurname && r.firstAuthorSurname && cSurname !== r.firstAuthorSurname);
        const yearConflict = Boolean(cand.year && r.year && Math.abs(cand.year - r.year) >= 2);
        return doiConflict || authorConflict || yearConflict;
      });
      if (conflictingHit) {
        const diffs: string[] = [];
        if (cand.doi && conflictingHit.doi && cand.doi !== conflictingHit.doi) diffs.push("DOI 不同");
        if (cSurname && conflictingHit.firstAuthorSurname && cSurname !== conflictingHit.firstAuthorSurname)
          diffs.push("第一作者不同");
        if (cand.year && conflictingHit.year && Math.abs(cand.year - conflictingHit.year) >= 2)
          diffs.push(`年份相差较大 (${cand.year} vs ${conflictingHit.year})`);
        rows.push({
          candidate: cand,
          status: "same_title_different_paper",
          canMerge: false,
          canImportAsSeparate: true,
          matchedLocalSource: conflictingHit.source,
          matchedLocalKeyOrId: conflictingHit.keyOrId,
          matchedLocalTitle: conflictingHit.title,
          matchedLocalDoi: conflictingHit.doi || undefined,
          matchedLocalYear: conflictingHit.year,
          matchedLocalVenue: conflictingHit.venue || undefined,
          reason: `同标题不同文献（${diffs.join("、")}），已禁止自动合并或覆盖原条目 (${conflictingHit.keyOrId})；若确为独立文献请使用新引用键单独导入`,
        });
        continue;
      }

      // Same title + compatible author & year + no conflicting DOI or preprint status -> exact duplicate
      const match = titleOrArxivHits[0];
      rows.push({
        candidate: cand,
        status: "exact_duplicate",
        canMerge: false,
        canImportAsSeparate: false,
        matchedLocalSource: match.source,
        matchedLocalKeyOrId: match.keyOrId,
        matchedLocalTitle: match.title,
        matchedLocalDoi: match.doi || undefined,
        matchedLocalYear: match.year,
        matchedLocalVenue: match.venue || undefined,
        reason: `与本地文献 (${match.source}:${match.keyOrId}) 题名、作者与年份一致，判定为重复条目`,
      });
      continue;
    }

    rows.push({
      candidate: cand,
      status: "new_entry",
      canMerge: false,
      canImportAsSeparate: true,
      reason: "本地文献库中尚未收录，可预览差异后写入 .bib",
    });
  }

  return {
    comparedAt: Date.now(),
    targetBibRel,
    targetBibVersion: bibVersion,
    totalCandidates: rows.length,
    summary: {
      newCount: rows.filter((r) => r.status === "new_entry").length,
      exactDuplicateCount: rows.filter((r) => r.status === "exact_duplicate").length,
      preprintPublishedPairCount: rows.filter((r) => r.status === "preprint_vs_published_pair").length,
      sameTitleDifferentPaperCount: rows.filter((r) => r.status === "same_title_different_paper").length,
    },
    rows,
  };
}

function candidateToBibtex(
  cand: ExternalRefCandidate,
  usedKeys: Set<string>,
): { key: string; entry: string } {
  let key = (cand.citeKey || "ref").replace(/[^A-Za-z0-9_:-]/g, "");
  if (!key) key = "ref";
  if (usedKeys.has(key)) {
    let n = 2;
    while (usedKeys.has(`${key}_${n}`)) n++;
    key = `${key}_${n}`;
  }
  usedKeys.add(key);

  const rawEntry = cand.rawBibtex?.trim() ? parseBibEntries(cand.rawBibtex)[0] : undefined;
  const built =
    rawEntry && !rawEntry.invalid && Object.keys(rawEntry.rawFields).length >= 3
      ? [
          `@${rawEntry.entryType}{${key},`,
          ...Object.entries(rawEntry.rawFields).map(([k, v]) => `  ${k}=${v},`),
          "}",
        ].join("\n")
      : buildBibtexEntry({
          title: cand.title,
          authors: cand.authors || "Unknown",
          year: cand.year || 0,
          venue: cand.venue,
          doi: cand.doi || undefined,
          arxivId: cand.arxivId || undefined,
          authorNames: cand.authorNames.length ? cand.authorNames : undefined,
        });
  // Preserve chosen collision-free key & optional zotero key note
  const withKey = built.replace(/^(@\w+\{)[^,]+,/, `$1${key},`);
  const extraLines: string[] = [];
  if (cand.zoteroKey) extraLines.push(`  zoteroKey={${texText(cand.zoteroKey)}},`);
  if (!extraLines.length) return { key, entry: withKey };
  return {
    key,
    entry: withKey.replace(/\n\}$/, `\n${extraLines.join("\n")}\n}`),
  };
}

export function importSelectedExternalReferences(params: {
  paperDir: string;
  targetBibRel?: string;
  candidates: ExternalRefCandidate[];
  selectedExternalIds: string[];
  ifBibVersion?: string;
  previewOnly?: boolean;
}): {
  ok: true;
  previewOnly: boolean;
  targetBibRel: string;
  addedKeys: string[];
  skippedDuplicates: string[];
  previewBibAppend: string;
  newBibVersion: string;
} {
  const targetBibRel = (params.targetBibRel || "references.bib").trim().replace(/\\/g, "/");
  if (!/\.bib$/i.test(targetBibRel)) throw new AppError(400, "目标文献库必须为 .bib 文件");
  const bibAbs = resolveUnder(params.paperDir, targetBibRel);

  const existed = existsSync(bibAbs) && statSync(bibAbs).isFile();
  const beforeRaw = existed ? readFileSync(bibAbs, "utf8") : "";
  const beforeVer = existed ? versionOf(beforeRaw) : "";
  if (params.ifBibVersion !== undefined && params.ifBibVersion !== beforeVer) {
    throw new AppError(409, `${targetBibRel} 已被其他编辑更新，请重新对照后再导入`);
  }

  const selectedSet = new Set(params.selectedExternalIds);
  const comparison = compareExternalReferencesWithPaper({
    paperDir: params.paperDir,
    candidates: params.candidates.filter((c) => selectedSet.has(c.externalId)),
    targetBibRel,
  });

  const usedKeys = new Set(parseBibEntries(beforeRaw).map((e) => e.key));
  const addedKeys: string[] = [];
  const skippedDuplicates: string[] = [];
  const blocks: string[] = [];

  for (const row of comparison.rows) {
    if (row.status === "exact_duplicate" || !row.canImportAsSeparate) {
      skippedDuplicates.push(row.candidate.externalId);
      continue;
    }
    const { key, entry } = candidateToBibtex(row.candidate, usedKeys);
    addedKeys.push(key);
    blocks.push(entry);
  }

  const previewBibAppend = blocks.join("\n\n");
  const nextRaw = blocks.length
    ? `${beforeRaw.trimEnd()}${beforeRaw.trim() ? "\n\n" : ""}${previewBibAppend}\n`
    : beforeRaw;

  if (!params.previewOnly && blocks.length > 0) {
    publish(
      [{ file: bibAbs, before: fileVersion(bibAbs), data: nextRaw }],
      `Zotero/文献对照导入 ${addedKeys.length} 条至 ${targetBibRel}`,
      { paperDir: params.paperDir },
    );
  }

  return {
    ok: true,
    previewOnly: Boolean(params.previewOnly),
    targetBibRel,
    addedKeys,
    skippedDuplicates,
    previewBibAppend,
    newBibVersion: versionOf(nextRaw),
  };
}
