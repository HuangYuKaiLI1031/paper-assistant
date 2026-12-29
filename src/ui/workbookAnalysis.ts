import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { XMLParser } from "fast-xml-parser";
import {
  AppError,
  fileVersion,
  publish,
  resolveUnder,
  versionOf,
  withFileLocks,
  writeJson,
} from "../lib/files.js";

export type WorkbookColumnType = "auto" | "text" | "id" | "number" | "date" | "category";

export interface WorkbookSheetSummary {
  index: number;
  name: string;
  sheetId: string;
  state: "visible" | "hidden" | "veryHidden";
  targetPath: string;
}

export interface WorkbookMergedRange {
  ref: string;
  startRow: number;
  endRow: number;
  startCol: number;
  endCol: number;
  anchorValue: string;
}

export interface WorkbookFormulaCellInfo {
  ref: string;
  row: number;
  col: number;
  columnName: string;
  formula: string;
  hasCachedValue: boolean;
  cachedValue: string;
  warning?: string;
}

export interface WorkbookLongIdWarning {
  ref: string;
  row: number;
  columnName: string;
  rawValue: string;
  storedAsNumeric: boolean;
  precisionRisk: boolean;
  reason: string;
}

export interface WorkbookMissingCellInfo {
  ref: string;
  row: number;
  columnName: string;
  rawToken: string;
}

export interface WorkbookPreviewRow {
  excelRowNumber: number;
  isHidden: boolean;
  cells: Record<string, string>;
  formulaRefs: string[];
  missingCols: string[];
}

export interface WorkbookInspectionReport {
  fileRelPath: string;
  sourceSha256: string;
  sourceByteSize: number;
  readOnlyVerified: true;
  hasMacros: boolean;
  macrosExecuted: false;
  macroNotice?: string;
  dateSystem1904: boolean;
  sheets: WorkbookSheetSummary[];
  selectedSheet: string;
  headerRow: number;
  headers: string[];
  inferredColumnTypes: Record<string, WorkbookColumnType>;
  appliedColumnTypes: Record<string, WorkbookColumnType>;
  totalDataRows: number;
  hiddenRows: number[];
  mergedCells: WorkbookMergedRange[];
  formulaCells: WorkbookFormulaCellInfo[];
  longIdFindings: WorkbookLongIdWarning[];
  missingCells: WorkbookMissingCellInfo[];
  previewOffset: number;
  previewLimit: number;
  hasMore: boolean;
  rows: WorkbookPreviewRow[];
}

export type WorkbookTransformStep =
  | { kind: "exclude_hidden_rows" }
  | {
      kind: "filter_rows";
      column: string;
      op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "not_missing";
      value?: string;
      rationale?: string;
    }
  | { kind: "convert_unit"; column: string; fromUnit: string; toUnit: string; factor: number }
  | { kind: "deduplicate"; keyColumns: string[] }
  | { kind: "flag_outliers"; column: string; method?: "iqr" };

export interface WorkbookStepAuditEntry {
  stepIndex: number;
  kind: WorkbookTransformStep["kind"];
  summary: string;
  beforeRowCount: number;
  afterRowCount: number;
  affectedRows: number;
  warnings: string[];
}

export interface WorkbookAnalysisRecord {
  schemaVersion: 1;
  updatedAt: number;
  fileRelPath: string;
  sourceSha256: string;
  sheetName: string;
  headerRow: number;
  columnTypeOverrides: Record<string, WorkbookColumnType>;
  steps: WorkbookTransformStep[];
  auditTrail: WorkbookStepAuditEntry[];
  outputRowCount: number;
  previewRows: WorkbookPreviewRow[];
  outlierFlags: Array<{ excelRowNumber: number; column: string; value: number; reason: string }>;
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
});

const MISSING_TOKENS = new Set(["", "na", "n/a", "nan", "null", "none", "-", "—", "--", "missing"]);

// Built-in Excel date/time numFmtIds (ECMA-376)
const EXCEL_BUILTIN_DATE_FMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function isDateFormatCode(code: string): boolean {
  const cleaned = code
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .toLowerCase();
  if (!cleaned) return false;
  return /(?:yyyy|yy|mm|dd)/.test(cleaned) && !/#|0\.0/.test(cleaned);
}

/**
 * Pure-Node, read-only ZIP reader over an in-memory Buffer.
 * Supports STORE (0) and DEFLATE (8) entries with zip-bomb caps; never touches disk or runs code.
 */
