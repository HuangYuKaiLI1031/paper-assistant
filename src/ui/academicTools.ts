import { Decimal } from "decimal.js";
import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { partText, reviewParts } from "./reviewDocuments.js";
import {
  executeIllustratorExtendScript,
  exportActiveArtboardPreviewPng,
  inspectIllustratorActiveDocument,
} from "../tools/illustratorBridge.js";
import { getJournalById, loadPaperProjectConfig, TaskRoleModelSpec } from "./configManager.js";
import { executeTaskPromptWithRole } from "./orcaAgent.js";
import { AppError, resolveUnder } from "../lib/files.js";
import { texText } from "../lib/citations.js";
import { parse as csvParse } from "csv-parse/sync";
import { dependencyGraph, isManuscript, maskTex, scanTree, type SourceSegment } from "./paperTree.js";
export * from "./bibliography.js";

// ============================================================================
// 2. Experimental Data (CSV / TSV / JSON / Markdown) -> Journal Booktabs Table (#4)
// ============================================================================

export function listTabularDataFiles(
  paperDir: string,
  codeDir?: string,
): Array<{
  scope: "paper" | "code";
  relPath: string;
}> {
  const results: Array<{ scope: "paper" | "code"; relPath: string }> = [];
  const scan = (base: string, scope: "paper" | "code") => {
    for (const relPath of scanTree(base).files) {
      if (/\.(csv|tsv|json)$/i.test(relPath) && statSync(resolveUnder(base, relPath)).size < 2 * 1024 * 1024)
        results.push({ scope, relPath });
    }
  };
  scan(paperDir, "paper");
  if (codeDir && existsSync(codeDir)) scan(codeDir, "code");
  return results;
}

