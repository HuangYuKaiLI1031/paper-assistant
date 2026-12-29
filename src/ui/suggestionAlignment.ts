import { AppError } from "../lib/files.js";

export interface SuggestionAnchor {
  start: number;
  end: number;
  originalLatex: string;
}

type Candidate = { file: string; snippet: string; version?: string; anchor?: string };
type Reply = { sourceId?: string; targetTexFile?: string; originalLatex?: string };

// Matching is deliberately one-way. A printed reference can stand for a
// source macro, but a number in the manuscript must still match that number.
const reference = /^\\(?:ref|eqref|[cC]ref|autoref|subref)\*?\{/;
const citation = /^\\[a-zA-Z]*cite\w*\*?[\[{]/i;
const command = /\\(?:[a-zA-Z]*cite\w*|label|(?:eq|auto|sub|[cC])?ref|url)\*?(?:\[[^\]]*\])*\{[^{}]*\}/gi;
const wrapper =
  /\\(?:textbf|textit|textsf|textrm|texttt|textnormal|emph|underline|mbox|text|mathrm|mathbf|mathit|parev|chong)(?:\[[^\]]*\])?\s*\{/g;
const prefix = new RegExp("^" + wrapper.source);

// The abstract command is often in the preamble. Expose its argument, not
// other preamble material, and bound the context to the same argument.
export function* abstractRanges(source: string) {
  const open = /(?<!\\)%[^\n]*|\\abstract\*?\s*\{|\\begin\{abstract\}/g;
  for (let m; (m = open.exec(source));) {
    if (m[0][0] === "%") continue;
    const start = open.lastIndex;
    const inEnv = m[0].startsWith("\\begin");
    const close = inEnv ? /(?<!\\)%[^\n]*|\\end\{abstract\}/g : /(?<!\\)%[^\n]*|(?<!\\)[{}]/g;
    close.lastIndex = start;
    let depth = 1;
    for (let part; (part = close.exec(source));) {
      if (part[0][0] === "%") continue;
      depth += part[0] === "{" ? 1 : -1;
      if (!depth) {
        yield { start, end: part.index };
        open.lastIndex = close.lastIndex;
        break;
      }
    }
    if (depth) return;
  }
}

function words(value: string, keepHyphens = false) {
  const opaque: string[] = [];
  const text = value
    .replace(/\uE000/g, " ")
    .replace(command, (key) => {
      if (key.startsWith("\\label")) return " ";
      opaque.push(key);
      // No canonicalization of citation keys, not even a hyphen or letter case.
      return /^(?:\\autoref|\\[cC]ref)\*?\{fig[:_-]/i.test(key) ? " fig \uE000 " : " \uE000 ";
    })
    .normalize("NFKC")
    .replace(/\u00ad|\u200b/g, "")
    .replace(/[‐‑‒–—−]/g, "-")
    .replace(wrapper, "{")
    .replace(/\\(?:,|;|:|!| |quad\b|qquad\b)|~/g, " ")
    .replace(/\\([%&_#])/g, "$1")
    .replace(/\{,\}/g, ",")
    .replace(/(?<=\d)[,\u202f ](?=\d{3}(?!\d))/g, "")
    .replace(/(?<=\p{L})\s*-+\s*(?=\p{L})/gu, keepHyphens ? " " : "");
  // Keep macro keys opaque and case-sensitive. Split e.g. 1c into 1, c
  // so that Fig.~\ref{fig:fig1}c and its PDF rendering have matching spans.
  let index = 0;
  return Array.from(
    text.matchAll(
      /\uE000|\\[a-zA-Z]+|\[\d+(?:[,\s-]+\d+)*\]|\p{Script=Han}|(?:(?!\p{Script=Han})[\p{L}\p{M}])+|[+-]?\d+(?:\.\d+)?|[%&]/gu,
    ),
    ([w]) =>
      w === "\uE000"
        ? opaque[index++]
        : w.startsWith("\\")
          ? w
          : /^figure$/i.test(w)
            ? "fig"
            : w.toLowerCase(),
  );
}

function matches(
  source: string[],
  needle: string[],
  whole = false,
  endingSize = source.length,
  reverse = false,
) {
  if (!needle.length || needle.length > source.length || (whole && source.length !== needle.length))
    return false;
  outer: for (
    let i = Math.max(0, source.length - endingSize - needle.length + 1);
    i <= source.length - needle.length;
    i++
  ) {
    for (let j = 0; j < needle.length; j++) {
      const token = reverse ? needle[j] : source[i + j],
        printed = reverse ? source[i + j] : needle[j];
      if (token === printed) continue;
      if (reference.test(token) && /^\d+(?:\.\d+)?$/.test(printed)) continue;
      if (citation.test(token) && /^\[\d/.test(printed)) continue;
      continue outer;
    }
    return true;
  }
  return false;
}

function balanced(text: string) {
  let depth = 0;
  for (const [brace] of text.matchAll(/(?<!\\)[{}]/g)) {
    if (brace === "{") depth++;
    else if (--depth < 0) return false;
  }
  return depth === 0;
}

// A sentence boundary can be inside a group. Only trim a group at the edge
// of a span, never repair unbalanced source by adding braces or adjacent prose.
function boundedSpan(raw: string, offset: number, unwrap = false): SuggestionAnchor | undefined {
  if (raw.length > 8192) return;
  const opens: number[] = [];
  const closes: number[] = [];
  for (const m of raw.matchAll(/(?<!\\)[{}]/g)) {
    if (m[0] === "{") opens.push(m.index);
    else if (!opens.length) closes.push(m.index);
    else opens.pop();
  }
  let left = raw.length - raw.trimStart().length;
  let right = raw.trimEnd().length;
  for (const close of closes.reverse()) {
    if (close !== right - 1) return;
    right = raw.slice(0, close).trimEnd().length;
  }
  // A wrapper covering only this sentence must remain in place on write.
  // Keep it until after matching, so selecting this and the next sentence
  // still yields one contiguous, balanced replacement.
  while (left < right && (opens.length || unwrap)) {
    const start = prefix.exec(raw.slice(left, right));
    if (!start) break;
    const inner = left + start[0].length;
    if (opens.length) {
      if (opens.shift() !== inner - 1) return;
    } else {
      if (raw[right - 1] !== "}" || !balanced(raw.slice(inner, right - 1))) break;
      right = raw.slice(0, right - 1).trimEnd().length;
    }
    left = raw.length - raw.slice(inner).trimStart().length;
  }
  if (left >= right || opens.length || right - left > 4096) return;
  return { start: offset + left, end: offset + right, originalLatex: raw.slice(left, right) };
}

// Retain actual source boundaries, including CRLF, whitespace, unexpanded
// macros and markup. Never build an editable span out of joined PDF tokens.
function* sentences(source: string): Generator<SuggestionAnchor> {
  const end =
    /(?<!\\)%[^\r\n]*|(?:\r?\n[ \t]*){2,}|\\abstract\*?\s*\{|\\(?:begin|end)\s*\{\s*[^{}\n]+?\s*\}(?:\[[^\]]*\])?|\\(?:(?:sub)*section|chapter|paragraph|label|input|include|keywords?)\*?(?:\[[^\]]*\])?\{[^{}\n]*\}|\\item\b|[。！？][”’"')）\]}]*|[.!?][”’"')\]}]*(?=\s|$|(?<=\})|\\end\b)/g;
  // Chapters are often separate files without document markers. In a complete
  // document, don't treat package settings or macro definitions as prose.
  const body = /^[ \t]*\\begin\{document\}/m.exec(source);
  if (body?.index) {
    for (const region of abstractRanges(source.slice(0, body.index))) {
      for (const item of sentences(source.slice(region.start, region.end))) {
        yield { ...item, start: item.start + region.start, end: item.end + region.start };
      }
    }
  }
  let start = (end.lastIndex = body?.index ?? 0);
  let ignoredEnv = "";
  function span(until: number) {
    return boundedSpan(source.slice(start, until), start);
  }
  for (const token of source.matchAll(end)) {
    const mark = token[0],
      i = token.index;
    if (ignoredEnv) {
      const closeMatch = /^\\end\s*\{\s*([^{}\s]+)\s*\}/.exec(mark);
      if (closeMatch && closeMatch[1] === ignoredEnv) {
        ignoredEnv = "";
        start = i + mark.length;
      }
      continue;
    }
    const excluded =
      /^\\begin\s*\{\s*(verbatim\*?|lstlisting|minted|comment|tikzpicture|equation\*?|align\*?)\s*\}/.exec(
        mark,
      );
    if (excluded) ignoredEnv = excluded[1];
    const punctuation = /^[。！？.!?]/.test(mark);
    if (
      mark.startsWith(".") &&
      /\b(?:figs?|tabs?|eqs?|refs?|secs?|no|dr|mr|mrs|prof|vs|et al|e\.g|i\.e)$/i.test(
        source.slice(Math.max(start, i - 12), i),
      )
    )
      continue;
    const after = i + mark.length;
    const item = span(punctuation ? after : i);
    if (item) yield item;
    if (/^\\end\s*\{\s*document\s*\}$/.test(mark)) return;
    start = after;
  }
  if (ignoredEnv) return;
  const item = span(source.length);
  if (item) yield item;
}

function unique(text: string, fragment: string) {
  const first = text.indexOf(fragment);
  return !!fragment.trim() && first !== -1 && text.indexOf(fragment, first + 1) < 0;
}

/** Match the complete selection in-order. Scores and isolated keywords
 * are only for manual choices and can never authorize an automatic anchor. */
export function locateSuggestion(
  source: string,
  selectedText: string,
): SuggestionAnchor | "ambiguous" | undefined {
  if (!selectedText || selectedText.length > 4096) return;
  const target = words(selectedText);
  if (!target.some((token) => /\p{L}/u.test(token))) return;
  let hit: SuggestionAnchor | undefined;
  const printed = words(selectedText, true);
  let exactHyphens = false,
    ambiguous = false;
  // A selection may straddle sentence boundaries. Retain only the trailing
  // sentences still needed to cover this many words. Never cross a comment,
  // paragraph break, heading or environment boundary.
  const previous: { start: number; end: number; tokens: string[] }[] = [];
  let count = 0;
  for (const sentence of sentences(source)) {
    if (
      previous.length &&
      !/^[^\S\r\n]*(?:\r?\n[^\S\r\n]*)?$/.test(source.slice(previous.at(-1)!.end, sentence.start))
    ) {
      previous.length = 0;
      count = 0;
    }
    const tokens = words(sentence.originalLatex);
    previous.push({ start: sentence.start, end: sentence.end, tokens });
    count += tokens.length;
    let span = tokens;
    for (let i = previous.length - 1; i >= 0; i--) {
      const start = previous[i].start;
      if (sentence.end - start > 4096) break;
      if (i < previous.length - 1) span = previous[i].tokens.concat(span);
      if (matches(span, target, false, tokens.length)) {
        const anchor = boundedSpan(source.slice(start, sentence.end), start, true);
        if (!anchor) break;
        // Removing line-break hyphens is a fallback. A different word in
        // another paragraph may have a literal hyphen in the same position.
        const sameHyphens = matches(words(anchor.originalLatex, true), printed);
        if (!hit || (!exactHyphens && sameHyphens)) {
          hit = anchor;
          exactHyphens = sameHyphens;
          ambiguous = false;
        } else if (exactHyphens === sameHyphens) {
          if (exactHyphens) return "ambiguous";
          ambiguous = true;
        }
        break;
      }
    }
    while (previous.length && (count - previous[0].tokens.length >= target.length - 1 || previous.length > 8))
      count -= previous.shift()!.tokens.length;
  }
  return hit && (ambiguous || !unique(source, hit.originalLatex)) ? "ambiguous" : hit;
}

// Reverse navigation uses the current editor buffer, including unsaved edits.
// Try the complete sentence first to distinguish repeated selected phrases.
// A mismatch never falls back to an arbitrary hit for a single keyword.
export function locatePdfSentences<T extends { text: string }>(
  excerpt: string,
  start: number,
  end: number,
  printed: T[],
): T[] {
  const selected = excerpt.slice(start, end).trim();
  const caret = selected ? excerpt.indexOf(selected, start) : start;
  let full = "";
  for (const sentence of sentences(excerpt)) {
    if (sentence.start > caret) break;
    if (sentence.end >= caret) {
      full = sentence.originalLatex;
      if (sentence.end > caret) break;
    }
  }
  const whole = words(full);
  const partial = words(selected);
  const hyphenated = words(full, true);
  if (!(whole.length || partial.length)) return [];
  let best = 0;
  const hits: T[] = [];
  for (const row of printed) {
    const tokens = words(row.text);
    if (!tokens.length) continue;
    // In reverse lookup it is the *needle* which carries \ref and \cite.
    const contains = (needle: string[]) => matches(tokens, needle, false, tokens.length, true);
    let score = 0;
    if (contains(whole)) {
      score = tokens.length === whole.length ? 4 : 2;
      // Prefer matching literal hyphens to a match produced by joining
      // potential line breaks. An exact duplicate still remains ambiguous.
      const literal = words(row.text, true);
      if (matches(literal, hyphenated, false, literal.length, true)) score++;
    } else if (contains(partial)) score = 1;
    if (score > best) {
      best = score;
      hits.length = 0;
    }
    if (score && score === best && hits.length < 8) hits.push(row);
  }
  return hits;
}

export type NavigationMatchKind = "prose" | "heading" | "caption" | "formula";
export type LocalizationConfidence = "high" | "medium" | "low";

export interface StructuredNavigationMatch extends SuggestionAnchor {
  matchKind: Exclude<NavigationMatchKind, "prose">;
  confidence: LocalizationConfidence;
  confidenceScore: number;
  reason: string;
}

const MATH_SYMBOL_MAP: Record<string, string> = {
  "\\alpha": "α",
  "\\beta": "β",
  "\\gamma": "γ",
  "\\delta": "δ",
  "\\epsilon": "ε",
  "\\varepsilon": "ε",
  "\\theta": "θ",
  "\\lambda": "λ",
  "\\mu": "μ",
  "\\pi": "π",
  "\\sigma": "σ",
  "\\tau": "τ",
  "\\phi": "φ",
  "\\omega": "ω",
  "\\Delta": "Δ",
  "\\Sigma": "Σ",
  "\\Omega": "Ω",
  "\\sum": "∑",
  "\\prod": "∏",
  "\\int": "∫",
  "\\infty": "∞",
  "\\pm": "±",
  "\\times": "×",
  "\\cdot": "·",
  "\\leq": "≤",
  "\\le": "≤",
  "\\geq": "≥",
  "\\ge": "≥",
  "\\neq": "≠",
  "\\approx": "≈",
  "\\in": "∈",
  "\\subset": "⊂",
  "\\rightarrow": "→",
  "\\to": "→",
};

function normalizeFormulaTokens(raw: string): string[] {
  let s = raw
    .replace(/(?<!\\)%[^\r\n]*/g, " ")
    .replace(/\\label\{[^{}]*\}/g, " ")
    .replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|textstyle|quad|qquad|nonumber|notag)\b/g, " ")
    .replace(/\\(?:text|mathrm|mathbf|mathit|mathcal|mathbb|operatorname)\{([^{}]*)\}/g, "$1")
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "$1 / $2")
    .replace(/\\[a-zA-Z]+/g, (m) => MATH_SYMBOL_MAP[m] ?? m)
    .replace(/[−–—]/g, "-")
    .replace(/\(\s*\d+(?:\.\d+)?\s*\)\s*$/g, "") // strip trailing equation number like "(1)"
    .replace(/[\{\}$^_~\\]/g, " ")
    .normalize("NFKC");
  return Array.from(
    s.matchAll(/[α-ωΑ-Ω∑∏∫∞±×·≤≥≠≈∈⊂→=<>+\-*/]|[A-Za-z]+|\d+(?:\.\d+)?|\p{Script=Han}/gu),
    (m) => m[0].toLowerCase(),
  );
}

function readBraceArg(source: string, openBraceIndex: number): { end: number; inner: string } | null {
  if (source[openBraceIndex] !== "{") return null;
  let depth = 1;
  for (let i = openBraceIndex + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { end: i + 1, inner: source.slice(openBraceIndex + 1, i) };
    }
  }
  return null;
}

function stripHeadingNumberPrefix(text: string): string {
  return text
    .trim()
    .replace(/^(?:(?:section|chapter|sec\.?)\s+)?(?:\d+(?:\.\d+)*|[A-Z]|[IVX]+)\.?[\s:：]+/i, "")
    .replace(/^第[一二三四五六七八九十\d]+[章节节部分]\s*/, "")
    .trim();
}

function stripCaptionPrefix(text: string): string {
  return text
    .trim()
    .replace(/^(?:(?:Fig(?:ure)?s?\.?|Table|Tab\.?|图|表)\s*\d+(?:\.\d+)?[a-zA-Z]?\s*[:：.\-–—]\s*)/i, "")
    .trim();
}

/**
 * Read-only structural navigation matcher for headings (\section), captions (\caption),
 * and display formulas (\begin{equation/align}, \[...\]) when normal prose sentence matching
 * yields no hits. Strictly preserves numeric/symbol fidelity and never authorizes automatic writes.
 */
export function locateStructuredNavigationChoices(
  source: string,
  selectedText: string,
): StructuredNavigationMatch[] {
  const trimmed = selectedText.trim();
  if (!trimmed || trimmed.length > 4096) return [];
  const results: StructuredNavigationMatch[] = [];
  const seenStarts = new Set<number>();

  // 1. Section / Chapter / Paragraph Headings
  const headingStripped = stripHeadingNumberPrefix(trimmed);
  const headingTarget = words(headingStripped || trimmed);
  if (headingTarget.length > 0 && headingTarget.length <= 24) {
    const headingRe = /\\(?:chapter|(?:sub)*section|paragraph)\*?(?:\[[^\]]*\])?\s*\{/g;
    for (const m of source.matchAll(headingRe)) {
      const openIdx = m.index + m[0].length - 1;
      const arg = readBraceArg(source, openIdx);
      if (!arg) continue;
      const innerTokens = words(arg.inner);
      if (!innerTokens.length) continue;
      const exact = matches(innerTokens, headingTarget, true);
      const contained = !exact && headingTarget.length >= 2 && matches(innerTokens, headingTarget, false);
      if (exact || contained) {
        const start = m.index;
        if (!seenStarts.has(start)) {
          seenStarts.add(start);
          results.push({
            start,
            end: arg.end,
            originalLatex: source.slice(start, arg.end),
            matchKind: "heading",
            confidence: exact ? "high" : "medium",
            confidenceScore: exact ? 92 : 74,
            reason: exact ? "章节标题精确匹配（含自动编号去除）" : "章节标题片段匹配",
          });
        }
      }
    }
  }

  // 2. Figure / Table Captions (brace-balanced, tolerating leading "Fig. 1:" / "Table 2:" / "图 1：")
  const captionStripped = stripCaptionPrefix(trimmed);
  const captionTarget = words(captionStripped);
  const hadCaptionPrefix = captionStripped !== trimmed;
  if (captionTarget.length >= 2) {
    const capRe = /\\caption\*?(?:\[[^\]]*\])?\s*\{/g;
    for (const m of source.matchAll(capRe)) {
      const openIdx = m.index + m[0].length - 1;
      const arg = readBraceArg(source, openIdx);
      if (!arg) continue;
      const innerTokens = words(arg.inner);
      if (!innerTokens.length) continue;
      if (matches(innerTokens, captionTarget, false)) {
        const exact = innerTokens.length === captionTarget.length;
        const start = m.index;
        if (!seenStarts.has(start)) {
          seenStarts.add(start);
          results.push({
            start,
            end: arg.end,
            originalLatex: source.slice(start, arg.end),
            matchKind: "caption",
            confidence: exact || hadCaptionPrefix ? "high" : "medium",
            confidenceScore: exact ? 94 : hadCaptionPrefix ? 88 : 78,
            reason: hadCaptionPrefix ? "图表题注匹配（自动识别图/表编号前缀）" : "图表题注内容匹配",
          });
        }
      }
    }
  }

  // 3. Display Formulas (\begin{equation*?}, \begin{align*?}, \[...\], $$...$$)
  const hasMathCue = /[=<>≤≥≠≈±×·∑∏∫α-ωΑ-Ω+\-*/]/.test(trimmed);
  const formulaTarget = normalizeFormulaTokens(trimmed);
  if (hasMathCue && formulaTarget.length >= 3) {
    const envRe =
      /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}([\s\S]*?)\\end\{\1\}|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g;
    for (const m of source.matchAll(envRe)) {
      const body = m[2] ?? m[3] ?? m[4] ?? "";
      const bodyTokens = normalizeFormulaTokens(body);
      if (!bodyTokens.length) continue;
      // Require exact token subsequence match (preserves every number, operator & variable)
      let matched = false;
      for (let i = 0; i <= bodyTokens.length - formulaTarget.length; i++) {
        let ok = true;
        for (let j = 0; j < formulaTarget.length; j++) {
          if (bodyTokens[i + j] !== formulaTarget[j]) {
            ok = false;
            break;
          }
        }
        if (ok) {
          matched = true;
          break;
        }
      }
      if (matched) {
        const start = m.index;
        if (!seenStarts.has(start)) {
          seenStarts.add(start);
          const exact = bodyTokens.length === formulaTarget.length;
          results.push({
            start,
            end: start + m[0].length,
            originalLatex: m[0],
            matchKind: "formula",
            confidence: exact ? "high" : "medium",
            confidenceScore: exact ? 90 : 76,
            reason: exact ? "数学公式环境精确匹配" : "数学公式片段匹配，请人工确认位置",
          });
        }
      }
    }
  }

  results.sort((a, b) => b.confidenceScore - a.confidenceScore || a.start - b.start);
  return results.slice(0, 8);
}

/**
 * Reverse jump (Editor -> PDF) with structural fallback (heading / caption / formula)
 * and confidence metadata, while keeping `locatePdfSentences` output shape unchanged.
 */
export function locatePdfSentencesWithConfidence<T extends { text: string }>(
  excerpt: string,
  start: number,
  end: number,
  printed: T[],
): {
  choices: Array<
    T & {
      matchKind: NavigationMatchKind;
      confidence: LocalizationConfidence;
      confidenceScore: number;
      reason: string;
    }
  >;
  ambiguous: boolean;
  confidence: LocalizationConfidence | "none";
  matchKind: NavigationMatchKind | "none";
} {
  const direct = locatePdfSentences(excerpt, start, end, printed);
  if (direct.length > 0) {
    const ambiguous = direct.length > 1;
    const confidence: LocalizationConfidence = ambiguous ? "medium" : "high";
    return {
      choices: direct.map((row) => ({
        ...row,
        matchKind: "prose" as const,
        confidence,
        confidenceScore: ambiguous ? 65 : 96,
        reason: ambiguous ? "PDF 中存在多处同形句，请人工选择目标页" : "正文整句精确对齐",
      })),
      ambiguous,
      confidence,
      matchKind: "prose",
    };
  }

  const caret = Math.max(0, Math.min(start, excerpt.length));
  // Check if cursor is inside a \section{...}, \caption{...}, or display formula in excerpt
  const checkHeading = () => {
    const re = /\\(?:chapter|(?:sub)*section|paragraph)\*?(?:\[[^\]]*\])?\s*\{/g;
    for (const m of excerpt.matchAll(re)) {
      const arg = readBraceArg(excerpt, m.index + m[0].length - 1);
      if (!arg) continue;
      if (caret >= m.index && caret <= arg.end) {
        const target = words(arg.inner);
        if (!target.length) return [];
        return printed.filter((row) => matches(words(stripHeadingNumberPrefix(row.text)), target, true));
      }
    }
    return [];
  };

  const checkCaption = () => {
    const re = /\\caption\*?(?:\[[^\]]*\])?\s*\{/g;
    for (const m of excerpt.matchAll(re)) {
      const arg = readBraceArg(excerpt, m.index + m[0].length - 1);
      if (!arg) continue;
      if (caret >= m.index && caret <= arg.end) {
        const target = words(arg.inner);
        if (target.length < 2) return [];
        return printed.filter((row) => {
          const tokens = words(stripCaptionPrefix(row.text));
          return matches(tokens, target, false, tokens.length, true);
        });
      }
    }
    return [];
  };

  const checkFormula = () => {
    const re =
      /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}([\s\S]*?)\\end\{\1\}|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$/g;
    for (const m of excerpt.matchAll(re)) {
      const mEnd = m.index + m[0].length;
      if (caret >= m.index && caret <= mEnd) {
        const target = normalizeFormulaTokens(m[2] ?? m[3] ?? m[4] ?? "");
        if (target.length < 3) return [];
        return printed.filter((row) => {
          const rowTokens = normalizeFormulaTokens(row.text);
          if (rowTokens.length < target.length) return false;
          for (let i = 0; i <= rowTokens.length - target.length; i++) {
            if (target.every((tok, j) => rowTokens[i + j] === tok)) return true;
          }
          return false;
        });
      }
    }
    return [];
  };

  for (const [kind, hits, label] of [
    ["heading", checkHeading(), "章节标题匹配"] as const,
    ["caption", checkCaption(), "图表题注匹配"] as const,
    ["formula", checkFormula(), "数学公式匹配"] as const,
  ]) {
    if (hits.length > 0) {
      const capped = hits.slice(0, 8);
      const ambiguous = capped.length > 1;
      const confidence: LocalizationConfidence = ambiguous ? "medium" : "high";
      return {
        choices: capped.map((row) => ({
          ...row,
          matchKind: kind,
          confidence,
          confidenceScore: ambiguous ? 68 : 90,
          reason: ambiguous ? `${label}（多处候选，请确认）` : label,
        })),
        ambiguous,
        confidence,
        matchKind: kind,
      };
    }
  }

  return { choices: [], ambiguous: false, confidence: "none", matchKind: "none" };
}

export function findSuggestionChoices(
  source: string,
  selectedText: string,
  navigation = false,
): SuggestionAnchor[] {
  const target = words(selectedText);
  const terms = new Set(target.filter((w) => w.length >= 3 || /\p{Script=Han}|\d/u.test(w)));
  const ranked: { sentence: SuggestionAnchor; score: number }[] = [];
  for (const raw of sentences(source)) {
    const sentence = boundedSpan(raw.originalLatex, raw.start, true);
    if (!sentence) continue;
    const tokens = words(sentence.originalLatex);
    let score = matches(tokens, target) ? 10_000 : 0;
    if (navigation && !score) continue;
    if (!score) for (const t of new Set(tokens)) if (terms.has(t)) score += Math.min(t.length, 12);
    if (score <= (ranked[4]?.score ?? 0)) continue;
    if (!navigation && ranked.some((r) => r.sentence.originalLatex === sentence.originalLatex)) continue;
    ranked.push({ sentence, score });
    ranked.sort((a, b) => b.score - a.score);
    ranked.length = Math.min(5, ranked.length);
  }
  return ranked.map((r) => r.sentence);
}

/** Resolve only against candidates that were actually sent. The reply
 * never supplies a path, version or original text for the editor to trust. */
export function resolveSuggestionSource(candidates: Candidate[], selectedText: string, model: Reply) {
  const fail = (): never => {
    throw new AppError(422, "无法唯一核对原句，请选中对应的完整句子后重试。");
  };
  const id = model.sourceId?.trim();
  const file = model.targetTexFile?.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const original = model.originalLatex?.replace(/\r\n?/g, "\n").trim();
  const hits = [];
  for (const [index, c] of candidates.entries()) {
    if ((id && id !== "S" + (index + 1)) || (file && file !== c.file)) continue;
    let anchor = c.anchor;
    if (anchor) {
      if (!id && !original) continue;
      if (original && anchor !== original && !matches(words(anchor), words(original), true)) continue;
    } else {
      if (!original) continue;
      if (unique(c.snippet, original)) anchor = original;
      else {
        const hit = locateSuggestion(c.snippet, original);
        if (!hit || hit === "ambiguous" || !matches(words(hit.originalLatex), words(original), true))
          continue;
        anchor = hit.originalLatex;
      }
      if (!matches(words(anchor), words(selectedText))) continue;
    }
    if (!balanced(anchor) || !unique(c.snippet, anchor)) continue;
    if (original?.match(command)?.some((key) => !anchor.includes(key))) continue;
    hits.push({ targetTexFile: c.file, originalLatex: anchor, version: c.version });
  }
  return hits.length === 1 ? hits[0] : fail();
}

const SCIENTIFIC_UNITS = new Set([
  "%",
  "\\%",
  "ns",
  "us",
  "µs",
  "μs",
  "ms",
  "s",
  "sec",
  "secs",
  "min",
  "mins",
  "h",
  "hr",
  "hrs",
  "d",
  "wk",
  "mo",
  "yr",
  "yrs",
  "Hz",
  "kHz",
  "MHz",
  "GHz",
  "THz",
  "fps",
  "FPS",
  "bps",
  "kbps",
  "Mbps",
  "Gbps",
  "nm",
  "um",
  "µm",
  "μm",
  "mm",
  "cm",
  "dm",
  "m",
  "km",
  "Å",
  "uL",
  "µL",
  "μL",
  "mL",
  "ml",
  "L",
  "pg",
  "ng",
  "ug",
  "µg",
  "μg",
  "mg",
  "g",
  "kg",
  "Da",
  "kDa",
  "MDa",
  "pM",
  "nM",
  "uM",
  "µM",
  "μM",
  "mM",
  "M",
  "mol",
  "mmol",
  "µmol",
  "μmol",
  "Gy",
  "mGy",
  "Sv",
  "mSv",
  "IU",
  "bit",
  "bits",
  "B",
  "KB",
  "KiB",
  "MB",
  "MiB",
  "GB",
  "GiB",
  "TB",
  "TiB",
  "FLOPs",
  "MFLOPs",
  "GFLOPs",
  "TFLOPs",
  "MACs",
  "GMACs",
  "V",
  "mV",
  "kV",
  "A",
  "mA",
  "uA",
  "µA",
  "W",
  "mW",
  "kW",
  "MW",
  "J",
  "kJ",
  "eV",
  "keV",
  "MeV",
  "Pa",
  "kPa",
  "MPa",
  "bar",
  "mmHg",
  "K",
  "°C",
  "°F",
  "deg",
  "rad",
  "dB",
  "ppm",
  "ppb",
  "dpi",
  "ppi",
  "px",
  "pt",
  "bp",
  "pp",
]);

const ATTRIBUTION_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "with",
  "by",
  "from",
  "as",
  "into",
  "over",
  "under",
  "between",
  "among",
  "through",
  "during",
  "within",
  "and",
  "or",
  "but",
  "while",
  "whereas",
  "whilst",
  "versus",
  "vs",
  "compared",
  "than",
  "respectively",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "has",
  "have",
  "had",
  "do",
  "does",
  "did",
  "can",
  "could",
  "may",
  "might",
  "will",
  "would",
  "shall",
  "should",
  "must",
  "we",
  "our",
  "this",
  "that",
  "these",
  "those",
  "their",
  "its",
  "it",
  "they",
  "them",
  "which",
  "who",
  "where",
  "when",
  "both",
  "all",
  "scored",
  "score",
  "scores",
  "achieved",
  "achieve",
  "achieves",
  "obtained",
  "obtain",
  "obtains",
  "reached",
  "reach",
  "reaches",
  "attained",
  "attain",
  "attains",
  "yielded",
  "yield",
  "yields",
  "showed",
  "show",
  "shows",
  "gave",
  "give",
  "gives",
  "got",
  "get",
  "gets",
  "using",
  "used",
  "use",
  "uses",
  "examine",
  "examined",
  "examines",
  "report",
  "reported",
  "reports",
  "observe",
  "observed",
  "observes",
  "demonstrate",
  "demonstrated",
  "demonstrates",
]);

