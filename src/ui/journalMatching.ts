import { doiId, normalizeTitle } from "../lib/citations.js";

export const journalArticleTypes = ["research", "review", "methods", "case-report"] as const;
export type JournalArticleType = (typeof journalArticleTypes)[number];
export interface JournalScope {
  articleType: JournalArticleType;
  broadField: string;
  fieldTerms: string[];
}
export interface JournalMatch {
  publicationDate: string;
  articleType: JournalArticleType;
  field: string;
  subfield: string;
  topic: string;
  matchedTerm: string;
  evidence?: "topic" | "title" | "keyword" | "abstract";
}

/** Inclusive rolling window using the workstation's calendar, including leap day. */
export function journalWindow(now = new Date(), yearsBack = 2) {
  const year = now.getFullYear(),
    month = now.getMonth(),
    day = now.getDate();
  const iso = (y: number, d: number) => new Date(Date.UTC(y, month, d)).toISOString().slice(0, 10);
  const lastDay = new Date(Date.UTC(year - yearsBack, month + 1, 0)).getUTCDate();
  return { from: iso(year - yearsBack, Math.min(day, lastDay)), to: iso(year, day) };
}

const text = (s: unknown) => (typeof s === "string" ? s.trim() : "");
const words = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, " ")
    .trim();

// Some journals deposit their comments as ordinary journal articles. A
// publisher's explicit genre label takes precedence over that generic type.
// Check only the masthead, never section headings or the bibliography.
export function fitsJournalHeader(text: string, requested: JournalArticleType) {
  const lines = text
    .slice(0, 360)
    .trim()
    .split(/[\r\n]+/)
    .slice(0, 6);
  for (const line of lines) {
    const label = words(line).replace(/^(?:open access|open) | (?:open access|open)$/g, "");
    if (
      /^(?:comment|commentary|editorial|news (?:and )?views|perspective|views?point|matters arising|correspondence|letter to the editor|(?:author |publisher )?correction|erratum|corrigendum|retraction(?: note)?|社论|勘误|评论)$/.test(
        label,
      )
    )
      return false;
    if (/^(?:(?:systematic |mini |literature )?review(?: article)?|综述)$/.test(label))
      return requested === "review";
    if (/^(?:case report|case series|病例报告)$/.test(label)) return requested === "case-report";
    if (/^(?:methods? article|study protocol|技术方法)$/.test(label)) return requested === "methods";
    if (/^(?:article|research article|original research|original article)$/.test(label)) break;
  }
  return true;
}

// OpenAlex often labels reviews, methods and case reports as "article".
// Use evidence of the paper's own genre, not a mention of another paper in the abstract.
function articleType(
  work: Record<string, unknown>,
  title: string,
  abstract: string,
): JournalArticleType | undefined {
  const kind = words(text(work.type) || text(work.type_crossref));
  if (
    !/^(?:article|journal article|proceedings article|research article|review|methods? article|case report)$/.test(
      kind,
    )
  )
    return;
  // Notices can inherit the article type and topics of the original paper.
  if (
    /^(?:(?:publisher|author)(?: s)? correction|correction to|erratum|corrigendum|retraction|retracted|editorial|expression of concern|addendum|letter to the editor|reply to|comment on|commentary on|news and views|book review)\b/.test(
      title,
    ) ||
    /\b(?:in this (?:comment|commentary|editorial|perspective)|in a recent (?:article|paper|study) \w+ et al (?:use|show|report|present|demonstrate))\b/.test(
      abstract,
    ) ||
    /^correction\s*[:：]|^(?:更正|勘误|撤稿|社论|编者按)/i.test(text(work.title))
  )
    return;
  if (kind === "review") return "review";
  if (
    /^methods? article$/.test(kind) ||
    /\b(?:study protocol|experimental protocol|protocol for (?:a |an )?(?:systematic|scoping) review)\b/.test(
      title,
    )
  )
    return "methods";

  const explicitReview =
    /\b(?:(?:systematic|scoping|literature|critical|narrative|umbrella|comprehensive) review|meta analys[ie]s)\b|综述|研究进展/.test(
      title,
    );
  const reviewInAbstract =
    /\b(?:this (?:systematic |scoping )?review|we systematically review|this (?:paper|article) (?:surveys|reviews)|this survey (?:reviews|summarizes|covers))\b/.test(
      abstract,
    );
  // Separate a survey of the literature from an empirical questionnaire or chart review.
  const survey =
    /\b(?:review|survey)(?: (?:of|on)|$)\b/.test(title) ||
    /^(?:review|survey)\s*[:：]/i.test(text(work.title)) ||
    /\b(?:we (?:survey|review) the literature|(?:we |this (?:paper|article) )(?:provide|present|offer)s? a (?:\w+ ){0,2}(?:survey|review) of)\b/.test(
      abstract,
    );
  const empirical =
    /\b(?:cross sectional|questionnaires?|respondents|responded to|surveyed \d+|retrospective (?:chart )?review|(?:survey|review) of (?:\d+|patients|participants|records|medical records))\b/.test(
      title + " " + abstract,
    );
  if (explicitReview || reviewInAbstract || (survey && !empirical)) return "review";

  if (
    kind === "case report" ||
    /\b(?:case reports?|case series)\b|病例报告|病例系列/.test(title) ||
    /\b(?:we report a case of|this case report)\b/.test(abstract)
  )
    return "case-report";
  if (
    /\b(?:a|an|new|novel|efficient|improved|robust) (?:method|framework|algorithm|technique|protocol) (?:for|to)\b|新方法|新算法/.test(
      title,
    ) ||
    /\b(?:we |this (?:study|paper) )(?:propose|present|introduce|develop)s? (?:\w+ ){0,6}(?:a|an) (?:\w+ ){0,4}(?:method|framework|algorithm|technique|protocol)\b/.test(
      abstract,
    )
  )
    return "methods";
  return "research";
}

