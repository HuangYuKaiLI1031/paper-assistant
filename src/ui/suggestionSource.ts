import { AppError, resolveUnder, versionOf } from "../lib/files.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { walkFiles, isManuscript } from "./paperTree.js";
import {
  abstractRanges,
  locateSuggestion,
  findSuggestionChoices,
  locateStructuredNavigationChoices,
  type LocalizationConfidence,
  type NavigationMatchKind,
  type SuggestionAnchor,
} from "./suggestionAlignment.js";

export type SourceChoice = { file: string; version: string; originalLatex: string };
export type LocatedSourceChoice = SourceChoice & {
  start: number;
  line: number;
  matchKind: NavigationMatchKind;
  confidence: LocalizationConfidence;
  confidenceScore: number;
  reason: string;
};
export type SuggestionSource = { file: string; version: string; content: string };

export function makeSourceReader(paperDir: string) {
  // Cache a single immutable source per request, including multiple notes on one chapter.
  const cache = new Map<string, string>();
  let scanned = 0;
  function readSource(file: string) {
    const known = cache.get(file);
    if (known !== undefined) return known;
    const stat = statSync(file);
    if (!stat.isFile()) throw new AppError(400, "请选择普通 TeX 文件");
    scanned += stat.size;
    if (scanned > 32 * 1024 ** 2) throw new AppError(413, "待定位的 TeX 文件合计超过 32 MiB，请缩小工程范围");
    const text = readFileSync(file, "utf8");
    cache.set(file, text);
    return text;
  }
  function suggestionDocs(choice?: SourceChoice) {
    return walkFiles(paperDir)
      .filter(isManuscript)
      .flatMap((file) => {
        if (choice && file !== choice.file) return [];
        const abs = resolveUnder(paperDir, file);
        if (!existsSync(abs)) return [];
        const raw = readSource(abs);
        return [{ file, content: raw.replace(/\r\n?/g, "\n"), version: versionOf(raw) }];
      });
  }
  return { readSource, suggestionDocs };
}

// Navigation may offer repeated occurrences and structured headings/captions/formulas
// separately with confidence metadata, even though ambiguous or non-unique targets
// must never be accepted as automatic write targets for a suggestion.
export function locatePdfSource(docs: SuggestionSource[], text: string, preferred: string[] = []) {
  const choices: LocatedSourceChoice[] = [];
  let ambiguous = false;
  const sortedDocs = [...docs].sort(
    (a, b) => Number(preferred.includes(b.file)) - Number(preferred.includes(a.file)),
  );
  for (const doc of sortedDocs) {
    const hit = locateSuggestion(doc.content, text);
    if (!hit) continue;
    if (hit === "ambiguous") ambiguous = true;
    const candidates = hit === "ambiguous" ? findSuggestionChoices(doc.content, text, true) : [hit];
    for (const { start, originalLatex } of candidates) {
      choices.push({
        file: doc.file,
        version: doc.version,
        line: doc.content.slice(0, start).split("\n").length,
        start,
        originalLatex,
        matchKind: "prose",
        confidence: hit === "ambiguous" ? "medium" : "high",
        confidenceScore: hit === "ambiguous" ? 68 : 96,
        reason: hit === "ambiguous" ? "同形原句出现多处，请人工选择目标位置" : "正文原句精确匹配",
      });
      if (choices.length >= 8) break;
    }
    if (choices.length >= 8) break;
  }

  // Fallback for read-only navigation on section headings, captions, and display formulas
  if (choices.length === 0) {
    for (const doc of sortedDocs) {
      const structured = locateStructuredNavigationChoices(doc.content, text);
      for (const m of structured) {
        choices.push({
          file: doc.file,
          version: doc.version,
          line: doc.content.slice(0, m.start).split("\n").length,
          start: m.start,
          originalLatex: m.originalLatex,
          matchKind: m.matchKind,
          confidence: m.confidence,
          confidenceScore: m.confidenceScore,
          reason: m.reason,
        });
        if (choices.length >= 8) break;
      }
      if (choices.length >= 8) break;
    }
  }

  const finalAmbiguous = ambiguous || choices.length > 1;
  if (finalAmbiguous) {
    for (const c of choices) {
      if (c.confidence === "high") c.confidence = "medium";
      if (c.confidenceScore > 75) c.confidenceScore = 70;
    }
  }
  const overallConfidence: LocalizationConfidence | "none" = !choices.length
    ? "none"
    : finalAmbiguous
      ? "medium"
      : choices[0].confidence;
  return { choices, ambiguous: finalAmbiguous, confidence: overallConfidence };
}