function stripLineComments(text: string): string {
  return text.replace(/(?<!\\)%[^\r\n]*/g, "");
}

function checkMathAndEnvBalance(text: string): string | null {
  const clean = stripLineComments(text);
  if (!balanced(clean)) return "替换文本存在未闭合或不匹配的花括号 {}";

  const mathStack: string[] = [];
  const mathTokens = clean.match(/(?<!\\)\$\$|(?<!\\)\$|\\\(|\\\)|\\\[|\\\]/g) ?? [];
  for (const tok of mathTokens) {
    if (tok === "$$" || tok === "$") {
      if (mathStack.at(-1) === tok) mathStack.pop();
      else mathStack.push(tok);
    } else if (tok === "\\(" || tok === "\\[") {
      mathStack.push(tok);
    } else if (tok === "\\)") {
      if (mathStack.at(-1) !== "\\(") return "替换文本存在不匹配的数学公式分隔符 \\(...\\)";
      mathStack.pop();
    } else if (tok === "\\]") {
      if (mathStack.at(-1) !== "\\[") return "替换文本存在不匹配的数学公式分隔符 \\[...\\]";
      mathStack.pop();
    }
  }
  if (mathStack.length > 0) return "替换文本存在未闭合的数学公式分隔符 " + mathStack.at(-1);

  const envStack: string[] = [];
  for (const m of clean.matchAll(/\\(begin|end)\{([^{}]+)\}/g)) {
    const kind = m[1];
    const name = m[2].trim();
    if (kind === "begin") envStack.push(name);
    else if (envStack.at(-1) === name) envStack.pop();
    else return `替换文本存在不匹配的 LaTeX 环境 \\end{${name}}`;
  }
  if (envStack.length > 0) return `替换文本存在未闭合的 LaTeX 环境 \\begin{${envStack.at(-1)}}`;
  return null;
}

