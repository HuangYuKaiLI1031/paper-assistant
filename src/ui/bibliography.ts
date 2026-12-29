import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { buildBibtexEntry, doiId, normalizeTitle, parseBibEntries } from "../lib/citations.js";
import { AppError, publish, resolveUnder, versionOf, writeJson } from "../lib/files.js";
import { httpGetText } from "../tools/httpClient.js";
import { arxivIdentifier, searchArxiv } from "../tools/searchArxiv.js";
import { BUILTIN_JOURNALS } from "./configManager.js";
import { loadCorpusIndex } from "./referenceCorpus.js";

export { parseBibEntries };

export interface BibVerificationItem {
  key: string;
  entryType: string;
  rawTitle: string;
  rawAuthor: string;
  rawYear: string;
  rawVenue: string;
  status:
    | "verified"
    | "retracted"
    | "venue_conflict"
    | "preprint_upgradable"
    | "mismatch"
    | "unverified"
    | "service_error"
    | "unparsed";
  bibliographicStatus:
    "matched" | "preprint_upgradable" | "venue_conflict" | "mismatch" | "unverified" | "unknown" | "unparsed";
  publicationStatus: "retracted" | "active_indexed" | "preprint" | "unknown";
  retracted?: boolean;
  retractionSource?: string;
  venueConflict?: { rawVenue: string; matchedVenue: string };
  matchedTitle?: string;
  matchedVenue?: string;
  matchedYear?: number;
  matchedDoi?: string;
  similarityScore: number;
  suggestedBibtex?: string;
  note: string;
  rawBlock: string;
}
interface Candidate {
  title: string;
  venue: string;
  authors: string[];
  publishedNames?: string[];
  year: number;
  doi: string;
  arxiv?: string;
  retracted?: boolean;
  sourceProvider: "OpenAlex" | "arXiv";
  volume?: string;
  number?: string;
  pages?: string;
}
type BibEntry = ReturnType<typeof parseBibEntries>[number];

interface StoredRetractionRecord {
  doi?: string;
  titleNorm: string;
  year?: string;
  source: string;
  recordedAt: number;
}
const memoryRetractions = new Map<string, StoredRetractionRecord>();

function retractionKeys(entry: { doi?: string; title?: string; year?: string | number }): string[] {
  const keys: string[] = [];
  const d = doiId(entry.doi || "");
  if (d) keys.push("doi:" + d.toLowerCase());
  const t = normalizeTitle(entry.title || "");
  if (t) keys.push("title:" + t + ":" + String(entry.year || ""));
  return keys;
}

function readStoredRetractions(paperDir: string): StoredRetractionRecord[] {
  const out: StoredRetractionRecord[] = [];
  try {
    const file = resolveUnder(paperDir, ".paper-assistant/bib-retractions.json", true);
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed?.records)) out.push(...parsed.records);
    }
  } catch {}
  // Unify with claimEvidence's Crossref/OpenAlex publication-notices.json cache if present
  try {
    const noticeFile = resolveUnder(paperDir, ".paper-assistant/publication-notices.json", true);
    if (existsSync(noticeFile)) {
      const parsed = JSON.parse(readFileSync(noticeFile, "utf8"));
      const notices =
        parsed?.notices && typeof parsed.notices === "object" ? Object.values(parsed.notices) : [];
      for (const n of notices as Array<Record<string, unknown>>) {
        if (n && n.status === "retracted") {
          out.push({
            doi: typeof n.doi === "string" ? doiId(n.doi) : undefined,
            titleNorm: typeof n.title === "string" ? normalizeTitle(n.title) : "",
            source: typeof n.summary === "string" && n.summary ? n.summary : "Crossref/OpenAlex 撤稿通告",
            recordedAt: typeof n.checkedAt === "number" ? n.checkedAt : 0,
          });
        }
      }
    }
  } catch {}
  return out;
}

