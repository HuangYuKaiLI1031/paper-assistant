import {
  type Dirent,
  lstatSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import { AppError, Edit, fileVersion, inside, resolveUnder } from "../lib/files.js";
import { compileLatex, type CompileLatexInput } from "../tools/compileLatex.js";

const skipDirectories = new Set([
  ".git",
  "node_modules",
  "dist",
  "__pycache__",
  ".venv",
  "corpora",
  ".paper-assistant",
  ".svn",
]);
const auxiliary =
  /\.(?:aux|bbl|bcf|blg|fdb_latexmk|fls|log|out|run\.xml|synctex\.gz|toc|xdv|lof|lot|nav|snm|vrb|tmp)$/i;
export const isManuscript = (rel: string) =>
  /\.tex$/i.test(rel) && !/(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\.tex$/i.test(rel);

// A directory entry changes when a child is added, removed or renamed.
// This bounded index is for the explorer only. Compilation and writes always rescan.
type Listing = { stamp: string; entries: Dirent[]; created: number };
const listings = new Map<string, Listing>();
let listingSize = 0;
function listForExplorer(dir: string) {
  const st = lstatSync(dir, { bigint: true });
  if (!st.isDirectory() || st.isSymbolicLink()) throw new AppError(409, "目录绑定发生变化");
  const stamp = [st.dev, st.ino, st.mtimeNs, st.ctimeNs].join("/");
  const known = listings.get(dir);
  if (known?.stamp === stamp && Date.now() - known.created < 10000) return known.entries;
  const entries = readdirSync(dir, { withFileTypes: true });
  if (known) listingSize -= known.entries.length;
  listings.delete(dir);
  if (listings.size >= 4096 || listingSize + entries.length > 100000) {
    listings.clear();
    listingSize = 0;
  }
  if (entries.length <= 100000) {
    listings.set(dir, { stamp, entries, created: Date.now() });
    listingSize += entries.length;
  }
  return entries;
}

export function scanTree(root: string, options: { explorer?: boolean } = {}) {
  const files: string[] = [],
    folders: string[] = [],
    unreadable: string[] = [];
  function scan(rel: string) {
    let entries;
    try {
      const dir = path.join(root, rel);
      entries = options.explorer ? listForExplorer(dir) : readdirSync(dir, { withFileTypes: true });
    } catch {
      unreadable.push(rel || ".");
      return;
    }
    for (const item of entries) {
      if (item.isSymbolicLink() || skipDirectories.has(item.name.toLowerCase())) continue;
      const child = rel ? rel + "/" + item.name : item.name;
      if (/(?:^|\/)tmp\/(?:backups|submission-bundles|revision-exports)$/i.test(child)) continue;
      if (item.isDirectory()) {
        folders.push(child);
        scan(child);
      } else if (item.isFile() && !auxiliary.test(item.name)) files.push(child);
    }
  }
  if (root && existsSync(root)) scan("");
  return { files, folders, unreadable };
}

export function walkFiles(root: string): string[] {
  return scanTree(root).files;
}

export function entryFor(root: string, requested?: string, configured?: string, files?: string[]): string {
  const target = configured || requested;
  if (target) {
    if (!/\.tex$/i.test(target) || !existsSync(resolveUnder(root, target)))
      throw new AppError(404, "找不到指定的主稿 " + target);
    return target.replace(/\\/g, "/");
  }
  const all = (files ?? walkFiles(root)).filter(isManuscript);
  const main = all.find((f) => f.toLowerCase() === "main.tex");
  if (main) return main;
  if (all.length === 1) return all[0];
  const entries: string[] = [];
  for (const rel of all) {
    const file = resolveUnder(root, rel);
    if (statSync(file).size > 12 * 1024 ** 2) continue;
    if (/\\documentclass\b/.test(maskTex(readFileSync(file, "utf8")))) entries.push(rel);
    if (entries.length > 1) break;
  }
  if (entries.length !== 1) throw new AppError(400, "请先选择主稿");
  return entries[0];
}

/** Preserve offsets and newlines when hiding comments, literal code and verbatim blocks.
 * Escaped `\%` preserves `%` at its exact byte/char index (`" %"`), keeping percentage units visible. */
export function maskTex(source: string) {
  return source.replace(
    /\\(?:[%\\]|verb\*?([^\w\s]).*?\1|begin\{(verbatim\*?|lstlisting|minted|comment)\}[\s\S]*?\\end\{\2\})|%[^\r\n]*/g,
    (text) => (text === "\\%" ? " %" : text.replace(/[^\r\n]/g, " ")),
  );
}

/** Strip unescaped % line comments and \begin{comment}...\end{comment} while preserving \% and verbatim blocks and keeping exact line numbers (1:1 \n count). */
export function redactTexComments(source: string): { text: string; removedComments: number } {
  const mapped = redactTexCommentsWithMap(source);
  return { text: mapped.text, removedComments: mapped.removedComments };
}

/** Same comment stripping as `redactTexComments`, plus an index array mapping each redacted char back to its raw offset in `source`. */
export function redactTexCommentsWithMap(source: string): {
  text: string;
  removedComments: number;
  rawOffsets: number[];
} {
  let removedComments = 0;
  let out = "";
  const rawOffsets: number[] = [];
  const re =
    /\\(?:[%\\]|verb\*?([^\w\s]).*?\1|begin\{(verbatim\*?|lstlisting|minted)\}[\s\S]*?\\end\{\2\})|\\begin\{comment\}[\s\S]*?\\end\{comment\}|[ \t]*%[^\r\n]*/g;
  let cursor = 0;
  for (const match of source.matchAll(re)) {
    const start = match.index!;
    for (let i = cursor; i < start; i++) {
      out += source[i];
      rawOffsets.push(i);
    }
    const text = match[0];
    if (text.startsWith("\\begin{comment}")) {
      removedComments++;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "\r" || text[i] === "\n") {
          out += text[i];
          rawOffsets.push(start + i);
        }
      }
    } else if (text.startsWith("\\")) {
      for (let i = 0; i < text.length; i++) {
        out += text[i];
        rawOffsets.push(start + i);
      }
    } else {
      removedComments++;
    }
    cursor = start + text.length;
  }
  for (let i = cursor; i < source.length; i++) {
    out += source[i];
    rawOffsets.push(i);
  }
  return { text: out, removedComments, rawOffsets };
}