function windowFor(doc: SuggestionSource, hit: SuggestionAnchor) {
  const { file, version, content } = doc;
  const start = hit.start,
    end = hit.end;
  let abstract;
  for (const region of abstractRanges(content)) {
    if (region.start > start) break;
    if (region.end >= end) {
      abstract = region;
      break;
    }
  }
  const nearby = (text: string) =>
    text
      .replace(/(?<!\\)%[^\n]*/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const before = nearby(
    content
      .slice(Math.max(abstract?.start ?? 0, start - 168), start)
      .split(/\n\s*\n/)
      .at(-1) ?? "",
  )
    .replace(/^[\uDC00-\uDFFF]/, "")
    .replace(/(?:\\[a-zA-Z]+\s*\{\s*)+$/, "")
    .trim();
  const after = nearby(
    content.slice(end, Math.min(abstract?.end ?? content.length, end + 126)).split(/\n\s*\n/)[0],
  )
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/^[}\s]+/, "");
  const section = Array.from(
    content.slice(0, start).matchAll(/\\(?:chapter|(?:sub)*section)\*?\{([^{}]+)\}/g),
  ).at(-1);
  return {
    file,
    version,
    anchor: hit.originalLatex,
    before,
    after,
    snippet: [before, hit.originalLatex, after].filter(Boolean).join("\n"),
    section: abstract ? "abstract" : (section?.[1] || "").slice(0, 100),
    line: content.slice(0, start).split("\n").length,
  };
}

// File preference affects only the order of suggestions for the author. It
// must not break a tie between two possible sources for an automatic edit.
export function selectSource(
  docs: SuggestionSource[],
  selectedText: string,
  choice?: SourceChoice,
  preferred: string[] = [],
) {
  if (choice) {
    const doc = docs.find((d) => d.file === choice.file);
    const anchor = choice.originalLatex;
    const start = doc?.content.indexOf(anchor) ?? -1;
    if (!doc || doc.version !== choice.version || start < 0 || doc.content.indexOf(anchor, start + 1) >= 0)
      throw new AppError(409, "所选原句已变化或不唯一，请重新选取。未调用模型。");
    const inner = locateSuggestion(anchor, selectedText);
    if (inner && inner !== "ambiguous" && inner.originalLatex !== anchor)
      throw new AppError(409, "所选原句包含选区以外的句子或外层命令，请重新定位。未调用模型。");
    return windowFor(doc, { originalLatex: anchor, start, end: start + anchor.length });
  }
  if (selectedText.length > 4096)
    throw new AppError(422, "选段过长，请分段选择。未调用模型。", { choices: [], modelCalled: false });
  const hits = [];
  let ambiguous = false;
  for (const d of docs) {
    const hit = locateSuggestion(d.content, selectedText);
    if (hit === "ambiguous") ambiguous = true;
    else if (hit) hits.push(windowFor(d, hit));
  }
  if (hits.length === 1 && !ambiguous) return hits[0];
  const terms = [...new Set(selectedText.toLowerCase().match(/[\p{L}\d]{3,}|\p{Script=Han}/gu) ?? [])];
  const choices = docs
    .flatMap((d) =>
      findSuggestionChoices(d.content, selectedText).flatMap((h) => {
        if (d.content.indexOf(h.originalLatex) !== d.content.lastIndexOf(h.originalLatex)) return [];
        const text = h.originalLatex.toLowerCase();
        const score = terms.reduce((n, w) => n + (text.includes(w) ? Math.min(w.length, 14) : 0), 0);
        return [{ ...windowFor(d, h), score }];
      }),
    )
    .sort(
      (a, b) => b.score - a.score || Number(preferred.includes(b.file)) - Number(preferred.includes(a.file)),
    );
  const unique = new Map<string, SourceChoice & { line: number }>();
  for (const { file, version, line, anchor } of [...hits, ...choices]) {
    unique.set(JSON.stringify([file, anchor]), { file, version, line, originalLatex: anchor });
    if (unique.size >= 5) break;
  }
  throw new AppError(
    422,
    unique.size
      ? "请确认选区对应的源稿原句。"
      : "未能在源稿中唯一定位，请选取更完整的句子或检查 PDF 是否为最新版本。",
    { modelCalled: false, choices: [...unique.values()] },
  );
}
