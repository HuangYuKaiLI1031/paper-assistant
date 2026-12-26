import { AppError, resolveUnder } from "../lib/files.js";
import { maskTex, isManuscript } from "./paperTree.js";
import { existsSync, openSync, readSync, closeSync, readFileSync } from "node:fs";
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

export interface FigureTexReference {
  texFile: string;
  lineStart: number;
  lineEnd: number;
  sectionTitle: string;
  envType: string; // "figure" | "figure*" | "inline"
  caption: string;
  label: string;
  rawSnippet: string;
}

export interface FigureProseMention {
  texFile: string;
  line: number;
  sectionTitle: string;
  sentence: string;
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
  proseMentions: FigureProseMention[];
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

function extractBalancedBraces(text: string, commandName: string): string {
  const regex = new RegExp(`\\\\${commandName}(?:\\[[^\\]]*\\])?\\s*\\{`, "g");
  const m = regex.exec(text);
  if (!m) return "";
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return depth === 0
    ? text
        .slice(start, i - 1)
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

/**
 * Resolves full academic identity, manuscript location (`.tex` file, line numbers, enclosing `\section`),
 * and semantic purpose (`\caption` + all `\ref` citation sentences in the paper) for any figure asset!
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
  const texFiles = allPaperFiles.filter(isManuscript);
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
  const labelsFound = new Set<string>();

  for (const relTex of texFiles) {
    const absTex = resolveUnder(paperDir, relTex);
    if (!existsSync(absTex)) continue;
    let content = "";
    try {
      content = readFileSync(absTex, "utf8").replace(/\r\n/g, "\n");
    } catch {
      continue;
    }

    const lines = maskTex(content).split("\n");
    // Track active section heading by line index (following \input / \include across multi-file papers)
    const sectionByLine: string[] = new Array(lines.length).fill("文档引言前 / Preamble");
    let currentSection = "正文起始区";
    for (let i = 0; i < lines.length; i++) {
      const clean = lines[i].replace(/(^|[^\\])%.*$/, "$1");
      const secMatch = clean.match(/\\(section|subsection|subsubsection)\*?\{([^}]+)\}/);
      if (secMatch) {
        currentSection = secMatch[2].trim();
      } else {
        const inputMatch = clean.match(/\\(?:input|include)\{([^}]+)\}/);
        if (inputMatch) {
          const rawSub = inputMatch[1].trim().replace(/\\/g, "/");
          const subRel = rawSub.endsWith(".tex") ? rawSub : `${rawSub}.tex`;
          const subAbs = resolveUnder(paperDir, subRel);
          if (existsSync(subAbs)) {
            try {
              const subTxt = readFileSync(subAbs, "utf8");
              const subSecs = [...subTxt.matchAll(/\\(?:section|subsection|subsubsection)\*?\{([^}]+)\}/g)];
              if (subSecs.length > 0) {
                currentSection = subSecs[subSecs.length - 1][1].trim();
              }
            } catch {
              // ignore unreadable included file
            }
          }
        }
      }
      sectionByLine[i] = currentSection;
    }

    // Scan `\begin{figure}` / `\begin{figure*}` blocks first
    const masked = maskTex(content);
    const figEnvRegex = /\\begin\{(figure\*?|wrapfigure)\}([\s\S]*?)\\end\{\1\}/g;
    let envMatch: RegExpExecArray | null;
    const matchedLineRanges: Array<[number, number]> = [];

    while ((envMatch = figEnvRegex.exec(masked)) !== null) {
      const blockText = envMatch[0];
      const envType = envMatch[1];
      const incMatches = [...blockText.matchAll(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/g)];
      const hitsThisFig = incMatches.some((im) => matchesFigure(im[1], relTex));
      if (hitsThisFig) {
        const startLine = content.slice(0, envMatch.index).split("\n").length;
        const endLine = startLine + blockText.split("\n").length - 1;
        matchedLineRanges.push([startLine, endLine]);

        const caption = extractBalancedBraces(blockText, "caption");
        const label = extractBalancedBraces(blockText, "label");
        if (label) labelsFound.add(label);

        occurrences.push({
          texFile: relTex,
          lineStart: startLine,
          lineEnd: endLine,
          sectionTitle: sectionByLine[Math.max(0, startLine - 1)] || "正文",
          envType,
          caption,
          label,
          rawSnippet: blockText.trim(),
        });
      }
    }

    // Also check standalone `\includegraphics` outside standard figure environments
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + 1;
      if (matchedLineRanges.some(([s, e]) => lineNum >= s && lineNum <= e)) continue;
      const clean = lines[i].replace(/(^|[^\\])%.*$/, "$1");
      const im = clean.match(/\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/);
      if (im) {
        if (matchesFigure(im[1], relTex)) {
          occurrences.push({
            texFile: relTex,
            lineStart: lineNum,
            lineEnd: lineNum,
            sectionTitle: sectionByLine[i] || "正文",
            envType: "inline",
            caption: "",
            label: "",
            rawSnippet: lines[i].trim(),
          });
        }
      }
    }
  }

  // Scan all prose `\ref{label}` / `\autoref{label}` / `\Cref{label}` mentions across all .tex files!
  const proseMentions: FigureProseMention[] = [];
  if (labelsFound.size > 0) {
    const escapedLabels = [...labelsFound].map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const refRegex = new RegExp(
      `\\\\(?:ref|autoref|Cref|cref)\\{[^}]*\\b(?:${escapedLabels.join("|")})\\b[^}]*\\}`,
    );

    for (const relTex of texFiles) {
      const absTex = resolveUnder(paperDir, relTex);
      if (!existsSync(absTex)) continue;
      let content = "";
      try {
        content = readFileSync(absTex, "utf8").replace(/\r\n/g, "\n");
      } catch {
        continue;
      }
      const lines = maskTex(content).split("\n");
      let curSec = "正文";
      for (let i = 0; i < lines.length; i++) {
        const clean = lines[i].replace(/(^|[^\\])%.*$/, "$1").trim();
        const secM = clean.match(/\\(section|subsection|subsubsection)\*?\{([^}]+)\}/);
        if (secM) curSec = secM[2].trim();
        if (clean && refRegex.test(clean)) {
          proseMentions.push({
            texFile: relTex,
            line: i + 1,
            sectionTitle: curSec,
            sentence: clean.slice(0, 260),
          });
        }
      }
    }
  }

  let locationSummary = "尚未在 .tex 正文中插入引用（独立插图素材）";
  let purposeSummary = "该图目前存放在论文目录中，尚未绑定 \\caption 图注；您可随时导出回写到指定章节。";

  if (occurrences.length > 0) {
    const first = occurrences[0];
    locationSummary = `位于 ${first.texFile} 第 ${first.lineStart}${
      first.lineEnd > first.lineStart ? `~${first.lineEnd}` : ""
    } 行 · 所属章节「${first.sectionTitle}」${first.label ? ` · 标签 \\label{${first.label}}` : ""}`;

    const purposeParts: string[] = [];
    if (first.caption) {
      purposeParts.push(`图注说明：${first.caption}`);
    }
    if (proseMentions.length > 0) {
      purposeParts.push(
        `正文引用 (${proseMentions.length} 处，如 ${proseMentions[0].texFile}:L${proseMentions[0].line})：「${proseMentions[0].sentence}」`,
      );
    }
    purposeSummary =
      purposeParts.join("； ") || `作为「${first.sectionTitle}」章节的配套插图展示核心流程或实验结果。`;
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
    proseMentions,
    locationSummary,
    purposeSummary,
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
