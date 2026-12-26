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
  "/api/tools/notation-guard": base.extend({ deepAiMathCheck: flag }),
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
    caption: z.string().optional(),
    label: z.string().optional(),
    doubleColumn: flag,
    highlightBest: flag,
    rawDataText: z.string().optional(),
    decimals: z.union([z.string().regex(/^\d{0,2}$/), z.number().int().min(0).max(20)]).optional(),
    directions: z.record(z.string(), z.enum(["min", "max", "none"])).optional(),
  }),
  "/api/file": editableFile,
  "/api/config/paper": paperUpdate,
  "/api/config/global": globalUpdate,
  "/api/config/journal-create": journalCreate,
  "/api/file/create": file.extend({ content: z.string().optional() }),
  "/api/file/delete": file.extend({ version: fileHash }),
  "/api/folder/create": file,
  "/api/folder/delete": file,
  "/api/file/upload": base.extend({ files: z.array(upload).min(1).max(64), subDir: z.string().optional() }),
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
  "/api/compile": base.extend({ texFile: tex, currentFile: flag }),
  "/api/git/init": commit,
  "/api/git/commit": commit,
  "/api/git/text-diff": base.extend({ baseRev: id, targetRev: optionalText, filePath: optionalText }),
  "/api/git/restore": base.extend({ ...preview, revision: id, filePath: optionalText }),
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
    ["/", "/health", "/ui/workbench.js", "/ui/workbench.css", "/ui/annotation.css", "/ui/client.js"].includes(
      url.pathname,
    )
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
