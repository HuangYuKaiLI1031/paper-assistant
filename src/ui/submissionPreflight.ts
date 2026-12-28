import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  evaluateVenueSubmissionRules,
  getJournalById,
  loadPaperProjectConfig,
  type JournalProfile,
  type SubmissionArticleType,
  type SubmissionStage,
} from "./configManager.js";
import { AppError, fileVersion, resolveUnder, versionOf, withFileLocks, writeJson } from "../lib/files.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { extractPdfLayout } from "./pdfInteractive.js";

export type PreflightRuleStrength = "required" | "advisory" | "unknown";
export type PreflightRuleStatus =
  "pass" | "fail" | "advisory_warn" | "needs_review" | "unknown" | "exception_noted";

export interface PreflightRuleException {
  ruleId: string;
  reason: string;
  confirmedByAuthor: boolean;
  updatedAt: number;
}

export interface PreflightRuleResult {
  ruleId: string;
  title: string;
  category: "length" | "template" | "structure" | "anonymity" | "materials" | "disclosure";
  strength: PreflightRuleStrength;
  status: PreflightRuleStatus;
  checkedVersion: {
    entryTex: string;
    entryTexVersion: string;
    pdfPath?: string | null;
    pdfVersion?: string | null;
  };
  basis: {
    authority: "official" | "advisory" | "unverified";
    venueId: string;
    venueName: string;
    edition?: string;
    stage: SubmissionStage;
    articleType: SubmissionArticleType;
    sourceUrl?: string;
    section?: string;
    verifiedOn?: string;
    description: string;
  };
  measurement: {
    summary: string;
    numericActual?: number;
    numericLimit?: number;
    unit?: string;
    boundaryConfidence?: "exact" | "shared_page" | "unclear" | "no_pdf";
  };
  location?: {
    file: string;
    line?: number;
    page?: number;
    excerpt?: string;
  };
  exception?: PreflightRuleException;
  remediation: string;
}

export interface SubmissionPreflightReport {
  checkedAt: number;
  venueId: string;
  venueName: string;
  shortName: string;
  category: "journal" | "conference";
  edition?: string;
  stage: SubmissionStage;
  articleType: SubmissionArticleType;
  checkedVersion: {
    entryTex: string;
    entryTexVersion: string;
    pdfPath: string | null;
    pdfVersion: string | null;
  };
  pageMetrics: {
    totalPages: number | null;
    mainTextPages: number | null;
    referencePages: number | null;
    referenceStartPage: number | null;
    boundaryConfidence: "exact" | "shared_page" | "unclear" | "no_pdf";
    boundaryDetail: string;
  };
  textMetrics: {
    abstractWords: number | null;
    abstractCitations: number;
    abstractLocation?: { file: string; line: number };
    mainBodyWordsExclMethodsAndRefs: number;
    methodsWords: number;
    figureCount: number;
    tableCount: number;
    displayItemCount: number;
    sections: Array<{ title: string; file: string; line: number; words: number }>;
  };
  allPassed: boolean;
  canProceedWithExceptions: boolean;
  overallVerdict: "ready_to_submit" | "ready_with_exceptions" | "blocked" | "needs_human_review";
  summaryText: string;
  exceptionsUpdatedAt: number;
  hardRequirements: PreflightRuleResult[];
  advisories: PreflightRuleResult[];
  unknownRules: PreflightRuleResult[];
  rules: PreflightRuleResult[];
}

interface StoredPreflightFile {
  schemaVersion: 1;
  updatedAt: number;
  exceptions: Record<string, PreflightRuleException>;
}

function preflightStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/submission-preflight.json", true);
}

export function loadPreflightState(paperDir: string): StoredPreflightFile {
  const fp = preflightStorePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, updatedAt: 0, exceptions: {} };
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    exceptions: parsed?.exceptions && typeof parsed.exceptions === "object" ? parsed.exceptions : {},
  };
}

export function loadPreflightExceptions(paperDir: string): Record<string, PreflightRuleException> {
  try {
    return loadPreflightState(paperDir).exceptions;
  } catch {
    return {};
  }
}

export function savePreflightRuleException(params: {
  paperDir: string;
  ruleId: string;
  reason?: string;
  clear?: boolean;
  ifUpdatedAt?: number;
}): { ok: true; updatedAt: number; exceptions: Record<string, PreflightRuleException> } {
  const id = params.ruleId.trim();
  if (!id) throw new AppError(400, "缺少规则标识 ruleId");
  const fp = preflightStorePath(params.paperDir);
  return withFileLocks([fp], () => {
    let state: StoredPreflightFile;
    try {
      state = loadPreflightState(params.paperDir);
    } catch {
      throw new AppError(409, "投稿检查例外配置已损坏，请从 .bak 备份恢复后再试");
    }
    if (params.ifUpdatedAt !== undefined && state.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "投稿例外记录已被其他操作更新，请刷新后重试");
    }
    const current = { ...state.exceptions };
    if (params.clear) {
      delete current[id];
    } else {
      const reason = (params.reason ?? "").trim();
      if (!reason) throw new AppError(400, "记录规则例外时必须填写具体依据或主编豁免理由");
      current[id] = {
        ruleId: id,
        reason,
        confirmedByAuthor: true,
        updatedAt: Date.now(),
      };
    }
    const updatedAt = Math.max(Date.now(), state.updatedAt + 1);
    writeJson(fp, {
      schemaVersion: 1,
      updatedAt,
      exceptions: current,
    } satisfies StoredPreflightFile);
    return { ok: true, updatedAt, exceptions: current };
  });
}

export function restorePreflightExceptionsFromBackup(paperDir: string): {
  ok: true;
  updatedAt: number;
  exceptions: Record<string, PreflightRuleException>;
} {
  const fp = preflightStorePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到可恢复的投稿例外备份 (.bak)");
    const raw = readFileSync(bak, "utf8");
    const parsed = JSON.parse(raw);
    const restored: StoredPreflightFile = {
      schemaVersion: 1,
      updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      exceptions: parsed?.exceptions && typeof parsed.exceptions === "object" ? parsed.exceptions : {},
    };
    writeJson(fp, restored);
    return { ok: true, updatedAt: restored.updatedAt, exceptions: restored.exceptions };
  });
}

function stripLatexToPlainWords(texChunk: string): string[] {
  const cleaned = texChunk
    .replace(
      /\\(?:cite|citep|citet|citeauthor|citeyear|ref|autoref|cref|Cref|eqref|label)\*?(?:\[[^\]]*\])?\{[^}]*\}/g,
      " ",
    )
    .replace(
      /\\begin\s*\{(?:equation|align|gather|multline|figure|table|tikzpicture|tabular)\*?\}[\s\S]*?\\end\s*\{(?:equation|align|gather|multline|figure|table|tikzpicture|tabular)\*?\}/g,
      " ",
    )
    .replace(/\$\$[\s\S]*?\$\$/g, " MATH ")
    .replace(/\$[^$]*\$/g, " MATH ")
    .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, " ")
    .replace(/[{}~&%_^]/g, " ");
  return cleaned
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9\u4e00-\u9fa5]+|[^A-Za-z0-9\u4e00-\u9fa5]+$/g, ""))
    .filter(Boolean);
}

