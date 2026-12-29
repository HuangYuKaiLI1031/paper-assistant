import { Decimal } from "decimal.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { partText, reviewParts } from "./reviewDocuments.js";
import {
  executeIllustratorExtendScript,
  exportActiveArtboardPreviewPng,
  inspectIllustratorActiveDocument,
} from "../tools/illustratorBridge.js";
import { getJournalById, loadPaperProjectConfig, TaskRoleModelSpec } from "./configManager.js";
import { executeTaskPromptWithRole } from "./orcaAgent.js";
import { AppError, resolveUnder, versionOf } from "../lib/files.js";
import { texText } from "../lib/citations.js";
import { parse as csvParse } from "csv-parse/sync";
import { dependencyGraph, isManuscript, maskTex, scanTree, type SourceSegment } from "./paperTree.js";
import { DEFAULT_MISSING_CODES, loadSavedDatasetDictionary } from "./dataDictionary.js";
export * from "./bibliography.js";

// ============================================================================
// 2. Experimental Data (CSV / TSV / JSON / Markdown) -> Journal Booktabs Table (#4)
// ============================================================================

export const MAX_TABULAR_FILE_BYTES = 4 * 1024 * 1024;

export function listTabularDataFiles(
  paperDir: string,
  codeDir?: string,
): Array<{
  scope: "paper" | "code";
  relPath: string;
  sizeBytes?: number;
  oversized?: boolean;
}> {
  const results: Array<{
    scope: "paper" | "code";
    relPath: string;
    sizeBytes?: number;
    oversized?: boolean;
  }> = [];
  const scan = (base: string, scope: "paper" | "code") => {
    for (const relPath of scanTree(base).files) {
      if (/\.(csv|tsv|json)$/i.test(relPath)) {
        const sizeBytes = statSync(resolveUnder(base, relPath)).size;
        if (sizeBytes <= MAX_TABULAR_FILE_BYTES) {
          results.push({ scope, relPath, sizeBytes });
        }
      }
    }
  };
  scan(paperDir, "paper");
  if (codeDir && existsSync(codeDir)) scan(codeDir, "code");
  return results;
}

function detectJsonDuplicateKeys(text: string): void {
  const stack: Array<{ kind: "object"; keys: Set<string> } | { kind: "array" }> = [];
  let i = 0;
  let line = 1;
  let lastString: { value: string; line: number } | null = null;

  while (i < text.length) {
    while (i < text.length) {
      const ws = text[i];
      if (ws === "\n") {
        line++;
        i++;
      } else if (ws === " " || ws === "\t" || ws === "\r") {
        i++;
      } else break;
    }
    if (i >= text.length) break;
    const ch = text[i];
    if (ch === "{") {
      stack.push({ kind: "object", keys: new Set() });
      lastString = null;
      i++;
    } else if (ch === "[") {
      stack.push({ kind: "array" });
      lastString = null;
      i++;
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      lastString = null;
      i++;
    } else if (ch === '"') {
      const start = i;
      const strLine = line;
      i++;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === "\n") line++;
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      let decoded: string;
      try {
        decoded = JSON.parse(text.slice(start, i));
      } catch {
        return;
      }
      lastString = { value: decoded, line: strLine };
    } else if (ch === ":") {
      const top = stack.at(-1);
      if (top?.kind === "object" && lastString) {
        if (top.keys.has(lastString.value)) {
          throw new AppError(
            422,
            `JSON 数据第 ${lastString.line} 行存在重复字段 "${lastString.value}"，请核对源数据后再生成`,
          );
        }
        top.keys.add(lastString.value);
      }
      lastString = null;
      i++;
    } else if (ch === ",") {
      lastString = null;
      i++;
    } else {
      lastString = null;
      while (i < text.length && !/[\s{}\[\]:,"]/.test(text[i])) i++;
    }
  }
}

function parseTabularRawText(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "").replace(/^(?:[ ]*\r?\n)+|(?:\r?\n[ ]*)+$/g, "");
  if (!text.trim()) return [];
  if (/^\s*[\[{]/.test(text)) {
    detectJsonDuplicateKeys(text);
    // The ES reviver source keeps JSON number spelling (including long decimal mantissas).
    let parsed;
    try {
      parsed = JSON.parse(text, (_key, value, context?: { source?: string }) =>
        typeof value === "number" ? (context?.source ?? String(value)) : value,
      );
    } catch {
      throw new AppError(422, "JSON 数据格式无效");
    }
    const rows = Array.isArray(parsed) ? parsed : (parsed.rows ?? parsed.results);
    if (
      !Array.isArray(rows) ||
      !rows.length ||
      rows.some((r) => !r || typeof r !== "object" || Array.isArray(r))
    )
      throw new AppError(422, "需要 JSON 对象数组");
    const columns = Object.keys(rows[0]);
    if (
      !columns.length ||
      rows.some(
        (r) =>
          Object.keys(r).length !== columns.length ||
          columns.some((k) => !Object.hasOwn(r, k) || (r[k] != null && typeof r[k] === "object")),
      )
    )
      throw new AppError(422, "JSON 行列不一致或包含嵌套数据");
    return [columns, ...rows.map((row) => columns.map((key) => String(row[key] ?? "")))];
  }
  const first = text.split(/\r?\n/, 1)[0];
  const md = /^\s*\|/.test(first) || (!/[\t,]/.test(first) && first.includes("|"));
  const source = md
    ? text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.replace(/^\||\|$/g, ""))
        .filter(
          (line, idx) => !(idx === 1 && line.split("|").every((cell) => /^:?-{2,}:?$/.test(cell.trim()))),
        )
        .join("\n")
    : text;
  try {
    return csvParse(source, {
      delimiter: md ? "|" : first.includes("\t") ? "\t" : ",",
      trim: true,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    }) as string[][];
  } catch {
    throw new AppError(422, "表格列数或引号不一致，请对照源数据检查");
  }
}
function escapeLatexCell(s: string) {
  return texText(s).replace(/±|\+-/g, "$\\pm$").replace(/↓/g, "$\\downarrow$").replace(/↑/g, "$\\uparrow$");
}
const cellPattern =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*)(?:\s*(?:±|\+\/-)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*))?(?:\s*[\[(][\d.+e,\s–-]+[\])]\s*([%a-zµμ°/²³]*))?$/i;

