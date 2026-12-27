import { z } from "zod";
import type { PaperWorkspace, WorkspaceStoreData } from "./store.js";

export const scope = z.enum(["paper", "code"]);
export const relativePath = z.string().trim().min(1).max(4096);
export const fileHash = z.string().regex(/^[\da-f]{64}$/);
export const editableFile = z.object({
  scope: scope.default("paper"),
  path: relativePath,
  version: fileHash,
  content: z.string(),
});
export type WorkspaceFile = z.output<typeof editableFile>;
export type BoundWorkspace = PaperWorkspace & { binding: string };
export type BoundStore = Omit<WorkspaceStoreData, "workspaces"> & { workspaces: BoundWorkspace[] };

export const roleName = z.enum([
  "translate",
  "suggest",
  "batch_annotate",
  "full_review",
  "illustrator",
  "corpus_analysis",
  "chat",
]);
export const modelSpec = z.object({
  agent: z.string().max(256),
  model: z.string().max(512),
  modelLabel: z.string().max(512).optional(),
  effort: z.string().max(64),
});
export const highlight = z.object({
  enabledInPdf: z.boolean(),
  markNewEdits: z.boolean(),
  color: z.enum(["RoyalBlue", "Crimson", "Teal", "Amber"]),
});
const id = z.string().regex(/^[\w-]{0,150}$/);
const timestamp = z.number().int().nonnegative();
const storage = { version: z.literal(1).optional(), updatedAt: timestamp.optional() };
const globalFields = {
  taskRoles: z.partialRecord(roleName, modelSpec.partial()),
  defaultRevisionHighlight: highlight.partial(),
};
export const MAX_DOMAIN_COLLECT_LIMIT = 200;
export const domainCount = z.number().int().min(1).max(MAX_DOMAIN_COLLECT_LIMIT);
export const domainVenues = z
  .array(id.min(1))
  .max(20)
  .refine((ids) => new Set(ids).size === ids.length);
export const publicationYears = z.number().int().min(1).max(100);
export const submissionStage = z.enum(["initial", "discussion", "revision", "camera_ready"]);
export const submissionArticleType = z.enum(["regular", "challenge", "resubmission", "short", "survey"]);
export const submissionRule = z.object({
  id: z.string().min(1).max(200),
  edition: z.string().max(32).optional(),
  articleTypes: z.array(submissionArticleType).optional(),
  stages: z.array(submissionStage).optional(),
  authority: z.enum(["official", "advisory", "unverified"]),
  strength: z.enum(["required", "advisory", "exempt", "unverified"]),
  measure: z.enum([
    "mainPdfPagesIncludingReferences",
    "mainTextPagesExcludingReferences",
    "referencePages",
    "abstractWords",
  ]),
  max: z.number().positive().optional(),
  source: z.string().max(1024).optional(),
  section: z.string().max(64).optional(),
  verifiedOn: z.string().max(32).optional(),
  scopeNote: z.string().max(1000),
});
const localFields = {
  paperName: z.string().max(1024),
  mainTexFile: z
    .string()
    .max(4096)
    .regex(/^(?:.*\.tex)?$/i),
  targetJournalId: id,
  activeTemplateId: id,
  submissionStage,
  submissionArticleType,
  domainTopic: z.string().max(16000),
  domainJournalIds: domainVenues,
  domainCollectLimit: domainCount,
  domainMaxLimit: domainCount,
  journalYearsBack: publicationYears,
  revisionHighlight: highlight.partial(),
  taskRoleOverrides: z.partialRecord(roleName, modelSpec),
  injectJournalStyle: z.boolean(),
  injectDomainCorpus: z.boolean(),
};
export const globalConfig = z.object({ ...storage, ...globalFields }).partial();
export const localConfig = z.object({ ...storage, ...localFields }).partial();
export const globalUpdate = z
  .strictObject({ ...globalFields, ifUpdatedAt: timestamp, resetPool: z.boolean() })
  .partial();
export const paperUpdate = z.strictObject({ ...localFields, ifUpdatedAt: timestamp }).partial();
export const journalFields = z.object({
  name: z.string().trim().min(1).max(400),
  shortName: z.string().max(100),
  publisher: z.string().max(256),
  category: z.enum(["conference", "journal"]),
  reviewModel: z.enum(["double_blind", "single_blind", "optional_double_blind"]).optional(),
  issn: z.string().max(50).optional(),
  edition: z.string().max(32).optional(),
  columns: z.union([z.literal(1), z.literal(2)]),
  maxPages: z.number().positive().max(500).optional(),
  abstractMaxWords: z.number().positive().max(5000).optional(),
  officialSourceUrl: z.string().max(1024).optional(),
  texClass: z.string().regex(/^[\w.-]+$/),
  texClassOptions: z.string().regex(/^[\w=,.:\s-]*$/),
  bibStyle: z.string().regex(/^[\w.-]+$/),
});
export const journalCreate = journalFields.partial().required({ name: true });
export const journal = journalFields.extend({
  id: id.min(1),
  venueSearchQuery: z.string(),
  advisoryAbstractWords: z.number().positive().optional(),
  submissionRules: z.array(submissionRule).optional(),
  extraPackages: z.array(z.string()),
  abstractBeforeMaketitle: z.boolean(),
  figureSpec: z.object({
    singleColMm: z.number().positive(),
    doubleColMm: z.number().positive(),
    preferredFont: z.string(),
    fontRangePt: z.tuple([z.number(), z.number()]),
  }),
  writingConventions: z.object({
    figAbbrevInSentence: z.string(),
    eqAbbrevInSentence: z.string(),
    englishVariant: z.enum(["US", "UK"]),
    styleNotes: z.string(),
  }),
  templateSourceUrl: z.string().optional(),
  custom: z.boolean().optional(),
});
export const journals = z.object({ ...storage, customJournals: z.array(journal) });
export const bindings = z.object({
  ...storage,
  bindings: z.array(
    z.object({
      workspaceId: z.string().min(1),
      paperName: z.string(),
      paperDir: z.string().min(1),
      codeDir: z.string().optional(),
      targetJournalId: id,
      activeTemplateId: id,
      domainTopic: z.string().optional(),
      updatedAt: timestamp,
    }),
  ),
});
