import { AppError, resolveUnder } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex } from "./paperTree.js";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import path from "node:path";
import { renderPdfPagePng } from "./pdfInteractive.js";

function header(file: string, limit = 128 * 1024) {
  const fd = openSync(file, "r");
  const buf = Buffer.allocUnsafe(limit);
  try {
    return buf.subarray(0, readSync(fd, buf, 0, limit, 0));
  } finally {
    closeSync(fd);
  }
}

export interface FigureCandidateBinding {
  id: string;
  figureNumber?: number;
  subIndex?: number;
  subLetter?: string;
  panelId?: string;
  caption: string;
  label: string;
  parentCaption?: string;
  parentLabel?: string;
  texFile: string;
  lineStart: number;
  reason?: string;
}

export interface FigureTexReference {
  texFile: string;
  lineStart: number;
  lineEnd: number;
  sectionTitle: string;
  envType: string; // "figure" | "figure*" | "wrapfigure" | "inline"
  isCrossColumn?: boolean;
  figureNumber?: number;
  subIndex?: number;
  subLetter?: string;
  panelId?: string; // e.g. "1b" or "1"
  caption: string;
  label: string;
  parentCaption?: string;
  parentLabel?: string;
  sharedParentCaption?: boolean;
  bindingMode?: "single" | "nested_subenv" | "submacro" | "shared_parent_caption" | "ambiguous" | "inline";
  widthSpec?: string;
  rawOptions?: string;
  rawSnippet: string;
}

export interface FigureProseMention {
  texFile: string;
  line: number;
  sectionTitle: string;
  sentence: string;
  mentionScope?: "subpanel" | "parent_figure" | "direct";
  targetLabel?: string;
}

export interface FigurePaperContext {
  figurePath: string;
  stem: string;
  ext: string;
  siblingAssets: {
    ai?: string;
    svg?: string;
    eps?: string;
    pdf?: string;
    png?: string;
    jpg?: string;
  };
  hasVectorMaster: boolean;
  masterVectorPath?: string;
  pixelWidth?: number;
  pixelHeight?: number;
  occurrences: FigureTexReference[];
  parentMentions: FigureProseMention[];
  subMentions: FigureProseMention[];
  proseMentions: FigureProseMention[];
  ambiguousBinding: boolean;
  ambiguityReason?: string;
  candidateBindings: FigureCandidateBinding[];
  locationSummary: string;
  purposeSummary: string;
}

export interface FigureRegionAnnotation {
  id: string;
  index: number;
  shape: "rect" | "ellipse";
  xPct: number; // 0..100 from top-left
  yPct: number; // 0..100 from top-left
  wPct: number; // 0..100
  hPct: number; // 0..100
  note: string;
}

/**
 * Zero-dependency PNG / JPEG / SVG dimension reader from file header bytes.
 */
export function readImageDimensions(absPath: string): { width?: number; height?: number } {
  if (!existsSync(absPath)) return {};
  try {
    const ext = path.extname(absPath).toLowerCase();
    const buf = header(absPath);

    // PNG: 8-byte signature + IHDR chunk (width at offset 16, height at offset 20, big-endian uint32)
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return {
        width: buf.readUInt32BE(16),
        height: buf.readUInt32BE(20),
      };
    }

    // JPEG: scan SOF0/SOF1/SOF2 markers (0xFFC0..0xFFC3)
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buf[offset + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
          return {
            height: buf.readUInt16BE(offset + 5),
            width: buf.readUInt16BE(offset + 7),
          };
        }
        if (marker === 0xd9 || marker === 0xda) break;
        const segLen = buf.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }

    // SVG: check viewBox or width/height attributes
    if (ext === ".svg") {
      const head = buf.subarray(0, 2048).toString("utf8");
      const vb = head.match(/viewBox\s*=\s*["'][\d.\s-]+?\s+([\d.]+)\s+([\d.]+)["']/i);
      if (vb) {
        return { width: Math.round(Number(vb[1])), height: Math.round(Number(vb[2])) };
      }
    }
  } catch {
    // ignore header parse errors
  }
  return {};
}

/**
 * Renders a PDF or PDF-compatible `.ai` vector file into a cached high-DPI PNG using TeX Live's `pdftoppm`
 * in ~150ms without needing to cold-start Adobe Illustrator just to preview or zoom!
 */
export async function renderVectorPdfOrAiToPng(absVectorPath: string, dpi = 200): Promise<string | null> {
  if (!existsSync(absVectorPath)) return null;
  try {
    if (!header(absVectorPath, 1024).includes("%PDF-")) return null;
    return await renderPdfPagePng(absVectorPath, 1, dpi);
  } catch {
    return null;
  }
}

function readBalancedGroup(
  text: string,
  openIndex: number,
  openCh: "{" | "[",
  closeCh: "}" | "]",
): { content: string; endIndex: number } | null {
  if (text[openIndex] !== openCh) return null;
  let depth = 1;
  let i = openIndex + 1;
  const start = i;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { content: text.slice(start, i - 1), endIndex: i };
}

function extractAllCommands(rawText: string, maskedText: string, commandNames: string[]): string[] {
  const results: string[] = [];
  const regex = new RegExp(`\\\\(?:${commandNames.join("|")})\\*?(?:\\s*\\[[^\\]]*\\])*\\s*\\{`, "g");
  let m: RegExpExecArray | null;
  while ((m = regex.exec(maskedText)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const grp = readBalancedGroup(rawText, braceIdx, "{", "}");
    if (grp) {
      const cleaned = grp.content
        .replace(/\\label\s*\{[^}]*\}/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) results.push(cleaned);
    }
  }
  return results;
}

function extractAllLabels(rawText: string, maskedText: string): string[] {
  const labels: string[] = [];
  const regex = /\\label\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(maskedText)) !== null) {
    const braceIdx = m.index + m[0].length - 1;
    const grp = readBalancedGroup(rawText, braceIdx, "{", "}");
    if (grp) {
      const lb = grp.content.trim();
      if (lb) labels.push(lb);
    }
  }
  return labels;
}

