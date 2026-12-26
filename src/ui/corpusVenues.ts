import { doiId, normalizeTitle } from "../lib/citations.js";
import { AppError } from "../lib/files.js";
import { httpGetText } from "../tools/httpClient.js";
import { listJournalsCatalog, type JournalProfile } from "./configManager.js";

export function domainJournals(ids: string[] = []) {
  if (!ids.length) return [];
  if (ids.length > 20) throw new AppError(400, "最多可指定 20 个检索来源。");
  const catalog = new Map(listJournalsCatalog().map((journal) => [journal.id, journal]));
  return [...new Set(ids)].map((id) => {
    const journal = catalog.get(id);
    if (!journal) throw new AppError(400, "所选期刊或会议已不在目录中，请重新选择检索范围。");
    return journal;
  });
}

export interface PublicationSource {
  id?: string;
  display_name?: string;
  issn?: string[];
  issn_l?: string;
  type?: string;
}

const sourceId = (id?: string) =>
  typeof id === "string"
    ? id.match(/^(?:https?:\/\/openalex\.org\/)?(S\d+)$/i)?.[1].toUpperCase()
    : undefined;

// A journal name is not necessarily present in the title or abstract of
// its papers. Resolve a custom name before searching the works endpoint.
export async function resolveJournalSource(venue: JournalProfile, signal?: AbortSignal) {
  const url = new URL("https://api.openalex.org/sources");
  url.searchParams.set("search", venue.venueSearchQuery || venue.name);
  url.searchParams.set("select", "id,display_name,type");
  const raw = JSON.parse(await httpGetText(url.toString(), 15, signal)) as { results?: PublicationSource[] };
  if (!Array.isArray(raw?.results)) throw new AppError(502, "OpenAlex 期刊目录格式异常");
  const names = [venue.venueSearchQuery, venue.name].map(normalizeTitle).filter(Boolean);
  const ids = new Set<string>();
  for (const source of raw.results) {
    const id = sourceId(source.id);
    if (id && source.type === "journal" && names.includes(normalizeTitle(source.display_name || "")))
      ids.add(id);
  }
  if (ids.size > 1) throw new AppError(400, "存在多个同名期刊，请补充 ISSN 后重试。");
  return [...ids][0];
}

function issn(value?: string) {
  return typeof value === "string" ? value.toUpperCase().replace(/[-\s]/g, "") : "";
}

// Search terms may occur in an abstract or bibliography. Only the primary
// publication source establishes venue membership. Prefer ISSNs when provided.
export function matchesVenue(venue: JournalProfile, source?: PublicationSource, expectedId?: string) {
  if (!source || source.type === "repository") return false;
  if (expectedId) return sourceId(source.id) === expectedId;
  if (venue.issn) {
    const expected = issn(venue.issn);
    const identifiers = Array.isArray(source.issn) ? source.issn : [];
    return !!expected && [...identifiers, source.issn_l].some((id) => issn(id) === expected);
  }
  const actual = normalizeTitle(source.display_name || "");
  if (!actual) return false;
  const names = [venue.venueSearchQuery, venue.name].map(normalizeTitle);
  if (names.includes(actual)) return true;
  // Conferences often prepend the year, organizer or "Proceedings of".
  // Avoid matching similarly named journals or workshops by substring.
  if (venue.category !== "conference" || /workshop|companion|supplement/.test(actual)) return false;
  const query = names[0];
  return (
    actual === normalizeTitle(venue.shortName.split("/")[0]) || (query.length >= 12 && actual.includes(query))
  );
}

// Use a stable key to estimate the number of *new* results, so a repeat hit
// cannot consume a journal's first turn or prematurely stop pagination.
export function domainCandidateKey(item: {
  title: string;
  year: number;
  authors: string;
  doi?: string;
  arxivId?: string;
}) {
  return item.doi
    ? "doi:" + doiId(item.doi)
    : item.arxivId
      ? "arxiv:" + item.arxivId
      : JSON.stringify([normalizeTitle(item.title), item.year, item.authors]);
}