function isMissingValueCell(raw: string): boolean {
  return /^(?:|--?|—|–|n\/?a|null|none|nan|\?)$/i.test(raw.trim());
}
function isIdentifierColumn(header: string, colValues: string[]): boolean {
  if (
    /\b(?:id|ids|code|index|idx|no\.?|num|number|seed|fold|split|epoch|step|batch|stage|layer|version|year|subject|patient|case|sample\s*id|run)\b|编号|序号|样本号|代码|年份|批次/i.test(
      header,
    )
  ) {
    return true;
  }
  return colValues.some((v) => /^[+-]?0\d+$/.test(v.trim()));
}
function isPValueColumn(header: string): boolean {
  return /\b(?:p[-_\s]*val(?:ue)?s?|q[-_\s]*val(?:ue)?s?|fdr)\b|^p$/i.test(header.trim());
}
function parseNumericCell(raw: string): { n: Decimal; unit: string } | null {
  const txt = raw.trim();
  if (!txt || isMissingValueCell(txt) || /^[+-]?0\d+$/.test(txt)) return null;
  const hit = txt.match(cellPattern);
  if (!hit) return null;
  const n = new Decimal(hit[1]);
  if (!n.isFinite() || Math.abs(n.e) >= 10000) return null;
  const units = [hit[2], hit[4], hit[5]].map((u) => (u || "").trim()).filter(Boolean);
  const distinct = [...new Set(units)];
  const unit = distinct.length > 1 ? "__CONFLICT__" : (distinct[0] ?? "");
  return { n, unit };
}

function metricDirection(header: string) {
  if (header.includes("↓") !== header.includes("↑")) return header.includes("↓") ? "min" : "max";
  if (isPValueColumn(header)) return "none";
  if (
    /\b(loss|err|error|mae|mse|rmse|fid|lpips|hd95|asd|params|flops|time|latency|cost)\b|耗时|损失|误差/i.test(
      header,
    )
  )
    return "min";
  if (
    /\b(accuracy|acc|auc|miou|iou|dice|recall|precision|f1|psnr|ssim|map|ap|fps)\b|准确率|精确率|召回率/i.test(
      header,
    )
  )
    return "max";
  return undefined;
}