interface SubpanelContainer {
  kind: "nested_subenv" | "submacro";
  startOffset: number;
  endOffset: number;
  caption: string;
  label: string;
  bodyRaw: string;
  bodyMasked: string;
}

function extractSubpanelContainers(rawBlock: string, maskedBlock: string): SubpanelContainer[] {
  const containers: SubpanelContainer[] = [];

  // 1. Nested subfigure / subtable / minipage environments
  const subEnvRe = /\\begin\s*\{(subfigure|subtable|minipage)\}/g;
  let em: RegExpExecArray | null;
  while ((em = subEnvRe.exec(maskedBlock)) !== null) {
    const envName = em[1];
    const startIdx = em.index;
    const endTokenRe = new RegExp(`\\\\(begin|end)\\s*\\{${envName}\\}`, "g");
    endTokenRe.lastIndex = startIdx + em[0].length;
    let depth = 1;
    let endIdx = -1;
    let tm: RegExpExecArray | null;
    while ((tm = endTokenRe.exec(maskedBlock)) !== null) {
      if (tm[1] === "begin") depth++;
      else depth--;
      if (depth === 0) {
        endIdx = tm.index + tm[0].length;
        break;
      }
    }
    if (endIdx < 0) continue;
    const subRaw = rawBlock.slice(startIdx, endIdx);
    const subMasked = maskedBlock.slice(startIdx, endIdx);
    if (!/\\includegraphics\b/.test(subMasked)) continue;
    // For minipage, only treat as a subpanel container if there are >= 2 minipages or it has a caption/subcaption
    const caps = extractAllCommands(subRaw, subMasked, ["subcaption", "caption", "captionof"]);
    const lbs = extractAllLabels(subRaw, subMasked);
    containers.push({
      kind: "nested_subenv",
      startOffset: startIdx,
      endOffset: endIdx,
      caption: caps[0] ?? "",
      label: lbs[0] ?? "",
      bodyRaw: subRaw,
      bodyMasked: subMasked,
    });
    subEnvRe.lastIndex = endIdx;
  }

  const isInsideExisting = (pos: number) => containers.some((c) => pos >= c.startOffset && pos < c.endOffset);

  // 2. \subfloat[...][subcap]{body} and \subfigure[subcap]{body}
  const subFloatRe = /\\(subfloat|subfigure)\b/g;
  let fm: RegExpExecArray | null;
  while ((fm = subFloatRe.exec(maskedBlock)) !== null) {
    if (isInsideExisting(fm.index)) continue;
    let cursor = fm.index + fm[0].length;
    const optArgsRaw: string[] = [];
    const optArgsMasked: string[] = [];
    while (cursor < maskedBlock.length) {
      while (cursor < maskedBlock.length && /\s/.test(maskedBlock[cursor])) cursor++;
      if (maskedBlock[cursor] === "[") {
        const optM = readBalancedGroup(maskedBlock, cursor, "[", "]");
        const optR = readBalancedGroup(rawBlock, cursor, "[", "]");
        if (!optM || !optR) break;
        optArgsMasked.push(optM.content);
        optArgsRaw.push(optR.content);
        cursor = optM.endIndex;
      } else {
        break;
      }
    }
    while (cursor < maskedBlock.length && /\s/.test(maskedBlock[cursor])) cursor++;
    if (maskedBlock[cursor] !== "{") continue;
    const bodyM = readBalancedGroup(maskedBlock, cursor, "{", "}");
    const bodyR = readBalancedGroup(rawBlock, cursor, "{", "}");
    if (!bodyM || !bodyR) continue;
    if (!/\\includegraphics\b/.test(bodyM.content)) continue;

    const capArgRaw = optArgsRaw.length ? optArgsRaw[optArgsRaw.length - 1] : "";
    const capArgMasked = optArgsMasked.length ? optArgsMasked[optArgsMasked.length - 1] : "";
    const labelsInCap = extractAllLabels(capArgRaw, capArgMasked);
    const labelsInBody = extractAllLabels(bodyR.content, bodyM.content);
    const cleanedCap = capArgRaw
      .replace(/\\label\s*\{[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();

    containers.push({
      kind: "submacro",
      startOffset: fm.index,
      endOffset: bodyM.endIndex,
      caption: cleanedCap,
      label: labelsInCap[0] || labelsInBody[0] || "",
      bodyRaw: bodyR.content,
      bodyMasked: bodyM.content,
    });
    subFloatRe.lastIndex = bodyM.endIndex;
  }

  // 3. \subcaptionbox{subcap}[width][pos]{body}
  const subBoxRe = /\\subcaptionbox\*?/g;
  let bm: RegExpExecArray | null;
  while ((bm = subBoxRe.exec(maskedBlock)) !== null) {
    if (isInsideExisting(bm.index)) continue;
    let cursor = bm.index + bm[0].length;
    while (cursor < maskedBlock.length && /\s/.test(maskedBlock[cursor])) cursor++;
    if (maskedBlock[cursor] !== "{") continue;
    const capM = readBalancedGroup(maskedBlock, cursor, "{", "}");
    const capR = readBalancedGroup(rawBlock, cursor, "{", "}");
    if (!capM || !capR) continue;
    cursor = capM.endIndex;
    while (cursor < maskedBlock.length) {
      while (cursor < maskedBlock.length && /\s/.test(maskedBlock[cursor])) cursor++;
      if (maskedBlock[cursor] === "[") {
        const opt = readBalancedGroup(maskedBlock, cursor, "[", "]");
        if (!opt) break;
        cursor = opt.endIndex;
      } else {
        break;
      }
    }
    while (cursor < maskedBlock.length && /\s/.test(maskedBlock[cursor])) cursor++;
    if (maskedBlock[cursor] !== "{") continue;
    const bodyM = readBalancedGroup(maskedBlock, cursor, "{", "}");
    const bodyR = readBalancedGroup(rawBlock, cursor, "{", "}");
    if (!bodyM || !bodyR || !/\\includegraphics\b/.test(bodyM.content)) continue;

    const labelsInCap = extractAllLabels(capR.content, capM.content);
    const labelsInBody = extractAllLabels(bodyR.content, bodyM.content);
    const cleanedCap = capR.content
      .replace(/\\label\s*\{[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();

    containers.push({
      kind: "submacro",
      startOffset: bm.index,
      endOffset: bodyM.endIndex,
      caption: cleanedCap,
      label: labelsInCap[0] || labelsInBody[0] || "",
      bodyRaw: bodyR.content,
      bodyMasked: bodyM.content,
    });
    subBoxRe.lastIndex = bodyM.endIndex;
  }

  containers.sort((a, b) => a.startOffset - b.startOffset);
  // If only 1 minipage wraps the whole figure, do not treat it as a multi-panel subcontainer
  if (
    containers.length === 1 &&
    containers[0].kind === "nested_subenv" &&
    /^\\begin\s*\{minipage\}/.test(containers[0].bodyMasked)
  ) {
    return [];
  }
  return containers;
}

function parseSharedCaptionPanelClauses(caption: string): Array<{ letter: string; text: string }> {
  const markerRe = /(?:\(([a-zA-Z])\)|(?:^|[.;:\s])\b([a-zA-Z])\))\s+/g;
  const hits: Array<{ letter: string; markerStart: number; textStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(caption)) !== null) {
    const letter = (m[1] || m[2] || "").toLowerCase();
    const leadOffset = m[0].indexOf("(") >= 0 ? m[0].indexOf("(") : m[0].search(/[a-zA-Z]\)/);
    hits.push({
      letter,
      markerStart: m.index + Math.max(0, leadOffset),
      textStart: m.index + m[0].length,
    });
  }
  if (hits.length < 2 || hits[0].letter !== "a") return [];
  // Require sequential letters a, b, c... to avoid false hits on random parenthetical symbols
  const validHits: typeof hits = [];
  let expectedCode = 97; // 'a'
  for (const h of hits) {
    if (h.letter.charCodeAt(0) === expectedCode) {
      validHits.push(h);
      expectedCode++;
    }
  }
  if (validHits.length < 2) return [];
  return validHits.map((h, idx) => {
    const end = idx + 1 < validHits.length ? validHits[idx + 1].markerStart : caption.length;
    const clause = caption
      .slice(h.markerStart, end)
      .replace(/[;,.\s]+$/, "")
      .trim();
    return {
      letter: h.letter,
      text: clause.endsWith(".") ? clause : clause + ".",
    };
  });
}

function parseIncludeGraphicsCalls(maskedText: string, rawText: string) {
  const calls: Array<{
    offset: number;
    rawOptions: string;
    widthSpec?: string;
    argPath: string;
  }> = [];
  const re = /\\includegraphics(?:\s*\[([^\]]*)\])?\s*\{([^}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(maskedText)) !== null) {
    const rawOpts =
      rawText
        .slice(m.index, m.index + m[0].length)
        .match(/\[([^\]]*)\]/)?.[1]
        ?.trim() ?? "";
    const widthM = rawOpts.match(/\b(?:width|scale)\s*=\s*([^,\]]+)/);
    calls.push({
      offset: m.index,
      rawOptions: rawOpts,
      widthSpec: widthM ? widthM[1].trim() : undefined,
      argPath: m[2].trim(),
    });
  }
  return calls;
}