function parseTabularRawText(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "").replace(/^(?:[ ]*\r?\n)+|(?:\r?\n[ ]*)+$/g, "");
  if (!text.trim()) return [];
  if (/^\s*[\[{]/.test(text)) {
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
        .map((line) => line.trim().replace(/^\||\|$/g, ""))
        .filter((line) => !/^[|:\s-]+$/.test(line))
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
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*)(?:\s*(?:±|\+\/-)\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?\s*[%a-zµμ°/²³]*)?(?:\s*[\[(][\d.+e,\s–-]+[\])])?$/i;
function metricDirection(header: string) {
  if (header.includes("↓") !== header.includes("↑")) return header.includes("↓") ? "min" : "max";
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

  // Detect numeric columns and rank best (bold) & second-best (underline)
  const bestRowByCol = new Map<number, Set<number>>();
  const secondRowByCol = new Map<number, Set<number>>();

  for (let c = 1; c < colCount && highlightBest; c++) {
    const header = headers[c];
    const direction = params.directions?.[header] ?? metricDirection(header);
    if (direction === "none") continue;
    if (!["min", "max"].includes(direction ?? "")) {
      warnings.push(header + " 缺少指标方向，未排名");
      continue;
    }
    const values = dataRows.map((row, i) => {
      const hit = row[c].trim().match(cellPattern);
      if (!hit) return null;
      const n = new Decimal(hit[1]);
      return n.isFinite() && Math.abs(n.e) < 10000 ? { i, n, unit: hit[2] } : null;
    });
    const nums = values.filter((v) => v !== null);
    if (nums.length < 2 || nums.length !== dataRows.length || new Set(nums.map((v) => v.unit)).size !== 1) {
      warnings.push(header + " 单位不统一或含非数值，未排名");
      continue;
    }
    nums.sort((a, b) => a.n.comparedTo(b.n) * (direction === "min" ? 1 : -1));
    const best = nums[0].n;
    const next = nums.find((v) => !v.n.eq(best))?.n;
    bestRowByCol.set(c, new Set(nums.filter((v) => v.n.eq(best)).map((v) => v.i)));
    if (next) secondRowByCol.set(c, new Set(nums.filter((v) => v.n.eq(next)).map((v) => v.i)));
  }
  const formatCellValue = (raw: string, c: number, rIdx: number) => {
    let txt = raw.trim();
    if (!txt) return "-";
    if (params.decimals !== undefined && c >= 1 && cellPattern.test(txt)) {
      txt = txt.replace(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i, (number) => {
        const n = new Decimal(number);
        if (!n.isFinite() || Math.abs(n.e) > 1000) throw new AppError(422, "指数超出可显示范围");
        const val = n.toFixed(params.decimals!);
        if (!n.isZero() && new Decimal(val).isZero())
          warnings.push(headers[c] + " 第 " + (rIdx + 1) + " 行按指定精度显示为 0");
        return val;
      });
    }
    const escaped = escapeLatexCell(txt);
    if (bestRowByCol.get(c)?.has(rIdx)) {
      return `\\textbf{${escaped}}`;
    }
    if (secondRowByCol.get(c)?.has(rIdx)) {
      return `\\underline{${escaped}}`;
    }
    return escaped;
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
    const cells = Array.from({ length: colCount }, (_, c) => formatCellValue(row[c] || "", c, rIdx));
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
    sourceRows: matrix,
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
]);

export async function runNotationAndAcronymGuard(params: {
  paperDir: string;
  workspaceId?: string;
  texFiles: string[];
  entry?: string;
  deepAiMathCheck?: boolean;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<{
  issues: NotationAcronymIssue[];
  acronymsDetected: Array<{ acronym: string; definedAt?: string; count: number }>;
  aiMathSummary?: string;
}> {
  const pCfg = loadPaperProjectConfig(params.paperDir);
  const journal = getJournalById(pCfg.targetJournalId);
  const issues: NotationAcronymIssue[] = [];

  const acronymStats = new Map<
    string,
    {
      firstUsedFile: string;
      firstUsedLine: number;
      late?: boolean;
      definitions: Array<{ file: string; line: number }>;
      count: number;
    }
  >();

  const cleanTexDocs: SourceSegment[] = [];
  let bytes = 0;
  const read = (file: string) => {
    bytes += statSync(file).size;
    if (bytes > 4 * 1024 ** 2) throw new AppError(413, "术语检查的 TeX 文稿超过 4 MiB");
    return readFileSync(file, "utf8").replace(/\r\n?/g, "\n");
  };
  if (params.entry) {
    const graph = dependencyGraph(params.paperDir, params.entry, read, (segment) =>
      cleanTexDocs.push(segment),
    );
    if (graph.missing.length)
      throw new AppError(422, "存在无法解析的引用，未执行全文检查。请核对 " + graph.missing.join("、"));
  } else {
    for (const file of params.texFiles.filter(isManuscript)) {
      const abs = resolveUnder(params.paperDir, file);
      if (!existsSync(abs)) throw new AppError(404, "无法读取 " + file);
      cleanTexDocs.push({ file, firstLine: 1, content: maskTex(read(abs)) });
    }
  }
  for (const { file: rel, content, firstLine } of cleanTexDocs) {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const lineNum = i + firstLine;
      const cleanLine = lines[i];
      if (
        /^\s*\\(?:documentclass|usepackage|definecolor|providecommand|newcommand|bibliographystyle|bibliography|input|include|label|cite)/.test(
          cleanLine,
        )
      ) {
        continue;
      }

      // Check acronym definitions like `Multiple Instance Learning (MIL)`
      const defMatches = [...cleanLine.matchAll(/\(([A-Z][A-Z0-9-]{1,6})s?\)/g)];

      for (const dm of defMatches) {
        const acr = dm[1];
        if (COMMON_KNOWN_ABBREVS.has(acr)) continue;

        const st = acronymStats.get(acr) || {
          firstUsedFile: rel,
          firstUsedLine: lineNum,
          definitions: [],
          count: 0,
        };
        if (
          !st.definitions.length &&
          (st.count > 0 || new RegExp("\\b" + acr + "\\b").test(cleanLine.slice(0, dm.index)))
        )
          st.late = true;
        st.definitions.push({ file: rel, line: lineNum });
        acronymStats.set(acr, st);
      }

      // Strip LaTeX commands before scanning bare uppercase acronyms
      const proseOnly = cleanLine
        .replace(/\$[^$]*\$/g, " ")
        .replace(/\\[a-zA-Z]+\*?(\[[^\]]*\])?(\{[^{}]*\})?/g, " ");
      const acrUses = [...proseOnly.matchAll(/\b([A-Z][A-Z0-9]{2,6})s?\b/g)];
      for (const um of acrUses) {
        const acr = um[1];
        if (COMMON_KNOWN_ABBREVS.has(acr)) continue;
        const st = acronymStats.get(acr);
        if (!st) {
          acronymStats.set(acr, {
            firstUsedFile: rel,
            firstUsedLine: lineNum,
            definitions: [],
            count: 1,
          });
        } else {
          st.count++;
        }
      }

      // Check Target Journal figure/equation abbreviation convention (e.g. IEEE requires `Fig.` mid-sentence!)
      if (journal && journal.writingConventions.figAbbrevInSentence.startsWith("Fig.")) {
        // Mid-sentence `Figure ~\ref` (not at start of sentence after `. `)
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
    }
  }

  const acronymsDetected: Array<{ acronym: string; definedAt?: string; count: number }> = [];
  for (const [acr, st] of acronymStats.entries()) {
    acronymsDetected.push({
      acronym: acr,
      definedAt: st.definitions[0] ? `${st.definitions[0].file}:L${st.definitions[0].line}` : undefined,
      count: st.count,
    });

    if (st.late || (st.definitions.length === 0 && st.count >= 2)) {
      issues.push({
        severity: "warn",
        kind: "acronym",
        file: st.firstUsedFile,
        line: st.firstUsedLine,
        symbolOrTerm: acr,
        message: `英文缩写 "${acr}" 在文中出现了 ${st.count} 次，但首次出现处未见全称定义 "(${acr})"`,
      });
    } else if (st.definitions.length > 1) {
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

  return { issues, acronymsDetected, aiMathSummary };
}
