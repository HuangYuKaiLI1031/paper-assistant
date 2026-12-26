import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { AppError, resolveUnder, versionOf } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, scanTree, recordedInputs } from "./paperTree.js";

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
export function loadReviewDocuments(root: string, scope: string, requested: string) {
  if (!["all", "main"].includes(scope)) throw new AppError(400, "审阅范围无效");
  const tree = scope === "all" ? scanTree(root) : null;
  const files = tree ? tree.files.filter(isManuscript) : [];
  if (tree && !files.length) throw new AppError(400, "没有可审阅的 TeX 文件");
  const cache = new Map<string, { content: string; version: string }>();
  let size = 0;
  function read(abs: string) {
    const known = cache.get(abs);
    if (known) return known;
    size += statSync(abs).size;
    if (size > 2 * 1024 * 1024) throw new AppError(413, "审阅源文件合计超过 2 MiB，请缩小审阅范围");
    const data = readFileSync(abs, "utf8");
    const value = { content: data.replace(/\r\n?/g, "\n"), version: versionOf(data) };
    cache.set(abs, value);
    return value;
  }
  const entry = tree ? "" : entryFor(root, requested, loadPaperProjectConfig(root).mainTexFile);
  const graph = tree
    ? { files, missing: tree.unreadable }
    : dependencyGraph(root, entry, (abs) => read(abs).content);
  const recorded = tree ? [] : recordedInputs(root, entry);
  if (recorded.length) {
    const key = (f: string) => (process.platform === "win32" ? f.toLowerCase() : f);
    const all = new Map([...recorded, ...graph.files].map((f) => [key(f), f]));
    graph.files = Array.from(all.values());
  }
  const texDocuments = graph.files.map((file) => ({ file, ...read(resolveUnder(root, file)) }));
  return {
    texDocuments,
    missing: graph.missing,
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
export function checkReview(parsed: unknown, docs: ReviewDoc[]) {
  const result = schema.safeParse(parsed);
  if (!result.success) throw new AppError(502, "模型返回的审阅 JSON 结构无效，请重新审阅");
  const seen = new Set<string>();
  return {
    summary: result.data.summary,
    items: result.data.items.map((item) => {
      const source = docs.find(
        (d) => d.file === item.targetTexFile && d.content.includes(item.originalLatex),
      );
      if (!source || seen.has(item.id)) throw new AppError(422, "建议含重复 ID 或无法定位的原文，请重新生成");
      seen.add(item.id);
      return { ...item, version: source.version };
    }),
  };
}