function readZipEntriesFromBuffer(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22) throw new AppError(400, "无效的 XLSX 文件：文件长度不足");
  // Locate End of Central Directory (0x06054b50) scanning backwards (max 65557 bytes)
  let eocdOffset = -1;
  const minScan = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minScan; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new AppError(400, "无效的 XLSX 文件：未找到 ZIP 中央目录");

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > 800) throw new AppError(413, "XLSX 内部条目数量过多，已停止解析");

  const files = new Map<string, Buffer>();
  let totalUncompressed = 0;
  let ptr = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new AppError(400, "XLSX 中央目录头损坏");
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const name = buf
      .subarray(ptr + 46, ptr + 46 + nameLen)
      .toString("utf8")
      .replace(/^\/+/, "");
    ptr += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    totalUncompressed += uncompSize;
    if (totalUncompressed > 48 * 1024 * 1024) {
      throw new AppError(413, "XLSX 解压体积超过安全上限 (48 MiB)");
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new AppError(400, `XLSX 本地文件头损坏: ${name}`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compSlice);
    } else if (method === 8) {
      data = inflateRawSync(compSlice);
    } else {
      throw new AppError(415, `不支持的 XLSX ZIP 压缩方法 (${method}): ${name}`);
    }
    files.set(name, data);
  }
  return files;
}

function asArray<T>(val: T | T[] | undefined | null): T[] {
  if (val === undefined || val === null) return [];
  return Array.isArray(val) ? val : [val];
}

function colLettersToIndex(letters: string): number {
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1; // 0-indexed
}