export function generateJournalBooktabsLatex(params: {
  paperDir: string;
  rawDataText: string;
  datasetKey?: string;
  caption?: string;
  label?: string;
  doubleColumn?: boolean;
  highlightBest?: boolean;
  decimals?: number;
  directions?: Record<string, "min" | "max" | "none">;
}) {
  const matrix = parseTabularRawText(params.rawDataText);
  if (matrix.length < 2) {
    throw new AppError(422, "表格数据至少需要包含 1 行表头和 1 行实验数值。");
  }

  const savedDict = loadSavedDatasetDictionary(params.paperDir, params.datasetKey);
  const pCfg = loadPaperProjectConfig(params.paperDir);
  const journal = getJournalById(pCfg.targetJournalId);
  const colCount = matrix[0].length;
  if (colCount > 200 || matrix.length > 20001)
    throw new AppError(413, "表格超过 200 列或 20000 行，请拆分数据");
  if (
    params.decimals !== undefined &&
    (!Number.isInteger(params.decimals) || params.decimals < 0 || params.decimals > 20)
  )
    throw new AppError(400, "小数位数须在 0 至 20 之间");
  const warnings: string[] = [];
  const headers = matrix[0].map((value) => value.trim());
  if (headers.some((value) => !value) || new Set(headers).size !== headers.length)
    throw new AppError(422, "表头必须有列名且不能重名，请为各列指定唯一名称");
  const dataRows = matrix.slice(1);
  const highlightBest = params.highlightBest !== false;
  const colMissingCodes = headers.map((h) => savedDict?.columns?.[h]?.missingCodes ?? DEFAULT_MISSING_CODES);
  const isColCellMissing = (raw: string, c: number) => {
    const low = raw.trim().toLowerCase();
    return isMissingValueCell(raw) || colMissingCodes[c].some((code) => code.trim().toLowerCase() === low);
  };
  const idCols = new Set<number>();
  for (let c = 1; c < colCount; c++) {
    const dictCol = savedDict?.columns?.[headers[c]];
    if (
      dictCol?.fieldType === "identifier" ||
      dictCol?.fieldType === "categorical" ||
      dictCol?.fieldType === "text"
    ) {
      idCols.add(c);
    } else if (
      !dictCol &&
      isIdentifierColumn(
        headers[c],
        dataRows.map((r) => r[c] || ""),
      )
    ) {
      idCols.add(c);
    }
  }
  const missingRowIndices = dataRows
    .map((row, idx) => (row.slice(1).every((cell, j) => isColCellMissing(cell || "", j + 1)) ? idx + 1 : 0))
    .filter(Boolean);
  if (missingRowIndices.length) {
    warnings.push(`第 ${missingRowIndices.join("、")} 行数据为缺失占位符，已原样保留该行`);
  }

  // Detect numeric columns and rank best (bold) & second-best (underline)
  const bestRowByCol = new Map<number, Set<number>>();
  const secondRowByCol = new Map<number, Set<number>>();
  const bestSummary: Record<string, { winner: string; value: string }> = {};

  for (let c = 1; c < colCount && highlightBest; c++) {
    const header = headers[c];
    const dictCol = savedDict?.columns?.[header];
    if (idCols.has(c) && !params.directions?.[header] && (!dictCol || dictCol.direction === "none")) continue;
    const direction = params.directions?.[header] ?? dictCol?.direction ?? metricDirection(header);
    if (direction === "none") continue;
    if (!["min", "max"].includes(direction ?? "")) {
      warnings.push(header + " 缺少指标方向，未排名");
      continue;
    }
    const colPrec = params.decimals !== undefined ? params.decimals : (dictCol?.precision ?? undefined);
    const values = dataRows.map((row, i) => {
      const rawCell = row[c] || "";
      if (isColCellMissing(rawCell, c)) return null;
      const parsed = parseNumericCell(rawCell);
      return parsed ? { i, ...parsed } : null;
    });
    const nums = values.filter((v) => v !== null);
    const unitsSeen = [...new Set(nums.map((v) => v.unit))];
    if (
      nums.length < 2 ||
      nums.length !== dataRows.length ||
      unitsSeen.includes("__CONFLICT__") ||
      unitsSeen.length !== 1
    ) {
      const unitHint =
        unitsSeen.filter((u) => u && u !== "__CONFLICT__").length > 1
          ? `（检测到混合单位 ${unitsSeen.filter(Boolean).join(" 与 ")}，请先统一单位）`
          : "";
      warnings.push(header + " 单位不统一或含缺失/非数值" + unitHint + "，未排名");
      continue;
    }
    nums.sort((a, b) => a.n.comparedTo(b.n) * (direction === "min" ? 1 : -1));
    const best = nums[0].n;
    const next = nums.find((v) => !v.n.eq(best))?.n;
    if (colPrec !== undefined && next !== undefined && best.toFixed(colPrec) === next.toFixed(colPrec)) {
      const tiedDisp = best.toFixed(colPrec);
      warnings.push(
        `${header} 在 ${colPrec} 位小数下显示并列（均为 ${tiedDisp}），已暂停区分加粗与下划线，建议增加小数位数或统一标注`,
      );
      continue;
    }
    const bestIndices = nums.filter((v) => v.n.eq(best)).map((v) => v.i);
    bestRowByCol.set(c, new Set(bestIndices));
    if (next) secondRowByCol.set(c, new Set(nums.filter((v) => v.n.eq(next)).map((v) => v.i)));
    const winnerNames = bestIndices.map((idx) => (dataRows[idx]?.[0] || `Row ${idx + 1}`).trim()).join("/");
    bestSummary[header] = {
      winner: winnerNames,
      value: colPrec !== undefined ? best.toFixed(colPrec) : best.toString(),
    };
  }
  const cellTrace: Array<{
    outRow: number;
    outCol: number;
    sourceRow: number;
    sourceCol: number;
    column: string;
    rawValue: string;
    renderedLatex: string;
  }> = [];
  const formatCellValue = (raw: string, c: number, rIdx: number) => {
    let txt = raw.trim();
    if (!txt) return "-";
    const dictCol = savedDict?.columns?.[headers[c]];
    const effectiveDecimals =
      params.decimals !== undefined ? params.decimals : (dictCol?.precision ?? undefined);
    if (
      effectiveDecimals !== undefined &&
      c >= 1 &&
      !idCols.has(c) &&
      !/^[+-]?0\d+$/.test(txt) &&
      !isColCellMissing(txt, c) &&
      cellPattern.test(txt)
    ) {
      txt = txt.replace(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i, (number) => {
        const n = new Decimal(number);
        if (!n.isFinite() || Math.abs(n.e) > 1000) throw new AppError(422, "指数超出可显示范围");
        const val = n.toFixed(effectiveDecimals);
        if (!n.isZero() && new Decimal(val).isZero()) {
          const extra = isPValueColumn(headers[c])
            ? "，p 值建议单独使用有效位数、科学计数法或写为 <0.001"
            : "";
          warnings.push(headers[c] + " 第 " + (rIdx + 1) + " 行按指定精度显示为 0" + extra);
        }
        return val;
      });
    }
    const escaped = escapeLatexCell(txt);
    let rendered = escaped;
    if (bestRowByCol.get(c)?.has(rIdx)) {
      rendered = `\\textbf{${escaped}}`;
    } else if (secondRowByCol.get(c)?.has(rIdx)) {
      rendered = `\\underline{${escaped}}`;
    }
    return rendered;
  };

  const envName = (params.doubleColumn ?? (journal?.columns === 2 && colCount >= 6)) ? "table*" : "table";
  const colAlign = "l" + "c".repeat(Math.max(0, colCount - 1));
  const captionStr = params.caption?.trim()
    ? texText(params.caption.trim())
    : "Quantitative comparison." + (bestRowByCol.size ? " Best values are in \\textbf{bold}." : "");
  const labelStr = params.label?.trim() || "tab:comparison";
  if (!/^[\w:.\/-]+$/.test(labelStr)) throw new AppError(400, "表格标签含无效字符");

  const headerLine =
    "    " +
    Array.from({ length: colCount }, (_, c) => `\\textbf{${escapeLatexCell(headers[c] || "")}}`).join(" & ") +
    " \\\\";

  const bodyLines = dataRows.map((row, rIdx) => {
    const cells = Array.from({ length: colCount }, (_, c) => {
      const rendered = formatCellValue(row[c] || "", c, rIdx);
      cellTrace.push({
        outRow: rIdx + 1,
        outCol: c + 1,
        sourceRow: rIdx + 2,
        sourceCol: c + 1,
        column: headers[c] || "",
        rawValue: row[c] || "",
        renderedLatex: rendered,
      });
      return rendered;
    });
    const isOurs = /\b(ours|proposed)\b/i.test(row[0] || "");
    const prefix = isOurs && rIdx === dataRows.length - 1 ? "    \\midrule\n" : "";
    return prefix + "    " + cells.join(" & ") + " \\\\";
  });

  const needsResize = colCount >= 6;
  const lines = [
    `\\begin{${envName}}[t]`,
    "  \\centering",
    `  \\caption{${captionStr}}`,
    `  \\label{${labelStr}}`,
    needsResize ? "  \\resizebox{\\linewidth}{!}{%" : "",
    `  \\begin{tabular}{${colAlign}}`,
    "    \\toprule",
    headerLine,
    "    \\midrule",
    ...bodyLines,
    "    \\bottomrule",
    "  \\end{tabular}",
    needsResize ? "  }" : "",
    `\\end{${envName}}`,
  ].filter(Boolean);

  return {
    latexTable: lines.join("\n"),
    warnings,
    bestSummary,
    sourceRows: matrix,
    cellTrace,
    rowCount: dataRows.length,
    colCount,
  };
}

