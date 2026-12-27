import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse as csvParse } from "csv-parse/sync";
import { Decimal } from "decimal.js";
import { AppError, resolveUnder, versionOf } from "../lib/files.js";

export type DataFieldType = "identifier" | "categorical" | "metric" | "pvalue" | "uncertainty" | "text";
export type DataColumnRole = "none" | "row_label" | "group" | "pair_id";
export type UncertaintyKind = "none" | "sd" | "se" | "ci95" | "iqr" | "unspecified";

export interface DataColumnSpec {
  name: string;
  colIndex: number; // 1-based source column
  fieldType: DataFieldType;
  unit: string;
  direction: "max" | "min" | "none";
  precision: number | null;
  missingCodes: string[];
  role: DataColumnRole;
  uncertaintyKind: UncertaintyKind;
  confirmed: boolean;
}

export interface DataDictionaryColumnDiff {
  reusedDictionary: boolean;
  previousUpdatedAt?: number;
  addedColumns: string[];
  removedColumns: string[];
  reordered: boolean;
}

export interface MissingCellRecord {
  sourceRow: number; // 1-based row in source matrix (header = 1, first data row = 2)
  dataRow: number; // 1-based data row
  sourceCol: number; // 1-based column
  column: string;
  rawValue: string;
}

export interface DuplicateRecordIssue {
  kind: "duplicate_identifier" | "duplicate_group_pair" | "duplicate_row_label";
  sourceRows: number[];
  dataRows: number[];
  keyDescription: string;
}

export interface UnconvertibleCellIssue {
  sourceRow: number;
  dataRow: number;
  sourceCol: number;
  column: string;
  rawValue: string;
  reason: string;
}

export interface TraceableCellExport {
  outRow: number;
  outCol: number;
  sourceRow: number;
  sourceCol: number;
  column: string;
  rawValue: string;
  numericCenter?: string;
  numericSpread?: string;
  unit?: string;
  isMissing: boolean;
}

export interface DataDictionaryInspection {
  datasetKey: string;
  sourceFormat: "csv" | "tsv" | "json" | "markdown";
  sourceFile?: {
    scope: "paper" | "code";
    fileRelPath: string;
    version: string;
  };
  rowCount: number;
  colCount: number;
  headers: string[];
  columns: DataColumnSpec[];
  columnChanges: DataDictionaryColumnDiff;
  diagnostics: {
    missingCells: MissingCellRecord[];
    duplicateRecords: DuplicateRecordIssue[];
    unconvertibleCells: UnconvertibleCellIssue[];
    pairingGaps: Array<{ pairId: string; presentGroups: string[]; missingGroups: string[] }>;
  };
  cellTrace: TraceableCellExport[];
  previewRows: string[][];
}

interface StoredDatasetDictionary {
  datasetKey: string;
  updatedAt: number;
  headerOrder: string[];
  columns: Record<string, Omit<DataColumnSpec, "colIndex">>;
}

interface StoredDictionaryFile {
  schemaVersion: 1;
  datasets: Record<string, StoredDatasetDictionary>;
}

export const DEFAULT_MISSING_CODES = [
  "",
  "-",
  "--",
  "—",
  "–",
  "N/A",
  "NA",
  "n/a",
  "na",
  "null",
  "None",
  "NaN",
  "?",
];

const NUMERIC_WITH_SPREAD_RE =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*)(?:\s*(?:±|\+\/-)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*))?(?:\s*[\[(]([\d.+e,\s–-]+)[\])]\s*([%a-zµμ°/²³]*))?$/i;

function dictionaryStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/data-dictionaries.json", true);
}

function loadDictionaryStore(paperDir: string): StoredDictionaryFile {
  const fp = dictionaryStorePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, datasets: {} };
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    return {
      schemaVersion: 1,
      datasets: parsed?.datasets && typeof parsed.datasets === "object" ? parsed.datasets : {},
    };
  } catch {
    return { schemaVersion: 1, datasets: {} };
  }
}

function saveDictionaryStore(paperDir: string, store: StoredDictionaryFile): void {
  const fp = dictionaryStorePath(paperDir);
  mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
  renameSync(tmp, fp);
}