function countAcademicWords(texChunk: string): number {
  let count = 0;
  for (const token of stripLatexToPlainWords(texChunk)) {
    const cjkChars = token.match(/[\u4e00-\u9fa5]/g);
    if (cjkChars && cjkChars.length === token.length) {
      count += cjkChars.length;
    } else if (cjkChars && cjkChars.length > 0) {
      count += cjkChars.length + (token.replace(/[\u4e00-\u9fa5]/g, "").trim() ? 1 : 0);
    } else {
      count += 1;
    }
  }
  return count;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function collectManuscriptTexContents(
  paperDir: string,
  entryTex: string,
  allFiles: string[],
  unsavedBuffers?: Record<string, string>,
): Array<{ file: string; raw: string; masked: string }> {
  const readContent = (rel: string): string => {
    if (unsavedBuffers && rel in unsavedBuffers) return unsavedBuffers[rel];
    const abs = resolveUnder(paperDir, rel);
    return existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8") : "";
  };
  let ordered: string[] = [];
  try {
    const graph = dependencyGraph(paperDir, entryTex, (abs) => {
      const rel = path.relative(paperDir, abs).replace(/\\/g, "/");
      return readContent(rel);
    });
    ordered = graph.files;
  } catch {
    ordered = [entryTex];
  }
  if (!ordered.length) ordered = allFiles.filter(isManuscript);
  return ordered.map((file) => {
    const raw = readContent(file).replace(/\r\n?/g, "\n");
    return { file, raw, masked: maskTex(raw) };
  });
}

function analyzeManuscriptStructureAndWords(docs: Array<{ file: string; raw: string; masked: string }>) {
  let abstractWords: number | null = null;
  let abstractCitations = 0;
  let abstractLocation: { file: string; line: number } | undefined;
  let figureCount = 0;
  let tableCount = 0;
  let hasKeywords = false;
  let hasBibCommand = false;
  let llmDisclosureLoc: { file: string; line: number; excerpt: string } | undefined;
  let dataAvailLoc: { file: string; line: number } | undefined;
  let codeAvailLoc: { file: string; line: number } | undefined;
  const anonymitySignals: Array<{ file: string; line: number; reason: string; excerpt: string }> = [];
  const sections: Array<{ title: string; file: string; line: number; words: number }> = [];

  for (const doc of docs) {
    // Abstract detection (\begin{abstract}...\end{abstract} or \abstract{...})
    if (abstractWords === null) {
      const absEnv = /\\begin\s*\{abstract\}([\s\S]*?)\\end\s*\{abstract\}/.exec(doc.masked);
      if (absEnv) {
        const bodyRaw = doc.raw.slice(
          absEnv.index + doc.masked.slice(absEnv.index).indexOf("}") + 1,
          absEnv.index + absEnv[0].lastIndexOf("\\end"),
        );
        abstractWords = countAcademicWords(bodyRaw);
        abstractCitations = [...absEnv[1].matchAll(/\\cite[a-zA-Z]*\*?\s*(?:\[[^\]]*\])?\s*\{/g)].length;
        abstractLocation = { file: doc.file, line: lineNumberAt(doc.raw, absEnv.index) };
      } else {
        const absCmd = /\\abstract\s*\{/.exec(doc.masked);
        if (absCmd) {
          let depth = 1;
          let idx = absCmd.index + absCmd[0].length;
          const start = idx;
          while (idx < doc.masked.length && depth > 0) {
            if (doc.masked[idx] === "\\") {
              idx += 2;
              continue;
            }
            if (doc.masked[idx] === "{") depth++;
            else if (doc.masked[idx] === "}") depth--;
            idx++;
          }
          if (depth === 0) {
            const bodyRaw = doc.raw.slice(start, idx - 1);
            abstractWords = countAcademicWords(bodyRaw);
            abstractCitations = [
              ...doc.masked.slice(start, idx - 1).matchAll(/\\cite[a-zA-Z]*\*?\s*(?:\[[^\]]*\])?\s*\{/g),
            ].length;
            abstractLocation = { file: doc.file, line: lineNumberAt(doc.raw, absCmd.index) };
          }
        }
      }
    }

    if (/\\begin\s*\{(?:IEEEkeywords|keywords)\}|\\keywords\s*\{/.test(doc.masked)) {
      hasKeywords = true;
    }
    if (
      /\\(?:bibliography|addbibresource|printbibliography)\b|\\begin\s*\{thebibliography\}/.test(doc.masked)
    ) {
      hasBibCommand = true;
    }

    figureCount += [...doc.masked.matchAll(/\\begin\s*\{(?:figure\*?|wrapfigure)\}/g)].length;
    tableCount += [...doc.masked.matchAll(/\\begin\s*\{table\*?\}/g)].length;

    // Detect LLM / AI Usage Statement, Data Availability, Code Availability
    const llmMatch =
      /(?:\\(?:sub)*section\*?\s*\{[^}]*\b(?:LLM|Large Language Model|AI|Generative AI)\b[^}]*(?:Usage|Disclosure|Statement|Declaration)[^}]*\}|\\paragraph\*?\s*\{[^}]*\b(?:LLM|AI)\s+(?:Usage|Disclosure|Statement)[^}]*\}|\bLLM\s+Usage\s+Statement\b|\bAI\s+(?:Usage|Disclosure)\s+Statement\b)/i.exec(
        doc.masked,
      );
    if (llmMatch && !llmDisclosureLoc) {
      const ln = lineNumberAt(doc.raw, llmMatch.index);
      llmDisclosureLoc = {
        file: doc.file,
        line: ln,
        excerpt: doc.raw
          .slice(llmMatch.index, llmMatch.index + 120)
          .replace(/\s+/g, " ")
          .trim(),
      };
    }

    const dataMatch =
      /\\(?:sub)*section\*?\s*\{[^}]*Data\s+Availability[^}]*\}|\\paragraph\*?\s*\{[^}]*Data\s+Availability[^}]*\}/i.exec(
        doc.masked,
      );
    if (dataMatch && !dataAvailLoc) {
      dataAvailLoc = { file: doc.file, line: lineNumberAt(doc.raw, dataMatch.index) };
    }
    const codeMatch =
      /\\(?:sub)*section\*?\s*\{[^}]*Code\s+Availability[^}]*\}|\\paragraph\*?\s*\{[^}]*Code\s+Availability[^}]*\}/i.exec(
        doc.masked,
      );
    if (codeMatch && !codeAvailLoc) {
      codeAvailLoc = { file: doc.file, line: lineNumberAt(doc.raw, codeMatch.index) };
    }

    // Anonymity signals in source (\author{...}, \thanks{...}, Acknowledgments, GitHub/personal URLs)
    for (const am of doc.masked.matchAll(/\\author(?:\[[^\]]*\])?\s*\{([^}]{1,400})\}/g)) {
      const rawAuthor = doc.raw
        .slice(am.index, am.index + am[0].length)
        .replace(/\s+/g, " ")
        .trim();
      if (!/anonymous|anonymized|blind|paper\s*id|\*\*\*/i.test(rawAuthor)) {
        anonymitySignals.push({
          file: doc.file,
          line: lineNumberAt(doc.raw, am.index),
          reason: "\\author 字段包含非匿名署名文本",
          excerpt: rawAuthor.slice(0, 120),
        });
      }
    }
    for (const ackM of doc.masked.matchAll(
      /\\(?:sub)*section\*?\s*\{[^}]*Acknowledg(?:e)?ments?[^}]*\}|\\begin\s*\{acks\}/gi,
    )) {
      anonymitySignals.push({
        file: doc.file,
        line: lineNumberAt(doc.raw, ackM.index),
        reason: "包含致谢章节（双盲初投阶段应隐藏致谢与基金号）",
        excerpt: doc.raw
          .slice(ackM.index, ackM.index + 80)
          .replace(/\s+/g, " ")
          .trim(),
      });
    }
    for (const urlM of doc.masked.matchAll(
      /https?:\/\/(?:github\.com|gitlab\.com|huggingface\.co)\/([A-Za-z0-9_.-]+)/gi,
    )) {
      const owner = urlM[1].toLowerCase();
      if (!/anon|anonymous|blind|review|placeholder|example/.test(owner)) {
        anonymitySignals.push({
          file: doc.file,
          line: lineNumberAt(doc.raw, urlM.index),
          reason: `代码/模型链接包含可能暴露作者身份的账号名 (${urlM[1]})`,
          excerpt: urlM[0],
        });
      }
    }

    // Section-by-section word breakdown (brace-depth aware, capped before \end{document})
    const docEndMatch = /\\end\s*\{document\}/.exec(doc.masked);
    const docBodyLimit = docEndMatch ? docEndMatch.index : doc.masked.length;
    const secHeaders: Array<{ index: number; endOfCmd: number; title: string }> = [];
    for (const sm of doc.masked.matchAll(/\\section\*?\s*\{/g)) {
      if (sm.index! >= docBodyLimit) break;
      let depth = 1;
      let idx = sm.index! + sm[0].length;
      const argStart = idx;
      while (idx < docBodyLimit && depth > 0) {
        if (doc.masked[idx] === "\\") {
          idx += 2;
          continue;
        }
        if (doc.masked[idx] === "{") depth++;
        else if (doc.masked[idx] === "}") depth--;
        idx++;
      }
      if (depth === 0) {
        const rawTitle = doc.raw
          .slice(argStart, idx - 1)
          .replace(/\\[a-zA-Z@]+\*?\s*\{([^}]*)\}/g, "$1")
          .replace(/[{}]/g, "")
          .trim();
        secHeaders.push({ index: sm.index!, endOfCmd: idx, title: rawTitle || "Section" });
      }
    }
    for (let si = 0; si < secHeaders.length; si++) {
      const cur = secHeaders[si];
      const nextOffset = si + 1 < secHeaders.length ? secHeaders[si + 1].index : docBodyLimit;
      const chunk = doc.raw.slice(cur.endOfCmd, Math.max(cur.endOfCmd, nextOffset));
      sections.push({
        title: cur.title,
        file: doc.file,
        line: lineNumberAt(doc.raw, cur.index),
        words: countAcademicWords(chunk),
      });
    }
  }

  let mainBodyWordsExclMethodsAndRefs = 0;
  let methodsWords = 0;
  for (const sec of sections) {
    if (/^(?:references|bibliography|acknowledg|appendix|supplementary)/i.test(sec.title)) {
      continue;
    }
    if (
      /\b(?:methods?|methodology|materials?\s+and\s+methods?|experimental\s+setup)\b|方法/i.test(sec.title)
    ) {
      methodsWords += sec.words;
    } else {
      mainBodyWordsExclMethodsAndRefs += sec.words;
    }
  }
  if (sections.length === 0) {
    // Unsectioned short draft fallback
    for (const doc of docs) {
      const beginDoc = /\\begin\s*\{document\}/.exec(doc.masked);
      const endDoc = /\\end\s*\{document\}/.exec(doc.masked);
      const body =
        beginDoc && endDoc ? doc.raw.slice(beginDoc.index + beginDoc[0].length, endDoc.index) : doc.raw;
      mainBodyWordsExclMethodsAndRefs += countAcademicWords(body);
    }
  }

  return {
    abstractWords,
    abstractCitations,
    abstractLocation,
    mainBodyWordsExclMethodsAndRefs,
    methodsWords,
    figureCount,
    tableCount,
    displayItemCount: figureCount + tableCount,
    sections,
    hasKeywords,
    hasBibCommand,
    llmDisclosureLoc,
    dataAvailLoc,
    codeAvailLoc,
    anonymitySignals,
  };
}