// ============================================================================
// 3. Reference Corpus Color Palette -> Adobe Illustrator Style Transfer (#5)
// ============================================================================

export async function applyCustomHexPaletteToIllustrator(params: {
  hexColors: string[];
  fontFamily?: string;
}): Promise<{
  recoloredCount: number;
  previewPngPath: string;
}> {
  const validHexes = params.hexColors.map((h) => h.trim()).filter((h) => /^#[0-9a-fA-F]{6}$/.test(h));
  if (!validHexes.length) {
    throw new Error("未提供有效的 #RRGGBB 科研色板颜色");
  }

  // Create paired [lightPastelFill, saturatedStroke] from each corpus hex color!
  const pairs = validHexes.map((strokeHex) => {
    const r = parseInt(strokeHex.slice(1, 3), 16);
    const g = parseInt(strokeHex.slice(3, 5), 16);
    const b = parseInt(strokeHex.slice(5, 7), 16);
    // Blend 14% color with 86% white for clean academic box background fill
    const fr = Math.round(r * 0.14 + 255 * 0.86);
    const fg = Math.round(g * 0.14 + 255 * 0.86);
    const fb = Math.round(b * 0.14 + 255 * 0.86);
    const fillHex =
      "#" +
      [fr, fg, fb]
        .map((n) => n.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
    return { fillHex, strokeHex: strokeHex.toUpperCase() };
  });

  const jsx = `
    if (app.documents.length === 0) { throw new Error("Illustrator 当前没有打开的文档"); }
    var doc = app.activeDocument;
    var palette = ${JSON.stringify(pairs)};
    var recolored = 0;
    for (var i = 0; i < doc.pathItems.length; i++) {
      var p = doc.pathItems[i];
      if (p.guides || p.clipping) continue;
      // Only recolor closed module boxes (skip tiny arrow heads < 12pt)
      if (p.closed && p.width > 16 && p.height > 12) {
        var pair = palette[recolored % palette.length];
        p.filled = true;
        p.fillColor = PA.hex(pair.fillHex);
        p.stroked = true;
        p.strokeColor = PA.hex(pair.strokeHex);
        recolored++;
      }
    }
    ${
      params.fontFamily
        ? `
    var targetFont = null;
    try { targetFont = app.textFonts.getByName(${JSON.stringify(params.fontFamily)}); } catch (e) {}
    if (targetFont) {
      for (var t = 0; t < doc.textFrames.length; t++) {
        try { doc.textFrames[t].textRange.characterAttributes.textFont = targetFont; } catch (e2) {}
      }
    }`
        : ""
    }
    return { recoloredCount: recolored };
  `;

  const res = (await executeIllustratorExtendScript(jsx)) as { recoloredCount?: number };
  await inspectIllustratorActiveDocument();
  const prev = await exportActiveArtboardPreviewPng();
  return {
    recoloredCount: Number(res.recoloredCount || 0),
    previewPngPath: prev.pngPath,
  };
}

// ============================================================================
// 4. Full-Paper Math Notation & Acronym Consistency Guard (#6)
// ============================================================================

export interface NotationAcronymIssue {
  severity: "warn" | "info";
  kind: "acronym" | "venue_ref_style" | "math_symbol";
  file: string;
  line?: number;
  symbolOrTerm: string;
  message: string;
}

const COMMON_KNOWN_ABBREVS = new Set([
  "PDF",
  "RGB",
  "GPU",
  "CPU",
  "RAM",
  "API",
  "URL",
  "HTML",
  "JSON",
  "CSV",
  "IEEE",
  "ACM",
  "CVPR",
  "ICCV",
  "ECCV",
  "ICML",
  "ICLR",
  "AAAI",
  "USA",
  "DNA",
  "RNA",
  "MRI",
  "CT",
  "2D",
  "3D",
  "SGD",
  "ADAM",
  "ADAMW",
  "RELU",
  "GELU",
  "RMSE",
  "PSNR",
  "SSIM",
  "LPIPS",
  "DICE",
  "BLEU",
  "ROUGE",
  "FLOPS",
  "VRAM",
  "CUDA",
  "FP16",
  "BF16",
  "INT8",
  "HTTP",
  "HTTPS",
  "UUID",
  "ASCII",
  "CMYK",
  "TIFF",
  "JPEG",
]);

const EXPANSION_CONNECTORS = new Set([
  "of",
  "the",
  "for",
  "in",
  "and",
  "or",
  "to",
  "on",
  "with",
  "by",
  "under",
  "over",
  "from",
  "at",
  "a",
  "an",
  "via",
]);

const SENTENCE_STARTER_PRONOUNS = new Set([
  "We",
  "They",
  "It",
  "He",
  "She",
  "This",
  "These",
  "Those",
  "That",
  "Our",
  "Their",
  "Its",
  "Here",
  "There",
  "Where",
  "When",
  "While",
  "Although",
  "Because",
  "Since",
  "However",
  "Moreover",
  "Furthermore",
  "In",
  "On",
  "For",
  "With",
  "By",
  "From",
  "The",
  "A",
  "An",
]);

function unwrapTexLineForNotation(line: string): {
  readable: string;
  hasCaption: boolean;
  mathChunks: string[];
} {
  const hasCaption = /\\caption\*?(?:\[[^\]]*\])?\s*\{/.test(line);
  const mathChunks: string[] = [];
  let s = line;

  // Capture inline math before stripping it so symbol scope is tracked on the same snapshot
  s = s.replace(/\$\$?([^$]+)\$\$?|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]/g, (_m, g1, g2, g3) => {
    const expr = String(g1 ?? g2 ?? g3 ?? "").trim();
    if (expr) mathChunks.push(expr);
    return " ";
  });

  // Strip non-prose key-bearing commands while keeping any prose on the same line (e.g. `\cite{one} uses RSM`)
  s = s.replace(
    /\\(?:[a-zA-Z]*cite\w*|ref|cref|Cref|eqref|autoref|pageref|label|includegraphics|bibliographystyle|bibliography|url|input|include|subfile)\*?(?:\[[^\]]*\])*\s*\{[^{}]*\}/g,
    " ",
  );
  s = s.replace(/\\href\s*\{[^{}]*\}\s*\{([^{}]*)\}/g, " $1 ");
  s = s.replace(/\\(?:begin|end)\s*\{[^{}]*\}(?:\[[^\]]*\])?/g, " ");

  // Iteratively unwrap text-bearing commands (\caption, \emph, \textbf, \textit, \section, \footnote, etc.)
  for (let pass = 0; pass < 5; pass++) {
    const next = s.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*\s*\{([^{}]*)\}/g, " $1 ");
    if (next === s) break;
    s = next;
  }

  s = s.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])*/g, " ");
  s = s.replace(/[~{}]/g, " ");
  return { readable: s.replace(/\s+/g, " "), hasCaption, mathChunks };
}

