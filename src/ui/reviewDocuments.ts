import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { AppError, resolveUnder, versionOf } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import {
  dependencyGraph,
  entryFor,
  isManuscript,
  scanTree,
  recordedInputs,
  redactTexComments,
} from "./paperTree.js";
import { analyzeFactChanges } from "./suggestionAlignment.js";

export interface ReviewDoc {
  file: string;
  content: string;
  version?: string;
}
export interface Coverage {
  file: string;
  firstLine: number;
  lastLine: number;
  start: number;
  end: number;
  version: string;
}
export interface Fragment extends Coverage {
  text: string;
}
export function loadReviewDocuments(
  root: string,
  scope: string,
  requested: string,
  options?: { includeComments?: boolean; includeExcluded?: boolean },
) {
  if (!["all", "main"].includes(scope)) throw new AppError(400, "审阅范围无效");
  const stripComments = options?.includeComments !== true;
  const respectIncludeOnly = options?.includeExcluded !== true;
  const tree = scope === "all" ? scanTree(root) : null;
  const files = tree ? tree.files.filter(isManuscript) : [];
  if (tree && !files.length) throw new AppError(400, "没有可审阅的 TeX 文件");
  const cache = new Map<string, { rawContent: string; version: string }>();
  let size = 0;
  function read(abs: string) {
    const known = cache.get(abs);
    if (known) return known;
    size += statSync(abs).size;
    if (size > 2 * 1024 * 1024) throw new AppError(413, "审阅源文件合计超过 2 MiB，请缩小审阅范围");
    const data = readFileSync(abs, "utf8");
    const value = { rawContent: data.replace(/\r\n?/g, "\n"), version: versionOf(data) };
    cache.set(abs, value);
    return value;
  }
  const entry = tree ? "" : entryFor(root, requested, loadPaperProjectConfig(root).mainTexFile);
  const graph = tree
    ? { files, missing: tree.unreadable, excluded: [] as string[] }
    : dependencyGraph(root, entry, (abs) => read(abs).rawContent, undefined, {
        respectIncludeOnly,
      });
  const key = (f: string) => (process.platform === "win32" ? f.toLowerCase() : f);
  const excludedSet = new Set((graph.excluded ?? []).map(key));
  const rawRecorded = tree ? [] : recordedInputs(root, entry);
  const recorded = rawRecorded.filter((f) => !excludedSet.has(key(f)));
  if (recorded.length) {
    const all = new Map([...recorded, ...graph.files].map((f) => [key(f), f]));
    graph.files = Array.from(all.values());
  }
  let redactedCommentCount = 0;
  const perFileStats: Array<{ file: string; lines: number; chars: number; redactedComments: number }> = [];
  const texDocuments = graph.files.map((file) => {
    const { rawContent, version } = read(resolveUnder(root, file));
    const redacted = stripComments ? redactTexComments(rawContent) : { text: rawContent, removedComments: 0 };
    redactedCommentCount += redacted.removedComments;
    perFileStats.push({
      file,
      lines: rawContent.split("\n").length,
      chars: redacted.text.length,
      redactedComments: redacted.removedComments,
    });
    return { file, content: redacted.text, version };
  });
  const allTexInDir = (tree ?? scanTree(root)).files.filter(isManuscript);
  const includedKeys = new Set(graph.files.map(key));
  const unreferencedFiles = allTexInDir.filter((f) => !includedKeys.has(key(f)) && !excludedSet.has(key(f)));
  const scopeVerified = tree ? true : recorded.length > 0;
  return {
    entryTex: entry,
    texDocuments,
    perFileStats,
    missing: graph.missing,
    excludedFiles: graph.excluded ?? [],
    unreferencedFiles,
    redactedCommentCount,
    scopeVerified,
    source: tree ? "directory" : recorded.length ? "recorder+source" : "source",
  };
}

/** Explicitly scoped excerpts for search and corpus analysis, never used for the full review. */
export function manuscriptSample(root: string, maxChars: number) {
  const { texDocuments } = loadReviewDocuments(root, "main", "");
  const selected = texDocuments.slice(0, 4);
  const perFile = Math.floor(maxChars / Math.max(1, selected.length));
  return selected
    .map((d) => ("=== " + d.file + " ===\n" + d.content).slice(0, perFile))
    .join("\n")
    .replace(/[\uD800-\uDBFF]$/gm, "");
}