export interface SourceSegment {
  file: string;
  firstLine: number;
  content: string;
}
export function dependencyGraph(
  root: string,
  entry: string,
  read = (abs: string) => readFileSync(abs, "utf8"),
  onSegment?: (segment: SourceSegment) => void,
  options?: { respectIncludeOnly?: boolean },
): { files: string[]; missing: string[]; excluded?: string[] } {
  const files: string[] = [],
    missing: string[] = [],
    excluded: string[] = [],
    visited = new Set<string>();
  const base = path.posix.dirname(entry.replace(/\\/g, "/"));
  const keyOf = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

  let includeOnlyKeys: Set<string> | null = null;
  if (options?.respectIncludeOnly) {
    const entryAbs = resolveUnder(root, path.posix.normalize(entry.replace(/\\/g, "/")));
    if (existsSync(entryAbs)) {
      const maskedEntry = maskTex(read(entryAbs).replace(/\r\n?/g, "\n"));
      let lastIncludeOnly: string | null = null;
      for (const m of maskedEntry.matchAll(/\\includeonly\s*\{([^}]*)\}/g)) {
        lastIncludeOnly = m[1];
      }
      if (lastIncludeOnly !== null) {
        includeOnlyKeys = new Set<string>();
        for (const rawItem of lastIncludeOnly.split(",")) {
          const item = rawItem.trim();
          if (!item) continue;
          const ref = path.posix.extname(item) ? item : item + ".tex";
          for (const dir of [base, "."]) {
            const cand = path.posix.normalize(path.posix.join(dir, ref));
            if (!cand.startsWith("../")) includeOnlyKeys.add(keyOf(cand));
          }
        }
      }
    }
  }

  function visit(rel: string) {
    const canonical = path.posix.normalize(rel.replace(/\\/g, "/"));
    const key = keyOf(canonical);
    if (visited.has(key)) return;
    visited.add(key);
    const file = resolveUnder(root, canonical);
    if (!existsSync(file)) {
      missing.push(canonical);
      return;
    }
    files.push(canonical);
    const text = maskTex(read(file).replace(/\r\n?/g, "\n"));
    let cursor = 0,
      firstLine = 1;
    function emit(end: number, next: number = end) {
      if (!onSegment) return;
      const content = text.slice(cursor, end);
      if (content.trim()) onSegment({ file: canonical, firstLine, content });
      firstLine += text.slice(cursor, next).match(/\n/g)?.length ?? 0;
      cursor = next;
    }
    // A TeX control word ends before the next non-letter. In particular,
    // \includegraphics and \includeonly are not \include directives.
    for (const match of text.matchAll(
      /\\(input|include|subfile)(?![a-zA-Z@])\s*(?:\{([^}]+)\}|([^\s%{}]+))|\\(?:sub)?import\s*\{([^}]+)\}\s*\{([^}]+)\}/g,
    )) {
      emit(match.index, match.index + match[0].length);
      const kind = match[1] ?? "import";
      const name = (match[2] ?? match[3] ?? match[4] + match[5]).trim();
      if (!name || /[\\#$]/.test(name) || path.isAbsolute(name)) {
        missing.push(name);
        continue;
      }
      const ref = path.posix.extname(name) ? name : name + ".tex";
      if (!/\.tex$/i.test(ref)) {
        missing.push(name);
        continue;
      }
      const candidates = [base, path.posix.dirname(canonical), "."].map((dir) => path.posix.join(dir, ref));
      const resolved = candidates.find((r) => !r.startsWith("../") && existsSync(resolveUnder(root, r)));
      if (kind === "include" && includeOnlyKeys !== null) {
        const targetRel = path.posix.normalize(resolved ?? path.posix.join(base, ref));
        if (!includeOnlyKeys.has(keyOf(targetRel))) {
          excluded.push(targetRel);
          continue;
        }
      }
      if (resolved) visit(resolved);
      else missing.push(name);
    }
    emit(text.length);
  }
  visit(entry);
  if (options?.respectIncludeOnly) {
    return {
      files,
      missing: [...new Set(missing)],
      excluded: [...new Set(excluded)],
    };
  }
  return { files, missing: [...new Set(missing)] };
}

