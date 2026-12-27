import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AppError, resolveUnder, versionOf } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";

export type ParagraphRole = "gap" | "claim" | "evidence" | "limitation" | "context";

export interface ArtifactAnchor {
  label: string;
  kind: "figure" | "table" | "equation" | "section";
  file: string;
  line: number;
  caption: string;
  numbers: string[];
}

export interface OutlineParagraph {
  id: string;
  sectionTitle: string;
  sectionLevel: number;
  file: string;
  startLine: number;
  endLine: number;
  plainText: string;
  rawPreview: string;
  contentHash: string;
  autoGist: string;
  autoRole: ParagraphRole;
  gist: string;
  role: ParagraphRole;
  confirmed: boolean;
  refs: string[];
  missingRefs: string[];
  cites: string[];
  numbers: string[];
  needsReview: boolean;
  reviewReason?: string;
}

export interface AbstractClaimTrace {
  claimId: string;
  text: string;
  file: string;
  line: number;
  isResultOrContribution: boolean;
  numbers: string[];
  matchedParagraphs: Array<{
    id: string;
    sectionTitle: string;
    file: string;
    startLine: number;
    endLine: number;
    gist: string;
    role: ParagraphRole;
  }>;
  matchedArtifacts: Array<{
    label: string;
    kind: ArtifactAnchor["kind"];
    file: string;
    line: number;
    caption: string;
  }>;
  status: "supported" | "needs_review" | "narrative";
  reviewReason?: string;
}

export interface NeedsReviewOutlineItem {
  kind: "claim_unbacked" | "broken_ref" | "changed_confirmed_paragraph" | "missing_linked_target";
  title: string;
  reason: string;
  file: string;
  line: number;
  claimId?: string;
  paragraphId?: string;
}

interface StoredParagraphNote {
  gist?: string;
  role?: ParagraphRole;
  confirmed?: boolean;
  confirmedHash?: string;
}

interface StoredClaimLink {
  linkedParagraphIds?: string[];
  linkedLabels?: string[];
  expectedNumbers?: string[];
}

interface StoredReverseOutlineState {
  schemaVersion: 1;
  updatedAt: number;
  paragraphs: Record<string, StoredParagraphNote>;
  claims: Record<string, StoredClaimLink>;
}

export interface ReverseOutlineReport {
  filesChecked: Array<{ file: string; version: string; unsaved: boolean }>;
  nonStandardStructure: boolean;
  sections: Array<{ title: string; level: number; file: string; line: number; paragraphCount: number }>;
  paragraphs: OutlineParagraph[];
  artifacts: ArtifactAnchor[];
  abstractClaims: AbstractClaimTrace[];
  needsReviewItems: NeedsReviewOutlineItem[];
  roleCounts: Record<ParagraphRole, number>;
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "our",
  "have",
  "has",
  "had",
  "into",
  "than",
  "over",
  "under",
  "both",
  "also",
  "using",
  "used",
  "show",
  "shows",
  "shown",
  "based",
  "paper",
  "study",
  "method",
  "methods",
  "model",
  "models",
  "results",
  "result",
  "data",
  "can",
  "may",
  "not",
  "its",
  "their",
  "which",
  "while",
  "where",
  "when",
]);

function outlineStateFile(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/reverse-outline.json", true);
}

function loadOutlineState(paperDir: string): StoredReverseOutlineState {
  const fp = outlineStateFile(paperDir);
  if (!existsSync(fp)) {
    return { schemaVersion: 1, updatedAt: 0, paragraphs: {}, claims: {} };
  }
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    return {
      schemaVersion: 1,
      updatedAt: Number(parsed?.updatedAt) || 0,
      paragraphs: parsed?.paragraphs && typeof parsed.paragraphs === "object" ? parsed.paragraphs : {},
      claims: parsed?.claims && typeof parsed.claims === "object" ? parsed.claims : {},
    };
  } catch {
    return { schemaVersion: 1, updatedAt: 0, paragraphs: {}, claims: {} };
  }
}

