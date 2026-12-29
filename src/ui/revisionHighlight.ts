import { readFileSync, statSync } from "node:fs";
import { AppError, type Edit, publish, resolveUnder, versionOf } from "../lib/files.js";
import { dependencyGraph, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import path from "node:path";
import { HighlightColorName, loadPaperProjectConfig, updatePaperProjectConfig } from "./configManager.js";

const BLOCK_START = "% [PA-REV-HIGHLIGHT-START]";
const BLOCK_END = "% [PA-REV-HIGHLIGHT-END]";

const HIGHLIGHT_RGB_MAP: Record<HighlightColorName, [number, number, number]> = {
  RoyalBlue: [29, 78, 216],
  Crimson: [190, 18, 60],
  Teal: [15, 118, 110],
  Amber: [180, 83, 9],
};

export function getHighlightHex(color: HighlightColorName): string {
  const [r, g, b] = HIGHLIGHT_RGB_MAP[color] || HIGHLIGHT_RGB_MAP.RoyalBlue;
  return (
    "#" +
    [r, g, b]
      .map((n) => n.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

function buildPreambleMacroBlock(
  enabledInPdf: boolean,
  color: HighlightColorName,
  variant: "current" | "legacy" | "robust" = "current",
): string {
  const [r, g, b] = HIGHLIGHT_RGB_MAP[color] || HIGHLIGHT_RGB_MAP.RoyalBlue;
  const macroDef =
    variant === "legacy"
      ? enabledInPdf
        ? "\\providecommand{\\parev}[2][1]{{\\color{paRevColor}#2}}"
        : "\\providecommand{\\parev}[2][1]{#2}"
      : variant === "robust"
        ? enabledInPdf
          ? "\\DeclareRobustCommand{\\parev}[2][1]{\\ifdefined\\texorpdfstring\\texorpdfstring{{\\color{paRevColor}#2}}{#2}\\else{\\color{paRevColor}#2}\\fi}"
          : "\\DeclareRobustCommand{\\parev}[2][1]{#2}"
        : enabledInPdf
          ? "\\providecommand{\\parev}[2][1]{\\ifdefined\\texorpdfstring\\texorpdfstring{{\\color{paRevColor}#2}}{#2}\\else{\\color{paRevColor}#2}\\fi}"
          : "\\providecommand{\\parev}[2][1]{#2}";
  return [
    BLOCK_START,
    "\\usepackage{xcolor}",
    `\\definecolor{paRevColor}{RGB}{${r},${g},${b}}`,
    macroDef,
    BLOCK_END,
  ].join("\n");
}

type RevisionOptions = {
  enabledInPdf?: boolean;
  color?: HighlightColorName;
  specificEntryTex?: string;
  onlyEntry?: boolean;
  affectedOnly?: boolean;
};
const customMacro = /\\(?:(?:new|renew|provide)command\*?\s*\{?\s*|def\s*)\\parev\b/;
const revPattern = /\\parev(?:\[[^\]]*\])?\{/g;
function withoutBlock(raw: string) {
  const s = raw.indexOf(BLOCK_START),
    e = raw.indexOf(BLOCK_END);
  if (s === -1 && e === -1) return raw;
  if (s < 0 || e < s || raw.indexOf(BLOCK_START, s + 1) >= 0)
    throw new AppError(422, "修订宏标记不完整，已停止");
  const block = raw.slice(s, e + BLOCK_END.length).replace(/\r\n/g, "\n");
  const supported = (Object.keys(HIGHLIGHT_RGB_MAP) as HighlightColorName[]).some((color) =>
    [true, false].some((enabled) =>
      (["current", "legacy", "robust"] as const).some((variant) => {
        const generated = buildPreambleMacroBlock(enabled, color, variant);
        return block === generated || block === generated.replace("\\usepackage{xcolor}\n", "");
      }),
    ),
  );
  if (!supported || raw.indexOf(BLOCK_END, e + 1) >= 0 || (s > 0 && raw[s - 1] !== "\n"))
    throw new AppError(422, "修订宏已被自定义或标记不完整，请人工检查");
  return raw.slice(0, s) + raw.slice(e + BLOCK_END.length).replace(/^\r?\n/, "");
}

export function planPreamble(paperDir: string, edits: Edit[], options: RevisionOptions) {
  const cfg = loadPaperProjectConfig(paperDir);
  const enabledInPdf = options.enabledInPdf ?? cfg.revisionHighlight.enabledInPdf;
  const color = options.color ?? cfg.revisionHighlight.color;
  const block = buildPreambleMacroBlock(enabledInPdf, color);
  const specific = options.specificEntryTex ? resolveUnder(paperDir, options.specificEntryTex) : "";
  const touchedFiles: string[] = [];
  // Only use the original list of proposed edits for scoping. A generated preamble
  // must never cause the next unrelated document to become a target.
  const key = (file: string) => (process.platform === "win32" ? file.toLowerCase() : file);
  const pending = new Map(edits.map((e) => [key(e.file), e]));
  const content = (file: string) => String(pending.get(key(file))?.data ?? readFileSync(file, "utf8"));
  const uncovered = new Set(
    [...pending].filter(([, e]) => maskTex(String(e.data)).match(revPattern)).map(([k]) => k),
  );
  const affectedEntries: string[] = [];
  for (const rel of options.onlyEntry && options.specificEntryTex
    ? [options.specificEntryTex]
    : walkFiles(paperDir).filter(isManuscript)) {
    const abs = resolveUnder(paperDir, rel);
    const original = content(abs);
    const norm = original.replace(/\r\n/g, "\n");
    const source = maskTex(norm);
    if (!source.includes("\\begin{document}") || !source.includes("\\documentclass")) continue;
    const graph = dependencyGraph(paperDir, rel, content);
    const inputs = graph.files.map((file) => resolveUnder(paperDir, file));
    if (options.affectedOnly && !inputs.some((file) => pending.has(key(file)))) continue;
    for (const file of inputs) uncovered.delete(key(file));
    const bare = withoutBlock(norm);
    const visible = maskTex(bare);
    const index = visible.indexOf("\\begin{document}");
    const uses = inputs.some((file) => maskTex(content(file)).match(revPattern));
    if (uses) affectedEntries.push(rel);
    if (!uses && specific !== abs && bare === norm) continue;
    if (
      graph.files.some((file) =>
        customMacro.test(maskTex(withoutBlock(content(resolveUnder(paperDir, file))))),
      )
    )
      throw new AppError(422, "发现自定义修订命令，请人工确认 " + rel);
    if (!uses && graph.missing.length) continue;
    let updated = bare;
    if (uses || abs === specific) {
      const macros = /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bxcolor\b/.test(visible)
        ? block.replace("\\usepackage{xcolor}\n", "")
        : block;
      updated = bare.slice(0, index).trimEnd() + "\n\n" + macros + "\n\n" + bare.slice(index);
    }
    if (updated === norm) continue;
    const data = original.includes("\r\n") ? updated.replace(/\n/g, "\r\n") : updated;
    const existing = pending.get(key(abs));
    if (existing) existing.data = data;
    else edits.push({ file: abs, before: versionOf(original), data });
    touchedFiles.push(rel);
  }
  if (options.affectedOnly && uncovered.size)
    throw new AppError(422, "无法定位修订章节对应的主稿，请检查引用路径或关闭修订高亮");
  return { touchedFiles, enabledInPdf, color, affectedEntries };
}

export function syncPreambleHighlightMacro(paperDir: string, options: RevisionOptions = {}) {
  const edits: Edit[] = [];
  const out = planPreamble(paperDir, edits, options);
  publish(edits, "同步修订宏", { paperDir });
  const cfg = loadPaperProjectConfig(paperDir);
  updatePaperProjectConfig(paperDir, {
    revisionHighlight: { ...cfg.revisionHighlight, enabledInPdf: out.enabledInPdf, color: out.color },
  });
  return out;
}

/**
 * Wraps a replacement LaTeX snippet in `\parev[R...]{...}` safely without breaking section commands
 * or double-wrapping already highlighted text.
 */
export function wrapReplacementInHighlightMacro(replacementLatex: string, roundTag = "1"): string {
  const trimmed = replacementLatex.trim();
  if (!trimmed) return replacementLatex;
  // Avoid double wrapping if already wrapped in \parev{...}
  if (/^\\parev(?:\[[^\]]*\])?\{[\s\S]*\}$/.test(trimmed)) {
    return replacementLatex;
  }
  // Never wrap \documentclass, \begin{document}, or outer float environments (\begin{figure}/\begin{table})
  if (/\\(?:documentclass|begin\{document\}|end\{document\}|begin\{(?:figure|table)\*?\})/.test(trimmed)) {
    return replacementLatex;
  }

  const safeWrapBody = (body: string) => {
    const lastLine = body.split(/\r?\n/).at(-1) ?? "";
    const endsWithComment = /(?:^|[^\\])(?:\\\\)*%/.test(lastLine);
    return `\\parev[R${roundTag}]{${body}${endsWithComment ? "\n" : ""}}`;
  };

  // If snippet starts with a structural heading like `\section{...}\nBody...` (including nested braces), highlight after heading safely
  const headingStart = trimmed.match(/^\\(?:section|subsection|subsubsection)\*?(?:\[[^\]]*\])?\s*\{/);
  if (headingStart) {
    let depth = 0;
    let closeIdx = -1;
    for (let i = headingStart[0].length - 1; i < trimmed.length; i++) {
      if (trimmed[i] === "\\" && (trimmed[i + 1] === "{" || trimmed[i + 1] === "}")) {
        i++;
        continue;
      }
      if (trimmed[i] === "{") depth++;
      else if (trimmed[i] === "}") {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx > 0) {
      const afterHeading = trimmed.slice(closeIdx + 1);
      const ws = afterHeading.match(/^\s*/)?.[0] ?? "";
      const body = afterHeading.trim();
      if (body) {
        return `${trimmed.slice(0, closeIdx + 1)}${ws}${safeWrapBody(body)}`;
      }
    }
  }

  // Preserve leading/trailing whitespace around trimmed content
  const leadMatch = replacementLatex.match(/^\s*/);
  const trailMatch = replacementLatex.match(/\s*$/);
  const lead = leadMatch ? leadMatch[0] : "";
  const trail = trailMatch ? trailMatch[0] : "";
  return `${lead}${safeWrapBody(trimmed)}${trail}`;
}

/**
 * Counts how many `\parev` highlight spans exist across all manuscript `.tex` files,
 * and optionally strips/unwraps all `\parev[...]{content}` -> `content` cleanly for final submission!
 */
export function unwrapParevInString(tex: string): { text: string; count: number } {
  const raw = withoutBlock(tex);
  const masked = maskTex(raw);
  if (customMacro.test(masked)) throw new AppError(422, "发现自定义修订命令，已停止清理");
  const remove = new Set<number>();
  const stack: boolean[] = [];
  let count = 0;
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === "\\") {
      if (masked.startsWith("\\parev", i)) {
        const head = masked.slice(i).match(/^\\parev(?:\[[^\]]*\])?\{/);
        if (head) {
          for (let k = 0; k < head[0].length; k++) remove.add(i + k);
          i += head[0].length - 1;
          stack.push(true);
          count++;
          continue;
        }
      }
      i++;
    } else if (masked[i] === "{") stack.push(false);
    else if (masked[i] === "}") {
      if (!stack.length) throw new AppError(422, "花括号不平衡，已停止清理");
      if (stack.pop()) remove.add(i);
    }
  }
  if (stack.length) throw new AppError(422, "花括号不平衡，已停止清理");
  return {
    text: raw
      .split("")
      .filter((_, index) => !remove.has(index))
      .join(""),
    count,
  };
}

const statsCache = new Map<string, { stamp: string; count: number }>();
export function planStrip(paperDir: string, strip: boolean, files = walkFiles(paperDir)) {
  const edits: Edit[] = [];
  let totalSpans = 0;
  const touchedFiles: string[] = [];
  for (const rel of files.filter(isManuscript)) {
    const file = path.join(paperDir, rel);
    const st = statSync(file);
    const stamp = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
    const cached = statsCache.get(file);
    if (!strip && cached?.stamp === stamp) {
      totalSpans += cached.count;
      if (cached.count) touchedFiles.push(rel);
      continue;
    }
    const raw = readFileSync(resolveUnder(paperDir, rel), "utf8");
    const visible = maskTex(raw);
    const count = visible.match(revPattern)?.length ?? 0;
    if (strip) {
      const unmarked = maskTex(withoutBlock(raw));
      if (customMacro.test(unmarked) || /\\parev\b/.test(unmarked.replace(revPattern, "")))
        throw new AppError(422, "无法安全剥离自定义或不完整的修订标签，请检查 " + rel);
    }
    if (statsCache.size > 10000) statsCache.clear();
    statsCache.set(file, { stamp, count });
    totalSpans += count;
    if (!count && !(strip && raw.includes(BLOCK_START))) continue;
    touchedFiles.push(rel);
    if (strip) {
      const unwrapped = unwrapParevInString(raw.replace(/\r\n/g, "\n"));
      const data = raw.includes("\r\n") ? unwrapped.text.replace(/\n/g, "\r\n") : unwrapped.text;
      edits.push({ file, before: versionOf(raw), data });
    }
  }
  return { totalSpans, touchedFiles, edits };
}

export function countOrStripAllRevisionHighlights(paperDir: string, strip: boolean, files?: string[]) {
  const { totalSpans, touchedFiles, edits } = planStrip(paperDir, strip, files);
  if (strip) publish(edits, "移除修订标签", { paperDir });
  return { totalSpans, touchedFiles };
}