function extractAcronymExpansion(
  prefixBeforeParen: string,
  acr: string,
): { isPlausible: boolean; expansion: string; contextSnippet: string } {
  const clause = prefixBeforeParen.split(/[.!?;:,\(\)\[\]]/).pop() || "";
  const rawWords = clause
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9-]+$/g, ""))
    .filter(Boolean);
  const contextSnippet = rawWords.slice(-5).join(" ");
  if (!rawWords.length) {
    return { isPlausible: false, expansion: "", contextSnippet };
  }

  const letters = acr.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (letters.length < 2) {
    return { isPlausible: false, expansion: "", contextSnippet };
  }

  // Expand hyphenated parts while tracking original word index
  const parts: Array<{ part: string; wordIdx: number }> = [];
  rawWords.forEach((w, wordIdx) => {
    const sub = w.split("-").filter(Boolean);
    for (const sp of sub) parts.push({ part: sp, wordIdx });
  });

  // 1. Backwards initials match (handles both capitalized and lowercase expansions + minor connectors)
  let li = letters.length - 1;
  let pi = parts.length - 1;
  let firstMatchedWordIdx = -1;
  let skippedConnectors = 0;
  while (li >= 0 && pi >= 0) {
    const p = parts[pi];
    const ch = letters[li];
    if (p.part[0]?.toUpperCase() === ch) {
      firstMatchedWordIdx = p.wordIdx;
      li--;
      pi--;
      skippedConnectors = 0;
    } else if (
      li < letters.length - 1 &&
      skippedConnectors < 2 &&
      EXPANSION_CONNECTORS.has(p.part.toLowerCase())
    ) {
      skippedConnectors++;
      pi--;
    } else {
      break;
    }
  }
  if (li < 0 && firstMatchedWordIdx >= 0) {
    return {
      isPlausible: true,
      expansion: rawWords.slice(firstMatchedWordIdx).join(" "),
      contextSnippet,
    };
  }

  // 2. Single long compound technical word subsequence (e.g. Electrocardiogram (ECG), Backpropagation (BP))
  const lastWord = rawWords[rawWords.length - 1];
  if (lastWord.length >= 6 && lastWord[0].toUpperCase() === letters[0]) {
    const up = lastWord.toUpperCase();
    let pos = 0;
    let ok = true;
    for (const ch of letters) {
      const nextPos = up.indexOf(ch, pos);
      if (nextPos < 0) {
        ok = false;
        break;
      }
      pos = nextPos + 1;
    }
    if (ok) {
      return { isPlausible: true, expansion: lastWord, contextSnippet };
    }
  }

  // 3. Consecutive Title-Cased multi-word technical phrase (e.g. "Valid Term (UVW)", "Monte Carlo (MC)")
  const trailingCap: string[] = [];
  for (let idx = rawWords.length - 1; idx >= 0 && trailingCap.length < Math.max(2, letters.length); idx--) {
    const w = rawWords[idx];
    if (/^[A-Z][A-Za-z0-9-]*$/.test(w)) {
      if (idx === 0 && trailingCap.length >= 1 && SENTENCE_STARTER_PRONOUNS.has(w)) break;
      trailingCap.unshift(w);
    } else if (
      trailingCap.length > 0 &&
      idx > 0 &&
      EXPANSION_CONNECTORS.has(w.toLowerCase()) &&
      /^[A-Z]/.test(rawWords[idx - 1] || "")
    ) {
      trailingCap.unshift(w);
    } else {
      break;
    }
  }
  while (trailingCap.length > 0 && EXPANSION_CONNECTORS.has(trailingCap[0].toLowerCase())) {
    trailingCap.shift();
  }
  if (
    trailingCap.length >= 2 &&
    !(trailingCap.length === 1 && SENTENCE_STARTER_PRONOUNS.has(trailingCap[0]))
  ) {
    return {
      isPlausible: true,
      expansion: trailingCap.join(" "),
      contextSnippet,
    };
  }

  return { isPlausible: false, expansion: "", contextSnippet };
}