function writeOutlineState(paperDir: string, next: StoredReverseOutlineState): void {
  const fp = outlineStateFile(paperDir);
  mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  renameSync(tmp, fp);
}

function stripTexToReadable(tex: string): string {
  let s = tex;
  s = s.replace(/\\(?:cite[a-zA-Z]*|label|ref|cref|Cref|eqref|autoref|pageref)\*?\s*\{[^}]*\}/g, " ");
  s = s.replace(
    /\\(?:includegraphics|bibliographystyle|bibliography|usepackage|documentclass)\*?(?:\[[^\]]*\])?\s*\{[^}]*\}/g,
    " ",
  );
  s = s.replace(/\\(?:begin|end)\s*\{[^}]*\}(?:\[[^\]]*\])?/g, " ");
  for (let pass = 0; pass < 4; pass++) {
    const next = s.replace(
      /\\(?:emph|textbf|textit|textrm|texttt|underline|caption|section|subsection|subsubsection|paragraph)\*?\s*\{([^{}]*)\}/g,
      "$1",
    );
    if (next === s) break;
    s = next;
  }
  s = s.replace(/\$+([^$]+)\$+/g, " $1 ");
  s = s.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, " ");
  s = s.replace(/[{}~]/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

function extractNumericTokens(text: string): string[] {
  const out = new Set<string>();
  const cleaned = text
    .replace(/\\(?:ref|cref|Cref|eqref|cite[a-zA-Z]*|label)\*?\s*\{[^}]*\}/g, " ")
    .replace(/\b(?:19|20)\d{2}\b/g, " ");
  for (const m of cleaned.matchAll(/(?<![a-zA-Z0-9_.])(?:\d+\.\d+|\d+\s*%)(?![a-zA-Z0-9_])/g)) {
    const norm = m[0].replace(/\s+/g, "");
    out.add(norm);
  }
  return [...out];
}

function extractKeywords(text: string): string[] {
  const words = new Set<string>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9-]{2,}|[\u4e00-\u9fff]{2,6}/g)) {
    const raw = m[0];
    const low = raw.toLowerCase();
    if (!STOPWORDS.has(low)) words.add(low);
  }
  return [...words];
}

function extractRefKeys(tex: string): string[] {
  const refs = new Set<string>();
  for (const m of tex.matchAll(/\\(?:ref|cref|Cref|eqref|autoref)\*?\s*\{([^}]+)\}/g)) {
    for (const k of m[1].split(",")) {
      const trimmed = k.trim();
      if (trimmed) refs.add(trimmed);
    }
  }
  return [...refs];
}

function extractCiteKeys(tex: string): string[] {
  const cites = new Set<string>();
  for (const m of tex.matchAll(/\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\s*\{([^}]+)\}/g)) {
    for (const k of m[1].split(",")) {
      const trimmed = k.trim();
      if (trimmed) cites.add(trimmed);
    }
  }
  return [...cites];
}