export async function measureCompiledPdfBoundaries(
  pdfAbsPath: string | null,
  hasBibInSource: boolean,
): Promise<SubmissionPreflightReport["pageMetrics"]> {
  if (!pdfAbsPath || !existsSync(pdfAbsPath) || !statSync(pdfAbsPath).isFile()) {
    return {
      totalPages: null,
      mainTextPages: null,
      referencePages: null,
      referenceStartPage: null,
      boundaryConfidence: "no_pdf",
      boundaryDetail: "尚未找到编译后的成稿 PDF，无法实测总页数及正文/参考文献边界",
    };
  }
  try {
    const layout = await extractPdfLayout(pdfAbsPath);
    const totalPages = layout.pageCount;
    const refHeadingPages: Array<{ page: number; proseWordsAbove: number }> = [];
    let appendixStartPage: number | null = null;

    const refHeadingRe =
      /^(?:(?:\d+(?:\.\d+)*|[IVX]+)\.?\s+)?(?:References|Bibliography|Literature\s+Cited|参考文献)\s*$/i;
    const appHeadingRe =
      /^(?:(?:Appendix|Supplementary\s+Material|Supplemental\s+Material|Paper\s+Checklist|NeurIPS\s+Paper\s+Checklist)\b|附录)/i;

    for (const pg of layout.pages) {
      // Group non-marginal words by line number
      const byLine = new Map<number, { text: string; minY: number; wordCount: number }>();
      for (const w of pg.words) {
        if (w.marginal) continue;
        const cur = byLine.get(w.line);
        if (!cur) {
          byLine.set(w.line, { text: w.t, minY: w.y, wordCount: 1 });
        } else {
          cur.text += (w.join === "tight" ? "" : " ") + w.t;
          cur.minY = Math.min(cur.minY, w.y);
          cur.wordCount++;
        }
      }
      const lines = [...byLine.values()].sort((a, b) => a.minY - b.minY);
      for (let li = 0; li < lines.length; li++) {
        const cleanLine = lines[li].text.trim();
        if (appendixStartPage === null && pg.page > 1 && appHeadingRe.test(cleanLine)) {
          appendixStartPage = pg.page;
        }
        if (refHeadingRe.test(cleanLine)) {
          const proseWordsAbove = lines
            .slice(0, li)
            .filter((prev) => prev.minY > pg.height * 0.07)
            .reduce((acc, prev) => acc + prev.wordCount, 0);
          refHeadingPages.push({ page: pg.page, proseWordsAbove });
          break;
        }
      }
    }

    if (refHeadingPages.length === 0) {
      return {
        totalPages,
        mainTextPages: null,
        referencePages: null,
        referenceStartPage: null,
        boundaryConfidence: "unclear",
        boundaryDetail: hasBibInSource
          ? `PDF 共 ${totalPages} 页，但未能唯一识别「References / 参考文献」起始页边界（可能使用了自定义节标题或尚未完成 BibTeX 编译）`
          : `PDF 共 ${totalPages} 页，源稿与 PDF 中均未检测到参考文献章节，正文与文献页边界待确认`,
      };
    }

    // Filter out supplementary second References if Appendix starts before the second References
    const primaryRefs =
      appendixStartPage !== null
        ? refHeadingPages.filter((r) => r.page <= appendixStartPage!)
        : refHeadingPages;
    if (primaryRefs.length !== 1) {
      return {
        totalPages,
        mainTextPages: null,
        referencePages: null,
        referenceStartPage: refHeadingPages[0]?.page ?? null,
        boundaryConfidence: "unclear",
        boundaryDetail: `PDF 内检测到 ${refHeadingPages.length} 处参考文献标题（第 ${refHeadingPages.map((r) => r.page).join("、")} 页），正文与文献边界存在歧义`,
      };
    }

    const hit = primaryRefs[0];
    const refEndPage =
      appendixStartPage !== null && appendixStartPage > hit.page ? appendixStartPage - 1 : totalPages;

    if (hit.proseWordsAbove >= 6) {
      return {
        totalPages,
        mainTextPages: hit.page,
        referencePages: Math.max(1, refEndPage - hit.page + 1),
        referenceStartPage: hit.page,
        boundaryConfidence: "shared_page",
        boundaryDetail: `PDF 共 ${totalPages} 页；参考文献始于第 ${hit.page} 页中下部（该页上方含 ${hit.proseWordsAbove} 词正文），正文占用至第 ${hit.page} 页，参考文献跨第 ${hit.page}–${refEndPage} 页`,
      };
    }

    return {
      totalPages,
      mainTextPages: Math.max(0, hit.page - 1),
      referencePages: Math.max(1, refEndPage - hit.page + 1),
      referenceStartPage: hit.page,
      boundaryConfidence: "exact",
      boundaryDetail: `PDF 共 ${totalPages} 页；正文为第 1–${Math.max(1, hit.page - 1)} 页（共 ${Math.max(0, hit.page - 1)} 页），参考文献独立始于第 ${hit.page} 页（共 ${Math.max(1, refEndPage - hit.page + 1)} 页）`,
    };
  } catch {
    return {
      totalPages: null,
      mainTextPages: null,
      referencePages: null,
      referenceStartPage: null,
      boundaryConfidence: "unclear",
      boundaryDetail: "未能通过 Poppler pdftotext 解析 PDF 页面布局，页数边界未检查",
    };
  }
}