function orderManuscriptTexFiles(paperDir: string, texFiles: string[]): string[] {
  if (texFiles.length <= 1) return texFiles;
  try {
    const configuredMain = loadPaperProjectConfig(paperDir).mainTexFile;
    const main = entryFor(paperDir, undefined, configuredMain, texFiles);
    const graph = dependencyGraph(paperDir, main);
    const seen = new Set(graph.files);
    const rest = texFiles.filter((f) => !seen.has(f));
    return [...graph.files.filter((f) => texFiles.includes(f)), ...rest];
  } catch {
    return texFiles;
  }
}

/**
 * Resolves full academic identity, manuscript location (`.tex` file, line numbers, enclosing `\section`),
 * panel index (`1b`), separate parent vs subpanel captions & citations, and ambiguity candidates for any figure asset!
 */
export function resolveFigureContextInPaper(
  paperDir: string,
  figureRelPath: string,
  allPaperFiles: string[],
): FigurePaperContext {
  const normFig = figureRelPath.replace(/\\/g, "/");
  const ext = path.posix.extname(normFig).toLowerCase();
  const stemNoExt = ext ? normFig.slice(0, -ext.length) : normFig;
  resolveUnder(paperDir, normFig);
  const key = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const imageExt = /\.(pdf|png|jpe?g|eps|svg|ai)$/i;
  const stems = new Set(
    allPaperFiles
      .filter((f) => imageExt.test(f))
      .map((f) => key(f.replace(/\\/g, "/").replace(imageExt, ""))),
  );
  const texFiles = orderManuscriptTexFiles(paperDir, allPaperFiles.filter(isManuscript));
  const graphics = new Set<string>();
  for (const tex of texFiles) {
    const abs = resolveUnder(paperDir, tex);
    if (!existsSync(abs)) continue;
    const src = maskTex(readFileSync(abs, "utf8"));
    for (const cmd of src.matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g)) {
      for (const dir of cmd[1].matchAll(/\{([^{}]*)\}/g)) {
        graphics.add(path.posix.join(path.posix.dirname(tex), dir[1]));
        graphics.add(dir[1]);
      }
    }
  }
  const matchesFigure = (arg: string, tex: string) => {
    const name = arg.trim().replace(/\\/g, "/").replace(imageExt, "");
    const candidates = new Set(
      [".", path.posix.dirname(tex), ...graphics]
        .map((base) => key(path.posix.join(base, name)))
        .filter((file) => stems.has(file)),
    );
    if (candidates.size > 1 && candidates.has(key(stemNoExt)))
      throw new AppError(409, "插图引用有多个候选，请在 TeX 中指定完整相对路径", Array.from(candidates));
    return candidates.has(key(stemNoExt));
  };

  const siblingAssets: FigurePaperContext["siblingAssets"] = {};
  for (const f of allPaperFiles) {
    const nf = f.replace(/\\/g, "/");
    const fExt = path.posix.extname(nf).toLowerCase();
    const fStem = fExt ? nf.slice(0, -fExt.length) : nf;
    if (key(fStem) === key(stemNoExt)) {
      if (fExt === ".ai") siblingAssets.ai = nf;
      else if (fExt === ".svg") siblingAssets.svg = nf;
      else if (fExt === ".eps") siblingAssets.eps = nf;
      else if (fExt === ".pdf") siblingAssets.pdf = nf;
      else if (fExt === ".png") siblingAssets.png = nf;
      else if (fExt === ".jpg" || fExt === ".jpeg") siblingAssets.jpg = nf;
    }
  }

  const masterVectorPath = siblingAssets.ai || siblingAssets.svg || siblingAssets.eps || siblingAssets.pdf;
  const rasterForDim =
    (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".svg"
      ? normFig
      : siblingAssets.png || siblingAssets.jpg || siblingAssets.svg) || "";
  const dims = rasterForDim ? readImageDimensions(resolveUnder(paperDir, rasterForDim)) : {};

  const occurrences: FigureTexReference[] = [];
  const candidateBindings: FigureCandidateBinding[] = [];
  let ambiguousBinding = false;
  let ambiguityReason: string | undefined;

  const subLabels = new Set<string>();
  const parentLabels = new Set<string>();
  const directLabels = new Set<string>();
  const parentPanelPairs: Array<{ parentLabel: string; subLetter: string }> = [];

  let globalFigureNumber = 0;
  let activeSectionAcrossFiles = "正文起始区";

  for (const relTex of texFiles) {
    const absTex = resolveUnder(paperDir, relTex);
    if (!existsSync(absTex)) continue;
    let content = "";
    try {
      content = readFileSync(absTex, "utf8").replace(/\r\n/g, "\n");
    } catch {
      continue;
    }

    const masked = maskTex(content);
    const maskedLines = masked.split("\n");
    const rawLines = content.split("\n");
    const sectionByLine: string[] = new Array(maskedLines.length).fill(activeSectionAcrossFiles);

    for (let i = 0; i < maskedLines.length; i++) {
      const clean = maskedLines[i];
      const secMatch = clean.match(/\\(?:section|subsection|subsubsection)\*?\{([^}]+)\}/);
      if (secMatch) {
        activeSectionAcrossFiles =
          rawLines[i].match(/\\(?:section|subsection|subsubsection)\*?\{([^}]+)\}/)?.[1]?.trim() ||
          secMatch[1].trim();
      }
      sectionByLine[i] = activeSectionAcrossFiles;
    }

    const figEnvRegex = /\\begin\s*\{(figure\*?|wrapfigure)\}([\s\S]*?)\\end\s*\{\1\}/g;
    let envMatch: RegExpExecArray | null;
    const matchedLineRanges: Array<[number, number]> = [];

    while ((envMatch = figEnvRegex.exec(masked)) !== null) {
      globalFigureNumber++;
      const figNum = globalFigureNumber;
      const envType = envMatch[1];
      const isCrossColumn = envType === "figure*";
      const blockMasked = envMatch[0];
      const blockRaw = content.slice(envMatch.index, envMatch.index + blockMasked.length);

      const allIncCalls = parseIncludeGraphicsCalls(blockMasked, blockRaw);
      const matchingIncIndices = allIncCalls
        .map((c, idx) => (matchesFigure(c.argPath, relTex) ? idx : -1))
        .filter((idx) => idx >= 0);

      if (!matchingIncIndices.length) continue;

      const blockStartLine = content.slice(0, envMatch.index).split("\n").length;
      const blockEndLine = blockStartLine + blockMasked.split("\n").length - 1;
      matchedLineRanges.push([blockStartLine, blockEndLine]);
      const secTitle = sectionByLine[Math.max(0, blockStartLine - 1)] || "正文";

      const subContainers = extractSubpanelContainers(blockRaw, blockMasked);

      // Blank out subpanel containers to extract pure outer parent caption & label
      let outerRaw = blockRaw;
      let outerMasked = blockMasked;
      for (const sc of [...subContainers].reverse()) {
        const blankR = outerRaw.slice(sc.startOffset, sc.endOffset).replace(/[^\n]/g, " ");
        outerRaw = outerRaw.slice(0, sc.startOffset) + blankR + outerRaw.slice(sc.endOffset);
        const blankM = outerMasked.slice(sc.startOffset, sc.endOffset).replace(/[^\n]/g, " ");
        outerMasked = outerMasked.slice(0, sc.startOffset) + blankM + outerMasked.slice(sc.endOffset);
      }

      const outerCaptions = extractAllCommands(outerRaw, outerMasked, ["caption", "captionof"]);
      const outerLabels = extractAllLabels(outerRaw, outerMasked);
      const parentCaption = outerCaptions[0] ?? "";
      const parentLabel = outerLabels[0] ?? "";

      // Case 1: Single-image figure environment
      if (allIncCalls.length === 1 && subContainers.length <= 1 && outerCaptions.length <= 1) {
        const inc = allIncCalls[0];
        const singleCap = subContainers[0]?.caption || parentCaption;
        const singleLab = subContainers[0]?.label || parentLabel;
        if (singleLab) directLabels.add(singleLab);

        occurrences.push({
          texFile: relTex,
          lineStart: blockStartLine,
          lineEnd: blockEndLine,
          sectionTitle: secTitle,
          envType,
          isCrossColumn,
          figureNumber: figNum,
          panelId: String(figNum),
          caption: singleCap,
          label: singleLab,
          bindingMode: "single",
          widthSpec: inc.widthSpec,
          rawOptions: inc.rawOptions,
          rawSnippet: blockRaw.trim(),
        });
        continue;
      }

      // Case 2: Multi-panel figure with explicit nested subfigure / \subfloat / \subcaptionbox containers
      if (subContainers.length > 0) {
        for (const hitIdx of matchingIncIndices) {
          const inc = allIncCalls[hitIdx];
          const cIdx = subContainers.findIndex(
            (sc) => inc.offset >= sc.startOffset && inc.offset < sc.endOffset,
          );
          if (cIdx >= 0) {
            const sc = subContainers[cIdx];
            const subIncs = parseIncludeGraphicsCalls(sc.bodyMasked, sc.bodyRaw);
            const subIndex = cIdx + 1;
            const subLetter = String.fromCharCode(96 + subIndex);
            const panelId = `${figNum}${subLetter}`;
            const subLineStart = blockStartLine + blockRaw.slice(0, sc.startOffset).split("\n").length - 1;
            const subLineEnd = subLineStart + sc.bodyRaw.split("\n").length - 1;

            // If multiple images sit inside a single subfigure block, mark ambiguous
            if (subIncs.length > 1) {
              ambiguousBinding = true;
              ambiguityReason = `子图环境 ${panelId} 内包含 ${subIncs.length} 张插图，无法唯一对应单条子图注`;
              for (let si = 0; si < subContainers.length; si++) {
                const candSc = subContainers[si];
                const letCh = String.fromCharCode(97 + si);
                candidateBindings.push({
                  id: `cand-${figNum}${letCh}`,
                  figureNumber: figNum,
                  subIndex: si + 1,
                  subLetter: letCh,
                  panelId: `${figNum}${letCh}`,
                  caption: candSc.caption || parentCaption,
                  label: candSc.label || parentLabel,
                  parentCaption: parentCaption || undefined,
                  parentLabel: parentLabel || undefined,
                  texFile: relTex,
                  lineStart: subLineStart,
                  reason: ambiguityReason,
                });
              }
              occurrences.push({
                texFile: relTex,
                lineStart: subLineStart,
                lineEnd: subLineEnd,
                sectionTitle: secTitle,
                envType,
                isCrossColumn,
                figureNumber: figNum,
                subIndex,
                subLetter,
                panelId,
                caption: "",
                label: sc.label || parentLabel,
                parentCaption: parentCaption || undefined,
                parentLabel: parentLabel || undefined,
                bindingMode: "ambiguous",
                widthSpec: inc.widthSpec,
                rawOptions: inc.rawOptions,
                rawSnippet: sc.bodyRaw.trim(),
              });
              continue;
            }

            // Shared parent caption fallback if subcontainer has no own \caption
            const sharedClauses =
              !sc.caption && parentCaption ? parseSharedCaptionPanelClauses(parentCaption) : [];
            const matchedClause = sharedClauses.find((cl) => cl.letter === subLetter);
            const resolvedSubCap = sc.caption || matchedClause?.text || parentCaption;
            const isShared = !sc.caption && Boolean(parentCaption);

            if (sc.label) subLabels.add(sc.label);
            if (parentLabel) {
              parentLabels.add(parentLabel);
              parentPanelPairs.push({ parentLabel, subLetter });
            }

            occurrences.push({
              texFile: relTex,
              lineStart: subLineStart,
              lineEnd: subLineEnd,
              sectionTitle: secTitle,
              envType,
              isCrossColumn,
              figureNumber: figNum,
              subIndex,
              subLetter,
              panelId,
              caption: resolvedSubCap,
              label: sc.label || parentLabel,
              parentCaption: parentCaption || undefined,
              parentLabel: parentLabel || undefined,
              sharedParentCaption: isShared || undefined,
              bindingMode: sc.kind,
              widthSpec: inc.widthSpec,
              rawOptions: inc.rawOptions,
              rawSnippet: sc.bodyRaw.trim(),
            });
          } else {
            // Image is outside subcontainers in a mixed figure -> ambiguous!
            ambiguousBinding = true;
            ambiguityReason = `图 ${figNum} 同时包含子图容器与独立插图，无法唯一绑定图注`;
            subContainers.forEach((candSc, si) => {
              const letCh = String.fromCharCode(97 + si);
              candidateBindings.push({
                id: `cand-${figNum}${letCh}`,
                figureNumber: figNum,
                subIndex: si + 1,
                subLetter: letCh,
                panelId: `${figNum}${letCh}`,
                caption: candSc.caption || parentCaption,
                label: candSc.label || parentLabel,
                parentCaption: parentCaption || undefined,
                parentLabel: parentLabel || undefined,
                texFile: relTex,
                lineStart: blockStartLine,
                reason: ambiguityReason,
              });
            });
            occurrences.push({
              texFile: relTex,
              lineStart: blockStartLine,
              lineEnd: blockEndLine,
              sectionTitle: secTitle,
              envType,
              isCrossColumn,
              figureNumber: figNum,
              caption: "",
              label: parentLabel,
              parentCaption: parentCaption || undefined,
              parentLabel: parentLabel || undefined,
              bindingMode: "ambiguous",
              widthSpec: inc.widthSpec,
              rawOptions: inc.rawOptions,
              rawSnippet: blockRaw.trim(),
            });
          }
        }
        continue;
      }

      // Case 3: Multi-image figure WITHOUT explicit subfigure containers (shared parent caption OR loose ambiguous captions/tabular)
      const hasTabularGrid = /\\begin\s*\{tabular\*?\}/.test(blockMasked);
      const clauses = parentCaption ? parseSharedCaptionPanelClauses(parentCaption) : [];
      const looseMultipleCaptions = outerCaptions.length > 1;
      const clauseCountMismatch = clauses.length > 0 && clauses.length !== allIncCalls.length;

      for (const hitIdx of matchingIncIndices) {
        const inc = allIncCalls[hitIdx];
        const subIndex = hitIdx + 1;
        const subLetter = String.fromCharCode(96 + subIndex);
        const panelId = `${figNum}${subLetter}`;
        const incLine = blockStartLine + blockRaw.slice(0, inc.offset).split("\n").length - 1;

        if (
          looseMultipleCaptions ||
          clauseCountMismatch ||
          (hasTabularGrid && (clauses.length > 0 || outerCaptions.length > 0))
        ) {
          ambiguousBinding = true;
          ambiguityReason = looseMultipleCaptions
            ? `图 ${figNum} 内存在 ${outerCaptions.length} 条未包裹子图环境的并列 \\caption，需人工确认对应关系`
            : clauseCountMismatch
              ? `总图注包含 ${clauses.length} 个分图说明 (${clauses.map((c) => c.letter).join("/")})，但环境内有 ${allIncCalls.length} 张插图`
              : `图 ${figNum} 使用表格网格排版多张子图，行列顺序可能对应不同分图号，请确认实际图注`;

          if (looseMultipleCaptions) {
            outerCaptions.forEach((capText, ci) => {
              const letCh = String.fromCharCode(97 + ci);
              candidateBindings.push({
                id: `cand-${figNum}-cap${ci + 1}`,
                figureNumber: figNum,
                subIndex: ci + 1,
                subLetter: letCh,
                panelId: `${figNum}${letCh}`,
                caption: capText,
                label: outerLabels[ci] || parentLabel,
                parentCaption: undefined,
                parentLabel: parentLabel || undefined,
                texFile: relTex,
                lineStart: incLine,
                reason: ambiguityReason,
              });
            });
          } else if (clauses.length > 0) {
            clauses.forEach((cl, ci) => {
              candidateBindings.push({
                id: `cand-${figNum}${cl.letter}`,
                figureNumber: figNum,
                subIndex: ci + 1,
                subLetter: cl.letter,
                panelId: `${figNum}${cl.letter}`,
                caption: cl.text,
                label: parentLabel,
                parentCaption,
                parentLabel: parentLabel || undefined,
                texFile: relTex,
                lineStart: incLine,
                reason: ambiguityReason,
              });
            });
          } else if (parentCaption) {
            candidateBindings.push({
              id: `cand-${figNum}-shared`,
              figureNumber: figNum,
              subIndex,
              subLetter,
              panelId,
              caption: parentCaption,
              label: parentLabel,
              parentCaption,
              parentLabel: parentLabel || undefined,
              texFile: relTex,
              lineStart: incLine,
              reason: ambiguityReason,
            });
          }

          if (parentLabel) parentLabels.add(parentLabel);
          occurrences.push({
            texFile: relTex,
            lineStart: incLine,
            lineEnd: blockEndLine,
            sectionTitle: secTitle,
            envType,
            isCrossColumn,
            figureNumber: figNum,
            subIndex,
            subLetter,
            panelId,
            caption: "",
            label: parentLabel,
            parentCaption: parentCaption || undefined,
            parentLabel: parentLabel || undefined,
            sharedParentCaption: true,
            bindingMode: "ambiguous",
            widthSpec: inc.widthSpec,
            rawOptions: inc.rawOptions,
            rawSnippet: blockRaw.trim(),
          });
        } else {
          // Clean shared parent caption (either matching 1:1 (a)/(b) clauses in linear order, or 1 shared overview caption)
          const matchedClause = clauses[hitIdx];
          if (parentLabel) {
            parentLabels.add(parentLabel);
            parentPanelPairs.push({ parentLabel, subLetter });
          }
          occurrences.push({
            texFile: relTex,
            lineStart: incLine,
            lineEnd: blockEndLine,
            sectionTitle: secTitle,
            envType,
            isCrossColumn,
            figureNumber: figNum,
            subIndex,
            subLetter,
            panelId,
            caption: matchedClause ? matchedClause.text : parentCaption,
            label: parentLabel,
            parentCaption: parentCaption || undefined,
            parentLabel: parentLabel || undefined,
            sharedParentCaption: true,
            bindingMode: "shared_parent_caption",
            widthSpec: inc.widthSpec,
            rawOptions: inc.rawOptions,
            rawSnippet: blockRaw.trim(),
          });
        }
      }
    }

    // Also check standalone `\includegraphics` outside standard figure environments
    for (let i = 0; i < maskedLines.length; i++) {
      const lineNum = i + 1;
      if (matchedLineRanges.some(([s, e]) => lineNum >= s && lineNum <= e)) continue;
      const incs = parseIncludeGraphicsCalls(maskedLines[i], rawLines[i]);
      for (const inc of incs) {
        if (matchesFigure(inc.argPath, relTex)) {
          occurrences.push({
            texFile: relTex,
            lineStart: lineNum,
            lineEnd: lineNum,
            sectionTitle: sectionByLine[i] || "正文",
            envType: "inline",
            caption: "",
            label: "",
            bindingMode: "inline",
            widthSpec: inc.widthSpec,
            rawOptions: inc.rawOptions,
            rawSnippet: rawLines[i].trim(),
          });
        }
      }
    }
  }

  // If the exact same figure file is placed in >= 2 distinct figures with different captions, require explicit selection
  const distinctResolvedCaptions = [
    ...new Set(occurrences.map((o) => o.caption).filter((c) => c.trim().length > 0)),
  ];
  if (!ambiguousBinding && occurrences.length > 1 && distinctResolvedCaptions.length > 1) {
    ambiguousBinding = true;
    ambiguityReason = `该插图在稿件中出现了 ${occurrences.length} 次且绑定了不同的图注，请选择本次修改对应的位置`;
    occurrences.forEach((occ, oi) => {
      candidateBindings.push({
        id: `cand-occ-${oi + 1}`,
        figureNumber: occ.figureNumber,
        subIndex: occ.subIndex,
        subLetter: occ.subLetter,
        panelId: occ.panelId,
        caption: occ.caption,
        label: occ.label,
        parentCaption: occ.parentCaption,
        parentLabel: occ.parentLabel,
        texFile: occ.texFile,
        lineStart: occ.lineStart,
        reason: ambiguityReason,
      });
    });
  }

  // Deduplicate candidateBindings by id
  const seenCandIds = new Set<string>();
  const uniqueCandidates = candidateBindings.filter((c) => {
    if (seenCandIds.has(c.id)) return false;
    seenCandIds.add(c.id);
    return true;
  });

  // Scan all prose `\ref` / `\subref` / `\autoref` / `\Cref` / `\cref` mentions, separating subpanel vs parent figure!
  const parentMentions: FigureProseMention[] = [];
  const subMentions: FigureProseMention[] = [];
  const directMentions: FigureProseMention[] = [];

  const allTrackedLabels = new Set<string>([...subLabels, ...parentLabels, ...directLabels]);
  if (allTrackedLabels.size > 0) {
    const escapedAll = [...allTrackedLabels].map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const refCmdRe = new RegExp(
      `\\\\(?:subcaption)?(?:ref|autoref|Cref|cref|subref)\\*?\\s*\\{([^}]*(?:${escapedAll.join("|")})[^}]*)\\}([\\s~]*\\([a-zA-Z]\\)|[a-zA-Z]\\b)?`,
      "g",
    );

    let activeSecForRefs = "正文";
    for (const relTex of texFiles) {
      const absTex = resolveUnder(paperDir, relTex);
      if (!existsSync(absTex)) continue;
      let content = "";
      try {
        content = readFileSync(absTex, "utf8").replace(/\r\n/g, "\n");
      } catch {
        continue;
      }
      const maskedLines = maskTex(content).split("\n");
      const rawLines = content.split("\n");

      for (let i = 0; i < maskedLines.length; i++) {
        const cleanMasked = maskedLines[i].trim();
        const secM = cleanMasked.match(/\\(?:section|subsection|subsubsection)\*?\{([^}]+)\}/);
        if (secM) {
          activeSecForRefs =
            rawLines[i].match(/\\(?:section|subsection|subsubsection)\*?\{([^}]+)\}/)?.[1]?.trim() ||
            secM[1].trim();
        }
        if (!cleanMasked) continue;

        const cleanRaw = rawLines[i].replace(/(^|[^\\])%.*$/, "$1").trim();
        let m: RegExpExecArray | null;
        refCmdRe.lastIndex = 0;
        let matchedSubOnLine: string | null = null;
        let matchedParentOnLine: string | null = null;
        let matchedDirectOnLine: string | null = null;

        while ((m = refCmdRe.exec(cleanMasked)) !== null) {
          const refKeys = m[1].split(",").map((s) => s.trim());
          const trailingPanelRaw = (m[2] || "").replace(/[\s~()]/g, "").toLowerCase();

          for (const rk of refKeys) {
            if (subLabels.has(rk)) {
              matchedSubOnLine = rk;
            } else if (parentLabels.has(rk)) {
              const matchingPair = parentPanelPairs.find((p) => p.parentLabel === rk);
              if (trailingPanelRaw) {
                if (matchingPair && trailingPanelRaw === matchingPair.subLetter.toLowerCase()) {
                  matchedSubOnLine = rk;
                }
                // If trailingPanelRaw explicitly names a DIFFERENT panel (e.g. \ref{fig:both}a for panel 1b), skip it!
              } else {
                matchedParentOnLine = rk;
              }
            } else if (directLabels.has(rk)) {
              matchedDirectOnLine = rk;
            }
          }
        }

        if (matchedSubOnLine) {
          subMentions.push({
            texFile: relTex,
            line: i + 1,
            sectionTitle: activeSecForRefs,
            sentence: cleanRaw.slice(0, 260),
            mentionScope: "subpanel",
            targetLabel: matchedSubOnLine,
          });
        }
        if (matchedParentOnLine) {
          parentMentions.push({
            texFile: relTex,
            line: i + 1,
            sectionTitle: activeSecForRefs,
            sentence: cleanRaw.slice(0, 260),
            mentionScope: "parent_figure",
            targetLabel: matchedParentOnLine,
          });
        }
        if (matchedDirectOnLine) {
          directMentions.push({
            texFile: relTex,
            line: i + 1,
            sectionTitle: activeSecForRefs,
            sentence: cleanRaw.slice(0, 260),
            mentionScope: "direct",
            targetLabel: matchedDirectOnLine,
          });
        }
      }
    }
  }

  // Combine proseMentions while preserving categorized subMentions & parentMentions
  const proseMentions: FigureProseMention[] = [];
  const seenMentionKey = new Set<string>();
  for (const item of [...subMentions, ...parentMentions, ...directMentions]) {
    const mk = `${item.texFile}:${item.line}:${item.sentence}`;
    if (seenMentionKey.has(mk)) continue;
    seenMentionKey.add(mk);
    proseMentions.push(item);
  }

  let locationSummary = "尚未在 .tex 正文中插入引用（独立插图素材）";
  let purposeSummary = "该图目前存放在论文目录中，尚未绑定 \\caption 图注；您可随时导出回写到指定章节。";

  if (occurrences.length > 0) {
    const first = occurrences[0];
    const panelTag = first.panelId
      ? first.subLetter
        ? `图 ${first.panelId}（第 ${first.figureNumber} 图子图 ${first.subLetter}${first.isCrossColumn ? " · 跨双栏 figure*" : ""}）`
        : `图 ${first.panelId}${first.isCrossColumn ? "（跨双栏 figure*）" : ""}`
      : first.isCrossColumn
        ? "跨双栏插图 (figure*)"
        : "正文插图";

    locationSummary = `${panelTag} · 位于 ${first.texFile} 第 ${first.lineStart}${
      first.lineEnd > first.lineStart ? `~${first.lineEnd}` : ""
    } 行 · 所属章节「${first.sectionTitle}」${first.label ? ` · 标签 \\label{${first.label}}` : ""}${
      first.parentLabel && first.parentLabel !== first.label
        ? `（总图标签 \\label{${first.parentLabel}}）`
        : ""
    }`;

    if (ambiguousBinding) {
      purposeSummary = `⚠ 图注绑定待确认（${ambiguityReason || "存在多个候选子图或图注"}，共 ${uniqueCandidates.length} 个候选）；未经选择确认前不会向模型发送可能错误的图注。`;
    } else {
      const purposeParts: string[] = [];
      if (first.caption) {
        purposeParts.push(
          first.subLetter && !first.sharedParentCaption
            ? `子图 ${first.panelId} 图注：${first.caption}`
            : first.sharedParentCaption
              ? `对应分图说明（取自共用总图注）：${first.caption}`
              : `图注说明：${first.caption}`,
        );
      }
      if (first.parentCaption && first.parentCaption !== first.caption) {
        purposeParts.push(`所属总图注：${first.parentCaption}`);
      }
      if (subMentions.length > 0) {
        purposeParts.push(
          `子图引用 (${subMentions.length} 处，如 ${subMentions[0].texFile}:L${subMentions[0].line})：「${subMentions[0].sentence}」`,
        );
      }
      if (parentMentions.length > 0) {
        purposeParts.push(
          `总图引用 (${parentMentions.length} 处，如 ${parentMentions[0].texFile}:L${parentMentions[0].line})：「${parentMentions[0].sentence}」`,
        );
      }
      if (!subMentions.length && !parentMentions.length && proseMentions.length > 0) {
        purposeParts.push(
          `正文引用 (${proseMentions.length} 处，如 ${proseMentions[0].texFile}:L${proseMentions[0].line})：「${proseMentions[0].sentence}」`,
        );
      }
      purposeSummary =
        purposeParts.join("； ") || `作为「${first.sectionTitle}」章节的配套插图展示核心流程或实验结果。`;
    }
  }

  return {
    figurePath: normFig,
    stem: stemNoExt,
    ext,
    siblingAssets,
    hasVectorMaster: Boolean(masterVectorPath),
    masterVectorPath,
    pixelWidth: dims.width,
    pixelHeight: dims.height,
    occurrences,
    parentMentions,
    subMentions,
    proseMentions,
    ambiguousBinding,
    ...(ambiguityReason ? { ambiguityReason } : {}),
    candidateBindings: uniqueCandidates,
    locationSummary,
    purposeSummary,
  };
}