const record = (value: unknown) =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const names = (value: unknown) =>
  Array.isArray(value) ? value.map((v) => text(record(v).display_name)) : [];

// Treat common singular/plural forms, e.g. "neural network(s)", alike.
// Preserve whole-word boundaries for abbreviations like AI and CT.
const fieldWords = (normalized: string) => normalized.replace(/\b([a-z]{4,})(?<![isu])s\b/g, "$1");

/** Venue verification is performed by the caller. Pass the reconstructed abstract alongside the OpenAlex work. */
export function matchJournalWork(
  work: Record<string, unknown>,
  scope: JournalScope,
  window = journalWindow(),
): JournalMatch | undefined {
  const date = text(work.publication_date);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date < window.from ||
    date > window.to ||
    work.is_retracted ||
    work.is_paratext
  )
    return;
  const day = new Date(date);
  if (!Number.isFinite(day.valueOf()) || day.toISOString().slice(0, 10) !== date) return;
  const title = words(text(work.title)),
    abstract = words(text(work.abstract));
  if (!title || articleType(work, title, abstract) !== scope.articleType) return;

  // A positive match on any broad synonym is enough. A secondary topic can be
  // the relevant one for interdisciplinary work in a general-interest journal.
  const terms = [scope.broadField, ...scope.fieldTerms]
    .map((term) => ({ term, key: fieldWords(words(term)) }))
    .filter((t) => t.key);
  const match = (normalized: string) => {
    const source = fieldWords(normalized);
    return terms.find(({ key }) =>
      /\p{Script=Han}/u.test(key) ? source.includes(key) : (" " + source + " ").includes(" " + key + " "),
    )?.term;
  };
  const topics = [work.primary_topic, ...(Array.isArray(work.topics) ? work.topics : [])]
    .filter(Boolean)
    .map((value) => {
      const topic = record(value);
      return {
        field: text(record(topic.field).display_name),
        subfield: text(record(topic.subfield).display_name),
        topic: text(topic.display_name),
      };
    });
  const base = { publicationDate: date, articleType: scope.articleType };
  for (const topic of topics) {
    for (const label of [topic.field, topic.subfield, topic.topic]) {
      const matchedTerm = match(words(label));
      if (matchedTerm) return { ...base, ...topic, matchedTerm, evidence: "topic" };
    }
  }
  const labels = [...names(work.keywords), ...names(work.concepts)].map(words);
  for (const [index, source] of [title, ...labels, abstract].entries()) {
    const matchedTerm = match(source);
    if (matchedTerm)
      return {
        ...base,
        ...(topics[0] ?? { field: "", subfield: "", topic: "" }),
        matchedTerm,
        evidence: index === 0 ? "title" : index > labels.length ? "abstract" : "keyword",
      };
  }
  return undefined;
}

/** Balance subfields first, then topics, preserving the upstream ranking for ties. */
export function diverseJournalSample<T extends { title: string; doi?: string; journalMatch?: JournalMatch }>(
  candidates: readonly T[],
  limit: number,
): T[] {
  const dois = new Set<string>(),
    titles = new Set<string>();
  const pool = candidates.flatMap((item) => {
    const title = normalizeTitle(item.title),
      doi = doiId(item.doi);
    if (!title || titles.has(title) || (doi && dois.has(doi))) return [];
    titles.add(title);
    if (doi) dois.add(doi);
    const match = item.journalMatch;
    return [
      {
        item,
        // Incidental mentions in an application example should not displace
        // papers whose topic classification or title matches the broad field.
        secondary: match?.evidence === "keyword" || match?.evidence === "abstract",
        subfield: words(match?.subfield || match?.field || ""),
        topic: words(match?.topic || match?.matchedTerm || ""),
      },
    ];
  });
  const fields = new Map<string, number>(),
    topics = new Map<string, number>();
  const result: T[] = [];
  while (pool.length && result.length < limit) {
    let best = 0;
    for (let i = 1; i < pool.length; i++) {
      if (pool[i].secondary !== pool[best].secondary) {
        if (!pool[i].secondary) best = i;
        continue;
      }
      const balance = (fields.get(pool[i].subfield) ?? 0) - (fields.get(pool[best].subfield) ?? 0);
      if (
        balance < 0 ||
        (balance === 0 && (topics.get(pool[i].topic) ?? 0) < (topics.get(pool[best].topic) ?? 0))
      )
        best = i;
    }
    const [{ item, subfield, topic }] = pool.splice(best, 1);
    result.push(item);
    fields.set(subfield, (fields.get(subfield) ?? 0) + 1);
    topics.set(topic, (topics.get(topic) ?? 0) + 1);
  }
  return result;
}