function colIndexToLetters(idx: number): string {
  let n = idx + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function parseCellRef(ref: string): { row: number; col: number } | null {
  const m = String(ref || "")
    .trim()
    .match(/^([A-Z]+)(\d+)$/i);
  if (!m) return null;
  return { col: colLettersToIndex(m[1].toUpperCase()), row: Number(m[2]) };
}

function excelSerialToIsoDate(serial: number, dateSystem1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return null;
  const epochUtcMs = dateSystem1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const adjustedDays = !dateSystem1904 && serial >= 60 ? serial - 1 : serial;
  const dt = new Date(epochUtcMs + Math.round(adjustedDays * 86400 * 1000));
  if (Number.isNaN(dt.getTime())) return null;
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function extractSharedStrings(entries: Map<string, Buffer>): string[] {
  const sstBuf = entries.get("xl/sharedStrings.xml");
  if (!sstBuf) return [];
  const doc = xmlParser.parse(sstBuf.toString("utf8"));
  const sis = asArray(doc?.sst?.si);
  return sis.map((si: Record<string, unknown>) => {
    if (typeof si === "string") return si;
    if (si?.t !== undefined) {
      return typeof si.t === "object" && si.t !== null
        ? String((si.t as { "#text"?: string })["#text"] ?? "")
        : String(si.t);
    }
    if (si?.r !== undefined) {
      return asArray(si.r as Record<string, unknown> | Record<string, unknown>[])
        .map((run) => {
          const t = run?.t;
          if (typeof t === "object" && t !== null) return String((t as { "#text"?: string })["#text"] ?? "");
          return String(t ?? "");
        })
        .join("");
    }
    return "";
  });
}

function extractDateStyleIndices(entries: Map<string, Buffer>): Set<number> {
  const dateStyleIds = new Set<number>();
  const styleBuf = entries.get("xl/styles.xml");
  if (!styleBuf) return dateStyleIds;
  const doc = xmlParser.parse(styleBuf.toString("utf8"));
  const customDateFmtIds = new Set<number>();
  for (const nf of asArray(doc?.styleSheet?.numFmts?.numFmt)) {
    const id = Number(nf?.["@_numFmtId"]);
    const code = String(nf?.["@_formatCode"] ?? "");
    if (Number.isInteger(id) && isDateFormatCode(code)) customDateFmtIds.add(id);
  }
  const xfs = asArray(doc?.styleSheet?.cellXfs?.xf);
  xfs.forEach((xf: Record<string, unknown>, idx: number) => {
    const numFmtId = Number(xf?.["@_numFmtId"]);
    if (EXCEL_BUILTIN_DATE_FMTS.has(numFmtId) || customDateFmtIds.has(numFmtId)) {
      dateStyleIds.add(idx);
    }
  });
  return dateStyleIds;
}

function parseWorkbookCatalog(entries: Map<string, Buffer>): {
  sheets: WorkbookSheetSummary[];
  dateSystem1904: boolean;
} {
  const wbBuf = entries.get("xl/workbook.xml");
  if (!wbBuf) throw new AppError(400, "无效的 XLSX 文件：缺少 xl/workbook.xml");
  const wbDoc = xmlParser.parse(wbBuf.toString("utf8"));
  const dateSystem1904 = String(wbDoc?.workbook?.workbookPr?.["@_date1904"] ?? "0") === "1";

  const relMap = new Map<string, string>();
  const relsBuf = entries.get("xl/_rels/workbook.xml.rels");
  if (relsBuf) {
    const relsDoc = xmlParser.parse(relsBuf.toString("utf8"));
    for (const r of asArray(relsDoc?.Relationships?.Relationship)) {
      const id = String(r?.["@_Id"] ?? "");
      let target = String(r?.["@_Target"] ?? "").replace(/^\/+/, "");
      if (target && !target.startsWith("xl/")) target = "xl/" + target.replace(/^\.\.\//, "");
      if (id && target) relMap.set(id, target);
    }
  }

  const rawSheets = asArray(wbDoc?.workbook?.sheets?.sheet);
  const sheets: WorkbookSheetSummary[] = rawSheets.map((s: Record<string, unknown>, idx: number) => {
    const rId = String(s?.["@_r:id"] ?? s?.["@_id"] ?? "");
    const rawState = String(s?.["@_state"] ?? "visible");
    const state: WorkbookSheetSummary["state"] =
      rawState === "hidden" || rawState === "veryHidden" ? rawState : "visible";
    return {
      index: idx + 1,
      name: String(s?.["@_name"] ?? `Sheet${idx + 1}`),
      sheetId: String(s?.["@_sheetId"] ?? idx + 1),
      state,
      targetPath: relMap.get(rId) || `xl/worksheets/sheet${idx + 1}.xml`,
    };
  });
  if (!sheets.length) throw new AppError(400, "XLSX 工作簿中不包含任何工作表");
  return { sheets, dateSystem1904 };
}

interface ParsedGridRow {
  excelRowNumber: number;
  isHidden: boolean;
  rawCells: Map<
    number,
    {
      ref: string;
      text: string;
      rawValue: string;
      cellType: string;
      isDateStyled: boolean;
      formula?: string;
      hasCachedValue: boolean;
    }
  >;
}

function parseWorksheetGrid(params: {
  entries: Map<string, Buffer>;
  targetPath: string;
  sharedStrings: string[];
  dateStyleIds: Set<number>;
  dateSystem1904: boolean;
}): {
  rows: ParsedGridRow[];
  maxCol: number;
  mergedCells: WorkbookMergedRange[];
} {
  const sheetBuf = params.entries.get(params.targetPath);
  if (!sheetBuf) throw new AppError(404, `找不到工作表 XML: ${params.targetPath}`);
  const doc = xmlParser.parse(sheetBuf.toString("utf8"));
  const ws = doc?.worksheet || {};
  const rowNodes = asArray(ws?.sheetData?.row);

  let maxCol = 0;
  const gridByRow = new Map<number, ParsedGridRow>();
  const orderedRows: ParsedGridRow[] = [];

  for (const rNode of rowNodes) {
    const rNum = Number(rNode?.["@_r"]);
    if (!Number.isInteger(rNum) || rNum < 1) continue;
    const isHidden =
      String(rNode?.["@_hidden"] ?? "0") === "1" || String(rNode?.["@_hidden"] ?? "") === "true";
    const rowObj: ParsedGridRow = {
      excelRowNumber: rNum,
      isHidden,
      rawCells: new Map(),
    };
    for (const cNode of asArray(rNode?.c)) {
      const ref = String(cNode?.["@_r"] ?? "");
      const pos = parseCellRef(ref);
      if (!pos) continue;
      maxCol = Math.max(maxCol, pos.col);
      const cellType = String(cNode?.["@_t"] ?? "");
      const styleIdx = cNode?.["@_s"] !== undefined ? Number(cNode["@_s"]) : -1;
      const isDateStyled = styleIdx >= 0 && params.dateStyleIds.has(styleIdx);

      let formula: string | undefined;
      if (cNode?.f !== undefined) {
        formula =
          typeof cNode.f === "object" && cNode.f !== null
            ? String((cNode.f as { "#text"?: string })["#text"] ?? "")
            : String(cNode.f ?? "");
        if (!formula && typeof cNode.f === "object" && cNode.f !== null && "@_t" in cNode.f) {
          formula = `[shared:${String((cNode.f as Record<string, unknown>)["@_si"] ?? "")}]`;
        }
      }

      let rawValue = "";
      let hasCachedValue = false;
      if (cellType === "inlineStr") {
        const isNode = cNode?.is;
        if (isNode?.t !== undefined) {
          rawValue =
            typeof isNode.t === "object" && isNode.t !== null
              ? String((isNode.t as { "#text"?: string })["#text"] ?? "")
              : String(isNode.t);
          hasCachedValue = true;
        }
      } else if (cNode?.v !== undefined && cNode.v !== null && cNode.v !== "") {
        rawValue =
          typeof cNode.v === "object"
            ? String((cNode.v as { "#text"?: string })["#text"] ?? "")
            : String(cNode.v);
        hasCachedValue = true;
      }

      let text = rawValue;
      if (cellType === "s" && hasCachedValue) {
        const idx = Number(rawValue);
        text = params.sharedStrings[idx] ?? "";
      } else if (cellType === "b" && hasCachedValue) {
        text = rawValue === "1" ? "TRUE" : "FALSE";
      } else if ((cellType === "" || cellType === "n") && isDateStyled && hasCachedValue) {
        const serial = Number(rawValue);
        const iso = excelSerialToIsoDate(serial, params.dateSystem1904);
        if (iso) text = iso;
      }

      rowObj.rawCells.set(pos.col, {
        ref,
        text,
        rawValue,
        cellType: cellType || (isDateStyled ? "date" : "n"),
        isDateStyled,
        formula,
        hasCachedValue,
      });
    }
    gridByRow.set(rNum, rowObj);
    orderedRows.push(rowObj);
  }

  const mergedCells: WorkbookMergedRange[] = [];
  for (const mc of asArray(ws?.mergeCells?.mergeCell)) {
    const ref = String(mc?.["@_ref"] ?? "").trim();
    const parts = ref.split(":");
    if (parts.length !== 2) continue;
    const a = parseCellRef(parts[0]);
    const b = parseCellRef(parts[1]);
    if (!a || !b) continue;
    const anchor = gridByRow.get(a.row)?.rawCells.get(a.col)?.text ?? "";
    mergedCells.push({
      ref,
      startRow: a.row,
      endRow: b.row,
      startCol: a.col,
      endCol: b.col,
      anchorValue: anchor,
    });
  }

  return { rows: orderedRows, maxCol, mergedCells };
}

function inferColumnType(values: string[], sawDateStyle: boolean, headerName: string): WorkbookColumnType {
  const nonEmpty = values.map((v) => v.trim()).filter((v) => !MISSING_TOKENS.has(v.toLowerCase()));
  if (!nonEmpty.length) return "text";
  if (
    /\b(?:id|code|pid|patient|subject|sample_id|record)\b/i.test(headerName) ||
    nonEmpty.some((v) => /^0\d{2,}$/.test(v) || /^\d{12,}$/.test(v))
  ) {
    return "id";
  }
  if (sawDateStyle || nonEmpty.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))) return "date";
  if (nonEmpty.every((v) => /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v))) return "number";
  return new Set(nonEmpty).size <= Math.max(6, nonEmpty.length * 0.4) ? "category" : "text";
}

