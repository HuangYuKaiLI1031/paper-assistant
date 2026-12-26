import { z } from "zod";
import { publicationYears } from "./contracts.js";
import { fitsJournalHeader, journalArticleTypes, journalWindow } from "./journalMatching.js";
import { readFileSync, existsSync } from "node:fs";
import { AppError, resolveUnder } from "../lib/files.js";

const text = z.string().trim().min(1);
export const direction = z.object({
  paperSummary: text,
  primaryPrompt: text,
  suggestedDirections: z.array(z.object({ label: text, query: text, rationale: text })).min(1),
});
export const searchTerms = z.object({
  queries: z.array(text).min(1).max(3),
  yearsBack: z.number().int().min(1).max(20).nullish(),
});
export const overview = z.object({
  tldr: text,
  whatItDid: text,
  howItDidIt: text,
  keyFindings: text,
  writingTakeaways: text,
});
export const domainSummary = z.object({
  writingGuidance: text,
  phrasebank: z.array(z.object({ section: text, pattern: text, purpose: text })),
  terminology: z.array(text),
  figureStyleNotes: text,
  avoidCollisionNotes: z.string(),
  collisionDetails: z.array(z.object({ refTitle: text, overlapPoint: text, differentiationAdvice: text })),
});
const articleType = z.enum(journalArticleTypes);
const date = z.string().date();
export const journalScope = z.object({
  broadField: text.max(120),
  articleType,
  fieldTerms: z.array(text.max(100)).min(1).max(4),
});
export const journalStudy = journalScope.extend({
  id: text,
  journalId: text,
  from: date,
  to: date,
  yearsBack: publicationYears.default(2),
  sampleIds: z.array(text).min(1).max(50),
  updatedAt: z.number(),
});
export type JournalStudy = z.infer<typeof journalStudy>;
const journalMatch = z.object({
  publicationDate: date,
  articleType,
  field: z.string(),
  subfield: z.string(),
  topic: z.string(),
  matchedTerm: text,
  evidence: z.enum(["topic", "title", "keyword", "abstract"]).optional(),
});
// Some models return numbered steps as a list even with a scalar example.
// Normalize lists of nonempty strings only, retaining the original order.
const guidance = z.union([
  text,
  z
    .array(text)
    .min(1)
    .max(32)
    .transform((lines) => lines.join("\n")),
]);
export const journalSummary = z.object({
  stylePlaybook: guidance,
  sectionStructureNorms: guidance,
  figureAndTableNorms: guidance,
  samplePhrases: z.array(text),
});
const profile = {
  version: z.literal(1).optional(),
  paperCount: z.number().int().nonnegative(),
  recommendedPaletteHex: z.array(z.string()),
  updatedAt: z.number(),
};
const domain = domainSummary.extend({ ...profile, topic: text });
const journal = journalSummary.extend({
  ...profile,
  journalName: text,
  journalId: text,
  studyId: text.optional(),
  yearsBack: publicationYears.optional(),
  sampleIds: z.array(text).optional(),
  fullTextCount: z.number().int().nonnegative().optional(),
  evidenceNotes: text.optional(),
  broadField: text.optional(),
  articleType: articleType.optional(),
});
const item = z
  .object({
    id: text,
    track: z.enum(["domain", "journal"]),
    source: z.enum(["uploaded", "crawled"]),
    journalId: text.optional(),
    journalMatch: journalMatch.optional(),
    metadataSource: z.enum(["extracted", "openalex", "arxiv", "confirmed"]).optional(),
    title: text,
    authors: z.string().default(""),
    authorNames: z.array(z.string()).optional(),
    year: z.number().int().default(0),
    venue: z.string().default(""),
    doi: z.string().optional(),
    arxivId: z.string().optional(),
    url: z.string().optional(),
    oaPdfUrl: z.string().optional(),
    pmcPublication: z.object({ id: z.string(), license: z.string() }).optional(),
    localFileRel: z.string().optional(),
    fullTextStatus: z.enum(["available", "unavailable"]).default("unavailable"),
    unavailableReason: z.string().optional(),
    abstract: z.string().default(""),
    textExcerpt: z.string().default(""),
    colorPaletteHex: z.array(z.string()).default([]),
    bibtex: z.string().default(""),
    citedByCount: z.number().optional(),
    addedAt: z.number().default(0),
    overview: overview
      .extend({ basedOn: z.enum(["fulltext", "abstract"]), generatedAt: z.number() })
      .optional(),
  })
  .passthrough();