export async function runNotationAndAcronymGuard(params: {
  paperDir: string;
  workspaceId?: string;
  texFiles: string[];
  entry?: string;
  unsavedBuffers?: Record<string, string>;
  deepAiMathCheck?: boolean;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<{
  issues: NotationAcronymIssue[];
  acronymsDetected: Array<{
    acronym: string;
    definedAt?: string;
    expansion?: string;
    expansions?: string[];
    scope?: "abstract" | "body" | "caption";
    count: number;
  }>;
  mathSymbolsDetected?: Array<{
    symbol: string;
    firstSeenAt: string;
    sections: string[];
    count: number;
  }>;
  filesChecked?: Array<{
    file: string;
    version: string;
    unsaved: boolean;
    lines: number;
  }>;
  aiMathSummary?: string;
}> {
  const pCfg = loadPaperProjectConfig(params.paperDir);
  const journal = getJournalById(pCfg.targetJournalId);
  const issues: NotationAcronymIssue[] = [];
  const unsaved = params.unsavedBuffers ?? {};

  const acronymStats = new Map<
    string,
    {
      firstUsedFile: string;
      firstUsedLine: number;
      firstUsedScope: "abstract" | "body" | "caption";
      late?: boolean;
      definitions: Array<{
        file: string;
        line: number;
        expansion: string;
        scope: "abstract" | "body" | "caption";
      }>;
      falseDefinitions: Array<{
        file: string;
        line: number;
        context: string;
        scope: "abstract" | "body" | "caption";
      }>;
      count: number;
    }
  >();

  const mathSymbolStats = new Map<string, { firstSeenAt: string; sections: Set<string>; count: number }>();

  const cleanTexDocs: SourceSegment[] = [];
  const filesCheckedMap = new Map<
    string,
    { file: string; version: string; unsaved: boolean; lines: number }
  >();
  let bytes = 0;

  const readRelOrAbs = (absFile: string) => {
    const rel = path.relative(params.paperDir, absFile).replace(/\\/g, "/");
    if (Object.prototype.hasOwnProperty.call(unsaved, rel)) {
      const raw = String(unsaved[rel] ?? "").replace(/\r\n?/g, "\n");
      bytes += Buffer.byteLength(raw, "utf8");
      if (bytes > 4 * 1024 ** 2) throw new AppError(413, "术语检查的 TeX 文稿超过 4 MiB");
      filesCheckedMap.set(rel, {
        file: rel,
        version: versionOf(raw),
        unsaved: true,
        lines: raw.split("\n").length,
      });
      return raw;
    }
    const sz = statSync(absFile).size;
    bytes += sz;
    if (bytes > 4 * 1024 ** 2) throw new AppError(413, "术语检查的 TeX 文稿超过 4 MiB");
    const rawBuf = readFileSync(absFile);
    const text = rawBuf.toString("utf8").replace(/\r\n?/g, "\n");
    filesCheckedMap.set(rel, {
      file: rel,
      version: versionOf(rawBuf),
      unsaved: false,
      lines: text.split("\n").length,
    });
    return text;
  };

  if (params.entry) {
    const graph = dependencyGraph(params.paperDir, params.entry, readRelOrAbs, (segment) =>
      cleanTexDocs.push(segment),
    );
    if (graph.missing.length)
      throw new AppError(422, "存在无法解析的引用，未执行全文检查。请核对 " + graph.missing.join("、"));
  } else {
    const candidateFiles = [...params.texFiles.filter(isManuscript)];
    for (const k of Object.keys(unsaved)) {
      const norm = k.replace(/\\/g, "/");
      if (isManuscript(norm) && !candidateFiles.includes(norm)) candidateFiles.push(norm);
    }
    for (const file of candidateFiles) {
      const abs = resolveUnder(params.paperDir, file);
      if (!existsSync(abs) && !Object.prototype.hasOwnProperty.call(unsaved, file.replace(/\\/g, "/"))) {
        throw new AppError(404, "无法读取 " + file);
      }
      cleanTexDocs.push({ file, firstLine: 1, content: maskTex(readRelOrAbs(abs)) });
    }
  }

  let inAbstract = false;
  let inMathEnv = false;
  let currentSection = "导言/正文";

  for (const { file: rel, content, firstLine } of cleanTexDocs) {
    const lines = content.split("\n");
    let prevReadableTail = "";

    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + firstLine;
      const cleanLine = lines[i];

      if (/\\begin\{abstract\}/.test(cleanLine)) inAbstract = true;
      const secMatch = cleanLine.match(
        /\\(?:section|subsection|subsubsection)\*?(?:\[[^\]]*\])?\s*\{([^{}]*)\}/,
      );
      if (secMatch && secMatch[1]?.trim()) {
        currentSection = secMatch[1].trim();
      }

      if (/\\begin\{(?:equation|align|gather|multline|eqnarray)\*?\}/.test(cleanLine)) {
        inMathEnv = true;
      }

      if (
        /^\s*\\(?:documentclass|usepackage|definecolor|providecommand|newcommand|renewcommand|DeclareMathOperator|bibliographystyle|bibliography|input|include|includeonly)\b/.test(
          cleanLine,
        )
      ) {
        prevReadableTail = "";
        if (/\\end\{abstract\}/.test(cleanLine)) inAbstract = false;
        if (/\\end\{(?:equation|align|gather|multline|eqnarray)\*?\}/.test(cleanLine)) inMathEnv = false;
        continue;
      }

      const { readable, hasCaption, mathChunks } = unwrapTexLineForNotation(cleanLine);
      if (inMathEnv) mathChunks.push(cleanLine);

      for (const expr of mathChunks) {
        for (const sm of expr.matchAll(
          /\\(?:alpha|beta|gamma|delta|epsilon|varepsilon|zeta|eta|theta|vartheta|iota|kappa|lambda|mu|nu|xi|pi|rho|sigma|tau|upsilon|phi|varphi|chi|psi|omega|Gamma|Delta|Theta|Lambda|Xi|Pi|Sigma|Phi|Psi|Omega|mathcal\{[A-Z]\}|mathbf\{[A-Za-z]\}|mathbb\{[A-Z]\})\b|\b[A-Za-z]_[A-Za-z0-9]+\b/g,
        )) {
          const sym = sm[0];
          const prev = mathSymbolStats.get(sym);
          if (!prev) {
            mathSymbolStats.set(sym, {
              firstSeenAt: `${rel}:L${lineNum}`,
              sections: new Set([currentSection]),
              count: 1,
            });
          } else {
            prev.count++;
            prev.sections.add(currentSection);
          }
        }
      }

      if (!inMathEnv) {
        const lineScope: "abstract" | "body" | "caption" = hasCaption
          ? "caption"
          : inAbstract
            ? "abstract"
            : "body";

        // Check acronym definitions like `Multiple Instance Learning (MIL)` on unwrapped readable text
        const defMatches = [...readable.matchAll(/\(([A-Z][A-Z0-9-]{1,6})s?\)/g)];
        for (const dm of defMatches) {
          const acr = dm[1];
          if (COMMON_KNOWN_ABBREVS.has(acr)) continue;

          const prefix = (prevReadableTail ? prevReadableTail + " " : "") + readable.slice(0, dm.index ?? 0);
          const parsedExp = extractAcronymExpansion(prefix, acr);

          const st = acronymStats.get(acr) || {
            firstUsedFile: rel,
            firstUsedLine: lineNum,
            firstUsedScope: lineScope,
            definitions: [],
            falseDefinitions: [],
            count: 0,
          };

          if (parsedExp.isPlausible) {
            if (
              !st.definitions.length &&
              (st.count > 0 || new RegExp("\\b" + acr + "s?\\b").test(readable.slice(0, dm.index ?? 0)))
            ) {
              st.late = true;
            }
            st.definitions.push({
              file: rel,
              line: lineNum,
              expansion: parsedExp.expansion,
              scope: lineScope,
            });
          } else {
            st.falseDefinitions.push({
              file: rel,
              line: lineNum,
              context: parsedExp.contextSnippet,
              scope: lineScope,
            });
          }
          acronymStats.set(acr, st);
        }

        // Scan bare uppercase acronyms (including hyphenated like U-NET / T-SNE inside \caption{...}, \emph{...}, and after \cite{...})
        const acrUses = [...readable.matchAll(/\b([A-Z][A-Z0-9]{1,5}(?:-[A-Z0-9]{1,5})?)s?\b/g)];
        for (const um of acrUses) {
          const acr = um[1];
          if (COMMON_KNOWN_ABBREVS.has(acr)) continue;
          const st = acronymStats.get(acr);
          if (!st) {
            acronymStats.set(acr, {
              firstUsedFile: rel,
              firstUsedLine: lineNum,
              firstUsedScope: lineScope,
              definitions: [],
              falseDefinitions: [],
              count: 1,
            });
          } else {
            st.count++;
          }
        }
      }

      // Check Target Journal figure/equation abbreviation convention (e.g. IEEE requires `Fig.` mid-sentence!)
      if (journal && journal.writingConventions.figAbbrevInSentence.startsWith("Fig.")) {
        if (/(?<=[a-z,;]\s)Figure(?:~|\s+)\\ref\{/.test(cleanLine)) {
          issues.push({
            severity: "warn",
            kind: "venue_ref_style",
            file: rel,
            line: lineNum,
            symbolOrTerm: "Figure → Fig.",
            message: `${journal.shortName} 规范要求句中引用缩写为 "Fig.~\\ref{...}"（句首才用 Figure）`,
          });
        }
      }

      prevReadableTail = readable.trim().split(/\s+/).slice(-6).join(" ");
      if (/\\end\{abstract\}/.test(cleanLine)) inAbstract = false;
      if (/\\end\{(?:equation|align|gather|multline|eqnarray)\*?\}/.test(cleanLine)) inMathEnv = false;
    }
  }

  const acronymsDetected: Array<{
    acronym: string;
    definedAt?: string;
    expansion?: string;
    expansions?: string[];
    scope?: "abstract" | "body" | "caption";
    count: number;
  }> = [];

  for (const [acr, st] of acronymStats.entries()) {
    const distinctExpansions = [...new Set(st.definitions.map((d) => d.expansion.trim()).filter(Boolean))];
    acronymsDetected.push({
      acronym: acr,
      definedAt: st.definitions[0] ? `${st.definitions[0].file}:L${st.definitions[0].line}` : undefined,
      ...(st.definitions[0]?.expansion ? { expansion: st.definitions[0].expansion } : {}),
      ...(distinctExpansions.length > 1 ? { expansions: distinctExpansions } : {}),
      scope: st.definitions[0]?.scope ?? st.firstUsedScope,
      count: st.count,
    });

    if (st.falseDefinitions.length > 0 && st.definitions.length === 0) {
      const fd = st.falseDefinitions[0];
      issues.push({
        severity: "warn",
        kind: "acronym",
        file: fd.file,
        line: fd.line,
        symbolOrTerm: acr,
        message: `英文缩写 "${acr}" 在 "(${acr})" 前文 "${fd.context || "..."}" 未见匹配首字母的全称（疑似括号假定义），且文中出现了 ${st.count} 次`,
      });
    } else if (st.definitions.length > 1) {
      const normExpSet = new Set(st.definitions.map((d) => d.expansion.trim().toLowerCase()).filter(Boolean));
      if (normExpSet.size > 1) {
        const desc = st.definitions.map((d) => `"${d.expansion}" (${d.file}:L${d.line})`).join(" 与 ");
        issues.push({
          severity: "warn",
          kind: "acronym",
          file: st.definitions[1].file,
          line: st.definitions[1].line,
          symbolOrTerm: acr,
          message: `英文缩写 "${acr}" 存在同名异义（全称冲突）：分别被定义为 ${desc}`,
        });
      } else {
        // Defining an acronym once in the Abstract and once on first Main-Body use is standard IEEE/Nature/Elsevier practice!
        const isStandardAbstractPlusBody =
          st.definitions.length === 2 &&
          st.definitions[0].scope === "abstract" &&
          st.definitions[1].scope === "body";
        if (!isStandardAbstractPlusBody) {
          const locs = st.definitions.map((d) => `${d.file}:L${d.line}`).join(", ");
          issues.push({
            severity: "info",
            kind: "acronym",
            file: st.definitions[1].file,
            line: st.definitions[1].line,
            symbolOrTerm: acr,
            message: `英文缩写 "${acr}" 被重复定义了 ${st.definitions.length} 次 (${locs})`,
          });
        }
      }
      if (st.late) {
        issues.push({
          severity: "warn",
          kind: "acronym",
          file: st.firstUsedFile,
          line: st.firstUsedLine,
          symbolOrTerm: acr,
          message: `英文缩写 "${acr}" 首次出现处 (${st.firstUsedFile}:L${st.firstUsedLine}) 早于全称定义`,
        });
      }
    } else if (st.late || (st.definitions.length === 0 && st.count >= 2)) {
      const scopeTag =
        st.firstUsedScope === "caption" ? " · 图表注" : st.firstUsedScope === "abstract" ? " · 摘要" : "";
      issues.push({
        severity: "warn",
        kind: "acronym",
        file: st.firstUsedFile,
        line: st.firstUsedLine,
        symbolOrTerm: acr,
        message: `英文缩写 "${acr}" 在文中出现了 ${st.count} 次（首次位于 ${st.firstUsedFile}:L${st.firstUsedLine}${scopeTag}），但首次出现处未见全称定义 "(${acr})"`,
      });
    }
  }

  const mathSymbolsDetected = [...mathSymbolStats.entries()]
    .map(([symbol, info]) => ({
      symbol,
      firstSeenAt: info.firstSeenAt,
      sections: [...info.sections],
      count: info.count,
    }))
    .slice(0, 80);
  const filesChecked = [...filesCheckedMap.values()];

  let aiMathSummary: string | undefined;
  if (params.deepAiMathCheck && cleanTexDocs.length > 0) {
    const mathReport = z.object({
      summary: z.string().trim().min(1),
      issues: z
        .array(z.object({ file: z.string().min(1), symbol: z.string().min(1), message: z.string().min(1) }))
        .max(500),
    });
    const parts = reviewParts(cleanTexDocs);
    const summaries: string[] = [];
    for (const [i, part] of parts.entries()) {
      const prompt = [
        "请仅审计以下 LaTeX 片段的数学符号，检查同一符号含义冲突、未定义、上下标与粗体规范。请勿调用工具。文件名严格使用 FILE 后的路径。",
        partText(part),
        '仅输出 JSON {"summary":"总体评价","issues":[{"file":"文件名.tex","symbol":"符号","message":"冲突或未定义说明"}]}。没有问题时 issues 为 []。',
      ].join("\n\n");
      const turn = await executeTaskPromptWithRole({
        tier: "balanced",
        taskRole: "corpus_analysis",
        inlineModelSpec: params.inlineModelSpec,
        prompt,
        workspaceId: params.workspaceId,
        paperDir: params.paperDir,
        timeoutMs: 90_000,
        signal: params.signal,
      });
      const cand = turn.replyText.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? turn.replyText;
      let parsed;
      try {
        parsed = mathReport.parse(JSON.parse(cand.trim()));
      } catch {
        throw new AppError(
          502,
          "第 " + (i + 1) + "/" + parts.length + " 段数学符号审阅结果格式无效，未完成检查",
        );
      }
      summaries.push((parts.length > 1 ? "第 " + (i + 1) + " 段　" : "") + parsed.summary);
      for (const it of parsed.issues) {
        if (!part.some((f) => f.file === it.file))
          throw new AppError(502, "数学符号审阅结果引用了未送审的文件");
        issues.push({
          severity: "warn",
          kind: "math_symbol",
          file: it.file,
          symbolOrTerm: it.symbol,
          message: it.message,
        });
      }
    }
    aiMathSummary = summaries.join("\n");
  }

  return { issues, acronymsDetected, mathSymbolsDetected, filesChecked, aiMathSummary };
}
