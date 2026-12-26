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
    /(?<!\\)%[^\r\n]*|(?:\r?\n[ \t]*){2,}|\\abstract\*?\s*\{|\\(?:begin|end|(?:sub)*section|chapter|paragraph|label|input|include|keywords?)\*?(?:\[[^\]]*\])?\{[^{}\n]*\}|\\item\b|[。！？][”’"')）\]}]*|[.!?][”’"')\]}]*(?=\s|$|(?<=\})|\\end\b)/g;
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
  let ignoredUntil = "";
  function span(until: number) {
    return boundedSpan(source.slice(start, until), start);
  }
  for (const token of source.matchAll(end)) {
    const mark = token[0],
      i = token.index;
    if (ignoredUntil) {
      if (mark === ignoredUntil) {
        ignoredUntil = "";
        start = i + mark.length;
      }
      continue;
    }
    const excluded =
      /^\\begin\{(verbatim\*?|lstlisting|minted|comment|tikzpicture|equation\*?|align\*?)\}$/.exec(mark);
    if (excluded) ignoredUntil = "\\end{" + excluded[1] + "}";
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
    if (mark === "\\end{document}") return;
    start = after;
  }
  if (ignoredUntil) return;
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
    rest.match(/\\(?:[a-zA-Z]+|[%&#$_{}()[\]])|[#$%&_]|[+-]?\d+(?:[,.]\d+)*(?:[Ee][+-]?\d+)?/g) ?? [];
  return JSON.stringify([...macros, ...math, ...other, ...panels].sort());
}

export function preservesSuggestionAnchors(
  original: string,
  replacement: string,
  context?: { before: string; after: string },
) {
  if (!balanced(replacement) || protectedParts(original) !== protectedParts(replacement)) return false;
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