export const corpusIndex = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]).default(1),
    items: z.array(item),
    extractedDirection: direction.optional(),
    journalStudy: journalStudy.optional(),
    updatedAt: z.number().default(0),
  })
  .refine((data) => new Set(data.items.map((it) => it.id)).size === data.items.length);

type CohortIndex = {
  journalStudy?: JournalStudy;
  items: Pick<
    z.infer<typeof item>,
    "id" | "track" | "source" | "journalId" | "journalMatch" | "textExcerpt" | "fullTextStatus"
  >[];
};
// A study is a cohort of verified OpenAlex records. Other venues and
// expired papers must never silently join that cohort.
export function currentJournalStudy(data: CohortIndex, journalId: string) {
  const study = data.journalStudy;
  if (!study || study.journalId !== journalId) return null;
  const window = journalWindow(new Date(), study.yearsBack);
  const ids = new Set(
    data.items
      .filter(
        (i) =>
          i.track === "journal" &&
          i.journalId === journalId &&
          i.journalMatch?.articleType === study.articleType &&
          (i.fullTextStatus !== "available" || fitsJournalHeader(i.textExcerpt, study.articleType)) &&
          i.journalMatch.publicationDate >= window.from &&
          i.journalMatch.publicationDate <= window.to &&
          i.journalMatch.publicationDate >= study.from &&
          i.journalMatch.publicationDate <= study.to,
      )
      .map((i) => i.id),
  );
  const sampleIds = study.sampleIds.filter((id) => ids.has(id));
  return sampleIds.length ? { ...study, sampleIds } : null;
}

export function readProfiles(paperDir: string, journalId?: string, snapshot?: CohortIndex) {
  function read<T>(track: string, schema: z.ZodType<T>) {
    const file = resolveUnder(paperDir, "corpora/profiles/" + track + "-profile.json", true);
    if (!existsSync(file)) return null;
    try {
      return schema.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      throw new AppError(409, track + " 参考库的分析结果已损坏，请从备份恢复。原件已保留");
    }
  }
  const domainProfile = read("domain", domain);
  const jp = read("journal", journal);
  if (!jp || (journalId !== undefined && jp.journalId !== journalId))
    return { domainProfile, journalProfile: null };
  let data = snapshot;
  if (!data) {
    const file = resolveUnder(paperDir, "corpora/index.json", true);
    if (!existsSync(file)) return { domainProfile, journalProfile: jp.sampleIds ? null : jp };
    try {
      data = corpusIndex.parse(JSON.parse(readFileSync(file, "utf8")));
    } catch {
      throw new AppError(409, "参考库索引不可读，无法核对写作样本");
    }
  }
  const active = currentJournalStudy(data, jp.journalId);
  const eligible =
    active?.sampleIds ??
    data.items
      .filter(
        (i) =>
          i.track === "journal" &&
          (i.journalId === jp.journalId ||
            (!i.journalId && i.source === "uploaded" && jp.journalId === "custom")),
      )
      .map((i) => i.id);
  if (active?.id !== jp.studyId || (jp.sampleIds && !jp.sampleIds.every((id) => eligible.includes(id))))
    return { domainProfile, journalProfile: null };
  return { domainProfile, journalProfile: jp };
}

export function modelResult<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new AppError(502, "模型结果格式不完整，未更新资料库", result.error.issues.slice(0, 3));
  return result.data;
}