function recordKnownRetraction(paperDir: string, entry: BibEntry, matchedDoi: string, source: string) {
  const rec: StoredRetractionRecord = {
    doi: doiId(matchedDoi || entry.doi || "") || undefined,
    titleNorm: normalizeTitle(entry.title),
    year: entry.year || undefined,
    source,
    recordedAt: Date.now(),
  };
  for (const k of retractionKeys({ doi: rec.doi, title: entry.title, year: entry.year })) {
    memoryRetractions.set(k, rec);
  }
  try {
    const dir = resolveUnder(paperDir, ".paper-assistant", true);
    mkdirSync(dir, { recursive: true });
    const file = resolveUnder(paperDir, ".paper-assistant/bib-retractions.json", true);
    const existing = readStoredRetractions(paperDir);
    const next = [
      ...existing.filter(
        (x) =>
          !(rec.doi && x.doi && x.doi.toLowerCase() === rec.doi.toLowerCase()) &&
          !(x.titleNorm === rec.titleNorm && (x.year || "") === (rec.year || "")),
      ),
      rec,
    ].slice(-500);
    writeJson(file, { version: 1, records: next });
  } catch {
    // Keep in-memory record if directory is read-only
  }
}

function findKnownRetraction(paperDir: string, entry: BibEntry): StoredRetractionRecord | undefined {
  const rawMarker = [entry.title, entry.fields.note, entry.fields.annote, entry.fields.howpublished]
    .filter(Boolean)
    .join(" ");
  if (/\bretract(?:ed|ion)\b|已撤稿|撤稿论文/i.test(rawMarker)) {
    return {
      doi: entry.doi || undefined,
      titleNorm: normalizeTitle(entry.title),
      year: entry.year || undefined,
      source: "本地 BibTeX 条目撤稿标记",
      recordedAt: 0,
    };
  }
  const keys = retractionKeys({ doi: entry.doi, title: entry.title, year: entry.year });
  for (const k of keys) {
    const hit = memoryRetractions.get(k);
    if (hit) return hit;
  }
  const stored = readStoredRetractions(paperDir);
  for (const rec of stored) {
    if (rec.doi && entry.doi && doiId(rec.doi).toLowerCase() === doiId(entry.doi).toLowerCase()) return rec;
    if (
      rec.titleNorm &&
      rec.titleNorm === normalizeTitle(entry.title) &&
      (!rec.year || !entry.year || rec.year === entry.year)
    ) {
      return rec;
    }
  }
  return undefined;
}

function sameVenueOrAlias(rawVenue: string, matchedVenue: string): boolean {
  const aRaw = rawVenue.trim();
  const bRaw = matchedVenue.trim();
  if (!aRaw || !bRaw) return true;
  const norm = (s: string) => normalizeTitle(s);
  const a = norm(aRaw);
  const b = norm(bRaw);
  if (a === b) return true;

  const stripConfDecoration = (s: string) =>
    norm(
      s
        .replace(/^\s*(?:19|20)\d{2}\s+/, "")
        .replace(/\s+(?:19|20)\d{2}\s*$/, "")
        .replace(/^(?:proceedings\s+of\s+(?:the\s+)?)/i, "")
        .replace(/\([^)]*\)/g, " "),
    );
  const ca = stripConfDecoration(aRaw);
  const cb = stripConfDecoration(bRaw);
  if (ca && cb && ca === cb) return true;

  const extractParens = (s: string) =>
    Array.from(s.matchAll(/\(([A-Za-z0-9/-]{2,20})\)/g), (m) => norm(m[1]));
  const aParens = extractParens(aRaw);
  const bParens = extractParens(bRaw);
  if ((a.length >= 3 && bParens.includes(a)) || (b.length >= 3 && aParens.includes(b))) return true;

  for (const j of BUILTIN_JOURNALS) {
    const aliases = [j.name, j.shortName, j.venueSearchQuery].map(norm).filter(Boolean);
    const matchesJ = (v: string, cv: string, parens: string[]) =>
      aliases.includes(v) || aliases.includes(cv) || parens.some((p) => aliases.includes(p));
    if (matchesJ(a, ca, aParens) && matchesJ(b, cb, bParens)) return true;
  }
  return false;
}