function analysisLogPath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/workbook-analysis.json", true);
}

/**
 * Inspects an .xlsx / .xlsm workbook strictly read-only without executing macros.
 * Surfaces sheets, headers, long IDs, Excel dates, missing values, merged cells,
 * formula vs cached values, hidden rows, column type overrides, and batched pagination preview.
 */
function parseXlsxWorkbookFull(params: {
  paperDir: string;
  codeDir?: string;
  scope?: "paper" | "code";
  fileRelPath: string;
  sheetName?: string;
  headerRow?: number;
  columnTypeOverrides?: Record<string, WorkbookColumnType>;
  previewOffset?: number;
  previewLimit?: number;
}): { report: WorkbookInspectionReport; allRows: WorkbookPreviewRow[] } {
  const rel = params.fileRelPath.trim().replace(/\\/g, "/");
  if (!/\.xlsx?m?$/i.test(rel)) throw new AppError(400, "请选择 .xlsx 或 .xlsm 工作簿文件");
  const baseDir = params.scope === "code" ? params.codeDir : params.paperDir;
  if (!baseDir || !existsSync(baseDir)) {
    throw new AppError(400, params.scope === "code" ? "尚未配置关联代码目录 (codeDir)" : "论文目录不存在");
  }
  const abs = resolveUnder(baseDir, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new AppError(404, `找不到工作簿文件: ${rel}`);
  }
  const buf = readFileSync(abs);
  const sourceSha256 = createHash("sha256").update(buf).digest("hex");
  const entries = readZipEntriesFromBuffer(buf);

  const hasMacros = /\.xlsm$/i.test(rel) || [...entries.keys()].some((k) => /vbaProject\.bin$/i.test(k));
  const macroNotice = hasMacros
    ? "检测到工作簿包含 VBA 宏（vbaProject.bin），本工具按只读静态 XML 解析，绝不执行任何宏代码。"
    : undefined;

  const { sheets, dateSystem1904 } = parseWorkbookCatalog(entries);
  const chosenSheet = params.sheetName
    ? sheets.find((s) => s.name === params.sheetName)
    : sheets.find((s) => s.state === "visible") || sheets[0];
  if (!chosenSheet) throw new AppError(404, `工作簿中找不到工作表: ${params.sheetName}`);

  const sharedStrings = extractSharedStrings(entries);
  const dateStyleIds = extractDateStyleIndices(entries);
  const {
    rows: gridRows,
    maxCol,
    mergedCells,
  } = parseWorksheetGrid({
    entries,
    targetPath: chosenSheet.targetPath,
    sharedStrings,
    dateStyleIds,
    dateSystem1904,
  });

  const headerRow = Math.max(1, Math.floor(params.headerRow ?? 1));
  const headerGridRow = gridRows.find((r) => r.excelRowNumber === headerRow);
  const headers: string[] = [];
  const usedNames = new Map<string, number>();
  for (let c = 0; c <= maxCol; c++) {
    const raw = (headerGridRow?.rawCells.get(c)?.text ?? "").trim() || `Col_${colIndexToLetters(c)}`;
    const cnt = usedNames.get(raw) ?? 0;
    usedNames.set(raw, cnt + 1);
    headers.push(cnt === 0 ? raw : `${raw}_${cnt + 1}`);
  }

  const dataGridRows = gridRows.filter((r) => r.excelRowNumber > headerRow);
  const hiddenRows: number[] = [];
  const formulaCells: WorkbookFormulaCellInfo[] = [];
  const longIdFindings: WorkbookLongIdWarning[] = [];
  const missingCells: WorkbookMissingCellInfo[] = [];

  const colSamples: Record<string, string[]> = {};
  const colDateFlags: Record<string, boolean> = {};
  for (const h of headers) {
    colSamples[h] = [];
    colDateFlags[h] = false;
  }

  const allParsedRows: WorkbookPreviewRow[] = [];
  for (const r of dataGridRows) {
    if (r.isHidden) hiddenRows.push(r.excelRowNumber);
    const cellsObj: Record<string, string> = {};
    const rowFormulas: string[] = [];
    const rowMissing: string[] = [];

    for (let c = 0; c < headers.length; c++) {
      const colName = headers[c];
      const cell = r.rawCells.get(c);
      const val = cell?.text ?? "";
      const ref = cell?.ref || `${colIndexToLetters(c)}${r.excelRowNumber}`;
      cellsObj[colName] = val;
      colSamples[colName].push(val);
      if (cell?.isDateStyled) colDateFlags[colName] = true;

      if (cell?.formula !== undefined) {
        rowFormulas.push(ref);
        formulaCells.push({
          ref,
          row: r.excelRowNumber,
          col: c + 1,
          columnName: colName,
          formula: cell.formula,
          hasCachedValue: cell.hasCachedValue,
          cachedValue: cell.hasCachedValue ? val : "",
          warning: cell.hasCachedValue
            ? undefined
            : "公式单元格缺少缓存值（<v>），跨软件打开前请先在表格软件中重算保存",
        });
      }

      if (MISSING_TOKENS.has(val.trim().toLowerCase())) {
        rowMissing.push(colName);
        missingCells.push({
          ref,
          row: r.excelRowNumber,
          columnName: colName,
          rawToken: val.trim(),
        });
      }

      // Detect long IDs (>= 12 digits, leading zero IDs, or Excel scientific-notation numeric IDs)
      const trimmed = val.trim();
      const looksLikeLongId =
        /^0\d{2,}$/.test(trimmed) ||
        /^\d{12,}$/.test(trimmed) ||
        (/^\d(?:\.\d+)?[eE]\+1[5-9]$/.test(trimmed) && /\b(?:id|code|pid|subject|sample)\b/i.test(colName));
      if (looksLikeLongId) {
        const storedAsNumeric = cell?.cellType === "n" || cell?.cellType === "";
        const precisionRisk =
          storedAsNumeric &&
          ((/^\d{16,}$/.test(trimmed) && trimmed.endsWith("0")) || /[eE]\+1[5-9]/.test(trimmed));
        longIdFindings.push({
          ref,
          row: r.excelRowNumber,
          columnName: colName,
          rawValue: trimmed,
          storedAsNumeric,
          precisionRisk,
          reason: precisionRisk
            ? "长编号以 Excel 浮点数值保存且超过 15 位有效数字，可能已发生末位精度截断，建议核对原始编号并锁定为文本/ID列"
            : "已原样保留长编号/前导零标识，禁止作为数值参与统计或排序",
        });
      }
    }

    allParsedRows.push({
      excelRowNumber: r.excelRowNumber,
      isHidden: r.isHidden,
      cells: cellsObj,
      formulaRefs: rowFormulas,
      missingCols: rowMissing,
    });
  }

  const inferredColumnTypes: Record<string, WorkbookColumnType> = {};
  const appliedColumnTypes: Record<string, WorkbookColumnType> = {};
  const overrides = params.columnTypeOverrides || {};
  for (const h of headers) {
    const inferred = inferColumnType(colSamples[h], colDateFlags[h], h);
    inferredColumnTypes[h] = inferred;
    appliedColumnTypes[h] = overrides[h] && overrides[h] !== "auto" ? overrides[h] : inferred;
  }

  // Apply explicit "date" override if user forced a numeric serial column to date
  for (const row of allParsedRows) {
    for (const h of headers) {
      if (appliedColumnTypes[h] === "date" && /^\d+(?:\.\d+)?$/.test(row.cells[h].trim())) {
        const iso = excelSerialToIsoDate(Number(row.cells[h].trim()), dateSystem1904);
        if (iso) row.cells[h] = iso;
      }
    }
  }

  const offset = Math.max(0, Math.floor(params.previewOffset ?? 0));
  const limit = Math.max(1, Math.min(500, Math.floor(params.previewLimit ?? 50)));
  const sliced = allParsedRows.slice(offset, offset + limit);

  return {
    allRows: allParsedRows,
    report: {
      fileRelPath: rel,
      sourceSha256,
      sourceByteSize: buf.length,
      readOnlyVerified: true,
      hasMacros,
      macrosExecuted: false,
      macroNotice,
      dateSystem1904,
      sheets,
      selectedSheet: chosenSheet.name,
      headerRow,
      headers,
      inferredColumnTypes,
      appliedColumnTypes,
      totalDataRows: allParsedRows.length,
      hiddenRows,
      mergedCells,
      formulaCells,
      longIdFindings,
      missingCells,
      previewOffset: offset,
      previewLimit: limit,
      hasMore: offset + limit < allParsedRows.length,
      rows: sliced,
    },
  };
}