function classifyParagraphRole(
  plainText: string,
  sectionTitle: string,
  refs: string[],
  numbers: string[],
): ParagraphRole {
  const secLow = sectionTitle.toLowerCase();
  if (
    /\b(?:limitation|limitations|drawback|caveat|future work)\b|局限|不足|限制|适用范围|未来工作/i.test(
      secLow,
    ) ||
    /\b(?:limitation|limitations|caveat|drawback|restricted to|fails? when|future work|beyond the scope)\b|局限性|局限在于|不足之处|仅适用于|有待进一步|尚未覆盖/i.test(
      plainText,
    )
  ) {
    return "limitation";
  }
  if (
    /\b(?:however|nevertheless|remains?\s+(?:unclear|challenging|unexplored|open|difficult)|lack(?:s|ing)?|rarely|few studies|bottleneck|research gap|overlook(?:ed)?|struggle to)\b|然而|但目前|尚缺乏|研究空缺|瓶颈|鲜有研究|仍未解决|难以满足/i.test(
      plainText,
    )
  ) {
    return "gap";
  }
  if (
    /\b(?:we propose|we introduce|we present|our main contribution|our contributions?|in this (?:paper|work|study),?\s+we|to address this,?\s+we|novel framework)\b|本文提出|我们提出|主要贡献|本研究构建|针对上述问题，本文/i.test(
      plainText,
    ) &&
    !/\b(?:experiment|ablation|table|figure|results?)\b|实验结果|消融/i.test(secLow)
  ) {
    return "claim";
  }
  if (
    refs.some((r) => /^(?:tab|fig|tbl)/i.test(r)) ||
    (numbers.length > 0 &&
      /\b(?:outperform|achieves?|achieved|improves?|improved|auc|f1|dice|accuracy|precision|recall|rmse|mae|p\s*[<=>]|significant|ablation|baseline)\b|优于|提升了|达到|准确率|实验表明|如表|如图|消融/i.test(
        plainText,
      )) ||
    (/\b(?:experiment|result|evaluation|ablation)\b|实验|结果|评估|消融/i.test(secLow) && numbers.length > 0)
  ) {
    return "evidence";
  }
  if (/\b(?:we propose|we introduce|we present|contribution)\b|本文提出|我们提出|核心贡献/i.test(plainText)) {
    return "claim";
  }
  return "context";
}

function summarizeGist(plainText: string): string {
  const firstSent = plainText.split(/(?<=[.!?。！？])\s+/)[0] || plainText;
  return firstSent.length <= 108 ? firstSent : firstSent.slice(0, 105).trimEnd() + "...";
}