function bibPath(root: string, rel: string) {
  if (!/\.bib$/i.test(rel)) throw new AppError(400, "请选择 .bib 文件");
  return resolveUnder(root, rel);
}

function similarity(a: string, b: string) {
  const norm = (s: string) => normalizeTitle(s);
  if (!norm(a) || !norm(b)) return 0;
  if (norm(a) === norm(b)) return 1;
  function grams(s: string) {
    const chars = Array.from(norm(s));
    return new Set(chars.slice(1).map((c, i) => chars[i] + c));
  }
  const l = grams(a),
    r = grams(b);
  return [...l].filter((k) => r.has(k)).length / Math.max(1, l.size, r.size);
}
function sameAuthors(author: string, candidate: Candidate) {
  const names = candidate.authors;
  const mine = author.split(/\s+and\s+/i);
  if (mine.length !== names.length || !author || !names.length) return false;
  return mine.every((item, i) => {
    const parts = item.split(",").map((t) => t.trim());
    const name = parts.length === 2 ? parts.reverse().join(" ") : item;
    const value = normalizeTitle(name);
    // A profile can include middle initials absent in the byline. Compare only
    // aliases for this authorship in the same position. Never drop initials globally.
    return !!value && [names[i], candidate.publishedNames?.[i]].some((n) => n && normalizeTitle(n) === value);
  });
}

async function lookup(ent: BibEntry, signal?: AbortSignal) {
  const candidates: Candidate[] = [];
  if (ent.arxiv && /^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.test(ent.arxiv)) {
    const exact = (await searchArxiv(ent.arxiv, 1, signal))[0];
    if (exact)
      candidates.push({
        arxiv: exact.id,
        authors: exact.authors,
        title: exact.title,
        venue: "arXiv",
        year: Number(exact.year),
        doi: "",
        retracted: /\bwithdrawn\b/i.test(exact.summary || ""),
        sourceProvider: "arXiv",
      });
  }
  type Work = {
    title?: string;
    doi?: string;
    publication_year?: number;
    is_retracted?: boolean;
    primary_location?: { source?: { display_name?: string } };
    authorships?: { author?: { display_name?: string }; raw_author_name?: string }[];
    biblio?: { volume?: string; issue?: string; first_page?: string; last_page?: string };
  };
  async function openalex(query: string) {
    const text = await httpGetText("https://api.openalex.org/works?" + query + "&per-page=5", 12, signal);
    const { results } = JSON.parse(text) as { results: Work[] };
    if (!Array.isArray(results)) throw new Error("文献服务返回格式无效");
    for (const w of results) {
      if (!w.title) continue;
      const pages =
        w.biblio?.first_page && w.biblio?.last_page
          ? `${w.biblio.first_page}--${w.biblio.last_page}`
          : w.biblio?.first_page || "";
      candidates.push({
        title: w.title,
        doi: doiId(w.doi),
        venue: w.primary_location?.source?.display_name || "",
        authors: (w.authorships ?? []).map((a) => a.author?.display_name || a.raw_author_name || ""),
        publishedNames: (w.authorships ?? []).map((a) => a.raw_author_name || ""),
        year: Number(w.publication_year) || 0,
        retracted: w.is_retracted === true,
        sourceProvider: "OpenAlex",
        ...(w.biblio?.volume ? { volume: w.biblio.volume } : {}),
        ...(w.biblio?.issue ? { number: w.biblio.issue } : {}),
        ...(pages ? { pages } : {}),
      });
    }
  }
  if (ent.doi) await openalex("filter=doi:" + encodeURIComponent(ent.doi));
  if (
    arxivIdentifier(ent.doi) ||
    !candidates.some((c) => c.doi && c.doi === ent.doi && similarity(ent.title, c.title) === 1)
  ) {
    try {
      await openalex("search=" + encodeURIComponent(ent.title));
    } catch (e) {
      signal?.throwIfAborted();
      if (!candidates.length) throw e;
    }
  }
  return candidates;
}