// Keep every character, prefer paragraph and sentence boundaries, and never cut a UTF-16 pair.
export function reviewParts(docs: ReviewDoc[], limit = 11500): Fragment[][] {
  if (limit < 256) throw new AppError(400, "分块上限过小");
  const parts: Fragment[][] = [];
  let current: Fragment[] = [],
    used = 0;
  for (const doc of docs) {
    const version = doc.version ?? versionOf(doc.content);
    let start = 0,
      firstLine = 1;
    do {
      const overhead = doc.file.length + 64;
      if (overhead > limit / 2) throw new AppError(413, "文件名过长，无法分块");
      if (used > 0 && used + overhead + Math.min(1200, doc.content.length - start) > limit) {
        parts.push(current);
        current = [];
        used = 0;
      }
      const budget = limit - used - overhead;
      let end = Math.min(doc.content.length, start + budget);
      if (end < doc.content.length) {
        const chunk = doc.content.slice(start, end);
        const cut = ["\n\n", "\n", ". ", "。", " "]
          .map((sep) => chunk.lastIndexOf(sep) + sep.length)
          .find((n) => n > budget * 0.65);
        if (cut) end = start + cut;
        if (/[\uD800-\uDBFF]/.test(doc.content[end - 1])) end--;
      }
      const text = doc.content.slice(start, end);
      const nextLine = firstLine + (text.match(/\n/g)?.length ?? 0);
      current.push({
        file: doc.file,
        version,
        firstLine,
        lastLine: nextLine - (text.endsWith("\n") ? 1 : 0),
        start,
        end,
        text,
      });
      firstLine = nextLine;
      used += overhead + text.length;
      start = end;
    } while (start < doc.content.length);
  }
  if (current.length) parts.push(current);
  return parts;
}
export function partText(part: Fragment[]) {
  return part.map((f) => "=== FILE: " + f.file + " ===\n" + f.text).join("\n\n");
}
const required = z.string().refine((s) => Boolean(s.trim()));
const schema = z.object({
  summary: required,
  items: z
    .array(
      z.object({
        id: required,
        targetTexFile: required,
        category: required,
        issue: required,
        originalLatex: required,
        proposedLatex: required,
        authorReply: z.string().optional(),
      }),
    )
    .max(500),
});
function locateExactOrWhitespaceNormalized(docContent: string, needle: string): string | null {
  if (docContent.includes(needle)) return needle;
  const parts = needle
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (parts.length < 2) return null;
  const re = new RegExp(parts.join("\\s+"), "g");
  const hits = [...docContent.matchAll(re)];
  return hits.length === 1 ? hits[0][0] : null;
}

export function checkReview(parsed: unknown, docs: ReviewDoc[]) {
  const result = schema.safeParse(parsed);
  if (!result.success) throw new AppError(502, "模型返回的审阅 JSON 结构无效，请重新审阅");
  const seen = new Set<string>();
  const validItems: Array<
    z.infer<typeof schema>["items"][number] & { version?: string; factWarnings?: string[] }
  > = [];
  let firstError: AppError | null = null;
  let skippedCount = 0;

  for (const item of result.data.items) {
    if (seen.has(item.id)) {
      skippedCount++;
      firstError ??= new AppError(422, "建议含重复 ID 或无法定位的原文，请重新生成");
      continue;
    }
    let matchedOriginal = item.originalLatex;
    const source = docs.find((d) => {
      if (d.file !== item.targetTexFile) return false;
      const found = locateExactOrWhitespaceNormalized(d.content, item.originalLatex);
      if (!found) return false;
      matchedOriginal = found;
      return true;
    });
    if (!source) {
      skippedCount++;
      firstError ??= new AppError(422, "建议含重复 ID 或无法定位的原文，请重新生成");
      continue;
    }
    const fact = analyzeFactChanges(matchedOriginal, item.proposedLatex);
    if (fact.structuralError) {
      skippedCount++;
      firstError ??= new AppError(
        422,
        "审阅建议含未闭合的 TeX 结构（" + fact.structuralError + "），请重新生成",
      );
      continue;
    }
    seen.add(item.id);
    validItems.push({
      ...item,
      originalLatex: matchedOriginal,
      version: source.version,
      ...(fact.reasons.length ? { factWarnings: fact.reasons } : {}),
    });
  }

  if (result.data.items.length > 0 && validItems.length === 0 && firstError) {
    throw firstError;
  }

  const summary =
    skippedCount > 0
      ? `${result.data.summary}（注：已自动过滤 ${skippedCount} 条无法唯一定位或结构未闭合的建议，保留 ${validItems.length} 条可核验建议）`
      : result.data.summary;

  return {
    summary,
    items: validItems,
  };
}
