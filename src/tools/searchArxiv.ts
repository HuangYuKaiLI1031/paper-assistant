import { XMLParser, XMLValidator } from "fast-xml-parser";
import { buildBibtexEntry, normalizeTitle } from "../lib/citations.js";
import { httpGetText } from "./httpClient.js";

export interface ArxivPaper {
  id: string;
  title: string;
  authors: string[];
  year: string;
  published: string;
  summary: string;
  url: string;
  bibtex: string;
}
const clean = (v: unknown) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim();
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
interface Entry {
  id: string;
  title: string;
  author?: { name: string }[];
  published: string;
  summary: string;
}
export function parseArxivFeed(xml: string): ArxivPaper[] {
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true)
    throw new Error("arXiv 响应不是有效的 Atom XML");
  const parsed = new XMLParser({
    ignoreAttributes: true,
    removeNSPrefix: true,
    parseTagValue: false,
    processEntities: true,
  }).parse(xml) as { feed?: { entry?: Entry[] } };
  if (parsed.feed === undefined) throw new Error("arXiv 返回格式异常");
  return list(parsed.feed.entry).map((entry) => {
    const rawId = clean(entry.id);
    if (rawId.includes("api/errors")) {
      const detail = clean(entry.summary);
      throw new Error("arXiv 检索语法或服务错误" + (detail ? "：" + detail.slice(0, 140) : ""));
    }
    const id = rawId.replace(/^https?:\/\/arxiv\.org\/abs\//i, "").replace(/v\d+$/, "");
    if (!id || id.startsWith("http") || !/^[A-Za-z0-9./-]+$/.test(id))
      throw new Error("arXiv 返回无效的论文标识");
    const published = clean(entry.published);
    const year = published.match(/^\d{4}/)?.[0] ?? "";
    const authors = list(entry.author)
      .map((a) => clean(a.name))
      .filter(Boolean);
    const title = clean(entry.title);
    return {
      id,
      title,
      authors,
      year,
      published,
      summary: clean(entry.summary),
      url: "https://arxiv.org/abs/" + id,
      bibtex: buildBibtexEntry({
        title,
        authors: authors.join(", "),
        authorNames: authors,
        year: Number(year),
        venue: "arXiv",
        arxivId: id,
      }),
    };
  });
}

/** Recognize only complete arXiv identifiers, including the repository DOI. */
export function arxivIdentifier(value: string) {
  const input = value
    .trim()
    .replace(
      /^(?:arxiv:\s*|(?:https?:\/\/doi\.org\/|doi:\s*)?10\.48550\/arxiv\.|https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/)/i,
      "",
    )
    .replace(/\.pdf$/i, "");
  return /^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.test(input) ? input : undefined;
}

export async function searchArxiv(
  query: string,
  maxResults = 5,
  signal?: AbortSignal,
): Promise<ArxivPaper[]> {
  const input = query.trim();
  if (!input) throw new Error("检索词不能为空");
  const identifier = arxivIdentifier(input);
  const get = async (term: string) => {
    const params = new URLSearchParams({
      start: "0",
      max_results: String(Math.min(20, Math.max(1, maxResults))),
    });
    params.set(identifier ? "id_list" : "search_query", term);
    if (!identifier) {
      params.set("sortBy", "relevance");
      params.set("sortOrder", "descending");
    }
    return parseArxivFeed(await httpGetText("https://export.arxiv.org/api/query?" + params, 15, signal));
  };
  if (identifier) {
    const id = identifier.replace(/v\d+$/i, "").toLowerCase();
    return (await get(identifier)).filter((p) => p.id.toLowerCase() === id);
  }
  if (/^(?:ti|au|abs|cat|co|jr|rn|all|doi):/i.test(input)) return get(input);
  // Strip non-field subtitle colons (e.g. "Segment Anything: A Foundation Model") so arXiv Lucene doesn't misparse "Anything:" as an invalid field prefix.
  const sanitized = input.includes(":") ? input.replace(/:/g, " ").replace(/\s+/g, " ").trim() : input;
  // Multiword titles get buried by the API's broad all: matching. Keep keyword
  // recall when no exact title is returned and respect explicit field queries.
  if (
    sanitized.split(/\s+/).length >= 4 &&
    sanitized.length <= 240 &&
    !/["()]|\b(?:AND|OR|ANDNOT)\b/.test(sanitized)
  ) {
    const titleHits = await get('ti:"' + sanitized + '"');
    const matches = titleHits.filter((p) => normalizeTitle(p.title) === normalizeTitle(input));
    if (matches.length) return matches;
  }
  return get("all:" + sanitized);
}