async function verify(paperDir: string, entry: BibEntry, signal?: AbortSignal): Promise<BibVerificationItem> {
  const e = entry;
  const knownRetract = findKnownRetraction(paperDir, e);
  const base: BibVerificationItem = {
    key: e.key,
    entryType: e.entryType,
    rawTitle: e.title,
    rawAuthor: e.author,
    rawYear: e.year,
    rawVenue: e.venue,
    rawBlock: e.rawBlock,
    similarityScore: 0,
    status: "unverified",
    bibliographicStatus: "unverified",
    publicationStatus: knownRetract ? "retracted" : "unknown",
    ...(knownRetract ? { retracted: true, retractionSource: knownRetract.source } : {}),
    note: "未找到匹配记录，需人工核对",
  };
  if (e.invalid || !e.title)
    return {
      ...base,
      status: "unparsed",
      bibliographicStatus: "unparsed",
      note: "条目缺少标题或语法不完整",
    };
  let candidates: Candidate[];
  try {
    candidates = await lookup(e, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (knownRetract) {
      return {
        ...base,
        status: "retracted",
        bibliographicStatus: "unknown",
        publicationStatus: "retracted",
        retracted: true,
        retractionSource: knownRetract.source,
        note: `⚠ 文献服务暂不可用（出版状态未在线刷新），已保留既有撤稿记录（来源：${knownRetract.source}），请核查原公告`,
      };
    }
    return {
      ...base,
      status: "service_error",
      bibliographicStatus: "unknown",
      publicationStatus: "unknown",
      note:
        error instanceof AppError ? error.message : "文献服务暂不可用或返回格式异常，题录与出版状态标为未知",
    };
  }
  const score = (w: Candidate) =>
    similarity(e.title, w.title) + (e.doi && w.doi === e.doi ? 2 : 0) + (w.arxiv ? 1 : 0);
  const best = candidates.sort((a, b) => score(b) - score(a))[0];
  if (!best) {
    if (knownRetract) {
      return {
        ...base,
        status: "retracted",
        publicationStatus: "retracted",
        retracted: true,
        retractionSource: knownRetract.source,
        note: `⚠ 未检索到在线新记录，已保留既有撤稿记录（来源：${knownRetract.source}）`,
      };
    }
    return base;
  }
  const sim = similarity(e.title, best.title);
  const hit: BibVerificationItem = {
    ...base,
    matchedDoi: best.doi,
    matchedTitle: best.title,
    matchedYear: best.year,
    matchedVenue: best.venue,
    similarityScore: Number(sim.toFixed(3)),
  };
  const repositoryId = arxivIdentifier(e.doi);
  if (
    repositoryId &&
    e.arxiv &&
    repositoryId.replace(/v\d+$/i, "").toLowerCase() !== e.arxiv.replace(/v\d+$/i, "").toLowerCase()
  )
    return {
      ...hit,
      status: "mismatch",
      bibliographicStatus: "mismatch",
      note: "arXiv 编号与仓储 DOI 不一致",
    };
  const isPreprint = !!repositoryId || (!e.doi && !!e.arxiv) || /arxiv|preprint|corr/i.test(e.venue);
  const authorMatch = sameAuthors(e.author, best);
  if (e.doi && e.doi !== best.doi)
    return {
      ...hit,
      status: "mismatch",
      bibliographicStatus: "mismatch",
      note: "DOI 冲突或缺失，请核对原文链接",
    };
  if (sim < 0.96)
    return {
      ...hit,
      status: "mismatch",
      bibliographicStatus: "mismatch",
      note: "题名不完全匹配，请确认候选文献",
    };
  if (e.author && best.authors.length && !authorMatch)
    return {
      ...hit,
      status: "mismatch",
      bibliographicStatus: "mismatch",
      note: "作者或顺序不同，请人工核对",
    };

  if (isPreprint) {
    const formalMatches = candidates.filter(
      (c) =>
        c.doi &&
        !arxivIdentifier(c.doi) &&
        c.year &&
        c.venue &&
        !/arxiv|corr|preprint/i.test(c.venue) &&
        sameAuthors(e.author, c) &&
        similarity(e.title, c.title) >= 0.98 &&
        (!e.doi || !!repositoryId || e.doi === c.doi),
    );
    const formalRetracted = formalMatches.find((c) => c.retracted);
    if (formalRetracted) {
      const src = formalRetracted.sourceProvider + " 撤稿索引";
      recordKnownRetraction(paperDir, e, formalRetracted.doi, src);
      return {
        ...hit,
        matchedDoi: formalRetracted.doi,
        matchedTitle: formalRetracted.title,
        matchedYear: formalRetracted.year,
        matchedVenue: formalRetracted.venue,
        similarityScore: Number(similarity(e.title, formalRetracted.title).toFixed(3)),
        status: "retracted",
        bibliographicStatus: "preprint_upgradable",
        publicationStatus: "retracted",
        retracted: true,
        retractionSource: src,
        note: `⚠ 匹配的正式发表版本已被标记撤稿（来源：${src}），已停止直接升级，请核查撤稿公告（原引用键 ${e.key} 已保留）`,
      };
    }
    const formal = formalMatches[0];
    if (formal) {
      const suggested = buildBibtexEntry({
        title: formal.title,
        authors: formal.authors.join(", "),
        authorNames: formal.authors,
        year: formal.year,
        venue: formal.venue,
        doi: formal.doi,
        volume: e.fields.volume ? undefined : formal.volume,
        number: e.fields.number ? undefined : formal.number,
        pages: e.fields.pages ? undefined : formal.pages,
      });
      return {
        ...hit,
        matchedDoi: formal.doi,
        matchedTitle: formal.title,
        matchedYear: formal.year,
        matchedVenue: formal.venue,
        similarityScore: Number(similarity(e.title, formal.title).toFixed(3)),
        status: "preprint_upgradable",
        bibliographicStatus: "preprint_upgradable",
        publicationStatus: "active_indexed",
        retracted: false,
        note: `找到可能对应的正式发表版本（公开索引未见撤稿标记），确认更新后仍保留原引用键 ${e.key}`,
        suggestedBibtex: mergeEntry(e, parseBibEntries(suggested)[0]),
      };
    }
  }
  if (e.year && best.year && Number(e.year) !== best.year)
    return {
      ...hit,
      status: "mismatch",
      bibliographicStatus: "mismatch",
      note: "出版年份不一致",
    };
  if (!authorMatch || !e.year || !best.year || (!e.doi && !best.arxiv))
    return {
      ...hit,
      status: "unverified",
      bibliographicStatus: "unverified",
      note: "候选记录信息不完整或缺少精确标识，请核对 DOI、作者和年份",
    };

  const localBibMarkedRetracted = knownRetract?.source === "本地 BibTeX 条目撤稿标记";
  const hasLiveOpenAlexStatus = candidates.some((c) => c.sourceProvider === "OpenAlex");
  const retractedCandidate = best.retracted
    ? best
    : candidates.find(
        (c) =>
          c.retracted &&
          ((e.doi && c.doi === e.doi) || (similarity(e.title, c.title) >= 0.98 && sameAuthors(e.author, c))),
      );
  if (retractedCandidate || localBibMarkedRetracted || (!hasLiveOpenAlexStatus && knownRetract)) {
    const src = retractedCandidate
      ? `${retractedCandidate.sourceProvider} (is_retracted)`
      : knownRetract!.source;
    if (retractedCandidate) {
      recordKnownRetraction(paperDir, e, retractedCandidate.doi || best.doi, src);
    }
    return {
      ...hit,
      status: "retracted",
      bibliographicStatus: "matched",
      publicationStatus: "retracted",
      retracted: true,
      retractionSource: src,
      note: `⚠ 命中撤稿记录（来源：${src}）· 题录字段与该记录一致，请查阅出版方原始撤稿公告后再决定是否保留该引文`,
    };
  }

  if (!isPreprint && e.venue && best.venue && !sameVenueOrAlias(e.venue, best.venue)) {
    return {
      ...hit,
      status: "venue_conflict",
      bibliographicStatus: "venue_conflict",
      publicationStatus: "active_indexed",
      retracted: false,
      venueConflict: { rawVenue: e.venue, matchedVenue: best.venue },
      note: `题录标识、作者与年份一致，但期刊/会议名称冲突：当前条目为「${e.venue}」，公开索引记录为「${best.venue}」`,
    };
  }

  return {
    ...hit,
    status: "verified",
    bibliographicStatus: "matched",
    publicationStatus: isPreprint ? "preprint" : "active_indexed",
    retracted: false,
    note: "题录一致（标识、题名、作者、年份" + (e.venue ? "与刊名" : "") + "匹配）；公开索引未见撤稿标记",
  };
}

const verifiedEntries = new Map<string, { at: number; item: BibVerificationItem }>();
export async function verifyPaperBibFile(paperDir: string, bibRelPath: string, signal?: AbortSignal) {
  const raw = readFileSync(bibPath(paperDir, bibRelPath), "utf8");
  const items: BibVerificationItem[] = [];
  for (const entry of parseBibEntries(raw)) {
    signal?.throwIfAborted();
    const key = versionOf(paperDir + "\0" + bibRelPath + "\0" + entry.rawBlock);
    const cached = verifiedEntries.get(key);
    if (cached && Date.now() - cached.at < 15 * 60 * 1000 && !findKnownRetraction(paperDir, entry)) {
      items.push({ ...cached.item });
      continue;
    }
    const verified = await verify(paperDir, entry, signal);
    if (verified.status === "verified" && !verified.retracted && entry.rawBlock.length < 32000) {
      if (verifiedEntries.size >= 256) verifiedEntries.delete(verifiedEntries.keys().next().value!);
      verifiedEntries.set(key, { at: Date.now(), item: { ...verified } });
    } else {
      verifiedEntries.delete(key);
    }
    items.push(verified);
  }
  const count = (status: BibVerificationItem["status"]) =>
    items.filter((item) => item.status === status).length;
  return {
    bibFile: bibRelPath,
    version: versionOf(raw),
    total: items.length,
    items,
    verifiedCount: count("verified"),
    retractedCount: count("retracted"),
    venueConflictCount: count("venue_conflict"),
    upgradableCount: count("preprint_upgradable"),
    unverifiedCount: count("unverified"),
    conflictCount: count("mismatch") + count("venue_conflict"),
    mismatchCount: count("mismatch"),
    serviceErrorCount: count("service_error"),
    unparsedCount: count("unparsed"),
  };
}

function mergeEntry(old: BibEntry, candidate: BibEntry) {
  const values = { ...old.rawFields, ...candidate.rawFields };
  if (candidate.fields.journal) delete values.booktitle;
  if (candidate.fields.booktitle) delete values.journal;
  // Strip stale preprint fields when upgrading a preprint to a formal published DOI entry
  if (candidate.entryType !== "misc" && candidate.doi) {
    delete values.eprint;
    delete values.archiveprefix;
    delete values.primaryclass;
    if (values.url && /arxiv\.org/i.test(values.url)) delete values.url;
    if (values.howpublished && /arxiv/i.test(values.howpublished)) delete values.howpublished;
  }
  return [
    "@" + candidate.entryType + "{" + old.key + ",",
    ...Object.entries(values).map(([k, v]) => "  " + k + "=" + v + ","),
    "}",
  ].join("\n");
}

export function appendCorpusPaperToBib(params: {
  paperDir: string;
  corpusItemId: string;
  bibRelPath?: string;
  confirmed?: boolean;
  metadata?: { title: string; authors: string; year: number; venue: string; doi?: string; arxivId?: string };
}) {
  const hit = loadCorpusIndex(params.paperDir).find((x) => x.id === params.corpusItemId);
  if (!hit) throw new AppError(404, "资料条目已删除");
  const existing = readdirSync(params.paperDir).filter((f) => /\.bib$/i.test(f));
  if (!params.bibRelPath && existing.length > 1) throw new AppError(409, "存在多个参考文献文件，请明确选择");
  const bibFile = params.bibRelPath || existing[0] || "references.bib";
  const file = bibPath(params.paperDir, bibFile);
  const info = { ...hit, ...params.metadata };
  if (params.metadata?.authors !== undefined && params.metadata.authors !== hit.authors)
    delete info.authorNames;
  if (
    (hit.source === "uploaded" && !params.confirmed) ||
    !info.title?.trim() ||
    !info.authors?.trim() ||
    /^(Author|Author Imported|Authors)$/i.test(info.authors) ||
    !Number.isInteger(info.year) ||
    info.year < 1000 ||
    info.year > 9999 ||
    /^(Reference Corpus|本地导入文献|Academic Venue)$/i.test(info.venue)
  ) {
    throw new AppError(422, "元数据待确认，请核对题名、作者、年份和发表来源后再引用");
  }
  if (info.doi && !/^10\.\d{4,9}\/[^\s{}\\]+$/i.test(doiId(info.doi)))
    throw new AppError(422, "DOI 格式无效");
  if (info.arxivId && !/^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.test(info.arxivId))
    throw new AppError(422, "arXiv 编号格式无效");
  const before = existsSync(file) ? readFileSync(file, "utf8") : null;
  const entries = parseBibEntries(before ?? "");
  const same = entries.find((e) =>
    info.doi && e.doi
      ? e.doi === doiId(info.doi)
      : info.arxivId && e.arxiv
        ? info.arxivId.replace(/v\d+$/i, "") === e.arxiv.replace(/v\d+$/i, "")
        : normalizeTitle(e.title) === normalizeTitle(info.title) &&
          e.year === String(info.year) &&
          normalizeTitle(e.author.replace(/\s+and\s+/g, "")) === normalizeTitle(info.authors),
  );
  if (same && normalizeTitle(same.title) !== normalizeTitle(info.title))
    throw new AppError(409, "文献标识相同但题名不同，请手动确认");
  const bib = buildBibtexEntry(info);
  const initial = parseBibEntries(bib)[0].key;
  let citeKey = same?.key ?? initial;
  if (!same) {
    for (let i = 2; entries.some((e) => e.key === citeKey); i++) citeKey = initial + i;
    const eol = before?.includes("\r\n") ? "\r\n" : "\n";
    const data =
      (before ? before.trimEnd() + eol + eol : "") +
      bib.replace("{" + initial + ",", "{" + citeKey + ",").replace(/\n/g, eol) +
      eol;
    publish([{ file, before: before === null ? null : versionOf(before), data }], "追加参考文献", {
      paperDir: params.paperDir,
    });
  }
  return { bibFile, citeKey, citeCommand: "\\cite{" + citeKey + "}", alreadyExisted: !!same };
}

export function upgradeBibEntryInFile(params: {
  paperDir: string;
  bibRelPath: string;
  citeKey: string;
  newBibtex: string;
  version?: string;
}) {
  const file = bibPath(params.paperDir, params.bibRelPath);
  const raw = readFileSync(file, "utf8");
  if (versionOf(raw) !== params.version) throw new AppError(409, "文献库已变化，请重新核验");
  const old = parseBibEntries(raw).filter((e) => e.key === params.citeKey);
  const next = parseBibEntries(params.newBibtex);
  if (old.length !== 1 || next.length !== 1 || next[0].invalid || !next[0].title || old[0].invalid)
    throw new AppError(422, "引用键重复、缺失或条目无效");
  const merged = mergeEntry(old[0], next[0]).replace(/\n/g, raw.includes("\r\n") ? "\r\n" : "\n");
  const data = raw.replace(old[0].rawBlock, () => merged);
  publish([{ file, before: params.version, data }], "升级文献条目", { paperDir: params.paperDir });
  return { ok: true, version: versionOf(data) };
}