function detectDuplicateJsonKeysInRaw(text: string): void {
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
            `JSON 数据第 ${lastString.line} 行存在重复字段 "${lastString.value}"，请核对源数据`,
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

export function parseStructuredTabularWithLines(rawText: string): {
  format: "csv" | "tsv" | "json" | "markdown";
  headers: string[];
  rows: Array<{ sourceRow: number; cells: string[] }>;
} {
  const cleaned = rawText.replace(/^\uFEFF/, "").replace(/^(?:[ ]*\r?\n)+|(?:\r?\n[ ]*)+$/g, "");
  if (!cleaned.trim()) {
    throw new AppError(422, "数据内容为空");
  }
  if (/^\s*[\[{]/.test(cleaned)) {
    detectDuplicateJsonKeysInRaw(cleaned);
    let parsed;
    try {
      parsed = JSON.parse(cleaned, (_key, value, context?: { source?: string }) =>
        typeof value === "number" ? (context?.source ?? String(value)) : value,
      );
    } catch {
      throw new AppError(422, "JSON 数据格式无效");
    }
    const arr = Array.isArray(parsed) ? parsed : (parsed.rows ?? parsed.results);
    if (
      !Array.isArray(arr) ||
      !arr.length ||
      arr.some((r) => !r || typeof r !== "object" || Array.isArray(r))
    ) {
      throw new AppError(422, "需要 JSON 对象数组");
    }
    const headers = Object.keys(arr[0]).map((h) => h.trim());
    if (!headers.length || new Set(headers).size !== headers.length) {
      throw new AppError(422, "表头必须有列名且不能重名");
    }
    if (
      arr.some(
        (r) =>
          Object.keys(r).length !== headers.length ||
          Object.keys(r).some((k) => !Object.hasOwn(arr[0], k) || (r[k] != null && typeof r[k] === "object")),
      )
    ) {
      throw new AppError(422, "JSON 行列不一致或包含嵌套对象");
    }
    // Track approximate 1-based object start lines in raw JSON for traceability
    const objLines: number[] = [];
    const lines = cleaned.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      if (lines[li].includes("{")) objLines.push(li + 1);
    }
    const offset = objLines.length > arr.length ? objLines.length - arr.length : 0;
    return {
      format: "json",
      headers,
      rows: arr.map((r, idx) => ({
        sourceRow: objLines[idx + offset] ?? idx + 2,
        cells: Object.keys(arr[0]).map((k) => String(r[k] ?? "").trim()),
      })),
    };
  }

  const rawLines = cleaned.split(/\r?\n/);
  const firstNonEmptyIdx = rawLines.findIndex((l) => l.trim().length > 0);
  const first = rawLines[firstNonEmptyIdx] || "";
  const isMd = /^\s*\|/.test(first) || (!/[\t,]/.test(first) && first.includes("|"));
  const format: "csv" | "tsv" | "markdown" = isMd ? "markdown" : first.includes("\t") ? "tsv" : "csv";

  if (isMd) {
    const keptLines: Array<{ lineNo: number; text: string }> = [];
    let nonEmptySeen = 0;
    for (let li = 0; li < rawLines.length; li++) {
      const t = rawLines[li].trim();
      if (!t) continue;
      nonEmptySeen++;
      const stripped = t.replace(/^\||\|$/g, "");
      if (nonEmptySeen === 2 && stripped.split("|").every((c) => /^:?-{2,}:?$/.test(c.trim()))) {
        continue;
      }
      keptLines.push({ lineNo: li + 1, text: stripped });
    }
    const matrix = csvParse(keptLines.map((k) => k.text).join("\n"), {
      delimiter: "|",
      trim: true,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
    }) as string[][];
    if (matrix.length < 2) throw new AppError(422, "表格数据至少需要 1 行表头和 1 行数据");
    const headers = matrix[0].map((h) => h.trim());
    if (headers.some((h) => !h) || new Set(headers).size !== headers.length) {
      throw new AppError(422, "表头必须有列名且不能重名");
    }
    return {
      format,
      headers,
      rows: matrix.slice(1).map((cells, idx) => ({
        sourceRow: keptLines[idx + 1]?.lineNo ?? idx + 2,
        cells,
      })),
    };
  }

  let records: Array<{ record: string[]; info: { lines: number } }>;
  try {
    records = csvParse(cleaned, {
      delimiter: format === "tsv" ? "\t" : ",",
      trim: true,
      bom: true,
      skip_empty_lines: true,
      relax_column_count: false,
      info: true,
    }) as unknown as Array<{ record: string[]; info: { lines: number } }>;
  } catch {
    throw new AppError(422, "表格列数或引号不一致，请对照源数据检查");
  }
  if (records.length < 2) throw new AppError(422, "表格数据至少需要 1 行表头和 1 行数据");
  const headers = records[0].record.map((h) => h.trim());
  if (headers.some((h) => !h) || new Set(headers).size !== headers.length) {
    throw new AppError(422, "表头必须有列名且不能重名");
  }
  return {
    format,
    headers,
    rows: records.slice(1).map((r, idx) => ({
      sourceRow: r.info?.lines ?? idx + 2,
      cells: r.record,
    })),
  };
}

function inferDirection(header: string, fieldType: DataFieldType): "max" | "min" | "none" {
  if (
    fieldType === "identifier" ||
    fieldType === "categorical" ||
    fieldType === "text" ||
    fieldType === "pvalue"
  ) {
    return "none";
  }
  if (header.includes("↓") !== header.includes("↑")) return header.includes("↓") ? "min" : "max";
  if (
    /\b(loss|err|error|mae|mse|rmse|fid|lpips|hd95|asd|params|flops|time|latency|cost)\b|耗时|损失|误差/i.test(
      header,
    )
  ) {
    return "min";
  }
  if (
    /\b(accuracy|acc|auc|miou|iou|dice|recall|precision|f1|psnr|ssim|map|ap|fps)\b|准确率|精确率|召回率/i.test(
      header,
    )
  ) {
    return "max";
  }
  return "none";
}

function isMissingWithCodes(val: string, codes: string[]): boolean {
  const t = val.trim();
  const low = t.toLowerCase();
  return codes.some((c) => c.trim().toLowerCase() === low);
}

function parseCellValue(raw: string): {
  center: Decimal;
  spread?: string;
  interval?: string;
  unit: string;
  unitConflict: boolean;
} | null {
  const txt = raw.trim();
  if (!txt || /^[+-]?0\d+$/.test(txt)) return null;
  const hit = txt.match(NUMERIC_WITH_SPREAD_RE);
  if (!hit) return null;
  let center: Decimal;
  try {
    center = new Decimal(hit[1]);
  } catch {
    return null;
  }
  if (!center.isFinite() || Math.abs(center.e) >= 10000) return null;
  const units = [hit[2], hit[4], hit[6]].map((u) => (u || "").trim()).filter(Boolean);
  const distinct = [...new Set(units)];
  return {
    center,
    ...(hit[3] ? { spread: hit[3] } : {}),
    ...(hit[5] ? { interval: hit[5].trim() } : {}),
    unit: distinct[0] ?? "",
    unitConflict: distinct.length > 1,
  };
}

function inferColumnSpec(header: string, colIndex: number, colValues: string[]): DataColumnSpec {
  const missingCodes = [...DEFAULT_MISSING_CODES];
  const nonMissing = colValues.filter((v) => !isMissingWithCodes(v, missingCodes));

  const isPairHeader =
    /\b(?:pair(?:_?id)?|subject(?:_?id)?|patient(?:_?id)?|case(?:_?id)?|matched_?id)\b|配对|受试者|病例号/i.test(
      header,
    );
  const isGroupHeader =
    /\b(?:group|cohort|arm|condition|split|subset|treatment|category)\b|分组|队列|组别/i.test(header);
  const isIdHeader =
    isPairHeader ||
    /\b(?:id|ids|code|index|idx|no\.?|num|number|seed|fold|epoch|step|batch|version|sample\s*id|run)\b|编号|序号|样本号|批次/i.test(
      header,
    ) ||
    nonMissing.some((v) => /^[+-]?0\d+$/.test(v.trim()));
  const isPVal = /\b(?:p[-_\s]*val(?:ue)?s?|q[-_\s]*val(?:ue)?s?|fdr)\b|^p$/i.test(header.trim());

  const parsedCells = nonMissing.map(parseCellValue);
  const validNums = parsedCells.filter((x) => x !== null);
  const hasSpread = validNums.some((x) => Boolean(x?.spread || x?.interval));

  let fieldType: DataFieldType = "text";
  let role: DataColumnRole = "none";
  if (colIndex === 1 && validNums.length === 0 && !isGroupHeader && !isPairHeader) {
    fieldType = isIdHeader ? "identifier" : "categorical";
    role = isIdHeader ? "pair_id" : "row_label";
  } else if (isPairHeader) {
    fieldType = "identifier";
    role = "pair_id";
  } else if (isGroupHeader) {
    fieldType = "categorical";
    role = "group";
  } else if (isIdHeader) {
    fieldType = "identifier";
  } else if (isPVal) {
    fieldType = "pvalue";
  } else if (nonMissing.length > 0 && validNums.length >= Math.ceil(nonMissing.length * 0.6)) {
    fieldType = hasSpread ? "uncertainty" : "metric";
  } else {
    const distinctRatio = nonMissing.length ? new Set(nonMissing).size / nonMissing.length : 1;
    fieldType = distinctRatio <= 0.5 && nonMissing.length >= 4 ? "categorical" : "text";
  }

  const units = [...new Set(validNums.map((x) => x?.unit || "").filter(Boolean))];
  const unit = units.length === 1 ? units[0] : "";

  let uncertaintyKind: UncertaintyKind = "none";
  if (fieldType === "uncertainty" || hasSpread) {
    if (/\bsd\b|std|标准差/i.test(header)) uncertaintyKind = "sd";
    else if (/\bse\b|sem|标准误/i.test(header)) uncertaintyKind = "se";
    else if (/95\s*%|ci\b|置信区间/i.test(header) || validNums.some((x) => Boolean(x?.interval)))
      uncertaintyKind = "ci95";
    else if (/\biqr\b|四分位/i.test(header)) uncertaintyKind = "iqr";
    else uncertaintyKind = "unspecified";
  }

  return {
    name: header,
    colIndex,
    fieldType,
    unit,
    direction: inferDirection(header, fieldType),
    precision: null,
    missingCodes,
    role,
    uncertaintyKind,
    confirmed: false,
  };
}

export function inspectDatasetWithDictionary(params: {
  paperDir: string;
  rawDataText?: string;
  fileRelPath?: string;
  scope?: "paper" | "code";
  codeDir?: string;
  datasetKey?: string;
  columnOverrides?: Record<string, Partial<Omit<DataColumnSpec, "name" | "colIndex">>>;
}): DataDictionaryInspection {
  let rawText = params.rawDataText ?? "";
  let sourceFile: DataDictionaryInspection["sourceFile"];
  if (params.fileRelPath) {
    const scope = params.scope === "code" ? "code" : "paper";
    const base = scope === "code" ? (params.codeDir ?? "") : params.paperDir;
    if (!base || !existsSync(base)) throw new AppError(404, "未找到数据所在目录");
    const abs = resolveUnder(base, params.fileRelPath);
    if (!existsSync(abs) || !statSync(abs).isFile())
      throw new AppError(404, "未找到数据文件 " + params.fileRelPath);
    if (statSync(abs).size > 4 * 1024 * 1024) throw new AppError(413, "数据文件超过 4 MiB 上限");
    const buf = readFileSync(abs);
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    sourceFile = {
      scope,
      fileRelPath: params.fileRelPath.replace(/\\/g, "/"),
      version: versionOf(buf),
    };
  }

  const datasetKey =
    params.datasetKey?.trim() ||
    (sourceFile ? `${sourceFile.scope}:${sourceFile.fileRelPath}` : "paste:default");

  const parsed = parseStructuredTabularWithLines(rawText);
  const store = loadDictionaryStore(params.paperDir);
  const saved = store.datasets[datasetKey];

  const columnChanges: DataDictionaryColumnDiff = {
    reusedDictionary: Boolean(saved),
    ...(saved?.updatedAt ? { previousUpdatedAt: saved.updatedAt } : {}),
    addedColumns: saved ? parsed.headers.filter((h) => !saved.headerOrder.includes(h)) : [],
    removedColumns: saved ? saved.headerOrder.filter((h) => !parsed.headers.includes(h)) : [],
    reordered: saved
      ? (() => {
          const commonPrev = saved.headerOrder.filter((h) => parsed.headers.includes(h));
          const commonNow = parsed.headers.filter((h) => saved.headerOrder.includes(h));
          return commonPrev.join("\0") !== commonNow.join("\0");
        })()
      : false,
  };

  const columns: DataColumnSpec[] = parsed.headers.map((header, idx) => {
    const colValues = parsed.rows.map((r) => r.cells[idx] ?? "");
    const inferred = inferColumnSpec(header, idx + 1, colValues);
    const fromSaved = saved?.columns?.[header];
    const override = params.columnOverrides?.[header];
    return {
      ...inferred,
      ...(fromSaved ? { ...fromSaved, name: header, colIndex: idx + 1 } : {}),
      ...(override ? { ...override, name: header, colIndex: idx + 1 } : {}),
    };
  });

  // Separate diagnostics: 1) missingCells, 2) duplicateRecords, 3) unconvertibleCells, 4) pairingGaps
  const missingCells: MissingCellRecord[] = [];
  const unconvertibleCells: UnconvertibleCellIssue[] = [];
  const cellTrace: TraceableCellExport[] = [];

  for (let rIdx = 0; rIdx < parsed.rows.length; rIdx++) {
    const row = parsed.rows[rIdx];
    const dataRow = rIdx + 1;
    for (let cIdx = 0; cIdx < columns.length; cIdx++) {
      const spec = columns[cIdx];
      const rawVal = row.cells[cIdx] ?? "";
      const isMissing = isMissingWithCodes(rawVal, spec.missingCodes);
      if (isMissing) {
        missingCells.push({
          sourceRow: row.sourceRow,
          dataRow,
          sourceCol: cIdx + 1,
          column: spec.name,
          rawValue: rawVal,
        });
        cellTrace.push({
          outRow: dataRow,
          outCol: cIdx + 1,
          sourceRow: row.sourceRow,
          sourceCol: cIdx + 1,
          column: spec.name,
          rawValue: rawVal,
          isMissing: true,
        });
        continue;
      }

      if (spec.fieldType === "metric" || spec.fieldType === "pvalue" || spec.fieldType === "uncertainty") {
        const num = parseCellValue(rawVal);
        if (!num) {
          unconvertibleCells.push({
            sourceRow: row.sourceRow,
            dataRow,
            sourceCol: cIdx + 1,
            column: spec.name,
            rawValue: rawVal,
            reason: "非缺失码单元格无法解析为有效数值",
          });
          cellTrace.push({
            outRow: dataRow,
            outCol: cIdx + 1,
            sourceRow: row.sourceRow,
            sourceCol: cIdx + 1,
            column: spec.name,
            rawValue: rawVal,
            isMissing: false,
          });
          continue;
        }
        if (num.unitConflict || (spec.unit && num.unit && num.unit !== spec.unit)) {
          unconvertibleCells.push({
            sourceRow: row.sourceRow,
            dataRow,
            sourceCol: cIdx + 1,
            column: spec.name,
            rawValue: rawVal,
            reason: num.unitConflict
              ? "同一单元格内中心值与误差单位不一致"
              : `单位 "${num.unit}" 与字典约定单位 "${spec.unit}" 不一致（未自动换算）`,
          });
        }
        cellTrace.push({
          outRow: dataRow,
          outCol: cIdx + 1,
          sourceRow: row.sourceRow,
          sourceCol: cIdx + 1,
          column: spec.name,
          rawValue: rawVal,
          numericCenter: num.center.toString(),
          ...(num.spread ? { numericSpread: num.spread } : {}),
          ...(num.unit || spec.unit ? { unit: num.unit || spec.unit } : {}),
          isMissing: false,
        });
      } else {
        cellTrace.push({
          outRow: dataRow,
          outCol: cIdx + 1,
          sourceRow: row.sourceRow,
          sourceCol: cIdx + 1,
          column: spec.name,
          rawValue: rawVal,
          isMissing: false,
        });
      }
    }
  }

  // Detect duplicate records (by identifier, by (group, pair_id), or by row_label when no group column exists)
  const duplicateRecords: DuplicateRecordIssue[] = [];
  const groupCols = columns.filter((c) => c.role === "group");
  const pairCols = columns.filter((c) => c.role === "pair_id");
  const idOnlyCols = columns.filter((c) => c.fieldType === "identifier" && c.role !== "pair_id");
  const rowLabelCols = columns.filter((c) => c.role === "row_label");

  const checkDupByCols = (targetCols: DataColumnSpec[], kind: DuplicateRecordIssue["kind"]) => {
    if (!targetCols.length) return;
    const seen = new Map<string, Array<{ sourceRow: number; dataRow: number }>>();
    parsed.rows.forEach((r, idx) => {
      const vals = targetCols.map((c) => (r.cells[c.colIndex - 1] ?? "").trim());
      if (vals.some((v, j) => isMissingWithCodes(v, targetCols[j].missingCodes))) return;
      const key = vals.join(" | ");
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key)!.push({ sourceRow: r.sourceRow, dataRow: idx + 1 });
    });
    for (const [keyVal, hits] of seen.entries()) {
      if (hits.length > 1) {
        duplicateRecords.push({
          kind,
          sourceRows: hits.map((h) => h.sourceRow),
          dataRows: hits.map((h) => h.dataRow),
          keyDescription: `${targetCols.map((c) => c.name).join(" + ")} = "${keyVal}"`,
        });
      }
    }
  };

  if (groupCols.length && pairCols.length) {
    checkDupByCols([...groupCols, ...pairCols], "duplicate_group_pair");
  } else if (pairCols.length) {
    checkDupByCols(pairCols, "duplicate_identifier");
  }
  if (idOnlyCols.length) {
    for (const idCol of idOnlyCols) checkDupByCols([idCol], "duplicate_identifier");
  }
  if (!groupCols.length && !pairCols.length && rowLabelCols.length) {
    checkDupByCols([rowLabelCols[0]], "duplicate_row_label");
  }

  // Pairing completeness check (for paired plots / paired statistics in B06 & B08!)
  const pairingGaps: Array<{ pairId: string; presentGroups: string[]; missingGroups: string[] }> = [];
  if (groupCols.length === 1 && pairCols.length === 1) {
    const gCol = groupCols[0];
    const pCol = pairCols[0];
    const allGroups = new Set<string>();
    const groupsByPair = new Map<string, Set<string>>();
    for (const r of parsed.rows) {
      const gVal = (r.cells[gCol.colIndex - 1] ?? "").trim();
      const pVal = (r.cells[pCol.colIndex - 1] ?? "").trim();
      if (isMissingWithCodes(gVal, gCol.missingCodes) || isMissingWithCodes(pVal, pCol.missingCodes))
        continue;
      allGroups.add(gVal);
      if (!groupsByPair.has(pVal)) groupsByPair.set(pVal, new Set());
      groupsByPair.get(pVal)!.add(gVal);
    }
    const expectedGroups = [...allGroups];
    if (expectedGroups.length >= 2) {
      for (const [pid, present] of groupsByPair.entries()) {
        const missing = expectedGroups.filter((g) => !present.has(g));
        if (missing.length > 0) {
          pairingGaps.push({
            pairId: pid,
            presentGroups: [...present],
            missingGroups: missing,
          });
        }
      }
    }
  }

  return {
    datasetKey,
    sourceFormat: parsed.format,
    ...(sourceFile ? { sourceFile } : {}),
    rowCount: parsed.rows.length,
    colCount: columns.length,
    headers: parsed.headers,
    columns,
    columnChanges,
    diagnostics: {
      missingCells,
      duplicateRecords,
      unconvertibleCells,
      pairingGaps,
    },
    cellTrace,
    previewRows: parsed.rows.slice(0, 25).map((r) => r.cells),
  };
}

export function loadSavedDatasetDictionary(
  paperDir: string,
  datasetKey?: string,
): StoredDatasetDictionary | undefined {
  if (!datasetKey) return undefined;
  return loadDictionaryStore(paperDir).datasets[datasetKey.trim()];
}

export function saveDatasetDictionary(params: {
  paperDir: string;
  datasetKey: string;
  columns: Array<Omit<DataColumnSpec, "colIndex"> & { colIndex?: number }>;
}): { ok: true; datasetKey: string; updatedAt: number } {
  const key = params.datasetKey.trim();
  if (!key) throw new AppError(400, "缺少数据集标识 datasetKey");
  const store = loadDictionaryStore(params.paperDir);
  const colMap: Record<string, Omit<DataColumnSpec, "colIndex">> = {};
  const headerOrder: string[] = [];
  for (const col of params.columns) {
    const name = col.name.trim();
    if (!name) continue;
    headerOrder.push(name);
    colMap[name] = {
      name,
      fieldType: col.fieldType,
      unit: col.unit ?? "",
      direction: col.direction ?? "none",
      precision: col.precision ?? null,
      missingCodes: Array.isArray(col.missingCodes) ? col.missingCodes : [...DEFAULT_MISSING_CODES],
      role: col.role ?? "none",
      uncertaintyKind: col.uncertaintyKind ?? "none",
      confirmed: col.confirmed !== false,
    };
  }
  const updatedAt = Date.now();
  store.datasets[key] = {
    datasetKey: key,
    updatedAt,
    headerOrder,
    columns: colMap,
  };
  saveDictionaryStore(params.paperDir, store);
  return { ok: true, datasetKey: key, updatedAt };
}