/** Supplement the static graph with project-local inputs from the most recent successful TeX run.
 * A stale, incomplete, external or malformed recorder file is never authoritative for edits. */
export function recordedInputs(root: string, entry: string) {
  const main = resolveUnder(root, entry);
  const stem = main.replace(/\.tex$/i, "");
  const rel = (file: string) => path.relative(root, file).replace(/\\/g, "/");
  const result = new Map<string, string>();
  try {
    const recorder = resolveUnder(root, rel(stem + ".fls")),
      log = resolveUnder(root, rel(stem + ".log"));
    const pdf = resolveUnder(root, rel(stem + ".pdf"));
    if (!existsSync(recorder) || !existsSync(log) || !existsSync(pdf)) return [];
    const record = statSync(recorder);
    if (
      record.size > 5 * 1024 ** 2 ||
      statSync(log).size > 8 * 1024 ** 2 ||
      !readFileSync(log, "utf8").includes("Output written on")
    )
      return [];
    const data = readFileSync(recorder, "utf8");
    const target = path.dirname(main);
    const key = (file: string) => (process.platform === "win32" ? file.toLowerCase() : file);
    for (const line of data.split(/\r?\n/)) {
      if (!line.startsWith("INPUT ") || !/\.tex$/i.test(line)) continue;
      const input = path.resolve(target, line.slice(6));
      if (!inside(root, input) || !isManuscript(rel(input))) continue;
      const file = resolveUnder(root, rel(input));
      const st = statSync(file);
      if (!st.isFile() || st.mtimeMs > record.mtimeMs) return [];
      result.set(key(file), rel(file));
    }
    return result.has(key(main)) ? [...result.values()] : [];
  } catch {
    return [];
  }
}

export function collectMainAndIncludedTex(root: string, entry: string, _files?: string[]): string[] {
  const graph = dependencyGraph(root, entryFor(root, entry));
  if (graph.missing.length) throw new AppError(422, "主稿依赖未完整解析，请检查 " + graph.missing.join(", "));
  return graph.files;
}

export async function trialCompile(
  root: string,
  entry: string,
  edits: Edit[],
  engine: CompileLatexInput["engine"],
  signal?: AbortSignal,
) {
  const parent = realpathSync(os.tmpdir());
  const staged = mkdtempSync(path.join(parent, "paper-trial-"));
  try {
    const tree = scanTree(root);
    if (tree.unreadable.length)
      throw new AppError(422, "工程存在不可读目录，无法验证完整副本", tree.unreadable);
    const sources = new Map<string, string | null>();
    let total = 0;
    for (const rel of tree.files) {
      if (rel === entry.replace(/\.tex$/i, ".pdf") || rel === ".gitignore") continue;
      const src = resolveUnder(root, rel);
      const dest = resolveUnder(staged, rel);
      if (edits.some((e) => e.file === src)) continue;
      total += statSync(src).size;
      if (total > 2 * 1024 ** 3) throw new AppError(413, "工程副本超过 2 GiB，已停止迁移");
      if (/\.(?:tex|bib|sty|cls|bst)$/i.test(rel)) sources.set(src, fileVersion(src));
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(src, dest);
    }
    const { writeFileSync } = await import("node:fs");
    for (const edit of edits) {
      if (edit.data === null) continue;
      const dest = resolveUnder(staged, path.relative(root, edit.file));
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, edit.data);
    }
    const result = await compileLatex({
      texFile: resolveUnder(staged, entry),
      engine,
      useLatexmk: true,
      signal,
      isolated: true,
    });
    for (const [file, version] of sources) {
      if (version !== fileVersion(file)) throw new AppError(409, "试编译期间源文件已改变，请重新预览");
    }
    return { ...result, pdf: result.success && result.pdfPath ? readFileSync(result.pdfPath) : undefined };
  } finally {
    if (path.dirname(staged) === parent && realpathSync(staged) === staged)
      rmSync(staged, { recursive: true, force: true, maxRetries: 3 });
  }
}