export function inspectXlsxWorkbook(params: {
  paperDir: string;
  codeDir?: string;
  scope?: "paper" | "code";
  fileRelPath: string;
  sheetName?: string;
  headerRow?: number;
  columnTypeOverrides?: Record<string, WorkbookColumnType>;
  previewOffset?: number;
  previewLimit?: number;
}): WorkbookInspectionReport {
  return parseXlsxWorkbookFull(params).report;
}

/**
 * Runs a non-destructive, previewable analysis transform pipeline on a read-only XLSX sheet,
 * logging before/after row counts and affected rows, and optionally persisting the recipe.
 */
export function runWorkbookAnalysisPipeline(params: {
  paperDir: string;
  codeDir?: string;
  scope?: "paper" | "code";
  fileRelPath: string;
  sheetName?: string;
  headerRow?: number;
  columnTypeOverrides?: Record<string, WorkbookColumnType>;
  steps: WorkbookTransformStep[];
  saveRecipe?: boolean;
  ifUpdatedAt?: number;
}): {
  inspection: WorkbookInspectionReport;
  analysis: WorkbookAnalysisRecord;
} {
  const { report: fullInspection, allRows } = parseXlsxWorkbookFull({
    paperDir: params.paperDir,
    codeDir: params.codeDir,
    scope: params.scope,
    fileRelPath: params.fileRelPath,
    sheetName: params.sheetName,
    headerRow: params.headerRow,
    columnTypeOverrides: params.columnTypeOverrides,
    previewOffset: 0,
    previewLimit: 500,
  });

  let working = allRows.map((r) => ({ ...r, cells: { ...r.cells } }));
  const auditTrail: WorkbookStepAuditEntry[] = [];
  const outlierFlags: WorkbookAnalysisRecord["outlierFlags"] = [];

  for (let i = 0; i < params.steps.length; i++) {
    const step = params.steps[i];
    const before = working.length;
    const warnings: string[] = [];

    if (step.kind === "exclude_hidden_rows") {
      working = working.filter((r) => !r.isHidden);
      auditTrail.push({
        stepIndex: i + 1,
        kind: step.kind,
        summary: `排除 Excel 隐藏行 (${before - working.length} 行)`,
        beforeRowCount: before,
        afterRowCount: working.length,
        affectedRows: before - working.length,
        warnings,
      });
    } else if (step.kind === "filter_rows") {
      const col = step.column;
      if (!fullInspection.headers.includes(col)) {
        throw new AppError(400, `筛选列不存在: ${col}`);
      }
      working = working.filter((r) => {
        const raw = (r.cells[col] ?? "").trim();
        if (step.op === "not_missing") return !MISSING_TOKENS.has(raw.toLowerCase());
        if (step.op === "eq") return raw === String(step.value ?? "");
        if (step.op === "neq") return raw !== String(step.value ?? "");
        const num = Number(raw);
        const target = Number(step.value);
        if (!Number.isFinite(num) || !Number.isFinite(target)) return false;
        if (step.op === "gt") return num > target;
        if (step.op === "gte") return num >= target;
        if (step.op === "lt") return num < target;
        return num <= target;
      });
      if (before !== working.length && !step.rationale?.trim()) {
        warnings.push("建议填写筛选/排除理由，以便在方法部分与审稿回复中交代样本排除规则");
      }
      auditTrail.push({
        stepIndex: i + 1,
        kind: step.kind,
        summary: `按列 ${col} (${step.op}${step.value !== undefined ? " " + step.value : ""}) 筛选`,
        beforeRowCount: before,
        afterRowCount: working.length,
        affectedRows: before - working.length,
        warnings,
      });
    } else if (step.kind === "convert_unit") {
      const col = step.column;
      if (!fullInspection.headers.includes(col)) throw new AppError(400, `单位换算列不存在: ${col}`);
      if (!Number.isFinite(step.factor) || step.factor === 0) throw new AppError(400, "单位换算系数无效");
      let converted = 0;
      for (const r of working) {
        const num = Number((r.cells[col] ?? "").trim());
        if (Number.isFinite(num) && (r.cells[col] ?? "").trim() !== "") {
          r.cells[col] = String(Number((num * step.factor).toPrecision(10)));
          converted++;
        }
      }
      auditTrail.push({
        stepIndex: i + 1,
        kind: step.kind,
        summary: `列 ${col} 单位换算: ${step.fromUnit} → ${step.toUnit} (×${step.factor})`,
        beforeRowCount: before,
        afterRowCount: working.length,
        affectedRows: converted,
        warnings,
      });
    } else if (step.kind === "deduplicate") {
      const keys = step.keyColumns.filter((k) => fullInspection.headers.includes(k));
      if (!keys.length) throw new AppError(400, "去重必须至少指定一个有效主键列");
      const seen = new Set<string>();
      const next: WorkbookPreviewRow[] = [];
      for (const r of working) {
        const sig = JSON.stringify(keys.map((k) => r.cells[k] ?? ""));
        if (seen.has(sig)) continue;
        seen.add(sig);
        next.push(r);
      }
      working = next;
      auditTrail.push({
        stepIndex: i + 1,
        kind: step.kind,
        summary: `按主键 [${keys.join(", ")}] 去重`,
        beforeRowCount: before,
        afterRowCount: working.length,
        affectedRows: before - working.length,
        warnings,
      });
    } else if (step.kind === "flag_outliers") {
      const col = step.column;
      if (!fullInspection.headers.includes(col)) throw new AppError(400, `异常值检查列不存在: ${col}`);
      const nums = working
        .map((r) => ({ row: r.excelRowNumber, val: Number((r.cells[col] ?? "").trim()) }))
        .filter((x) => Number.isFinite(x.val))
        .sort((a, b) => a.val - b.val);
      let flagged = 0;
      if (nums.length >= 4) {
        const q1 = nums[Math.floor(nums.length * 0.25)].val;
        const q3 = nums[Math.floor(nums.length * 0.75)].val;
        const iqr = q3 - q1;
        const lo = q1 - 1.5 * iqr;
        const hi = q3 + 1.5 * iqr;
        for (const x of nums) {
          if (x.val < lo || x.val > hi) {
            flagged++;
            outlierFlags.push({
              excelRowNumber: x.row,
              column: col,
              value: x.val,
              reason: `超出 1.5×IQR 范围 [${lo.toFixed(3)}, ${hi.toFixed(3)}]（仅提示，未自动删除）`,
            });
          }
        }
      }
      auditTrail.push({
        stepIndex: i + 1,
        kind: step.kind,
        summary: `对列 ${col} 进行 IQR 异常值提示（只标不删）`,
        beforeRowCount: before,
        afterRowCount: working.length,
        affectedRows: flagged,
        warnings: flagged
          ? [`检测到 ${flagged} 处疑似异常值，请人工复核后再决定是否添加带理由的排除步骤`]
          : [],
      });
    }
  }

  const record: WorkbookAnalysisRecord = {
    schemaVersion: 1,
    updatedAt: Date.now(),
    fileRelPath: fullInspection.fileRelPath,
    sourceSha256: fullInspection.sourceSha256,
    sheetName: fullInspection.selectedSheet,
    headerRow: fullInspection.headerRow,
    columnTypeOverrides: params.columnTypeOverrides || {},
    steps: params.steps,
    auditTrail,
    outputRowCount: working.length,
    previewRows: working.slice(0, 100),
    outlierFlags,
  };

  if (params.saveRecipe) {
    const fp = analysisLogPath(params.paperDir);
    withFileLocks([fp], () => {
      const existing = loadWorkbookAnalysisLog(params.paperDir);
      if (params.ifUpdatedAt !== undefined && existing.updatedAt !== params.ifUpdatedAt) {
        throw new AppError(409, "工作簿分析记录已被其他操作修改，请刷新后重试");
      }
      const nextUpdatedAt = Math.max(Date.now(), existing.updatedAt + 1);
      record.updatedAt = nextUpdatedAt;
      const filtered = existing.records.filter(
        (r) => !(r.fileRelPath === record.fileRelPath && r.sheetName === record.sheetName),
      );
      writeJson(fp, { schemaVersion: 1, updatedAt: nextUpdatedAt, records: [...filtered, record] });
    });
  }

  return { inspection: fullInspection, analysis: record };
}

