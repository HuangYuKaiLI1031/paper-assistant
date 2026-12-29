import { journalArticleTypes } from "./journalMatching.js";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import {
  editableFile,
  scope,
  relativePath,
  fileHash,
  globalUpdate,
  paperUpdate,
  journalCreate,
  domainCount,
  domainVenues,
  publicationYears,
  submissionStage,
  submissionArticleType,
  modelSpec,
} from "./contracts.js";
import { MAX_FILE, readMultipart, uploadRoutes } from "./uploads.js";
import { AppError, StagedUpload } from "../lib/files.js";
import { bindingFor, type PaperWorkspace, type WorkspaceStoreData } from "./store.js";

export const sessionKey = randomUUID();
const assetPaths = new Set([
  "/api/pdf/page-image",
  "/api/asset",
  "/api/corpora/pdf",
  "/api/illustrator/preview-image",
]);
const MAX_JSON = 4 * 1024 * 1024;
const multipart = (req: IncomingMessage) =>
  /^multipart\/form-data\s*;/i.test(req.headers["content-type"] ?? "");
const upload = z.object({
  name: z.string().min(1).max(255),
  base64: z
    .string()
    .max(Math.ceil(MAX_FILE / 3) * 4)
    .base64()
    .optional(),
  staged: z.instanceof(StagedUpload).optional(),
});
const base = z
  .object({
    modelSpec: modelSpec.partial().optional(),
    scope: scope.optional(),
    engine: z.enum(["pdflatex", "xelatex", "lualatex"]).optional(),
  })
  .passthrough();
const file = base.extend({ path: relativePath });
const tex = relativePath.regex(/\.tex$/i),
  bib = relativePath.regex(/\.bib$/i);
const flag = z.boolean().optional(),
  id = z.string().min(1).max(512),
  track = z.enum(["domain", "journal"]);
const extensions = (suffix: RegExp) =>
  z
    .array(upload.extend({ name: upload.shape.name.regex(suffix) }))
    .min(1)
    .max(64);
const preview = { planVersion: fileHash.optional(), preview: flag };
const revision = base.extend({
  ...preview,
  entryTex: tex.optional(),
  autoCompile: flag,
  markNewEdits: flag,
  enabledInPdf: flag,
  color: z.enum(["RoyalBlue", "Crimson", "Amber", "Teal"]).optional(),
});
const requiredText = z.string().refine((value) => !!value.trim());
const optionalText = z.string().optional();
const agent = base.extend({ sessionId: optionalText, agent: optionalText, async: flag });
// An empty id explicitly pins a general review. Missing ids on older
// clients use the workspace's current selection.
const reviewAgent = agent.extend({ journalId: z.string().max(512).optional() });
const review = reviewAgent.extend({
  forceFullContext: flag,
  confidentialMode: flag,
  scopeMode: z.enum(["all", "main"]).optional(),
  entryTex: optionalText,
  reviewRequirement: optionalText,
});
const iteration = z.object({
  id: id.optional(),
  targetTexFile: tex,
  originalLatex: requiredText,
  version: fileHash.optional(),
  currentProposedLatex: optionalText,
  currentIssue: optionalText,
  authorFeedback: optionalText,
  category: optionalText,
});
const edit = base.extend({
  highlightChange: flag,
  confirmAnchors: flag,
  autoGitCommit: flag,
  commitMessage: optionalText,
  round: z.number().int().positive().optional(),
});
const figure = relativePath.regex(/\.(?:ai|eps|pdf|svg|png|jpe?g|webp|tiff?|bmp|gif)$/i);
const pct = z.number().min(0).max(100);
const region = z
  .object({
    id: id.optional(),
    index: z.number().int().positive().optional(),
    note: optionalText,
    shape: z.enum(["rect", "ellipse"]),
    xPct: pct,
    yPct: pct,
    wPct: pct.positive(),
    hPct: pct.positive(),
  })
  .refine((r) => r.xPct + r.wPct <= 100.01 && r.yPct + r.hPct <= 100.01, "圈选范围超出图稿");
const dimension = z.number().gt(10).max(1500).optional(),
  fontSize = z.number().positive().max(500).optional();