function inspectTemplateCompliance(params: {
  paperDir: string;
  allFiles: string[];
  entryFile: string;
  entryRaw: string;
  entryMasked: string;
  journal: JournalProfile;
  stage: SubmissionStage;
}): {
  strength: PreflightRuleStrength;
  status: PreflightRuleStatus;
  summary: string;
  line: number;
  remediation: string;
} {
  const beginDoc = /\\begin\s*\{document\}/.exec(params.entryMasked);
  const preamble = beginDoc ? params.entryMasked.slice(0, beginDoc.index) : params.entryMasked;
  const docClassMatch = /\\documentclass(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/.exec(preamble);
  const actualClass = docClassMatch?.[2]?.trim() || "(未找到 \\documentclass)";
  const classOpts = docClassMatch?.[1]?.trim() || "";
  const classLine = docClassMatch ? lineNumberAt(params.entryRaw, docClassMatch.index) : 1;

  const pkgMap = new Map<string, string>();
  for (const m of preamble.matchAll(/\\usepackage(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/g)) {
    const opts = (m[1] || "").trim();
    for (const p of m[2].split(",")) {
      const name = p.trim();
      if (name) pkgMap.set(name, opts);
    }
  }
  const hasFileInProject = (name: string) =>
    params.allFiles.some((f) => path.posix.basename(f).toLowerCase() === name.toLowerCase());

  const id = params.journal.id;

  if (id === "general") {
    if (!docClassMatch) {
      return {
        strength: "required",
        status: "needs_review",
        summary: "主稿尚未声明 \\documentclass 文档类（当前未绑定特定目标刊会）",
        line: 1,
        remediation:
          "请在主稿导言区补充 \\documentclass{article}（或点击「更换刊会」绑定目标期刊/会议并切换对应官方模板）。",
      };
    }
    return {
      strength: "advisory",
      status: "pass",
      summary: `已声明文档类 \\documentclass${classOpts ? `[${classOpts}]` : ""}{${actualClass}}（当前按通用学术稿件核查，绑定目标刊会后将启用当届官方模板校验）`,
      line: classLine,
      remediation: "如需核对特定期刊或顶会的当届官方模板与页数上限，请点击上方「更换刊会」。",
    };
  }

  // Conference edition-specific style package requirements
  const confStyleReqs: Record<string, { sty: string; label: string; reviewOpt?: string }> = {
    cvpr: { sty: "cvpr", label: "CVPR 2027 当届样式宏包 cvpr.sty", reviewOpt: "review" },
    neurips: { sty: "neurips_2026", label: "NeurIPS 2026 当届样式宏包 neurips_2026.sty" },
    icml: { sty: "icml2027", label: "ICML 2027 当届样式宏包 icml2027.sty" },
    iclr: { sty: "iclr2027_conference", label: "ICLR 2027 当届样式宏包 iclr2027_conference.sty" },
  };

  if (id in confStyleReqs) {
    const req = confStyleReqs[id];
    if (!pkgMap.has(req.sty)) {
      return {
        strength: "required",
        status: "needs_review",
        summary: `当前文档类为 ${actualClass}，未加载 ${req.label}（\\usepackage{${req.sty}}）`,
        line: classLine,
        remediation: `请从官方 Author Kit 导入 ${req.sty}.sty 并在 ${params.entryFile} 导言区加载 \\usepackage${
          params.stage === "initial" && req.reviewOpt ? `[${req.reviewOpt}]` : ""
        }{${req.sty}}；近似版心仅用于草稿排版，不可直接作为终审投稿稿件。`,
      };
    }
    const opts = pkgMap.get(req.sty) || "";
    const styInDir = hasFileInProject(`${req.sty}.sty`);
    if (params.stage === "initial" && req.reviewOpt && !new RegExp(`\\b${req.reviewOpt}\\b`).test(opts)) {
      return {
        strength: "required",
        status: "fail",
        summary: `已声明 \\usepackage[${opts}]{${req.sty}}，但双盲初投缺少 [${req.reviewOpt}] 匿名行号选项`,
        line: classLine,
        remediation: `初投双盲阶段请将样式参数改为 \\usepackage[${req.reviewOpt}]{${req.sty}}。`,
      };
    }
    if (!styInDir) {
      return {
        strength: "required",
        status: "needs_review",
        summary: `导言区已声明 \\usepackage{${req.sty}}，但论文目录内未检测到 ${req.sty}.sty 文件`,
        line: classLine,
        remediation: `请确认 ${req.sty}.sty 已放入论文项目目录以便离线构建与源包交付。`,
      };
    }
    return {
      strength: "required",
      status: "pass",
      summary: `已加载 ${req.label}（\\usepackage${opts ? `[${opts}]` : ""}{${req.sty}}）且项目内含 ${req.sty}.sty`,
      line: classLine,
      remediation: "当届官方样式宏包核验通过。",
    };
  }

  if (id === "nature-comms") {
    return {
      strength: "advisory",
      status: "pass",
      summary:
        params.stage === "initial"
          ? `当前使用 ${actualClass}（Nature Communications 初投允许灵活可读排版，不强制专有宏包）`
          : `当前使用 ${actualClass}（返修与终稿阶段请核对编辑部格式核对表）`,
      line: classLine,
      remediation: "初投保持图表就近排版与单列清晰可读即可。",
    };
  }

  if (id === "ieee-tmi" || id === "ieee-tip" || id === "ieee-tpami") {
    if (actualClass !== "IEEEtran") {
      return {
        strength: "required",
        status: "fail",
        summary: `当前使用 \\documentclass{${actualClass}}，未加载 IEEE 官方 \\documentclass[journal]{IEEEtran}`,
        line: classLine,
        remediation: `请切换为 \\documentclass[journal]{IEEEtran} 并核对双栏版式。`,
      };
    }
    if (/\bconference\b/.test(classOpts)) {
      return {
        strength: "required",
        status: "fail",
        summary: `当前 IEEEtran 使用了 conference 会议选项 (${classOpts})，与期刊投稿要求冲突`,
        line: classLine,
        remediation: "请将 IEEEtran 文档类选项改为 journal。",
      };
    }
    return {
      strength: "required",
      status: "pass",
      summary: `已加载 \\documentclass[${classOpts || "journal"}]{IEEEtran}`,
      line: classLine,
      remediation: "IEEEtran 期刊文档类核验通过。",
    };
  }

  if (id === "elsevier-media" || id === "elsevier-pr") {
    if (actualClass !== "elsarticle") {
      return {
        strength: "required",
        status: "needs_review",
        summary: `当前使用 \\documentclass{${actualClass}}，未加载 Elsevier 标准 elsarticle 文档类`,
        line: classLine,
        remediation: `建议使用 \\documentclass[${params.journal.texClassOptions}]{elsarticle}。`,
      };
    }
    if (id === "elsevier-pr") {
      const hasDoubleSpace =
        /\breview\b/.test(classOpts) ||
        pkgMap.has("setspace") ||
        /\\doublespacing\b|\\linespread\s*\{1\.[5-9]/.test(preamble);
      if (!hasDoubleSpace) {
        return {
          strength: "required",
          status: "needs_review",
          summary: `已加载 elsarticle (${classOpts})，但未检测到明确的双倍行距设置（review 选项或 \\doublespacing）`,
          line: classLine,
          remediation:
            "Pattern Recognition 要求单栏双倍行距，仅写 preprint,12pt 默认仍为单倍行距；请使用 elsarticle 的 review 选项或启用 setspace \\doublespacing 后复核总页数。",
        };
      }
    }
    return {
      strength: "required",
      status: "pass",
      summary: `已加载 \\documentclass[${classOpts}]{elsarticle}`,
      line: classLine,
      remediation: "Elsevier 文档类核验通过。",
    };
  }

  if (id === "miccai") {
    if (actualClass !== "llncs") {
      return {
        strength: "required",
        status: "fail",
        summary: `当前使用 \\documentclass{${actualClass}}，未加载 Springer LNCS (\\documentclass[runningheads]{llncs})`,
        line: classLine,
        remediation: "MICCAI 投稿必须使用当届 LNCS 模板并保留预置匿名作者占位区。",
      };
    }
    return {
      strength: "required",
      status: "pass",
      summary: `已加载 \\documentclass[${classOpts}]{llncs}`,
      line: classLine,
      remediation: "LNCS 文档类已加载，初投请同时核对当届匿名作者区格式。",
    };
  }

  if (id === "acm-mm") {
    if (actualClass !== "acmart" || !/\bsigconf\b/.test(classOpts)) {
      return {
        strength: "required",
        status: "fail",
        summary: `当前为 \\documentclass[${classOpts}]{${actualClass}}，未加载 \\documentclass[sigconf]{acmart}`,
        line: classLine,
        remediation: "ACM Multimedia 技术论文须使用 \\documentclass[sigconf,anonymous,review]{acmart}。",
      };
    }
    if (params.stage === "initial" && !/\banonymous\b/.test(classOpts)) {
      return {
        strength: "required",
        status: "fail",
        summary: `acmart 选项 (${classOpts}) 缺少双盲初投必需的 anonymous 参数`,
        line: classLine,
        remediation: "初投请在 acmart 选项中加入 anonymous,review。",
      };
    }
    return {
      strength: "required",
      status: "pass",
      summary: `已加载 \\documentclass[${classOpts}]{acmart}`,
      line: classLine,
      remediation: "ACM acmart 文档类核验通过。",
    };
  }

  // Custom or general venue fallback
  if (params.journal.texClass && actualClass !== params.journal.texClass) {
    return {
      strength: params.journal.custom ? "advisory" : "required",
      status: "needs_review",
      summary: `当前文档类为 ${actualClass}，与目标配置 ${params.journal.texClass} 不一致`,
      line: classLine,
      remediation: `请对照目标期刊官方模板确认是否需要切换为 ${params.journal.texClass}。`,
    };
  }
  return {
    strength: params.journal.custom ? "advisory" : "required",
    status: "pass",
    summary: `已加载文档类 \\documentclass[${classOpts}]{${actualClass}}`,
    line: classLine,
    remediation: "文档类已匹配当前配置。",
  };
}

function inspectMediaHighlightsFile(
  paperDir: string,
  allFiles: string[],
): {
  foundFile?: string;
  bulletCount: number;
  overlongItems: Array<{ index: number; length: number; line: number; text: string }>;
} {
  const hit = allFiles.find((f) => /(?:^|\/)highlights?\.(?:txt|md|tex)$/i.test(f));
  if (!hit) return { bulletCount: 0, overlongItems: [] };
  const raw = readFileSync(resolveUnder(paperDir, hit), "utf8").replace(/\r\n?/g, "\n");
  const lines = raw.split("\n");
  const bullets: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || /^%|^#|^\\(?:documentclass|usepackage|begin|end|section|title)\b/.test(t)) continue;
    const stripped = t
      .replace(/^(?:\\item\b|[-*•]|\d+[.)])\s*/, "")
      .replace(/\\[a-zA-Z]+\s*\{([^}]*)\}/g, "$1")
      .trim();
    if (stripped.length >= 5) {
      bullets.push({ line: i + 1, text: stripped });
    }
  }
  const overlongItems = bullets
    .map((b, idx) => ({ index: idx + 1, length: b.text.length, line: b.line, text: b.text }))
    .filter((b) => b.length > 85);
  return {
    foundFile: hit,
    bulletCount: bullets.length,
    overlongItems,
  };
}