/**
 * Enforces B09 ambiguity safety: when a figure's caption binding is ambiguous, blocks sending an unconfirmed
 * caption to the model (422 with candidateBindings) until the author explicitly selects a candidate or `"omit"`.
 */
export function resolveSelectedFigureContextForModel(
  figCtx: FigurePaperContext,
  selectedBindingId?: string,
): {
  locationSummary: string;
  purposeSummary: string;
  selectedCandidate: FigureCandidateBinding | null;
} {
  if (!figCtx.ambiguousBinding) {
    return {
      locationSummary: figCtx.locationSummary,
      purposeSummary: figCtx.purposeSummary,
      selectedCandidate: null,
    };
  }
  const chosenId = (selectedBindingId ?? "").trim();
  if (!chosenId) {
    throw new AppError(
      422,
      figCtx.ambiguityReason
        ? `${figCtx.ambiguityReason}。请先从候选列表中选择对应的子图/图注后再提交给模型`
        : "该插图存在多个候选图注，请先选择确认后再发送给模型",
      {
        code: "AMBIGUOUS_FIGURE_BINDING",
        candidateBindings: figCtx.candidateBindings,
      },
    );
  }
  if (chosenId === "omit") {
    return {
      locationSummary: figCtx.locationSummary,
      purposeSummary: "（作者已选择不附带待核实图注，仅按图面元素与圈选要求执行）",
      selectedCandidate: null,
    };
  }
  const cand = figCtx.candidateBindings.find((c) => c.id === chosenId);
  if (!cand) {
    throw new AppError(400, "所选图注候选无效，请重新选择", {
      code: "INVALID_FIGURE_BINDING",
      candidateBindings: figCtx.candidateBindings,
    });
  }
  const loc = `${cand.panelId ? `图 ${cand.panelId}` : "正文插图"} · 位于 ${cand.texFile} 第 ${cand.lineStart} 行${
    cand.label ? ` · 标签 \\label{${cand.label}}` : ""
  }`;
  const parts = [`作者确认图注：${cand.caption}`];
  if (cand.parentCaption && cand.parentCaption !== cand.caption) {
    parts.push(`所属总图注：${cand.parentCaption}`);
  }
  return {
    locationSummary: loc,
    purposeSummary: parts.join("； "),
    selectedCandidate: cand,
  };
}

export function describeRegionPositionLabel(ann: {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
}): string {
  const cx = ann.xPct + ann.wPct / 2;
  const cy = ann.yPct + ann.hPct / 2;
  const vTag = cy < 33 ? "上方" : cy > 67 ? "下方" : "中部";
  const hTag = cx < 33 ? "偏左" : cx > 67 ? "偏右" : "居中";
  return `${vTag}${hTag} (X:${Math.round(ann.xPct)}%-${Math.round(
    ann.xPct + ann.wPct,
  )}%, Y:${Math.round(ann.yPct)}%-${Math.round(ann.yPct + ann.hPct)}%)`;
}