const commit = base.extend({ ...preview, message: optionalText, tag: optionalText, autoInitIfMissing: flag });
const pdfLocation = z.object({
  pdfFile: relativePath.regex(/\.pdf$/i),
  cacheKey: z.string().min(1).max(128),
});
const routes: Record<string, z.ZodType> = {
  "/api/pdf/source": pdfLocation.extend({
    selectedText: z.string().trim().min(1).max(4096),
    activeTex: tex.optional(),
  }),
  "/api/pdf/locate": pdfLocation
    .extend({
      excerpt: z.string().min(1).max(12288),
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
      columnMode: z.enum(["auto", "single", "two_column"]).optional(),
    })
    .refine((v) => v.start <= v.end && v.end <= v.excerpt.length && v.end - v.start <= 4096),
  "/api/ai/translate": agent.extend({ text: requiredText, context: optionalText, version: optionalText }),
  "/api/ai/suggest": agent.extend({
    selectedText: requiredText,
    context: optionalText,
    pdfFile: optionalText,
    activeTex: optionalText,
    userInstruction: optionalText,
    previousOptions: z
      .array(z.object({ id: id, replacementLatex: requiredText }))
      .max(10)
      .nullish(),
    sourceChoice: z
      .object({
        file: tex,
        version: fileHash,
        originalLatex: z
          .string()
          .min(1)
          .max(4096)
          .refine((s) => !!s.trim()),
      })
      .optional(),
  }),
  "/api/ai/batch-annotate-suggest": reviewAgent.extend({
    annotations: z
      .array(
        z.object({
          id: id.optional(),
          selectedText: requiredText,
          page: z.number().int().nonnegative().optional(),
          authorNote: optionalText,
          pdfFile: optionalText,
          activeTex: optionalText,
        }),
      )
      .min(1)
      .max(200),
  }),
  "/api/ai/full-review": review.extend({
    requirement: optionalText,
    reviewMode: z.enum(["auto", "file", "chunks"]).optional(),
  }),
  "/api/ai/review-item-iterate": reviewAgent.extend(iteration.shape),
  "/api/ai/review-batch-iterate": review.extend({
    items: z.array(iteration).max(500),
    round: z.number().int().positive().optional(),
    globalFollowupPrompt: optionalText,
  }),
  "/api/ai/review-followup": review.extend({
    question: requiredText,
    reviewSummary: optionalText,
    activeItemsSummary: optionalText,
  }),
  "/api/agents/send": base.extend({ sessionId: id, text: requiredText }),
  "/api/agents/launch": base.extend({
    agent: id,
    model: optionalText,
    effort: optionalText,
    prompt: optionalText,
  }),
  "/api/sessions/compact-handoff": base.extend({ sessionId: id, targetAgent: optionalText }),
  "/api/figure/apply-annotations": agent.extend({
    figurePath: figure,
    sourcePath: figure.optional(),
    sourceVersion: fileHash.optional(),
    useSavedVersion: fileHash.optional(),
    imageVersion: fileHash.optional(),
    overwriteVersion: fileHash.optional(),
    previewSize: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    mode: z.enum(["illustrator", "chat"]).optional(),
    selectedBindingId: z.string().max(120).optional(),
    globalNote: optionalText,
    annotations: z.array(region).max(200).optional(),
    autoRecompile: flag,
  }),
  "/api/illustrator/open": base.extend({ path: figure }),
  "/api/illustrator/create": base.extend({
    fileName: z.string().max(200).optional(),
    presetId: z
      .enum(["nature-single", "nature-double", "ieee-single", "ieee-double", "cvpr-double", "custom"])
      .optional(),
    widthMm: dimension,
    heightMm: dimension,
    subPanelsCols: z.number().int().min(0).max(6).optional(),
  }),
  "/api/illustrator/harmonize": base
    .extend({
      fontFamily: z.string().max(200).optional(),
      paletteId: optionalText,
      minPt: fontSize,
      maxPt: fontSize,
      lockedColors: z.array(z.string().max(40)).max(32).optional(),
      lockedSeriesNames: z.array(z.string().max(120)).max(32).optional(),
    })
    .refine((o) => (o.minPt ?? 7) <= (o.maxPt ?? 10.5)),
  "/api/illustrator/ai-edit": agent.extend({
    instruction: requiredText,
    activeTex: optionalText,
    attachPaperCtx: flag,
    advancedJsx: flag,
  }),
  "/api/illustrator/export-latex": base.extend({
    figureBaseName: z.string().max(200).optional(),
    caption: optionalText,
    targetTexFile: optionalText,
    doubleColumn: flag,
    insertIntoTex: flag,
    autoCompile: flag,
    autoGitCommit: flag,
  }),
  "/api/illustrator/preview": base.extend({ id, approved: z.literal(true) }),
  "/api/illustrator/discard": base.extend({ id }),
  "/api/illustrator/publish": base.extend({
    id,
    approved: z.literal(true),
    saveMode: z.enum(["copy", "overwrite", "backup"]).optional(),
    targetTexFile: tex.optional(),
    version: fileHash.optional(),
    insertIntoTex: flag,
    autoGitCommit: flag,
  }),
  "/api/file/replace": edit.extend({ path: tex }),
  "/api/file/batch-replace": edit.extend({ items: z.array(z.unknown()).min(1).max(500) }),
  "/api/file/undo-batch": base.extend({ backupId: z.string().regex(/^\d+-[0-9a-f-]+$/i) }),
  "/api/tasks/cancel": base.extend({ taskId: id }),
  "/api/sessions/bind": base.extend({ sessionId: id, bind: flag }),
  "/api/sessions/reset-pool": base.extend({ tier: z.enum(["flash", "balanced", "deep"]).optional() }),
  "/api/diff": base.extend({
    mode: z.enum(["files", "git"]).optional(),
    outputTexFile: tex.optional(),
    oldTexFile: tex.optional(),
    newTexFile: tex.optional(),
    entryTex: tex.optional(),
  }),
  "/api/templates/prepare": base.extend({ journalId: id }),
  "/api/templates/upload": base.extend({
    journalId: id,
    files: extensions(/\.(?:cls|sty|bst|clo|def|tex)$/i),
  }),
  "/api/templates/switch": base.extend({
    ...preview,
    targetJournalId: id,
    entryTex: tex,
    mode: z.enum(["newfile", "inplace"]).optional(),
    autoCompile: flag,
    activate: flag,
    allowDraftStyle: flag,
    affiliationCountry: z.string().max(250).optional(),
  }),
  "/api/revision-highlight/toggle": revision,
  "/api/revision-highlight/strip": revision,
  "/api/corpora/journal-study": base.extend({
    studyId: id.optional(),
    journalId: id.optional(),
    broadField: z.string().trim().max(120).optional(),
    articleType: z.enum(journalArticleTypes).optional(),
    yearsBack: publicationYears.optional(),
    limit: z.number().int().min(1).max(50).optional(),
    retry: flag,
  }),
  "/api/corpora/crawl": base.extend({
    manual: flag,
    journalId: id.optional(),
    track,
    query: z.string().max(4000).optional(),
    yearsBack: publicationYears.optional(),
    limit: domainCount.optional(),
    maxLimit: domainCount.optional(),
    journalIds: domainVenues.optional(),
  }),
  "/api/corpora/upload": base.extend({ track, files: extensions(/\.(?:pdf|tex|md|txt)$/i) }),
  "/api/corpora/attach-pdf": base.extend({
    itemId: id,
    fileName: upload.shape.name.regex(/\.pdf$/i),
    base64: upload.shape.base64,
    staged: upload.shape.staged,
  }),
  "/api/corpora/delete": base.extend({ id }),
  "/api/corpora/distill": base.extend({ track }),
  "/api/corpora/item-overview": base.extend({ itemId: id, forceRefresh: flag }),
  "/api/tools/bib-verify": base.extend({ bibFile: bib }),
  "/api/tools/bib-upgrade-entry": base.extend({
    bibFile: bib,
    version: fileHash,
    citeKey: id,
    newBibtex: z.string().min(1),
  }),
  "/api/tools/notation-guard": base.extend({
    deepAiMathCheck: flag,
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/tools/reverse-outline": base.extend({
    entryTex: tex.optional(),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/tools/reverse-outline-save": base.extend({
    paragraphId: z.string().min(1).max(320).optional(),
    gist: z.string().max(1000).optional(),
    role: z.enum(["gap", "claim", "evidence", "limitation", "context"]).optional(),
    confirmed: flag,
    confirmedHash: z.string().max(64).optional(),
    claimId: z.string().min(1).max(120).optional(),
    linkedParagraphIds: z.array(z.string().min(1).max(320)).max(20).optional(),
    linkedLabels: z.array(z.string().min(1).max(200)).max(20).optional(),
  }),
  "/api/tools/claim-evidence": base.extend({
    entryTex: tex.optional(),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/tools/claim-evidence-pages": base.extend({
    corpusItemId: z.string().min(1).max(240),
  }),
  "/api/tools/claim-evidence-status": base.extend({
    doi: z.string().max(300).optional(),
    title: z.string().min(1).max(1000),
  }),
  "/api/tools/claim-evidence-save": base.extend({
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    previewOnly: flag,
    restoreBackup: flag,
    claimId: z.string().max(120).optional(),
    texFile: tex.optional(),
    claimSnippet: z.string().max(4096).optional(),
    citeKeys: z.array(z.string().max(120)).max(40).optional(),
    addEvidence: z
      .object({
        corpusItemId: z.string().min(1).max(240),
        evidenceLevel: z.enum(["abstract_only", "excerpt", "verified_source_location"]),
        targetKind: z.enum(["page", "table", "figure", "paragraph"]),
        pageNumber: z.number().int().positive().max(10000).nullable().optional(),
        tableOrSectionRef: z.string().max(240).optional(),
        quotedPassage: z.string().min(1).max(4096),
        supportDirection: z.enum(["supports", "partially_supports", "contradicts", "background_context"]),
        applicabilityCondition: z.string().max(1000).optional(),
      })
      .optional(),
    removeEvidenceId: z.string().max(120).optional(),
    confirmReReviewEvidenceId: z.string().max(120).optional(),
    deleteClaimId: z.string().max(120).optional(),
  }),
  "/api/tools/bib-add-from-corpus": base.extend({
    corpusItemId: z.string().min(1),
    bibFile: z.string().optional(),
    confirmed: z.boolean().optional(),
    metadata: z
      .object({
        title: z.string(),
        authors: z.string(),
        year: z.number().int(),
        venue: z.string(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
      })
      .optional(),
  }),
  "/api/tools/generate-table": base.extend({
    fileRelPath: relativePath.regex(/\.(?:csv|tsv|json|md|txt)$/i).optional(),
    datasetKey: z.string().max(320).optional(),
    caption: z.string().optional(),
    label: z.string().optional(),
    doubleColumn: flag,
    highlightBest: flag,
    rawDataText: z.string().optional(),
    decimals: z.union([z.string().regex(/^\d{0,2}$/), z.number().int().min(0).max(20)]).optional(),
    directions: z.record(z.string(), z.enum(["min", "max", "none"])).optional(),
  }),
  "/api/tools/data-dictionary": base.extend({
    scope: z.enum(["paper", "code"]).optional(),
    fileRelPath: relativePath.regex(/\.(?:csv|tsv|json|md|txt)$/i).optional(),
    rawDataText: z
      .string()
      .max(4 * 1024 * 1024)
      .optional(),
    datasetKey: z.string().max(320).optional(),
  }),
  "/api/tools/data-dictionary-save": base.extend({
    datasetKey: z.string().min(1).max(320),
    columns: z
      .array(
        z.object({
          name: z.string().min(1).max(200),
          fieldType: z.enum(["identifier", "categorical", "metric", "pvalue", "uncertainty", "text"]),
          unit: z.string().max(64).optional(),
          direction: z.enum(["max", "min", "none"]),
          precision: z.number().int().min(0).max(20).nullable().optional(),
          missingCodes: z.array(z.string().max(64)).max(40).optional(),
          role: z.enum(["none", "row_label", "group", "pair_id"]),
          uncertaintyKind: z.enum(["none", "sd", "se", "ci95", "iqr", "unspecified"]),
          confirmed: flag,
        }),
      )
      .min(1)
      .max(200),
  }),
  "/api/tools/table-insert-plan": base.extend({
    targetTexFile: tex,
    targetTexContent: z
      .string()
      .max(12 * 1024 * 1024)
      .optional(),
    cursorOffset: z.number().int().min(0).optional(),
    entryTex: tex.optional(),
    tableLatex: z
      .string()
      .min(1)
      .max(2 * 1024 * 1024),
    writeToDisk: flag,
    persistBinding: flag,
    expectedTargetVersion: fileHash.optional(),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
    registerBinding: z
      .object({
        source: z
          .object({
            scope: z.enum(["paper", "code"]),
            fileRelPath: relativePath,
            sourceVersion: fileHash,
            datasetKey: z.string().min(1).max(320),
          })
          .optional(),
        params: z
          .object({
            caption: z.string().optional(),
            doubleColumn: flag,
            highlightBest: flag,
            decimals: z.number().int().min(0).max(20).optional(),
            directions: z.record(z.string(), z.enum(["min", "max", "none"])).optional(),
          })
          .optional(),
        sourceRows: z.array(z.array(z.string())).max(20005).optional(),
        bestSummary: z.record(z.string(), z.object({ winner: z.string(), value: z.string() })).optional(),
      })
      .optional(),
  }),
  "/api/tools/data-impact-scan": base.extend({
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/tools/table-refresh-plan": base.extend({
    bindingId: z.string().min(1).max(240),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/tools/table-refresh-apply": base.extend({
    bindingId: z.string().min(1).max(240),
    strategy: z.enum(["preserve_manual", "overwrite_regenerated", "keep_manual"]),
    expectedFileVersion: fileHash.optional(),
    expectedSourceVersion: fileHash.optional(),
  }),
  "/api/tools/table-refresh-undo": base.extend({
    backupId: z.string().min(1).max(200),
    bindingId: z.string().max(240).optional(),
  }),
  "/api/tools/plot-generate": base.extend({
    fileRelPath: relativePath.regex(/\.(?:csv|tsv|json|md|txt)$/i).optional(),
    rawDataText: z
      .string()
      .max(4 * 1024 * 1024)
      .optional(),
    datasetKey: z.string().max(320).optional(),
    expectedSourceVersion: fileHash.optional(),
    plotType: z.enum(["scatter", "paired_dot_line", "line", "interval"]),
    figureBaseName: z.string().max(120).optional(),
    subDir: relativePath.optional(),
    xCol: z.string().max(200).optional(),
    yCol: z.string().max(200).optional(),
    groupCol: z.string().max(200).optional(),
    pairCol: z.string().max(200).optional(),
    errCol: z.string().max(200).optional(),
    lowCol: z.string().max(200).optional(),
    highCol: z.string().max(200).optional(),
    title: z.string().max(300).optional(),
    xLabel: z.string().max(200).optional(),
    yLabel: z.string().max(200).optional(),
    caption: z.string().max(2000).optional(),
    label: z.string().max(200).optional(),
    uncertaintyNote: z.string().max(300).optional(),
    widthPt: z.number().min(200).max(760).optional(),
    heightPt: z.number().min(160).max(600).optional(),
    lockedSeriesColors: z.record(z.string(), z.string().regex(/^#[0-9a-fA-F]{3,6}$/)).optional(),
    previewOnly: flag,
    allowOverwrite: flag,
  }),
  "/api/tools/plot-redraw": base.extend({
    bindingId: z.string().max(240).optional(),
    specRelPath: relativePath.regex(/\.plot\.json$/i).optional(),
    caption: z.string().max(2000).optional(),
    title: z.string().max(300).optional(),
    xLabel: z.string().max(200).optional(),
    yLabel: z.string().max(200).optional(),
  }),
  "/api/tools/plot-undo": base.extend({
    backupId: z.string().min(1).max(200),
  }),
  "/api/tools/pdf-figure-check": base.extend({
    pdfRelPath: relativePath.regex(/\.pdf$/i).optional(),
  }),
  "/api/tools/pdf-figure-kind-save": base.extend({
    figureKey: z.string().min(1).max(360),
    figureKind: z.enum(["unconfirmed", "photo", "combo", "line_art"]),
  }),
  "/api/submission/preflight": base.extend({
    journalId: z.string().max(512).optional(),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    entryTex: tex.optional(),
    pdfRelPath: relativePath.regex(/\.pdf$/i).optional(),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/submission/preflight-exception": base.extend({
    ruleId: z.string().max(320).optional(),
    reason: z.string().max(2000).optional(),
    clear: flag,
    restoreBackup: flag,
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/submission/bundle-config": base.extend({
    watchTerms: z.array(z.string().max(200)).max(200).optional(),
    anonymousMode: flag,
    requireBbl: flag,
    supplementaryFiles: z.array(relativePath).max(64).optional(),
    restoreBackup: flag,
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/submission/bundle-plan": base.extend({
    entryTex: tex.optional(),
    journalId: z.string().max(512).optional(),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    anonymousMode: flag,
    requireBbl: flag,
    watchTerms: z.array(z.string().max(200)).max(200).optional(),
    supplementaryFiles: z.array(relativePath).max(64).optional(),
    pdfRelPath: relativePath.regex(/\.pdf$/i).optional(),
  }),
  "/api/submission/bundle-build": base.extend({
    entryTex: tex.optional(),
    expectedEntryVersion: fileHash.optional(),
    journalId: z.string().max(512).optional(),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    anonymousMode: flag,
    requireBbl: flag,
    watchTerms: z.array(z.string().max(200)).max(200).optional(),
    supplementaryFiles: z.array(relativePath).max(64).optional(),
    allowBuildWithWarnings: flag,
  }),
  "/api/submission/materials": base.extend({
    journalId: z.string().max(512).optional(),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    entryTex: tex.optional(),
  }),
  "/api/submission/materials-save": base.extend({
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    previewOnly: flag,
    restoreBackup: flag,
    autoFillFromSystemLogs: flag,
    separateTitlePageRequired: flag,
    authors: z
      .array(
        z.object({
          id: z.string().max(120).optional(),
          name: z.string().min(1).max(200),
          affiliation: z.string().max(400).optional(),
          email: z.string().max(200).optional(),
          orcid: z.string().max(80).optional(),
          isCorresponding: flag,
          creditRoles: z.array(z.string().max(120)).max(24).optional(),
        }),
      )
      .max(100)
      .optional(),
    competingInterestsText: z.string().max(4000).optional(),
    fundingStatementText: z.string().max(4000).optional(),
    ethicsStatementText: z.string().max(4000).optional(),
    reportingChecklistName: z.string().max(300).optional(),
    addExternalAiTool: z
      .object({
        toolName: z.string().min(1).max(200),
        modelOrVersion: z.string().max(200).optional(),
        usagePurpose: z
          .enum([
            "grammar_polish",
            "translation",
            "code_or_plot_script",
            "literature_search",
            "brainstorming",
            "other",
          ])
          .optional(),
        sectionsAffected: z.string().max(400).optional(),
        humanVerificationNote: z.string().max(1000).optional(),
      })
      .optional(),
    removeExternalAiToolId: z.string().max(120).optional(),
    confirmAllAuthorsApproved: z
      .object({
        confirmed: z.boolean(),
        confirmedByName: z.string().max(200).optional(),
        note: z.string().max(1000).optional(),
      })
      .optional(),
    updateAiDeclaration: z
      .object({
        choice: z.enum(["unselected", "used_ai_disclosed", "no_ai_used"]).optional(),
        confirmedByAuthor: flag,
        confirmedByName: z.string().max(200).optional(),
        statementText: z.string().max(6000).optional(),
      })
      .optional(),
  }),
  "/api/submission/revision-state": base.extend({
    round: z.number().int().positive().max(20).optional(),
    entryTex: tex.optional(),
    unsavedBuffers: z.record(relativePath, z.string().max(2 * 1024 * 1024)).optional(),
  }),
  "/api/submission/revision-import": base.extend({
    round: z.number().int().positive().max(20).optional(),
    decisionType: z
      .enum(["major_revision", "minor_revision", "reject_resubmit", "conditional_accept"])
      .optional(),
    rawDecisionLetter: z
      .string()
      .max(512 * 1024)
      .optional(),
    replaceExistingRound: flag,
    restoreBackup: flag,
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/submission/revision-item-save": base.extend({
    round: z.number().int().positive().max(20).optional(),
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    commentId: z.string().min(1).max(80),
    splitSubPrompts: z.array(z.string().min(1).max(4000)).max(20).optional(),
    subId: z.string().max(80).optional(),
    promptExcerpt: z.string().max(4000).optional(),
    assignee: z.string().max(160).optional(),
    resolutionMode: z.enum(["manuscript_change", "no_change_with_reason"]).optional(),
    changeSummary: z.string().max(4000).optional(),
    authorReply: z.string().max(16000).optional(),
    noChangeReason: z.string().max(8000).optional(),
    status: z.enum(["open", "in_progress", "resolved"]).optional(),
    bindEvidence: z
      .object({
        texFile: tex,
        anchorSnippet: z.string().min(1).max(4096),
        sectionOrLabel: z.string().max(200).optional(),
        pdfRelPath: relativePath.regex(/\.pdf$/i).optional(),
      })
      .optional(),
    clearEvidenceIds: z.array(z.string().max(120)).max(50).optional(),
    closeParentComment: flag,
  }),
  "/api/submission/revision-resync": base.extend({
    round: z.number().int().positive().max(20).optional(),
    subId: z.string().max(80).optional(),
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/submission/revision-export": base.extend({
    round: z.number().int().positive().max(20).optional(),
    entryTex: tex.optional(),
    compilePdf: flag,
    allowIncompleteDraft: flag,
  }),
  "/api/submission/ai-assist": agent.extend({
    task: z.enum(["preflight_fix", "anonymity_prose_audit", "draft_material", "draft_revision_reply"]),
    materialKind: z.enum(["cover_letter", "highlights", "significance"]).optional(),
    journalId: z.string().max(512).optional(),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    round: z.number().int().positive().max(20).optional(),
    commentId: z.string().max(80).optional(),
    subId: z.string().max(80).optional(),
    customInstruction: z.string().max(4000).optional(),
  }),
  "/api/submission/material-write": base.extend({
    fileName: relativePath.regex(/\.(?:md|txt|tex)$/i),
    content: z
      .string()
      .min(1)
      .max(256 * 1024),
    overwrite: flag,
  }),
  "/api/p2/zotero/fetch": base.extend({
    baseUrl: z.string().max(300).optional(),
    collectionKey: z.string().max(120).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    targetBibRel: relativePath.regex(/\.bib$/i).optional(),
  }),
  "/api/p2/zotero/compare": base.extend({
    format: z.enum(["bibtex", "csl-json"]).optional(),
    rawText: z
      .string()
      .max(2 * 1024 * 1024)
      .optional(),
    candidates: z.array(z.record(z.string(), z.unknown())).max(500).optional(),
    targetBibRel: relativePath.regex(/\.bib$/i).optional(),
  }),
  "/api/p2/zotero/import": base.extend({
    targetBibRel: relativePath.regex(/\.bib$/i).optional(),
    candidates: z.array(z.record(z.string(), z.unknown())).max(500),
    selectedExternalIds: z.array(z.string().max(240)).max(500),
    ifBibVersion: z.string().max(128).optional(),
    previewOnly: flag,
  }),
  "/api/p2/workbook/inspect": base.extend({
    scope: z.enum(["paper", "code"]).optional(),
    fileRelPath: relativePath.regex(/\.xlsx?m?$/i),
    sheetName: z.string().max(200).optional(),
    headerRow: z.number().int().min(1).max(1000).optional(),
    columnTypeOverrides: z
      .record(z.string().max(120), z.enum(["auto", "text", "id", "number", "date", "category"]))
      .optional(),
    previewOffset: z.number().int().min(0).max(500000).optional(),
    previewLimit: z.number().int().min(1).max(500).optional(),
  }),
  "/api/p2/workbook/analyze": base.extend({
    scope: z.enum(["paper", "code"]).optional(),
    fileRelPath: relativePath.regex(/\.xlsx?m?$/i),
    sheetName: z.string().max(200).optional(),
    headerRow: z.number().int().min(1).max(1000).optional(),
    columnTypeOverrides: z
      .record(z.string().max(120), z.enum(["auto", "text", "id", "number", "date", "category"]))
      .optional(),
    steps: z.array(z.record(z.string(), z.unknown())).max(60),
    saveRecipe: flag,
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/p2/workbook/export-csv": base.extend({
    scope: z.enum(["paper", "code"]).optional(),
    fileRelPath: relativePath.regex(/\.xlsx?m?$/i),
    sheetName: z.string().max(200).optional(),
    headerRow: z.number().int().min(1).max(1000).optional(),
    columnTypeOverrides: z
      .record(z.string().max(120), z.enum(["auto", "text", "id", "number", "date", "category"]))
      .optional(),
    steps: z.array(z.record(z.string(), z.unknown())).max(60).optional(),
    targetCsvRelPath: relativePath.regex(/\.csv$/i).optional(),
    overwrite: flag,
  }),
  "/api/p2/scripts/save": base.extend({
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    linkId: z.string().max(120).optional(),
    label: z.string().max(200).optional(),
    scriptRelPath: relativePath.optional(),
    scriptScope: z.enum(["paper", "code"]).optional(),
    workingDirScope: z.enum(["paper", "code"]).optional(),
    inputFiles: z.array(z.string().trim().min(1).max(4096)).max(60).optional(),
    outputFiles: z.array(z.string().trim().min(1).max(4096)).max(60).optional(),
    linkedLabels: z.array(z.string().max(120)).max(60).optional(),
    randomSeed: z.string().max(80).optional(),
    deleteLinkId: z.string().max(120).optional(),
  }),
  "/api/p2/scripts/preview": base.extend({ linkId: z.string().min(1).max(120) }),
  "/api/p2/scripts/run": base.extend({
    linkId: z.string().min(1).max(120),
    explicitUserConfirm: z.boolean(),
    seedOverride: z.string().max(80).optional(),
  }),
  "/api/p2/checklist/state": base.extend({
    checklistId: z.enum(["claim-2024", "neurips-ml", "tripod-ai", "prisma-2020", "strobe"]).optional(),
  }),
  "/api/p2/checklist/save": base.extend({
    checklistId: z.enum(["claim-2024", "neurips-ml", "tripod-ai", "prisma-2020", "strobe"]),
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    setActiveOnly: flag,
    itemNumber: z.string().max(40).optional(),
    status: z.enum(["unreviewed", "has_evidence", "needs_addition", "not_applicable"]).optional(),
    locationFile: z.string().max(300).optional(),
    locationSection: z.string().max(200).optional(),
    locationLine: z.number().int().positive().nullable().optional(),
    locationPage: z.number().int().positive().nullable().optional(),
    evidenceQuote: z.string().max(2000).optional(),
    rationale: z.string().max(2000).optional(),
    confirmedBy: z.string().max(120).optional(),
  }),
  "/api/p2/checklist/export": base.extend({
    checklistId: z.enum(["claim-2024", "neurips-ml", "tripod-ai", "prisma-2020", "strobe"]),
  }),
  "/api/p2/collab/export": base.extend({ entryTex: tex.optional() }),
  "/api/p2/collab/import": base.extend({
    rawJson: z
      .string()
      .max(2 * 1024 * 1024)
      .optional(),
    payload: z.record(z.string(), z.unknown()).optional(),
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/p2/chinese/inspect": base.extend({
    entryTex: tex.optional(),
    unsavedBuffers: z.record(tex, z.string().max(4 * 1024 * 1024)).optional(),
  }),
  "/api/p2/chinese/save": base.extend({
    ifUpdatedAt: z.number().int().nonnegative().optional(),
    presetId: z
      .enum(["cn-journal-gbt7714-2025", "cn-journal-gbt7714-2015", "cn-thesis-master", "cn-thesis-phd"])
      .optional(),
    bibStandardVersion: z.enum(["GBT7714-2015", "GBT7714-2025"]).optional(),
    requireBilingualAbstract: z.boolean().optional(),
    requireBilingualCaptions: z.boolean().optional(),
    requireToc: z.boolean().optional(),
    institutionOverlay: z.record(z.string(), z.unknown()).nullable().optional(),
    setOverride: z
      .object({
        ruleKey: z.string().min(1).max(120),
        chosenSource: z.enum(["journal_or_national", "institution", "custom"]),
        effectiveValue: z.string().min(1).max(200),
        reason: z.string().min(1).max(1000),
      })
      .optional(),
    clearOverrideKey: z.string().max(120).optional(),
  }),
  "/api/p2/venues/compare": base.extend({
    venueIds: z.array(id).min(2).max(6),
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
  }),
  "/api/p2/proof/compare": base.extend({
    accepted: z.object({
      fileRelPath: relativePath.optional(),
      rawText: z
        .string()
        .max(2 * 1024 * 1024)
        .optional(),
      label: z.string().max(200).optional(),
    }),
    proof: z.object({
      fileRelPath: relativePath.optional(),
      rawText: z
        .string()
        .max(2 * 1024 * 1024)
        .optional(),
      label: z.string().max(200).optional(),
    }),
  }),
  "/api/p2/archive/create": base.extend({
    venueName: z.string().min(1).max(200),
    manuscriptId: z.string().max(120).optional(),
    finalDoi: z.string().max(200).optional(),
    finalCitation: z.string().max(1000).optional(),
    submissionReceiptNote: z.string().max(2000).optional(),
    publicDataUrl: z.string().max(500).optional(),
    publicCodeUrl: z.string().max(500).optional(),
    license: z.string().max(120).optional(),
    includeFiles: z.array(z.object({ relPath: relativePath, role: z.string().max(80) })).max(100),
    correctionListMarkdown: z
      .string()
      .max(512 * 1024)
      .optional(),
  }),
  "/api/p2/archive/verify": base.extend({ archiveDirRel: relativePath }),
  "/api/ideation/save": base.extend({
    stage: z.number().int().min(1).max(5).optional(),
    language: z.enum(["zh", "en"]).optional(),
    blueprintPatch: z.record(z.string(), z.unknown()).optional(),
    reset: flag,
    ifUpdatedAt: z.number().int().nonnegative().optional(),
  }),
  "/api/ideation/turn": agent.extend({
    message: z.string().trim().min(1).max(8000),
    stage: z.number().int().min(1).max(5).optional(),
    language: z.enum(["zh", "en"]).optional(),
    mode: z.enum(["auto", "offline"]).optional(),
    allowOfflineFallback: flag,
  }),
  "/api/ideation/export-outline": base.extend({
    writeRootCopy: flag,
  }),
  "/api/ideation/scaffold": base.extend({
    previewOnly: flag,
    overwrite: flag,
  }),
  "/api/draft/targets": base.extend({
    selectedText: z.string().max(16384).optional(),
    enclosingHeading: z.string().max(512).optional(),
    sourceFile: relativePath.optional(),
    activeTex: tex.optional(),
  }),
  "/api/draft/transform": agent.extend({
    action: z.enum(["assist_write", "polish_zh", "translate_en"]),
    text: z
      .string()
      .min(1)
      .max(16384)
      .refine((v) => !!v.trim()),
    inputKind: z.enum(["auto", "outline", "paragraph"]).optional(),
    context: z.string().max(16384).optional(),
    enclosingHeading: z.string().max(512).optional(),
    sourceFile: relativePath.optional(),
    activeTex: tex.optional(),
    sourceKind: z.enum(["markdown_editor", "markdown_preview", "chat", "tex_editor", "other"]).optional(),
    userInstruction: z.string().max(2000).optional(),
    mode: z.enum(["auto", "offline"]).optional(),
    allowOfflineFallback: flag,
  }),
  "/api/draft/insert": base.extend({
    targetMode: z.enum(["outline", "below_zh", "replace_selection", "latex_target"]),
    content: z
      .string()
      .min(1)
      .max(65536)
      .refine((v) => !!v.trim()),
    contentLang: z.enum(["zh", "en_latex"]),
    sourceText: z.string().max(32768).optional(),
    sourceFile: relativePath.optional(),
    sourceVersion: fileHash.optional(),
    selectionStart: z.number().int().nonnegative().optional(),
    selectionEnd: z.number().int().nonnegative().optional(),
    outlineFile: relativePath.regex(/\.md$/i).optional(),
    outlineSectionId: z.string().max(256).optional(),
    includeSourceZh: flag,
    targetTexFile: tex.optional(),
    targetSectionId: z.string().max(256).optional(),
    placementMode: z.enum(["replace_placeholder", "append_section", "cursor_offset"]).optional(),
    cursorOffset: z.number().int().nonnegative().optional(),
    keepZhComment: flag,
    highlightChange: flag,
    confirmFactWarning: flag,
    previewOnly: flag,
  }),
  "/api/file": editableFile,
  "/api/config/paper": paperUpdate,
  "/api/config/global": globalUpdate,
  "/api/config/journal-create": journalCreate,
  "/api/config/venue-check": base.extend({
    journalId: id,
    stage: submissionStage.optional(),
    articleType: submissionArticleType.optional(),
    pageCount: z.number().positive().max(1000).optional(),
    totalPages: z.number().positive().max(1000).optional(),
    mainTextPages: z.number().positive().max(1000).optional(),
    referencePages: z.number().nonnegative().max(1000).optional(),
    abstractWords: z.number().nonnegative().max(20000).optional(),
  }),
  "/api/file/create": file.extend({ content: z.string().optional() }),
  "/api/file/delete": file.extend({ version: fileHash }),
  "/api/file/rename": file.extend({ newPath: relativePath, updateReferences: flag }),
  "/api/file/sync-pool": base.extend({
    direction: z.enum(["code_to_paper", "paper_to_code"]).optional(),
    sourcePath: relativePath,
    targetPath: relativePath.optional(),
    overwrite: flag,
  }),
  "/api/folder/create": file,
  "/api/folder/delete": file.extend({ recursive: flag }),
  "/api/file/upload": base.extend({
    files: z.array(upload).min(1).max(64),
    subDir: z.string().optional(),
    overwrite: z.union([z.boolean(), z.enum(["0", "1", "true", "false"])]).optional(),
  }),
  "/api/backups/preview": base.extend({
    backupId: z.string().regex(/^\d+-[0-9a-f-]+$/i),
    path: relativePath,
  }),
  "/api/backups/restore": base.extend({
    backupId: z.string().regex(/^\d+-[0-9a-f-]+$/i),
    paths: z.array(relativePath).max(200).optional(),
    preview: flag,
  }),
  "/api/backups/prune": base.extend({
    keepLatest: z.number().int().min(5).max(500).optional(),
    onlyRoutineSaves: flag,
  }),
  "/api/workspaces/select": base.extend({
    id,
    targetBinding: optionalText,
    previousWorkspaceId: optionalText,
    previousSnapshot: z.record(z.string(), z.unknown()).nullish(),
  }),
  "/api/workspaces/delete": base.extend({ id: z.string().min(1) }),
  "/api/workspaces/save": base.extend({
    id: optionalText,
    paperDir: requiredText,
    codeDir: optionalText,
    name: optionalText,
    mainTex: optionalText,
    targetBinding: optionalText,
  }),
  "/api/workspaces/snapshot": base.extend({
    workspaceId: id.optional(),
    snapshot: z.record(z.string(), z.unknown()).optional(),
  }),
  "/api/workspaces/create-starter": base.extend({
    lang: z.enum(["en", "zh"]),
    mode: z.enum(["current", "new_workspace"]).optional(),
  }),
  "/api/compile": base.extend({ texFile: tex, currentFile: flag }),
  "/api/git/init": commit,
  "/api/git/commit": commit,
  "/api/git/unstage": base,
  "/api/git/text-diff": base.extend({ baseRev: id, targetRev: optionalText, filePath: optionalText }),
  "/api/git/restore": base.extend({
    ...preview,
    revision: id,
    filePath: optionalText,
    includeAssets: flag,
  }),
};
const bodies = new WeakMap<IncomingMessage, Record<string, unknown>>();

export function validateEndpoint(req: IncomingMessage, res: ServerResponse): URL {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (host !== "127.0.0.1:" + port && host !== "localhost:" + port)
    throw new AppError(403, "无效的本地服务地址");
  const origin = "http://" + host;
  const url = new URL(req.url ?? "/", origin);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  if (
    url.origin !== origin ||
    (req.headers.origin && req.headers.origin !== origin) ||
    (req.headers["sec-fetch-site"] &&
      !["same-origin", "none"].includes(String(req.headers["sec-fetch-site"])))
  ) {
    throw new AppError(403, "只允许当前工作台请求");
  }
  if (
    req.method === "GET" &&
    [
      "/",
      "/favicon.ico",
      "/health",
      "/ui/workbench.js",
      "/ui/workbench.css",
      "/ui/annotation.css",
      "/ui/client.js",
    ].includes(url.pathname)
  )
    return url;
  if (req.method !== "GET" && req.method !== "POST") throw new AppError(405, "不支持的操作");
  const media = req.method === "GET" && (assetPaths.has(url.pathname) || url.pathname.startsWith("/pdf/"));
  const hasCookie = (req.headers.cookie ?? "").split(/;\s*/).includes("pa" + port + "=" + sessionKey);
  if (req.headers["x-pa-token"] !== sessionKey && !(media && hasCookie))
    throw new AppError(403, "会话已过期，请刷新工作台");
  if (
    req.method === "POST" &&
    !(uploadRoutes.has(url.pathname) && multipart(req)) &&
    !/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")
  ) {
    throw new AppError(415, "请求必须为 JSON");
  }
  if (url.searchParams.has("scope") && !scope.safeParse(url.searchParams.get("scope")).success)
    throw new AppError(400, "文件范围无效");
  return url;
}

export function workspaceFor(req: IncomingMessage, url: URL, store: WorkspaceStoreData): PaperWorkspace {
  const id = req.headers["x-pa-workspace"] || url.searchParams.get("workspaceId");
  const binding = req.headers["x-pa-binding"] || url.searchParams.get("binding");
  const found = store.workspaces.find((w) => w.id === id);
  if (!found || !binding || bindingFor(found) !== binding) {
    throw new AppError(409, "工作区未指定、已移除或已重新绑定，请刷新并核对目录");
  }
  const copy = structuredClone(found);
  copy.binding = bindingFor(found);
  return copy;
}

export async function readRequestBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const previous = bodies.get(req);
  if (previous) return previous;
  const route = new URL(req.url ?? "/", "http://localhost").pathname;
  let parsed: unknown;
  if (multipart(req)) parsed = await readMultipart(req, route);
  else {
    const limit = uploadRoutes.has(route)
      ? Math.ceil((MAX_FILE * 4) / 3) + 65536
      : route === "/api/file"
        ? 16 * 1024 * 1024
        : MAX_JSON;
    if (Number(req.headers["content-length"]) > limit) throw new AppError(413, "请求过大，请拆分文件");
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of req) {
      length += chunk.length;
      if (length > limit) throw new AppError(413, "请求过大");
      chunks.push(chunk);
    }
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      throw new AppError(400, "无效的 JSON 请求");
    }
  }
  const result = (routes[route] ?? base).safeParse(parsed);
  if (!result.success) throw new AppError(400, "参数无效", result.error.issues.slice(0, 5));
  const data = result.data as Record<string, unknown>;
  if (uploadRoutes.has(route)) {
    const items = route === "/api/corpora/attach-pdf" ? [data] : (data.files as Record<string, unknown>[]);
    let bytes = 0;
    for (const row of items) {
      if (row.staged instanceof StagedUpload && row.base64 === undefined) bytes += row.staged.size;
      else if (row.staged === undefined && typeof row.base64 === "string")
        bytes += Buffer.byteLength(row.base64, "base64");
      else throw new AppError(400, "缺少附件或数据来源不唯一");
    }
    if (bytes > MAX_FILE) throw new AppError(413, "附件合计超过 32 MiB");
  }
  bodies.set(req, data);
  return data;
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