export function loadWorkbookAnalysisLog(paperDir: string): {
  updatedAt: number;
  records: WorkbookAnalysisRecord[];
} {
  const fp = analysisLogPath(paperDir);
  if (!existsSync(fp)) return { updatedAt: 0, records: [] };
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    records: Array.isArray(parsed?.records) ? parsed.records : [],
  };
}

export function restoreWorkbookAnalysisFromBackup(paperDir: string): {
  ok: true;
  records: WorkbookAnalysisRecord[];
} {
  const fp = analysisLogPath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到工作簿分析记录备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, records: loadWorkbookAnalysisLog(paperDir).records };
  });
}

function escapeCsvCell(val: string): string {
  if (/[",\r\n]/.test(val)) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

/**
 * Exports a selected XLSX/XLSM sheet (from either `paperDir` or `codeDir`) into `<paperDir>/data/*.csv`
 * with optional non-destructive filter/unit/dedup steps and atomic backup before overwrite,
 * bridging raw Excel workbooks directly into the Booktabs Table & Reproducible Plot data pool.
 */
export function exportWorkbookSheetToCsv(params: {
  paperDir: string;
  codeDir?: string;
  scope?: "paper" | "code";
  fileRelPath: string;
  sheetName?: string;
  headerRow?: number;
  columnTypeOverrides?: Record<string, WorkbookColumnType>;
  steps?: WorkbookTransformStep[];
  targetCsvRelPath?: string;
  overwrite?: boolean;
}): {
  ok: true;
  csvRelPath: string;
  sheetName: string;
  headers: string[];
  rowCount: number;
  version: string;
  backupId?: string;
} {
  const { report, allRows } = parseXlsxWorkbookFull({
    paperDir: params.paperDir,
    codeDir: params.codeDir,
    scope: params.scope,
    fileRelPath: params.fileRelPath,
    sheetName: params.sheetName,
    headerRow: params.headerRow,
    columnTypeOverrides: params.columnTypeOverrides,
    previewOffset: 0,
    previewLimit: 500,
  });

  let rowsToExport = allRows;
  if (params.steps && params.steps.length) {
    // Re-run pipeline over full dataset by reconstructing filtered rows directly
    let working = allRows.map((r) => ({ ...r, cells: { ...r.cells } }));
    for (const step of params.steps) {
      if (step.kind === "exclude_hidden_rows") {
        working = working.filter((r) => !r.isHidden);
      } else if (step.kind === "filter_rows" && report.headers.includes(step.column)) {
        working = working.filter((r) => {
          const raw = (r.cells[step.column] ?? "").trim();
          if (step.op === "not_missing") return !MISSING_TOKENS.has(raw.toLowerCase());
          if (step.op === "eq") return raw === String(step.value ?? "");
          if (step.op === "neq") return raw !== String(step.value ?? "");
          const num = Number(raw);
          const target = Number(step.value);
          if (!Number.isFinite(num) || !Number.isFinite(target)) return false;
          if (step.op === "gt") return num > target;
          if (step.op === "gte") return num >= target;
          if (step.op === "lt") return num < target;
          return num <= target;
        });
      } else if (step.kind === "convert_unit" && report.headers.includes(step.column)) {
        if (Number.isFinite(step.factor) && step.factor !== 0) {
          for (const r of working) {
            const num = Number((r.cells[step.column] ?? "").trim());
            if (Number.isFinite(num) && (r.cells[step.column] ?? "").trim() !== "") {
              r.cells[step.column] = String(Number((num * step.factor).toPrecision(10)));
            }
          }
        }
      } else if (step.kind === "deduplicate") {
        const keys = step.keyColumns.filter((k) => report.headers.includes(k));
        if (keys.length) {
          const seen = new Set<string>();
          working = working.filter((r) => {
            const sig = JSON.stringify(keys.map((k) => r.cells[k] ?? ""));
            if (seen.has(sig)) return false;
            seen.add(sig);
            return true;
          });
        }
      }
    }
    rowsToExport = working;
  }

  const sanitizeSlug = (s: string) =>
    s
      .trim()
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
      .replace(/\s+/g, "_")
      .replace(/[. ]+$/g, "") || "sheet";

  const stem = sanitizeSlug(path.posix.basename(report.fileRelPath).replace(/\.xlsx?m?$/i, ""));
  const sheetSlug = sanitizeSlug(report.selectedSheet);
  const defaultRel = `data/${stem}_${sheetSlug}.csv`;
  const csvRelPath = (params.targetCsvRelPath?.trim() || defaultRel).replace(/\\/g, "/");
  if (!/\.csv$/i.test(csvRelPath)) {
    throw new AppError(400, "导出目标文件名必须以 .csv 结尾");
  }
  const dstAbs = resolveUnder(params.paperDir, csvRelPath);
  const exists = existsSync(dstAbs);
  if (exists && !statSync(dstAbs).isFile()) {
    throw new AppError(409, `目标路径已存在同名目录: ${csvRelPath}`);
  }
  if (exists && params.overwrite !== true) {
    throw new AppError(409, `已存在同名数据文件 ${csvRelPath}，勾选覆盖后将自动备份旧文件`);
  }

  const lines = [
    report.headers.map(escapeCsvCell).join(","),
    ...rowsToExport.map((r) => report.headers.map((h) => escapeCsvCell(r.cells[h] ?? "")).join(",")),
  ];
  const csvText = lines.join("\n") + "\n";
  const before = exists ? fileVersion(dstAbs) : null;
  const nextVer = versionOf(csvText);
  const backupDir =
    before === nextVer
      ? undefined
      : publish(
          [{ file: dstAbs, before, data: csvText }],
          `从工作簿导出数据池 CSV: ${report.fileRelPath} [${report.selectedSheet}]`,
          { paperDir: params.paperDir },
        );

  return {
    ok: true,
    csvRelPath,
    sheetName: report.selectedSheet,
    headers: report.headers,
    rowCount: rowsToExport.length,
    version: nextVer,
    ...(backupDir ? { backupId: path.basename(backupDir) } : {}),
  };
}