const GENERAL_UNBOUND_VENUE_PROFILE: JournalProfile = {
  id: "general",
  name: "通用学术稿件（未设置目标刊会）",
  shortName: "通用学术稿件",
  publisher: "General",
  category: "journal",
  reviewModel: "single_blind",
  venueSearchQuery: "",
  columns: 1,
  texClass: "",
  texClassOptions: "",
  extraPackages: [],
  bibStyle: "unsrt",
  abstractBeforeMaketitle: false,
  figureSpec: {
    singleColMm: 88,
    doubleColMm: 180,
    preferredFont: "ArialMT",
    fontRangePt: [7.5, 10],
  },
  writingConventions: {
    figAbbrevInSentence: "Fig. 1 / Figure 1",
    eqAbbrevInSentence: "Eq. (1)",
    englishVariant: "US",
    styleNotes: "通用学术论文规范：绑定具体目标期刊或会议后将自动启用该刊官方页数、摘要词数与模板核查。",
  },
  custom: true,
};

export async function runSubmissionPreflight(params: {
  paperDir: string;
  journalId?: string;
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
  entryTex?: string;
  pdfRelPath?: string;
  unsavedBuffers?: Record<string, string>;
  signal?: AbortSignal;
}): Promise<SubmissionPreflightReport> {
  if (params.signal?.aborted) throw new AppError(499, "投稿前检查已取消");
  const cfg = loadPaperProjectConfig(params.paperDir);
  const rawJournalId = (params.journalId ?? cfg.targetJournalId ?? "").trim();
  const journal = rawJournalId ? getJournalById(rawJournalId) : GENERAL_UNBOUND_VENUE_PROFILE;
  if (!journal) throw new AppError(400, `未找到目标刊会配置: ${rawJournalId}`);

  const stage: SubmissionStage = params.stage ?? cfg.submissionStage ?? "initial";
  const articleType: SubmissionArticleType = params.articleType ?? cfg.submissionArticleType ?? "regular";

  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  if (!texFiles.length) {
    throw new AppError(422, "当前论文目录内没有可检查的 .tex 源文件");
  }
  const entryFile = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
  const docs = collectManuscriptTexContents(params.paperDir, entryFile, allFiles, params.unsavedBuffers);
  const entryDoc = docs[0];
  const entryTexVersion = versionOf(entryDoc.raw);

  const defaultPdfRel = params.pdfRelPath?.trim() || entryFile.replace(/\.tex$/i, ".pdf");
  const pdfAbs = resolveUnder(params.paperDir, defaultPdfRel);
  const hasPdf = existsSync(pdfAbs) && statSync(pdfAbs).isFile();
  const pdfPath = hasPdf ? defaultPdfRel : null;
  const pdfVersion = hasPdf ? fileVersion(pdfAbs) : null;

  const struct = analyzeManuscriptStructureAndWords(docs);
  if (params.signal?.aborted) throw new AppError(499, "投稿前检查已取消");
  const pageMetrics = await measureCompiledPdfBoundaries(hasPdf ? pdfAbs : null, struct.hasBibCommand);
  if (params.signal?.aborted) throw new AppError(499, "投稿前检查已取消");

  const ruleEval = evaluateVenueSubmissionRules({
    journal,
    stage,
    articleType,
    totalPages: pageMetrics.totalPages ?? undefined,
    mainTextPages: pageMetrics.mainTextPages ?? undefined,
    referencePages: pageMetrics.referencePages ?? undefined,
    abstractWords: struct.abstractWords ?? undefined,
  });

  let preflightState: StoredPreflightFile = { schemaVersion: 1, updatedAt: 0, exceptions: {} };
  try {
    preflightState = loadPreflightState(params.paperDir);
  } catch {
    preflightState = { schemaVersion: 1, updatedAt: 0, exceptions: {} };
  }
  const savedExceptions = preflightState.exceptions;
  const checkedVersion = {
    entryTex: entryFile,
    entryTexVersion,
    pdfPath,
    pdfVersion,
  };

  const rules: PreflightRuleResult[] = [];
  const pushRule = (item: Omit<PreflightRuleResult, "checkedVersion" | "exception">) => {
    const exc = savedExceptions[item.ruleId];
    const shouldApplyExc =
      exc &&
      exc.confirmedByAuthor &&
      (item.status === "fail" || item.status === "advisory_warn" || item.status === "needs_review");
    rules.push({
      ...item,
      checkedVersion,
      ...(exc ? { exception: exc } : {}),
      status: shouldApplyExc ? "exception_noted" : item.status,
    });
  };

  // 1. Official Template & Style Loading Rule
  const tplCheck = inspectTemplateCompliance({
    paperDir: params.paperDir,
    allFiles,
    entryFile,
    entryRaw: entryDoc.raw,
    entryMasked: entryDoc.masked,
    journal,
    stage,
  });
  pushRule({
    ruleId: `${journal.id}.template.class_and_style`,
    title: "当届官方模板与样式加载核查",
    category: "template",
    strength: tplCheck.strength,
    status: tplCheck.status,
    basis: {
      authority: journal.custom ? "unverified" : "official",
      venueId: journal.id,
      venueName: journal.name,
      edition: journal.edition,
      stage,
      articleType,
      sourceUrl: journal.officialSourceUrl || journal.templateSourceUrl,
      verifiedOn: "2026-12-27",
      description:
        journal.category === "conference"
          ? `${journal.shortName}${journal.edition ? " " + journal.edition : ""} 要求实际加载当届官方样式宏包而非仅使用近似边距`
          : `${journal.shortName} 文档类与行距版式要求`,
    },
    measurement: {
      summary: tplCheck.summary,
    },
    location: {
      file: entryFile,
      line: tplCheck.line,
    },
    remediation: tplCheck.remediation,
  });

  // 2. Main Page Budget & Body/References Boundary Rule
  const pr = ruleEval.pageRule;
  const prStrength: PreflightRuleStrength =
    pr.strength === "required"
      ? "required"
      : pr.strength === "advisory" || pr.strength === "exempt"
        ? "advisory"
        : "unknown";
  let prStatus: PreflightRuleStatus;
  let prSummary = pageMetrics.boundaryDetail;
  let prRemediation = pr.scopeNote;

  if (prStrength === "unknown") {
    prStatus = "unknown";
    prSummary =
      pageMetrics.totalPages !== null
        ? `当前成稿共 ${pageMetrics.totalPages} 页；该目标尚未核实通用硬性页数上限（不设无依据硬拦截）`
        : "尚未核实通用硬性页数上限（待查官方正文）";
    prRemediation = "请在投稿系统中核对该稿型最新官方页数条款，切勿采信第三方非官方汇总数字。";
  } else if (pr.strength === "exempt") {
    prStatus = "pass";
    prSummary =
      pageMetrics.totalPages !== null
        ? `当前成稿共 ${pageMetrics.totalPages} 页（当前稿型/阶段豁免初投硬性页数上限）`
        : pr.scopeNote;
  } else if (pr.measure === "mainTextPagesExcludingReferences") {
    if (
      pageMetrics.boundaryConfidence === "no_pdf" ||
      pageMetrics.boundaryConfidence === "unclear" ||
      pageMetrics.mainTextPages === null
    ) {
      prStatus = "needs_review";
      prRemediation =
        "编译成稿 PDF 并确保「References / 参考文献」节标题清晰可识别后重新核查；边界不清时系统不会判定通过。";
    } else if (pr.limit !== undefined && pageMetrics.mainTextPages > pr.limit) {
      prStatus = prStrength === "required" ? "fail" : "advisory_warn";
      prSummary = `正文实测 ${pageMetrics.mainTextPages} 页 > 上限 ${pr.limit} 页（${pageMetrics.boundaryDetail}）`;
      prRemediation = `请将正文与图表收紧至第 ${pr.limit} 页以内（纯参考文献可位于第 ${pr.limit + 1} 页及之后）。`;
    } else {
      prStatus = "pass";
      prSummary = `正文实测 ${pageMetrics.mainTextPages} 页 ≤ 上限 ${pr.limit} 页（${pageMetrics.boundaryDetail}）`;
    }
  } else {
    // mainPdfPagesIncludingReferences
    if (pageMetrics.totalPages === null) {
      prStatus = prStrength === "required" ? "needs_review" : "advisory_warn";
      prRemediation = "请先编译生成最新成稿 PDF 以核对含参考文献总页数。";
    } else if (pr.limit !== undefined && pageMetrics.totalPages > pr.limit) {
      prStatus = prStrength === "required" ? "fail" : "advisory_warn";
      prSummary = `含文献总页数 ${pageMetrics.totalPages} 页 > ${
        prStrength === "required" ? "官方上限" : "建议参考"
      } ${pr.limit} 页`;
      prRemediation =
        journal.id === "ieee-tmi"
          ? `IEEE TMI 普通初投含参考文献不得超过 ${pr.limit} 页，且禁止将正文超限实验简单拆入补充 PDF。`
          : `请对照 ${journal.shortName} 当前阶段篇幅要求精简至 ${pr.limit} 页内，或注明豁免理由。`;
    } else {
      prStatus = "pass";
      prSummary =
        pr.limit !== undefined
          ? `含文献总页数 ${pageMetrics.totalPages} 页 ≤ 上限 ${pr.limit} 页`
          : `当前成稿共 ${pageMetrics.totalPages} 页（${pr.scopeNote}）`;
    }
  }

  pushRule({
    ruleId: pr.ruleId,
    title:
      pr.measure === "mainTextPagesExcludingReferences"
        ? "正文页数上限（不含参考文献）与边界核查"
        : "成稿总页数与阶段篇幅核查",
    category: "length",
    strength: prStrength,
    status: prStatus,
    basis: {
      authority: pr.authority,
      venueId: journal.id,
      venueName: journal.name,
      edition: pr.edition ?? journal.edition,
      stage,
      articleType,
      sourceUrl: pr.source ?? journal.officialSourceUrl,
      section: pr.section,
      verifiedOn: pr.verifiedOn,
      description: pr.scopeNote,
    },
    measurement: {
      summary: prSummary,
      numericActual:
        pr.measure === "mainTextPagesExcludingReferences"
          ? (pageMetrics.mainTextPages ?? undefined)
          : (pageMetrics.totalPages ?? undefined),
      numericLimit: pr.limit,
      unit: "页",
      boundaryConfidence: pageMetrics.boundaryConfidence,
    },
    location: pdfPath
      ? { file: pdfPath, page: pageMetrics.referenceStartPage ?? pageMetrics.totalPages ?? 1 }
      : { file: entryFile, line: 1 },
    remediation: prRemediation,
  });

  // 2b. Separate Reference Page Budget (e.g., MICCAI / ACM MM <= 2 pages)
  if (ruleEval.referencePageRule) {
    const rr = ruleEval.referencePageRule;
    let rrStatus: PreflightRuleStatus = "needs_review";
    let rrSummary = pageMetrics.boundaryDetail;
    if (
      pageMetrics.boundaryConfidence === "no_pdf" ||
      pageMetrics.boundaryConfidence === "unclear" ||
      pageMetrics.referencePages === null
    ) {
      rrStatus = "needs_review";
    } else if (rr.limit !== undefined && pageMetrics.referencePages > rr.limit) {
      rrStatus =
        pageMetrics.boundaryConfidence === "shared_page" && pageMetrics.referencePages === rr.limit + 1
          ? "needs_review"
          : "fail";
      rrSummary = `参考文献跨 ${pageMetrics.referencePages} 页（上限 ${rr.limit} 页；${pageMetrics.boundaryDetail}）`;
    } else {
      rrStatus = "pass";
      rrSummary = `参考文献共 ${pageMetrics.referencePages} 页 ≤ 上限 ${rr.limit} 页`;
    }
    pushRule({
      ruleId: rr.ruleId,
      title: "独立参考文献页数上限核查",
      category: "length",
      strength: "required",
      status: rrStatus,
      basis: {
        authority: rr.authority,
        venueId: journal.id,
        venueName: journal.name,
        edition: rr.edition ?? journal.edition,
        stage,
        articleType,
        sourceUrl: rr.source ?? journal.officialSourceUrl,
        verifiedOn: rr.verifiedOn,
        description: rr.scopeNote,
      },
      measurement: {
        summary: rrSummary,
        numericActual: pageMetrics.referencePages ?? undefined,
        numericLimit: rr.limit,
        unit: "页",
        boundaryConfidence: pageMetrics.boundaryConfidence,
      },
      location: pdfPath
        ? { file: pdfPath, page: pageMetrics.referenceStartPage ?? 1 }
        : { file: entryFile, line: 1 },
      remediation: `请确保纯参考文献控制在 ${rr.limit} 页以内。`,
    });
  }

  // 3. Abstract Word Count & Format Rule
  const ar = ruleEval.abstractRule;
  const arStrength: PreflightRuleStrength =
    ar.strength === "required" ? "required" : ar.strength === "advisory" ? "advisory" : "unknown";
  let arStatus: PreflightRuleStatus = "unknown";
  let arSummary = "";
  if (struct.abstractWords === null) {
    arStatus = arStrength === "unknown" ? "unknown" : "needs_review";
    arSummary = "未在主稿中检测到 \\begin{abstract} 或 \\abstract{...}";
  } else if (arStrength === "unknown" || ar.limit === undefined) {
    arStatus = "unknown";
    arSummary = `实测摘要 ${struct.abstractWords} 词（该目标未设已核实官方词数硬上限）`;
  } else if (struct.abstractWords > ar.limit) {
    arStatus = arStrength === "required" ? "fail" : "advisory_warn";
    arSummary = `实测摘要 ${struct.abstractWords} 词 > ${
      arStrength === "required" ? "官方上限" : "建议参考"
    } ${ar.limit} 词`;
  } else {
    arStatus = "pass";
    arSummary = `实测摘要 ${struct.abstractWords} 词 ≤ ${ar.limit} 词`;
  }
  pushRule({
    ruleId: ar.ruleId,
    title: "摘要词数与独立性核查",
    category: "length",
    strength: arStrength,
    status: arStatus,
    basis: {
      authority: ar.authority,
      venueId: journal.id,
      venueName: journal.name,
      edition: ar.edition ?? journal.edition,
      stage,
      articleType,
      sourceUrl: ar.source ?? journal.officialSourceUrl,
      section: ar.section,
      verifiedOn: ar.verifiedOn,
      description: ar.scopeNote,
    },
    measurement: {
      summary: arSummary,
      numericActual: struct.abstractWords ?? undefined,
      numericLimit: ar.limit,
      unit: "词",
    },
    location: struct.abstractLocation ?? { file: entryFile, line: 1 },
    remediation:
      ar.limit !== undefined
        ? `请将摘要控制在 ${ar.limit} 词以内并保持自足可读。`
        : "请在投稿前核对摘要完整度。",
  });

  // 4. Venue-Specific Deep Rules (TMI, CVPR 2027, Nature Comms, MedIA, and Double-Blind Conferences)
  const isDoubleBlindConf =
    journal.category === "conference" && (stage === "initial" || stage === "discussion");

  if (isDoubleBlindConf) {
    const firstLeak = struct.anonymitySignals[0];
    pushRule({
      ruleId: `${journal.id}.double_blind.source_scan`,
      title: "双盲匿名署名、致谢与外链扫描",
      category: "anonymity",
      strength: "required",
      status: struct.anonymitySignals.length > 0 ? "fail" : "pass",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        edition: journal.edition,
        stage,
        articleType,
        sourceUrl: journal.officialSourceUrl,
        verifiedOn: "2026-12-27",
        description: `${journal.shortName}${journal.edition ? " " + journal.edition : ""} 初投/评审阶段执行严格双盲审稿，禁止出现作者实名、致谢基金号或实名代码仓库链接`,
      },
      measurement: {
        summary:
          struct.anonymitySignals.length > 0
            ? `发现 ${struct.anonymitySignals.length} 处疑似实名/致谢/账号泄漏信号（首处：${firstLeak.reason}）`
            : "源稿未检出显式非匿名 \\author、致谢章节或实名代码链接",
        numericActual: struct.anonymitySignals.length,
        numericLimit: 0,
        unit: "处",
      },
      location: firstLeak
        ? { file: firstLeak.file, line: firstLeak.line, excerpt: firstLeak.excerpt }
        : { file: entryFile, line: 1 },
      remediation:
        "请隐藏实名作者、单位、致谢和基金资助段落，并将代码仓库替换为 Anonymous GitHub 或随补充材料匿名打包（配合下方「匿名交付包检查」复核 PDF 元数据）。",
    });
  }

  if (journal.id === "cvpr" || journal.id === "icml" || journal.id === "iclr") {
    pushRule({
      ruleId: `${journal.id}.${journal.edition || "current"}.llm_disclosure`,
      title: "必填 LLM / AI 使用声明段落核查",
      category: "disclosure",
      strength: "required",
      status: struct.llmDisclosureLoc ? "pass" : "fail",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        edition: journal.edition,
        stage,
        articleType,
        sourceUrl: journal.officialSourceUrl,
        verifiedOn: "2026-12-27",
        description: `${journal.shortName} ${journal.edition || ""} 要求稿件包含明确的大模型/AI 使用声明（即使未使用任何相关工具也须如实声明，且可置于额外页）`,
      },
      measurement: {
        summary: struct.llmDisclosureLoc
          ? `已检测到声明段落（${struct.llmDisclosureLoc.file}:L${struct.llmDisclosureLoc.line}）`
          : "未在稿件中检测到 LLM / AI Usage Statement 段落",
      },
      location: struct.llmDisclosureLoc ?? { file: entryFile, line: 1 },
      remediation:
        "请在结论后/参考文献前补充 LLM Usage Statement（由作者核实确认实际工具使用范围，不可仅凭本地日志自动宣称未使用 AI）。",
    });
  }

  if (journal.id === "general") {
    pushRule({
      ruleId: "general.venue.bind_recommendation",
      title: "目标期刊 / 会议绑定提示",
      category: "structure",
      strength: "advisory",
      status: "advisory_warn",
      basis: {
        authority: "advisory",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        verifiedOn: "2026-12-27",
        description: "未绑定特定期刊或会议时不套用任何刊会的硬性模板或页数拦截，仅做基础文档结构与成稿实测",
      },
      measurement: {
        summary: `当前未设置目标刊会 · 正文共 ${struct.sections.length} 个一级小节，展示项 ${struct.displayItemCount} 个（图 ${struct.figureCount} + 表 ${struct.tableCount}）`,
      },
      location: { file: entryFile, line: 1 },
      remediation:
        "准备投稿特定期刊或会议时，请点击上方「更换刊会」以启用对应的官方模板、页数上限、双盲及材料核查。",
    });
  }

  if (journal.id === "ieee-tmi") {
    pushRule({
      ruleId: "ieee-tmi.keywords.required",
      title: "IEEE Index Terms / Keywords 关键词核查",
      category: "structure",
      strength: "required",
      status: struct.hasKeywords ? "pass" : "fail",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://ieeetmi.org/authors-instructions/",
        section: "1.3",
        verifiedOn: "2026-12-27",
        description: "IEEE TMI 要求摘要后附规范关键词（IEEEkeywords）",
      },
      measurement: {
        summary: struct.hasKeywords ? "已包含关键词环境" : "未检测到 \\begin{IEEEkeywords} 或 \\keywords",
      },
      location: struct.abstractLocation ?? { file: entryFile, line: 1 },
      remediation: "请在摘要下方补充 \\begin{IEEEkeywords}...\\end{IEEEkeywords}。",
    });
  }

  if (journal.id === "nature-comms") {
    // Unreferenced abstract rule + Main text word budget (~5000 words excl. Methods/Refs/Captions) + Display items (~10) + Data/Code Availability
    pushRule({
      ruleId: "nature-comms.abstract.no_citations",
      title: "Nature Communications 摘要无引文核查",
      category: "structure",
      strength: "required",
      status: struct.abstractCitations === 0 ? "pass" : "fail",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://www.nature.com/documents/ncomms-submission-guide.pdf",
        verifiedOn: "2026-12-27",
        description: "Nature Communications Article 摘要应自足呈现背景与主要结论，不得包含文献引用编号",
      },
      measurement: {
        summary:
          struct.abstractCitations === 0
            ? "摘要内含引文 0 处"
            : `摘要内检测到 ${struct.abstractCitations} 处 \\cite 引用`,
        numericActual: struct.abstractCitations,
        numericLimit: 0,
        unit: "处",
      },
      location: struct.abstractLocation ?? { file: entryFile, line: 1 },
      remediation: "请移除摘要中的 \\cite 命令，将具体文献对比移入 Introduction。",
    });

    pushRule({
      ruleId: "nature-comms.body.words_and_display",
      title: "正文词数（引言/结果/讨论，不含 Methods）与展示项统计",
      category: "length",
      strength: "advisory",
      status:
        struct.mainBodyWordsExclMethodsAndRefs > 5500 || struct.displayItemCount > 10
          ? "advisory_warn"
          : "pass",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://www.nature.com/documents/ncomms-submission-guide.pdf",
        verifiedOn: "2026-12-27",
        description:
          "Nature Communications Article 通常参照约 5,000 词主正文（Introduction + Results + Discussion，不含摘要、Methods、参考文献与图注）及至多 10 个展示项（图+表）",
      },
      measurement: {
        summary: `主正文约 ${struct.mainBodyWordsExclMethodsAndRefs} 词（Methods 另计 ${struct.methodsWords} 词） · 展示项共 ${struct.displayItemCount} 个（图 ${struct.figureCount} + 表 ${struct.tableCount}）`,
        numericActual: struct.mainBodyWordsExclMethodsAndRefs,
        numericLimit: 5000,
        unit: "词",
      },
      location: { file: entryFile, line: 1 },
      remediation: "若展示项超过 10 个，可将次要消融图移作 Supplementary Figures / Extended Data。",
    });

    const needDataCodeStrict = stage === "revision" || stage === "camera_ready";
    pushRule({
      ruleId: "nature-comms.availability.data_and_code",
      title: "Data Availability 与 Code Availability 声明核查",
      category: "disclosure",
      strength: needDataCodeStrict ? "required" : "advisory",
      status:
        struct.dataAvailLoc && struct.codeAvailLoc ? "pass" : needDataCodeStrict ? "fail" : "advisory_warn",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://www.nature.com/ncomms/editorial-policies/reporting-standards",
        verifiedOn: "2026-12-27",
        description:
          "Nature Portfolio 要求稿件包含明确的 Data Availability（及适用时的 Code Availability）声明节",
      },
      measurement: {
        summary: `Data Availability: ${struct.dataAvailLoc ? "已包含" : "缺失"} · Code Availability: ${
          struct.codeAvailLoc ? "已包含" : "缺失"
        }`,
      },
      location: struct.dataAvailLoc ?? struct.codeAvailLoc ?? { file: entryFile, line: 1 },
      remediation: "请在 Methods 后补充 \\section*{Data Availability} 与 \\section*{Code Availability}。",
    });
  }

  if (journal.id === "elsevier-media") {
    const hl = inspectMediaHighlightsFile(params.paperDir, allFiles);
    let hlStatus: PreflightRuleStatus = "pass";
    let hlSummary = "";
    let hlLine = 1;
    if (!hl.foundFile) {
      hlStatus = "fail";
      hlSummary = "论文目录内未找到独立 Highlights 文件（highlights.txt / .md / .tex）";
    } else if (hl.bulletCount < 3 || hl.bulletCount > 5) {
      hlStatus = "fail";
      hlSummary = `${hl.foundFile} 当前共 ${hl.bulletCount} 条（官方要求 3–5 条）`;
    } else if (hl.overlongItems.length > 0) {
      hlStatus = "fail";
      const firstOver = hl.overlongItems[0];
      hlLine = firstOver.line;
      hlSummary = `${hl.foundFile} 第 ${firstOver.index} 条含空格共 ${firstOver.length} 字符 > 上限 85 字符`;
    } else {
      hlSummary = `${hl.foundFile} 共 ${hl.bulletCount} 条，每条均 ≤ 85 字符（含空格）`;
    }
    pushRule({
      ruleId: "elsevier-media.highlights.file_and_length",
      title: "独立 Highlights 文件与 85 字符上限核查",
      category: "materials",
      strength: "required",
      status: hlStatus,
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://www.sciencedirect.com/science/journal/13618415/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        description: "MedIA 要求单独提交 Highlights 文件（3–5 条核心发现，每条含空格至多 85 个字符）",
      },
      measurement: {
        summary: hlSummary,
        numericActual: hl.overlongItems[0]?.length ?? hl.bulletCount,
        numericLimit: hl.overlongItems.length ? 85 : 5,
        unit: hl.overlongItems.length ? "字符" : "条",
      },
      location: { file: hl.foundFile || entryFile, line: hlLine },
      remediation: "请创建 highlights.txt（3–5 条，每条含空格不超过 85 字符）。",
    });

    const sigFile = allFiles.find((f) =>
      /(?:^|\/)(?:significance|statement[-_]of[-_]significance)\.(?:tex|md|txt)$/i.test(f),
    );
    const sigInTex = docs.some((d) => /Statement\s+of\s+Significance/i.test(d.masked));
    const gaFile = allFiles.find((f) =>
      /(?:^|\/)graphical[-_]abstract\.(?:pdf|png|jpe?g|svg|ai|eps|tif?f)$/i.test(f),
    );
    pushRule({
      ruleId: "elsevier-media.companion.significance_and_ga",
      title: "Statement of Significance 与 Graphical Abstract 核查",
      category: "materials",
      strength: "required",
      status: (sigFile || sigInTex) && gaFile ? "pass" : "fail",
      basis: {
        authority: "official",
        venueId: journal.id,
        venueName: journal.name,
        stage,
        articleType,
        sourceUrl: "https://www.sciencedirect.com/science/journal/13618415/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        description:
          "MedIA 投稿要求提供 Statement of Significance（研究意义逐问说明）与独立 Graphical Abstract 图形摘要",
      },
      measurement: {
        summary: `Statement of Significance: ${sigFile || (sigInTex ? "稿内已含" : "缺失")} · Graphical Abstract: ${
          gaFile || "缺失"
        }`,
      },
      location: { file: sigFile || gaFile || entryFile, line: 1 },
      remediation:
        "请准备 significance.md（或 statement_of_significance.tex）与 graphical_abstract.pdf/.png。",
    });
  }

  const hardRequirements = rules.filter((r) => r.strength === "required");
  const advisories = rules.filter((r) => r.strength === "advisory");
  const unknownRules = rules.filter((r) => r.strength === "unknown");

  const anyHardFail = hardRequirements.some((r) => r.status === "fail");
  const anyHardNeedsReview = hardRequirements.some((r) => r.status === "needs_review");
  const anyExceptionNoted = hardRequirements.some((r) => r.status === "exception_noted");

  // Hard invariant (B12): When the edition template is not loaded OR main-text/reference page boundary is unclear,
  // allPassed MUST NEVER be true (even if an exception note was recorded).
  const templateNotLoaded = tplCheck.status === "fail" || tplCheck.status === "needs_review";
  const boundaryUnclearForSplitRule =
    pr.measure === "mainTextPagesExcludingReferences" &&
    (pageMetrics.boundaryConfidence === "unclear" || pageMetrics.boundaryConfidence === "no_pdf");

  const allPassed =
    hardRequirements.every((r) => r.status === "pass") && !templateNotLoaded && !boundaryUnclearForSplitRule;

  const canProceedWithExceptions =
    !anyHardFail &&
    !anyHardNeedsReview &&
    !templateNotLoaded &&
    !boundaryUnclearForSplitRule &&
    hardRequirements.every((r) => r.status === "pass" || r.status === "exception_noted");

  const overallVerdict: SubmissionPreflightReport["overallVerdict"] = anyHardFail
    ? "blocked"
    : allPassed
      ? "ready_to_submit"
      : canProceedWithExceptions && anyExceptionNoted
        ? "ready_with_exceptions"
        : "needs_human_review";

  const summaryText =
    overallVerdict === "ready_to_submit"
      ? `✓ ${journal.shortName}${journal.edition ? " " + journal.edition : ""} 硬性要求核查全通过（硬性 ${hardRequirements.length} 项 · 建议 ${advisories.length} 项 · 待查 ${unknownRules.length} 项）`
      : overallVerdict === "ready_with_exceptions"
        ? `ℹ 硬性要求中含已登记例外（${hardRequirements.filter((r) => r.status === "exception_noted").length} 项），请投稿前人工复核豁免依据`
        : overallVerdict === "blocked"
          ? `✕ 检出 ${hardRequirements.filter((r) => r.status === "fail").length} 项违反官方硬性要求的阻塞问题，请修复或登记例外依据`
          : `⚠ 存在待核对条件（如当届模板未确认加载或正文/文献页边界不清），不能判定全通过`;

  return {
    checkedAt: Date.now(),
    venueId: journal.id,
    venueName: journal.name,
    shortName: journal.shortName,
    category: journal.category,
    edition: journal.edition,
    stage,
    articleType,
    checkedVersion,
    pageMetrics,
    textMetrics: {
      abstractWords: struct.abstractWords,
      abstractCitations: struct.abstractCitations,
      abstractLocation: struct.abstractLocation,
      mainBodyWordsExclMethodsAndRefs: struct.mainBodyWordsExclMethodsAndRefs,
      methodsWords: struct.methodsWords,
      figureCount: struct.figureCount,
      tableCount: struct.tableCount,
      displayItemCount: struct.displayItemCount,
      sections: struct.sections,
    },
    allPassed,
    canProceedWithExceptions,
    overallVerdict,
    summaryText,
    exceptionsUpdatedAt: preflightState.updatedAt,
    hardRequirements,
    advisories,
    unknownRules,
    rules,
  };
}
