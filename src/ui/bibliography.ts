import { existsSync, readdirSync, readFileSync } from "node:fs";
import { buildBibtexEntry, doiId, normalizeTitle, parseBibEntries } from "../lib/citations.js";
import { AppError, publish, resolveUnder, versionOf } from "../lib/files.js";
import { httpGetText } from "../tools/httpClient.js";
import { arxivIdentifier, searchArxiv } from "../tools/searchArxiv.js";
import { loadCorpusIndex } from "./referenceCorpus.js";

export { parseBibEntries };

export interface BibVerificationItem {
  key: string;
  entryType: string;
  rawTitle: string;
  rawAuthor: string;
  rawYear: string;
  rawVenue: string;
  status: "verified" | "preprint_upgradable" | "mismatch" | "unverified" | "service_error" | "unparsed";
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
}
type BibEntry = ReturnType<typeof parseBibEntries>[number];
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
      });
  }
  type Work = {
    title?: string;
    doi?: string;
    publication_year?: number;
    primary_location?: { source?: { display_name?: string } };
    authorships?: { author?: { display_name?: string }; raw_author_name?: string }[];
  };
  async function openalex(query: string) {
    const text = await httpGetText("https://api.openalex.org/works?" + query + "&per-page=5", 12, signal);
    const { results } = JSON.parse(text) as { results: Work[] };
    if (!Array.isArray(results)) throw new Error("文献服务返回格式无效");
    for (const w of results) {
      if (!w.title) continue;
      candidates.push({
        title: w.title,
        doi: doiId(w.doi),
        venue: w.primary_location?.source?.display_name || "",
        authors: (w.authorships ?? []).map((a) => a.author?.display_name || a.raw_author_name || ""),
        publishedNames: (w.authorships ?? []).map((a) => a.raw_author_name || ""),
        year: Number(w.publication_year) || 0,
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

async function verify(entry: BibEntry, signal?: AbortSignal): Promise<BibVerificationItem> {
  const e = entry;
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
    note: "未找到匹配记录，需人工核对",
  };
  if (e.invalid || !e.title) return { ...base, status: "unparsed", note: "条目缺少标题或语法不完整" };
  let candidates: Candidate[];
  try {
    candidates = await lookup(e, signal);
  } catch (error) {
    signal?.throwIfAborted();
    return {
      ...base,
      status: "service_error",
      note: error instanceof AppError ? error.message : "文献服务暂不可用或返回格式异常，未能核验",
    };
  }
  const score = (w: Candidate) =>
    similarity(e.title, w.title) + (e.doi && w.doi === e.doi ? 2 : 0) + (w.arxiv ? 1 : 0);
  const best = candidates.sort((a, b) => score(b) - score(a))[0];
  if (!best) return base;
  const sim = similarity(e.title, best.title);
  const hit = {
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
    return { ...hit, status: "mismatch", note: "arXiv 编号与仓储 DOI 不一致" };
  const isPreprint = !!repositoryId || (!e.doi && !!e.arxiv) || /arxiv|preprint|corr/i.test(e.venue);
  const authorMatch = sameAuthors(e.author, best);
  if (e.doi && e.doi !== best.doi)
    return { ...hit, status: "mismatch", note: "DOI 冲突或缺失，请核对原文链接" };
  if (sim < 0.96) return { ...hit, status: "mismatch", note: "题名不完全匹配，请确认候选文献" };
  if (e.author && best.authors.length && !authorMatch)
    return { ...hit, status: "mismatch", note: "作者或顺序不同，请人工核对" };
  if (isPreprint) {
    const formal = candidates.find(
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
    if (formal) {
      const suggested = buildBibtexEntry({
        title: formal.title,
        authors: formal.authors.join(", "),
        authorNames: formal.authors,
        year: formal.year,
        venue: formal.venue,
        doi: formal.doi,
      });
      return {
        ...hit,
        matchedDoi: formal.doi,
        matchedTitle: formal.title,
        matchedYear: formal.year,
        matchedVenue: formal.venue,
        similarityScore: Number(similarity(e.title, formal.title).toFixed(3)),
        status: "preprint_upgradable",
        note: "找到可能对应的正式版本，需确认后更新",
        suggestedBibtex: mergeEntry(e, parseBibEntries(suggested)[0]),
      };
    }
  }
  if (e.year && best.year && Number(e.year) !== best.year)
    return { ...hit, status: "mismatch", note: "出版年份不一致" };
  if (!authorMatch || !e.year || !best.year || (!e.doi && !best.arxiv))
    return { ...hit, note: "候选记录信息不完整或缺少精确标识，请核对 DOI、作者和年份" };
  return { ...hit, status: "verified", note: "标识、题名、作者与年份一致" };
}

const verifiedEntries = new Map<string, { at: number; item: BibVerificationItem }>();
export async function verifyPaperBibFile(paperDir: string, bibRelPath: string, signal?: AbortSignal) {
  const raw = readFileSync(bibPath(paperDir, bibRelPath), "utf8");
  const items: BibVerificationItem[] = [];
  for (const entry of parseBibEntries(raw)) {
    signal?.throwIfAborted();
    const key = versionOf(paperDir + "\0" + bibRelPath + "\0" + entry.rawBlock);
    const cached = verifiedEntries.get(key);
    if (cached && Date.now() - cached.at < 15 * 60 * 1000) {
      items.push({ ...cached.item });
      continue;
    }
    const verified = await verify(entry, signal);
    if (verified.status === "verified" && entry.rawBlock.length < 32000) {
      if (verifiedEntries.size >= 256) verifiedEntries.delete(verifiedEntries.keys().next().value!);
      verifiedEntries.set(key, { at: Date.now(), item: { ...verified } });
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
    upgradableCount: count("preprint_upgradable"),
    unverifiedCount: count("unverified"),
    conflictCount: count("mismatch"),
    serviceErrorCount: count("service_error"),
    unparsedCount: count("unparsed"),
  };
}

function mergeEntry(old: BibEntry, candidate: BibEntry) {
  const values = { ...old.rawFields, ...candidate.rawFields };
  if (candidate.fields.journal) delete values.booktitle;
  if (candidate.fields.booktitle) delete values.journal;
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
        ? info.arxivId === e.arxiv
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