function lineAtOffset(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function buildReverseOutline(params: {
  paperDir: string;
  entryTex?: string;
  unsavedBuffers?: Record<string, string>;
}): ReverseOutlineReport {
  const stored = loadOutlineState(params.paperDir);
  const unsaved = params.unsavedBuffers ?? {};

  let bytes = 0;
  const readDoc = (relPath: string): { text: string; version: string; isUnsaved: boolean } => {
    const norm = relPath.replace(/\\/g, "/");
    if (Object.prototype.hasOwnProperty.call(unsaved, norm)) {
      const raw = String(unsaved[norm] ?? "");
      bytes += Buffer.byteLength(raw, "utf8");
      if (bytes > 4 * 1024 ** 2) throw new AppError(413, "反向提纲解析的文稿超过 4 MiB");
      return { text: raw.replace(/\r\n?/g, "\n"), version: versionOf(raw), isUnsaved: true };
    }
    const abs = resolveUnder(params.paperDir, norm);
    if (!existsSync(abs)) throw new AppError(404, "未找到文稿文件 " + norm);
    const sz = statSync(abs).size;
    bytes += sz;
    if (bytes > 4 * 1024 ** 2) throw new AppError(413, "反向提纲解析的文稿超过 4 MiB");
    const rawBuf = readFileSync(abs);
    return {
      text: rawBuf.toString("utf8").replace(/\r\n?/g, "\n"),
      version: versionOf(rawBuf),
      isUnsaved: false,
    };
  };

  const allTex = walkFiles(params.paperDir).filter(isManuscript);
  for (const k of Object.keys(unsaved)) {
    const norm = k.replace(/\\/g, "/");
    if (isManuscript(norm) && !allTex.includes(norm)) allTex.push(norm);
  }

  let orderedFiles: string[] = [];
  const configuredMain = loadPaperProjectConfig(params.paperDir).mainTexFile;
  let resolvedEntry = "";
  try {
    resolvedEntry = entryFor(params.paperDir, params.entryTex, configuredMain, allTex);
  } catch {
    resolvedEntry = params.entryTex && allTex.includes(params.entryTex) ? params.entryTex : allTex[0] || "";
  }

  if (
    resolvedEntry &&
    (existsSync(resolveUnder(params.paperDir, resolvedEntry)) ||
      Object.prototype.hasOwnProperty.call(unsaved, resolvedEntry))
  ) {
    const graph = dependencyGraph(params.paperDir, resolvedEntry, (abs) => {
      const rel = path.relative(params.paperDir, abs).replace(/\\/g, "/");
      return readDoc(rel).text;
    });
    orderedFiles = graph.files.length ? graph.files : [resolvedEntry];
  } else {
    orderedFiles = allTex;
  }

  const filesChecked: Array<{ file: string; version: string; unsaved: boolean }> = [];
  const docs: Array<{ file: string; raw: string; masked: string }> = [];
  for (const rel of orderedFiles) {
    const d = readDoc(rel);
    filesChecked.push({ file: rel, version: d.version, unsaved: d.isUnsaved });
    docs.push({ file: rel, raw: d.text, masked: maskTex(d.text) });
  }

  const artifacts: ArtifactAnchor[] = [];
  const artifactByLabel = new Map<string, ArtifactAnchor>();
  const abstractSpans: Array<{ file: string; line: number; text: string }> = [];

  for (const doc of docs) {
    // Extract figures and tables
    for (const fm of doc.masked.matchAll(/\\begin\{(figure|table)\*?\}[\s\S]*?\\end\{\1\*?\}/g)) {
      const kind = fm[1] === "figure" ? "figure" : "table";
      const block = fm[0];
      const line = lineAtOffset(doc.masked, fm.index ?? 0);
      const capMatch = block.match(/\\caption\*?(?:\[[^\]]*\])?\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/);
      const caption = capMatch ? stripTexToReadable(capMatch[1]) : "";
      const blockNums = extractNumericTokens(block);
      const labels = [...block.matchAll(/\\label\s*\{([^}]+)\}/g)].map((m) => m[1].trim()).filter(Boolean);
      if (labels.length === 0) {
        const synLabel = `${kind}:${doc.file}:L${line}`;
        const art: ArtifactAnchor = {
          label: synLabel,
          kind,
          file: doc.file,
          line,
          caption,
          numbers: blockNums,
        };
        artifacts.push(art);
      } else {
        for (const lb of labels) {
          const art: ArtifactAnchor = { label: lb, kind, file: doc.file, line, caption, numbers: blockNums };
          artifacts.push(art);
          artifactByLabel.set(lb, art);
        }
      }
    }
    // Extract remaining \label{...} (equations, sections, standalone tables)
    for (const lm of doc.masked.matchAll(/\\label\s*\{([^}]+)\}/g)) {
      const lb = lm[1].trim();
      if (!lb || artifactByLabel.has(lb)) continue;
      const line = lineAtOffset(doc.masked, lm.index ?? 0);
      const kind: ArtifactAnchor["kind"] = /^fig/i.test(lb)
        ? "figure"
        : /^tab|^tbl/i.test(lb)
          ? "table"
          : /^eq/i.test(lb)
            ? "equation"
            : "section";
      const art: ArtifactAnchor = { label: lb, kind, file: doc.file, line, caption: "", numbers: [] };
      artifacts.push(art);
      artifactByLabel.set(lb, art);
    }

    // Extract abstract blocks (\begin{abstract}...\end{abstract} or \abstract{...})
    for (const am of doc.masked.matchAll(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g)) {
      const contentStart = (am.index ?? 0) + "\\begin{abstract}".length;
      abstractSpans.push({
        file: doc.file,
        line: lineAtOffset(doc.masked, contentStart),
        text: am[1],
      });
    }
    if (!abstractSpans.length) {
      for (const am of doc.masked.matchAll(/\\abstract\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g)) {
        abstractSpans.push({
          file: doc.file,
          line: lineAtOffset(doc.masked, am.index ?? 0),
          text: am[1],
        });
      }
    }
  }

  let hasStandardSections = false;
  let currentSectionTitle = "正文草稿（无标准小节）";
  let currentSectionLevel = 1;
  let sectionIndex = 0;
  let paraIndexInSec = 0;

  const sections: Array<{
    title: string;
    level: number;
    file: string;
    line: number;
    paragraphCount: number;
  }> = [];
  const paragraphs: OutlineParagraph[] = [];
  const needsReviewItems: NeedsReviewOutlineItem[] = [];

  const ensureCurrentSection = (file: string, line: number) => {
    if (!sections.length) {
      sections.push({
        title: currentSectionTitle,
        level: currentSectionLevel,
        file,
        line,
        paragraphCount: 0,
      });
    }
  };

  for (const doc of docs) {
    let bodyMasked = doc.masked;
    const beginDocMatch = bodyMasked.match(/\\begin\{document\}/);
    if (beginDocMatch && beginDocMatch.index !== undefined) {
      const prefixEnd = beginDocMatch.index + beginDocMatch[0].length;
      bodyMasked = bodyMasked.slice(0, prefixEnd).replace(/[^\n]/g, " ") + bodyMasked.slice(prefixEnd);
    }
    const endDocMatch = bodyMasked.match(/\\end\{document\}/);
    if (endDocMatch && endDocMatch.index !== undefined) {
      bodyMasked =
        bodyMasked.slice(0, endDocMatch.index) + bodyMasked.slice(endDocMatch.index).replace(/[^\n]/g, " ");
    }
    // Blank out abstract & figure/table floats while preserving exact line numbers
    bodyMasked = bodyMasked.replace(
      /\\begin\{(?:abstract|figure\*?|table\*?|thebibliography)\}[\s\S]*?\\end\{(?:abstract|figure\*?|table\*?|thebibliography)\}/g,
      (m) => m.replace(/[^\n]/g, " "),
    );
    bodyMasked = bodyMasked.replace(/\\abstract\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g, (m) =>
      m.replace(/[^\n]/g, " "),
    );

    const lines = bodyMasked.split("\n");
    let bufLines: string[] = [];
    let bufStartLine = 1;

    const flushParagraph = (endLine: number) => {
      if (!bufLines.length) return;
      const joined = bufLines.join("\n").trim();
      bufLines = [];
      if (!joined) return;
      if (
        /^\\(?:maketitle|tableofcontents|newpage|clearpage|bibliographystyle|bibliography|input|include|subfile)\b/.test(
          joined,
        ) &&
        !joined.includes(" ")
      ) {
        return;
      }
      const plainText = stripTexToReadable(joined);
      if (plainText.length < 8) return;

      ensureCurrentSection(doc.file, bufStartLine);
      paraIndexInSec++;
      sections[sections.length - 1].paragraphCount++;

      const id = `${doc.file}#S${sectionIndex}P${paraIndexInSec}`;
      const refs = extractRefKeys(joined);
      const missingRefs = refs.filter((r) => !artifactByLabel.has(r));
      const cites = extractCiteKeys(joined);
      const numbers = extractNumericTokens(joined);
      const contentHash = versionOf(plainText).slice(0, 16);
      const autoRole = classifyParagraphRole(plainText, currentSectionTitle, refs, numbers);
      const autoGist = summarizeGist(plainText);

      const savedNote = stored.paragraphs[id];
      const gist = savedNote?.gist?.trim() ? savedNote.gist.trim() : autoGist;
      const role = savedNote?.role || autoRole;
      const confirmed = Boolean(savedNote?.confirmed);

      let needsReview = false;
      const reasons: string[] = [];
      if (missingRefs.length > 0) {
        needsReview = true;
        const msg = `引用的标签已缺失或未定义：${missingRefs.join("、")}`;
        reasons.push(msg);
        needsReviewItems.push({
          kind: "broken_ref",
          title: `段落引用缺失 (${doc.file}:L${bufStartLine})`,
          reason: msg,
          file: doc.file,
          line: bufStartLine,
          paragraphId: id,
        });
      }
      if (confirmed && savedNote?.confirmedHash && savedNote.confirmedHash !== contentHash) {
        needsReview = true;
        const msg = "已确认段意的支撑正文已发生修改，请复核段意与结论一致性";
        reasons.push(msg);
        needsReviewItems.push({
          kind: "changed_confirmed_paragraph",
          title: `已确认段落发生变更 (${doc.file}:L${bufStartLine})`,
          reason: msg,
          file: doc.file,
          line: bufStartLine,
          paragraphId: id,
        });
      }

      paragraphs.push({
        id,
        sectionTitle: currentSectionTitle,
        sectionLevel: currentSectionLevel,
        file: doc.file,
        startLine: bufStartLine,
        endLine,
        plainText,
        rawPreview: joined.slice(0, 240),
        contentHash,
        autoGist,
        autoRole,
        gist,
        role,
        confirmed,
        refs,
        missingRefs,
        cites,
        numbers,
        needsReview,
        ...(reasons.length ? { reviewReason: reasons.join("；") } : {}),
      });
    };

    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const lineText = lines[i];
      const secMatch = lineText.match(
        /^\s*\\(section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}(.*)$/,
      );
      if (secMatch) {
        flushParagraph(Math.max(bufStartLine, lineNo - 1));
        const cmd = secMatch[1];
        const title = stripTexToReadable(secMatch[2]) || cmd;
        if (cmd === "section" || cmd === "subsection" || cmd === "subsubsection") {
          hasStandardSections = true;
        }
        currentSectionTitle = title;
        currentSectionLevel =
          cmd === "section" ? 1 : cmd === "subsection" ? 2 : cmd === "subsubsection" ? 3 : 4;
        sectionIndex++;
        paraIndexInSec = 0;
        sections.push({
          title: currentSectionTitle,
          level: currentSectionLevel,
          file: doc.file,
          line: lineNo,
          paragraphCount: 0,
        });
        const trailing = (secMatch[3] || "").trim();
        if (trailing) {
          bufStartLine = lineNo;
          bufLines.push(trailing);
        }
        continue;
      }

      if (!lineText.trim()) {
        flushParagraph(Math.max(bufStartLine, lineNo - 1));
      } else {
        if (!bufLines.length) bufStartLine = lineNo;
        bufLines.push(lineText);
      }
    }
    flushParagraph(lines.length);
  }

  const nonStandardStructure = !hasStandardSections || abstractSpans.length === 0;

  // Build Abstract Claim -> Body Paragraphs + Figures/Tables traceability
  const paraById = new Map(paragraphs.map((p) => [p.id, p]));
  const abstractClaims: AbstractClaimTrace[] = [];

  const candidateClaimSentences: Array<{ claimId: string; text: string; file: string; line: number }> = [];
  if (abstractSpans.length > 0) {
    let idx = 0;
    for (const ab of abstractSpans) {
      const abLines = ab.text.split("\n");
      let curSent = "";
      let curSentLine = ab.line;
      const pushSent = (s: string, ln: number) => {
        const clean = stripTexToReadable(s);
        if (clean.length < 10) return;
        idx++;
        candidateClaimSentences.push({
          claimId: `abs-${idx}`,
          text: clean,
          file: ab.file,
          line: ln,
        });
      };
      for (let i = 0; i < abLines.length; i++) {
        const ln = ab.line + i;
        const pieces = abLines[i].split(/(?<=[.!?。！？])\s+/);
        for (let pIdx = 0; pIdx < pieces.length; pIdx++) {
          const piece = pieces[pIdx].trim();
          if (!piece) continue;
          if (!curSent) curSentLine = ln;
          curSent = curSent ? curSent + " " + piece : piece;
          if (/[.!?。！？]$/.test(piece)) {
            pushSent(curSent, curSentLine);
            curSent = "";
          }
        }
      }
      if (curSent.trim()) pushSent(curSent, curSentLine);
    }
  }

  for (const cand of candidateClaimSentences) {
    const claimNums = extractNumericTokens(cand.text);
    const claimKw = extractKeywords(cand.text);
    const isResultOrContribution =
      claimNums.length > 0 ||
      /\b(?:outperform|achieves?|achieved|improves?|improved|demonstrate|show that|propose|introduce|present|reduce|increase|auc|f1|dice|accuracy|significant)\b|提出|表明|实现|达到|优于|提升|降低|实验结果/i.test(
        cand.text,
      );

    const savedLink = stored.claims[cand.claimId];
    const matchedParaMap = new Map<string, { para: OutlineParagraph; score: number }>();

    // 1. Explicit saved paragraph links
    for (const pid of savedLink?.linkedParagraphIds ?? []) {
      const p = paraById.get(pid);
      if (p) matchedParaMap.set(pid, { para: p, score: 100 });
    }

    // 2. Automatic quantitative + lexical matching against body paragraphs
    for (const p of paragraphs) {
      const sharedNums = claimNums.filter((n) => p.numbers.includes(n));
      const pKw = new Set(extractKeywords(p.plainText));
      const sharedKw = claimKw.filter((w) => pKw.has(w));
      let score = sharedNums.length * 6 + Math.min(5, sharedKw.length);
      if (sharedNums.length > 0 && p.role === "evidence") score += 3;
      if (claimNums.length === 0 && p.role === "claim" && sharedKw.length >= 2) score += 3;
      if (
        (claimNums.length > 0 && sharedNums.length > 0) ||
        (claimNums.length === 0 && sharedKw.length >= 2 && score >= 4)
      ) {
        const prev = matchedParaMap.get(p.id);
        if (!prev || score > prev.score) matchedParaMap.set(p.id, { para: p, score });
      }
    }

    const sortedParas = [...matchedParaMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, 4)
      .map((x) => x.para);

    const matchedArtMap = new Map<string, ArtifactAnchor>();
    for (const lb of savedLink?.linkedLabels ?? []) {
      const art = artifactByLabel.get(lb);
      if (art) matchedArtMap.set(art.label, art);
    }
    for (const p of sortedParas) {
      for (const ref of p.refs) {
        const art = artifactByLabel.get(ref);
        if (art && (art.kind === "figure" || art.kind === "table" || art.kind === "equation")) {
          matchedArtMap.set(art.label, art);
        }
      }
    }
    if (claimNums.length > 0) {
      for (const art of artifacts) {
        if (
          (art.kind === "table" || art.kind === "figure") &&
          claimNums.some((n) => art.numbers.includes(n))
        ) {
          matchedArtMap.set(art.label, art);
        }
      }
    }

    // Check broken/deleted support conditions
    const missingSavedParas = (savedLink?.linkedParagraphIds ?? []).filter((pid) => !paraById.has(pid));
    const missingSavedLabels = (savedLink?.linkedLabels ?? []).filter((lb) => !artifactByLabel.has(lb));
    const allPresentNumsInBody = new Set<string>();
    for (const p of paragraphs) for (const n of p.numbers) allPresentNumsInBody.add(n);
    for (const a of artifacts) for (const n of a.numbers) allPresentNumsInBody.add(n);
    const unbackedClaimNums = claimNums.filter((n) => !allPresentNumsInBody.has(n));
    const brokenRefInSupport = sortedParas.flatMap((p) => p.missingRefs);

    let status: AbstractClaimTrace["status"] = isResultOrContribution ? "supported" : "narrative";
    const claimReasons: string[] = [];

    if (missingSavedParas.length > 0 || missingSavedLabels.length > 0) {
      status = "needs_review";
      claimReasons.push(
        "原关联的支撑" +
          [
            missingSavedParas.length ? `段落 (${missingSavedParas.join(", ")})` : "",
            missingSavedLabels.length ? `图表 (${missingSavedLabels.join(", ")})` : "",
          ]
            .filter(Boolean)
            .join("与") +
          "已被删除或移动",
      );
    }
    if (unbackedClaimNums.length > 0) {
      status = "needs_review";
      claimReasons.push(
        `摘要中的定量结果 (${unbackedClaimNums.join("、")}) 在当前正文与图表中未找到支撑记录`,
      );
    } else if (isResultOrContribution && sortedParas.length === 0 && matchedArtMap.size === 0) {
      status = "needs_review";
      claimReasons.push("摘要结论在正文中未匹配到对应的实验证据段落或图表");
    }
    if (brokenRefInSupport.length > 0) {
      status = "needs_review";
      claimReasons.push(`支撑段落引用的图表标签 (${[...new Set(brokenRefInSupport)].join("、")}) 已不存在`);
    }

    if (status === "needs_review") {
      needsReviewItems.push({
        kind:
          missingSavedParas.length || missingSavedLabels.length ? "missing_linked_target" : "claim_unbacked",
        title: `摘要结论待复核 (${cand.file}:L${cand.line})`,
        reason: claimReasons.join("；"),
        file: cand.file,
        line: cand.line,
        claimId: cand.claimId,
      });
    }

    abstractClaims.push({
      claimId: cand.claimId,
      text: cand.text,
      file: cand.file,
      line: cand.line,
      isResultOrContribution,
      numbers: claimNums,
      matchedParagraphs: sortedParas.map((p) => ({
        id: p.id,
        sectionTitle: p.sectionTitle,
        file: p.file,
        startLine: p.startLine,
        endLine: p.endLine,
        gist: p.gist,
        role: p.role,
      })),
      matchedArtifacts: [...matchedArtMap.values()].map((a) => ({
        label: a.label,
        kind: a.kind,
        file: a.file,
        line: a.line,
        caption: a.caption,
      })),
      status,
      ...(claimReasons.length ? { reviewReason: claimReasons.join("；") } : {}),
    });
  }

  const roleCounts: Record<ParagraphRole, number> = {
    gap: 0,
    claim: 0,
    evidence: 0,
    limitation: 0,
    context: 0,
  };
  for (const p of paragraphs) {
    roleCounts[p.role] = (roleCounts[p.role] || 0) + 1;
  }

  return {
    filesChecked,
    nonStandardStructure,
    sections,
    paragraphs,
    artifacts,
    abstractClaims,
    needsReviewItems,
    roleCounts,
  };
}