function normalizeUnitToken(rawUnit: string | undefined): string {
  if (!rawUnit) return "";
  let u = rawUnit.trim();
  const wrapped = u.match(/^\\(?:text|mathrm)\{([^{}]+)\}$/);
  if (wrapped) u = wrapped[1].trim();
  if (u === "\\%" || u === "%") return "%";
  if (SCIENTIFIC_UNITS.has(u)) return u;
  if (u.includes("/")) {
    const parts = u.split("/");
    if (
      parts.length === 2 &&
      (SCIENTIFIC_UNITS.has(parts[0]) || /^(?:img|imgs|samples|tokens|frames|ops|items)$/i.test(parts[0])) &&
      (SCIENTIFIC_UNITS.has(parts[1].replace(/\^[0-9]+|[²³]/g, "")) || /^[0-9²³^]+$/.test(parts[1]))
    ) {
      return u;
    }
  }
  return "";
}

function extractNumbersWithUnits(
  text: string,
): Array<{ num: string; unit: string; index: number; end: number }> {
  const masked = stripLineComments(text).replace(command, (m) => " ".repeat(m.length));
  const out: Array<{ num: string; unit: string; index: number; end: number }> = [];
  const siSpans: Array<[number, number]> = [];
  for (const m of masked.matchAll(/\\(?:SI|qty)\{([^{}]+)\}\{([^{}]+)\}/g)) {
    const num = m[1].trim().replace(/^[−]/, "-").replace(/\{,\}/g, ",");
    const unit = m[2].trim();
    out.push({ num, unit, index: m.index, end: m.index + m[0].length });
    siSpans.push([m.index, m.index + m[0].length]);
  }
  const re =
    /(?<![A-Za-z0-9_\\])([+-−]?(?:\d+(?:(?:\{,\}|[,.])\d+)*|\.\d+)(?:[Ee][+-−]?\d+)?)(?:(?:~|\\,|\\;|\\\s|\s)*(\\%|%|°[CF]|µ[A-Za-z]+|μ[A-Za-z]+|\\(?:text|mathrm)\{[^{}]+\}|[A-Za-zÅ]+(?:\/[A-Za-z0-9²³^]+)?))?/g;
  for (const m of masked.matchAll(re)) {
    const idx = m.index;
    if (siSpans.some(([s, e]) => idx >= s && idx < e)) continue;
    const rawNum = m[1]
      .replace(/^[−]/, "-")
      .replace(/([Ee])[−]/, "$1-")
      .replace(/\{,\}/g, ",");
    const unit = normalizeUnitToken(m[2]);
    const end = idx + m[1].length + (unit ? m[0].length - m[1].length : 0);
    out.push({ num: rawNum, unit, index: idx, end });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

function extractPanelDesignators(text: string): string[] {
  const clean = stripLineComments(text);
  const panels: string[] = [];
  for (const m of clean.matchAll(
    /\\(?:ref|subref|[cC]ref|autoref)\*?\{([^{}]*)\}(?:~|\\,|\s)*(?:\(([a-zA-Z])\)|\[([a-zA-Z])\]|\\(?:textbf|textit)\{([a-zA-Z])\}|([a-zA-Z])\b)/g,
  )) {
    const letter = m[2] || m[3] || m[4] || m[5] || "";
    panels.push(`ref:${m[1]}:${letter}`);
  }
  const withoutMacros = clean.replace(command, " ");
  for (const m of withoutMacros.matchAll(
    /\b(?:Fig(?:ure)?s?\.?|图)\s*~?\s*(\d+)\s*(?:\(([a-zA-Z])\)|([a-zA-Z])\b)/gi,
  )) {
    const letter = m[2] || m[3] || "";
    panels.push(`fig:${m[1]}:${letter}`);
  }
  return panels.sort();
}

function extractMathAndRelations(text: string): string[] {
  const clean = stripLineComments(text).replace(command, " ");
  const mathSpans =
    clean.match(/(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?:\\\$|[^$])*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g) ?? [];
  const normalizedMath = mathSpans.map((s) => s.replace(/\s+/g, " ").replace(/−/g, "-"));
  const rest = clean.replace(
    /(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?:\\\$|[^$])*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g,
    " ",
  );
  const relations =
    rest.match(/(?:<=|>=|!=|≤|≥|≠|<|>|\\(?:leq?|geq?|neq)\b)/g)?.map((r) =>
      r
        .replace(/^\\leq?$/, "<=")
        .replace(/^\\geq?$/, ">=")
        .replace(/^\\neq$/, "!=")
        .replace("≤", "<=")
        .replace("≥", ">=")
        .replace("≠", "!="),
    ) ?? [];
  return [...normalizedMath, ...relations].sort();
}

function extractEntityTokens(segment: string): string[] {
  const tokens: string[] = [];
  for (const m of segment.matchAll(/\p{Script=Han}{2,}|[A-Za-z][A-Za-z0-9_-]*/gu)) {
    const raw = m[0];
    if (raw.length === 1) {
      if (raw >= "A" && raw <= "Z") tokens.push(raw);
      continue;
    }
    const lower = raw.toLowerCase();
    if (ATTRIBUTION_STOPWORDS.has(lower)) continue;
    tokens.push(lower);
  }
  return [...new Set(tokens)];
}

function buildDiscriminativeBindings(
  text: string,
  targets: Array<{ value: string; start: number; end: number }>,
): Map<string, string> {
  const result = new Map<string, string>();
  if (targets.length < 2 || new Set(targets.map((t) => t.value)).size < 2) return result;

  if (/\brespectively\b|分别为|分别是/i.test(text)) {
    const firstTargetStart = targets[0].start;
    const prefixEntities = extractEntityTokens(text.slice(0, firstTargetStart));
    if (prefixEntities.length === targets.length && new Set(prefixEntities).size === prefixEntities.length) {
      prefixEntities.forEach((ent, idx) => result.set(ent, targets[idx].value));
      return result;
    }
  }

  // Split text into segments around clause/conjunction boundaries or target boundaries
  const sepRe =
    /(?:\s*[,;，；。.]\s*|\s+\b(?:and|but|while|whereas|whilst|versus|vs\.?|compared\s+(?:with|to))\b\s+|\s+(?:以及|而|但|相比|对比)\s+)/gi;
  const rawBounds: Array<[number, number]> = [];
  let last = 0;
  for (const m of text.matchAll(sepRe)) {
    // Do not split inside numbers like 1,500
    const prevCh = text[m.index - 1] ?? "";
    const nextCh = text[m.index + m[0].length] ?? "";
    if (m[0].trim() === "," && /\d/.test(prevCh) && /\d/.test(nextCh)) continue;
    rawBounds.push([last, m.index]);
    last = m.index + m[0].length;
  }
  rawBounds.push([last, text.length]);

  const segments: Array<{ entities: string[]; value: string }> = [];
  for (const [segStart, segEnd] of rawBounds) {
    const segTargets = targets.filter((t) => t.start >= segStart && t.start < segEnd);
    if (!segTargets.length) continue;
    if (segTargets.length === 1) {
      const beforeTarget = text.slice(segStart, segTargets[0].start);
      const afterTarget = text.slice(segTargets[0].end, segEnd);
      segments.push({
        entities: extractEntityTokens(beforeTarget + " " + afterTarget),
        value: segTargets[0].value,
      });
    } else {
      let cursor = segStart;
      for (const t of segTargets) {
        segments.push({
          entities: extractEntityTokens(text.slice(cursor, t.start)),
          value: t.value,
        });
        cursor = t.end;
      }
    }
  }

  if (segments.length < 2) return result;
  const tokenFreq = new Map<string, Set<string>>();
  for (const seg of segments) {
    for (const ent of seg.entities) {
      const vals = tokenFreq.get(ent) ?? new Set<string>();
      vals.add(seg.value);
      tokenFreq.set(ent, vals);
    }
  }
  for (const [ent, vals] of tokenFreq) {
    if (vals.size === 1) {
      // Discriminative only if ent does not appear in every segment
      const segHits = segments.filter((s) => s.entities.includes(ent)).length;
      if (segHits < segments.length) {
        result.set(ent, [...vals][0]);
      }
    }
  }
  return result;
}

function hasAttributionSwap(
  origText: string,
  replText: string,
  origTargets: Array<{ value: string; start: number; end: number }>,
  replTargets: Array<{ value: string; start: number; end: number }>,
): boolean {
  const origMap = buildDiscriminativeBindings(origText, origTargets);
  const replMap = buildDiscriminativeBindings(replText, replTargets);
  if (!origMap.size || !replMap.size) return false;
  const origValues = new Set(origMap.values());
  for (const [ent, origVal] of origMap) {
    const replVal = replMap.get(ent);
    if (replVal !== undefined && replVal !== origVal && origValues.has(replVal)) {
      return true;
    }
  }
  return false;
}

function hasNegationFlip(original: string, replacement: string): boolean {
  const clean = (s: string) =>
    stripLineComments(s)
      .replace(command, " ")
      .replace(/\bnot\s+only\b/gi, " ")
      .replace(/不仅/g, " ");
  const a = clean(original);
  const b = clean(replacement);
  const negEn =
    /\b(?:not|no|never|neither|nor|none|without|cannot|can't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|won't|wouldn't|couldn't|shouldn't|haven't|hasn't|hadn't|fail(?:s|ed|ing)?\s+to|lack(?:s|ed|ing)?)\b/gi;
  const negZh = /不显著|无显著|未见|未能|并非|并不|不一致|不相关|无关|没有/g;
  const countA = (a.match(negEn)?.length ?? 0) + (a.match(negZh)?.length ?? 0);
  const countB = (b.match(negEn)?.length ?? 0) + (b.match(negZh)?.length ?? 0);

  const wordsA = new Set(a.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  const wordsB = new Set(b.toLowerCase().match(/[a-z]{4,}/g) ?? []);
  let antonymPrefixFlips = 0;
  const checkPrefix = (fromSet: Set<string>, toSet: Set<string>) => {
    for (const w of fromSet) {
      const m = w.match(/^(?:non|un|in|im|ir|il|a)([a-z]{5,})$/);
      if (m && toSet.has(m[1]) && !fromSet.has(m[1])) antonymPrefixFlips++;
    }
  };
  checkPrefix(wordsA, wordsB);
  checkPrefix(wordsB, wordsA);

  return (
    (countA + antonymPrefixFlips) % 2 !== countB % 2 ||
    (countA > 0 !== countB > 0 && antonymPrefixFlips === 0)
  );
}

function hasComparativeDirectionFlip(original: string, replacement: string): boolean {
  const clean = (s: string) => stripLineComments(s).replace(command, " ");
  const upRe =
    /\b(?:higher|greater|larger|faster|better|stronger|outperform(?:s|ed|ing)?|exceed(?:s|ed|ing)?|surpass(?:es|ed|ing)?|superior)\b|高于|大于|优于|快于|强于/gi;
  const downRe =
    /\b(?:lower|smaller|slower|worse|weaker|underperform(?:s|ed|ing)?|inferior)\b|低于|小于|劣于|慢于|弱于/gi;
  const a = clean(original);
  const b = clean(replacement);
  const aUp = a.match(upRe)?.length ?? 0;
  const aDown = a.match(downRe)?.length ?? 0;
  const bUp = b.match(upRe)?.length ?? 0;
  const bDown = b.match(downRe)?.length ?? 0;
  return (
    (aUp > 0 && aDown === 0 && bDown > 0 && bUp === 0) || (aDown > 0 && aUp === 0 && bUp > 0 && bDown === 0)
  );
}

export interface FactAnalysisResult {
  ok: boolean;
  structuralError: string | null;
  reasons: string[];
}

export function analyzeFactChanges(original: string, replacement: string): FactAnalysisResult {
  const origStruct = checkMathAndEnvBalance(original);
  const replStruct = checkMathAndEnvBalance(replacement);
  if (!origStruct && replStruct) {
    return { ok: false, structuralError: replStruct, reasons: [replStruct] };
  }
  if (!balanced(replacement)) {
    const msg = "替换文本存在未闭合的花括号 {}";
    return { ok: false, structuralError: msg, reasons: [msg] };
  }

  const reasons: string[] = [];
  const origClean = stripLineComments(original);
  const replClean = stripLineComments(replacement);

  const origMacros = (origClean.match(command) ?? []).sort().join("\n");
  const replMacros = (replClean.match(command) ?? []).sort().join("\n");
  if (origMacros !== replMacros) {
    reasons.push("引文、交叉引用或标签变化");
  }

  const origPanels = extractPanelDesignators(original).join("\n");
  const replPanels = extractPanelDesignators(replacement).join("\n");
  if (origPanels !== replPanels) {
    reasons.push("图号或子图编号变化");
  }

  const origMath = extractMathAndRelations(original).join("\n");
  const replMath = extractMathAndRelations(replacement).join("\n");
  if (origMath !== replMath) {
    reasons.push("数学表达式或比较不等式变化");
  }

  const origNums = extractNumbersWithUnits(original);
  const replNums = extractNumbersWithUnits(replacement);
  const origNumVals = origNums
    .map((x) => x.num)
    .sort()
    .join("\n");
  const replNumVals = replNums
    .map((x) => x.num)
    .sort()
    .join("\n");
  if (origNumVals !== replNumVals) {
    reasons.push("数值、正负号或数字格式变化");
  } else {
    const origNumUnits = origNums
      .map((x) => `${x.num}|${x.unit}`)
      .sort()
      .join("\n");
    const replNumUnits = replNums
      .map((x) => `${x.num}|${x.unit}`)
      .sort()
      .join("\n");
    if (origNumUnits !== replNumUnits) {
      reasons.push("数值对应的计量单位变化");
    }
  }

  if (
    origNumVals === replNumVals &&
    origNums.length >= 2 &&
    hasAttributionSwap(
      origClean.replace(command, (m) => " ".repeat(m.length)),
      replClean.replace(command, (m) => " ".repeat(m.length)),
      origNums.map((n) => ({ value: `${n.num}|${n.unit}`, start: n.index, end: n.end })),
      replNums.map((n) => ({ value: `${n.num}|${n.unit}`, start: n.index, end: n.end })),
    )
  ) {
    reasons.push("主体与实验数值的归属关系变化");
  }

  const extractCiteTargets = (s: string) =>
    Array.from(s.matchAll(/\\[a-zA-Z]*cite\w*\*?(?:\[[^\]]*\])*\{[^{}]*\}/gi), (m) => ({
      value: m[0],
      start: m.index,
      end: m.index + m[0].length,
    }));
  const origCites = extractCiteTargets(origClean);
  const replCites = extractCiteTargets(replClean);
  if (
    origMacros === replMacros &&
    origCites.length >= 2 &&
    hasAttributionSwap(origClean, replClean, origCites, replCites)
  ) {
    reasons.push("命题与引文的归属关系变化");
  }

  const negFlipped = hasNegationFlip(original, replacement);
  if (negFlipped) {
    reasons.push("否定词或科研结论极性变化");
  } else if (hasComparativeDirectionFlip(original, replacement)) {
    reasons.push("比较方向变化");
  }

  return {
    ok: reasons.length === 0,
    structuralError: null,
    reasons,
  };
}

function protectedParts(text: string) {
  const macros = text.match(command) ?? [];
  const panels =
    text.match(
      /\\(?:ref|subref|[cC]ref|autoref)\*?\{[^{}]*\}(?:~|\\,)?(?:[a-zA-Z]\b|\([a-zA-Z]\)|\[[a-zA-Z]\]|\\(?:textbf|textit)\{[a-zA-Z]\})/g,
    ) ?? [];
  const rest = text.replace(command, " ");
  const math =
    rest.match(/(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?:\\\$|[^$])*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g) ?? [];
  const other =
    rest.match(/\\(?:[a-zA-Z]+|[%&#$_{}()[\]])|[#$%&_]|[+-−]?\d+(?:[,.]\d+)*(?:[Ee][+-−]?\d+)?/g) ?? [];
  return JSON.stringify([...macros, ...math, ...other, ...panels].sort());
}

export function preservesSuggestionAnchors(
  original: string,
  replacement: string,
  context?: { before: string; after: string },
) {
  if (
    !balanced(replacement) ||
    protectedParts(original) !== protectedParts(replacement) ||
    !analyzeFactChanges(original, replacement).ok
  )
    return false;
  if (!context) return true;
  // Permit splitting a long sentence. Reject only a copied neighbouring
  // sentence (or a substantial verbatim fragment at a clipped window edge).
  const revised = [...sentences(replacement)].map((s) => words(s.originalLatex));
  const originalWords = words(original);
  const neighbors = [[...sentences(context.before)].at(-1), sentences(context.after).next().value];
  for (const s of neighbors) {
    if (!s) continue;
    const tokens = words(s.originalLatex);
    if (
      tokens.length < 2 ||
      (tokens.join("").length < 8 && tokens.length < 5) ||
      matches(originalWords, tokens)
    )
      continue;
    if (revised.some((chunk) => matches(chunk, tokens, tokens.length < 12))) return false;
  }
  return true;
}