export function saveReverseOutlineNote(params: {
  paperDir: string;
  paragraphId?: string;
  gist?: string;
  role?: ParagraphRole;
  confirmed?: boolean;
  confirmedHash?: string;
  claimId?: string;
  linkedParagraphIds?: string[];
  linkedLabels?: string[];
}): { ok: true; updatedAt: number } {
  const cur = loadOutlineState(params.paperDir);
  if (params.paragraphId) {
    const prev = cur.paragraphs[params.paragraphId] || {};
    cur.paragraphs[params.paragraphId] = {
      ...prev,
      ...(params.gist !== undefined ? { gist: params.gist.trim() } : {}),
      ...(params.role !== undefined ? { role: params.role } : {}),
      ...(params.confirmed !== undefined ? { confirmed: params.confirmed } : {}),
      ...(params.confirmed && params.confirmedHash ? { confirmedHash: params.confirmedHash } : {}),
    };
  }
  if (params.claimId) {
    const prev = cur.claims[params.claimId] || {};
    cur.claims[params.claimId] = {
      ...prev,
      ...(params.linkedParagraphIds !== undefined ? { linkedParagraphIds: params.linkedParagraphIds } : {}),
      ...(params.linkedLabels !== undefined ? { linkedLabels: params.linkedLabels } : {}),
    };
  }
  cur.updatedAt = Date.now();
  writeOutlineState(params.paperDir, cur);
  return { ok: true, updatedAt: cur.updatedAt };
}
