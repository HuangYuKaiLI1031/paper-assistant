import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  AppError,
  type Edit,
  fileVersion,
  publish,
  resolveUnder,
  versionOf,
  withFileLocks,
  writeJson,
} from "../lib/files.js";
import { generateJournalBooktabsLatex, MAX_TABULAR_FILE_BYTES } from "./academicTools.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { loadSavedDatasetDictionary, parseStructuredTabularWithLines } from "./dataDictionary.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { undoBatchChanges } from "./routes/edits.js";

export interface BoundDatasetSource {
  scope: "paper" | "code";
  fileRelPath: string;
  sourceVersion: string;
  datasetKey: string;
}

export interface TableGenerationParams {
  caption?: string;
  doubleColumn?: boolean;
  highlightBest?: boolean;
  decimals?: number;
  directions?: Record<string, "min" | "max" | "none">;
}

export interface TrackedTableBinding {
  id: string;
  label: string;
  targetTexFile: string;
  source: BoundDatasetSource;
  params: TableGenerationParams;
  templateId: "booktabs-v1";
  outputLatex: string;
  outputVersion: string;
  sourceRows: string[][];
  bestSummary: Record<string, { winner: string; value: string }>;
  updatedAt: number;
}

export interface TrackedFigureBinding {
  id: string;
  label: string;
  figureRelPath: string;
  pdfRelPath?: string;
  specRelPath?: string;
  scriptRelPath?: string;
  targetTexFile?: string;
  source: BoundDatasetSource;
  plotType: "scatter" | "paired_dot_line" | "line" | "interval" | "external";
  plottedColumns: string[];
  filterRows?: string[];
  sourceRows?: string[][];
  caption?: string;
  outputVersion: string;
  updatedAt: number;
}

interface StoredBindingUndoSnapshot {
  backupId: string;
  bindingId: string;
  previousBinding: TrackedTableBinding;
  createdAt: number;
}

export interface StoredDataBindingsFile {
  schemaVersion: 1;
  tables: TrackedTableBinding[];
  figures: TrackedFigureBinding[];
  undoSnapshots?: StoredBindingUndoSnapshot[];
}

export interface CellChangeItem {
  rowKey: string;
  sourceRow: number;
  column: string;
  oldValue: string;
  newValue: string;
}

export interface WinnerChangeItem {
  column: string;
  oldWinner: string;
  oldValue: string;
  newWinner: string;
  newValue: string;
}

export interface AffectedTableItem {
  bindingId: string;
  label: string;
  targetTexFile: string;
  datasetKey: string;
  fileRelPath: string;
  scope: "paper" | "code";
  status: "stale" | "source_missing";
  oldSourceVersion: string;
  currentSourceVersion: string | null;
  hasManualEdits: boolean;
  manualDifferences: string[];
  changedCells: CellChangeItem[];
  winnerChanges: WinnerChangeItem[];
}

export interface AffectedFigureItem {
  bindingId: string;
  label: string;
  figureRelPath: string;
  specRelPath?: string;
  datasetKey: string;
  fileRelPath: string;
  scope: "paper" | "code";
  plotType: TrackedFigureBinding["plotType"];
  plottedColumns: string[];
  status: "stale" | "source_missing";
  oldSourceVersion: string;
  currentSourceVersion: string | null;
  changedColumns: string[];
  changedCells: CellChangeItem[];
}

export interface AffectedSentenceItem {
  file: string;
  line: number;
  sentence: string;
  relatedLabels: string[];
  reasons: string[];
}

export interface DataImpactReport {
  affectedTables: AffectedTableItem[];
  unaffectedTables: Array<{ bindingId: string; label: string; targetTexFile: string; datasetKey: string }>;
  affectedFigures: AffectedFigureItem[];
  unaffectedFigures: Array<{ bindingId: string; label: string; figureRelPath: string; datasetKey: string }>;
  affectedSentences: AffectedSentenceItem[];
}

function bindingsStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/data-bindings.json", true);
}

export function loadDataBindings(paperDir: string): StoredDataBindingsFile {
  const fp = bindingsStorePath(paperDir);
  if (!existsSync(fp)) {
    return { schemaVersion: 1, tables: [], figures: [], undoSnapshots: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    return {
      schemaVersion: 1,
      tables: Array.isArray(parsed?.tables) ? parsed.tables : [],
      figures: Array.isArray(parsed?.figures) ? parsed.figures : [],
      undoSnapshots: Array.isArray(parsed?.undoSnapshots) ? parsed.undoSnapshots : [],
    };
  } catch {
    throw new AppError(409, "数据关联配置已损坏，请核对 .paper-assistant/data-bindings.json");
  }
}

function saveDataBindingsUnlocked(paperDir: string, store: StoredDataBindingsFile): void {
  const fp = bindingsStorePath(paperDir);
  const trimmedSnapshots = (store.undoSnapshots ?? []).slice(-30);
  writeJson(fp, {
    schemaVersion: 1,
    tables: store.tables,
    figures: store.figures,
    undoSnapshots: trimmedSnapshots,
  });
}

export function saveDataBindings(paperDir: string, store: StoredDataBindingsFile): void {
  const fp = bindingsStorePath(paperDir);
  withFileLocks([fp], () => saveDataBindingsUnlocked(paperDir, store));
}

export function upsertTrackedTableBinding(
  paperDir: string,
  input: Omit<TrackedTableBinding, "id" | "updatedAt"> & { id?: string },
): TrackedTableBinding {
  const fp = bindingsStorePath(paperDir);
  return withFileLocks([fp], () => {
    const store = loadDataBindings(paperDir);
    const existingIdx = store.tables.findIndex(
      (t) => (input.id && t.id === input.id) || t.label === input.label,
    );
    const record: TrackedTableBinding = {
      ...input,
      id: input.id ?? (existingIdx >= 0 ? store.tables[existingIdx].id : "tbl-" + randomUUID().slice(0, 12)),
      updatedAt: Date.now(),
    };
    if (existingIdx >= 0) {
      store.tables[existingIdx] = record;
    } else {
      store.tables.push(record);
    }
    saveDataBindingsUnlocked(paperDir, store);
    return record;
  });
}

export function upsertTrackedFigureBinding(
  paperDir: string,
  input: Omit<TrackedFigureBinding, "id" | "updatedAt"> & { id?: string },
): TrackedFigureBinding {
  const fp = bindingsStorePath(paperDir);
  return withFileLocks([fp], () => {
    const store = loadDataBindings(paperDir);
    const existingIdx = store.figures.findIndex(
      (f) =>
        (input.id && f.id === input.id) ||
        f.figureRelPath === input.figureRelPath ||
        (Boolean(input.label) && f.label === input.label),
    );
    const record: TrackedFigureBinding = {
      ...input,
      id: input.id ?? (existingIdx >= 0 ? store.figures[existingIdx].id : "fig-" + randomUUID().slice(0, 12)),
      updatedAt: Date.now(),
    };
    if (existingIdx >= 0) {
      store.figures[existingIdx] = record;
    } else {
      store.figures.push(record);
    }
    saveDataBindingsUnlocked(paperDir, store);
    return record;
  });
}

export function collectAllLabelsInManuscript(
  paperDir: string,
  overrides: Record<string, string> = {},
): Set<string> {
  const labels = new Set<string>();
  const texFiles = walkFiles(paperDir).filter(isManuscript);
  const filesToScan = new Set<string>([...texFiles, ...Object.keys(overrides)]);
  for (const rel of filesToScan) {
    if (!isManuscript(rel)) continue;
    let content = overrides[rel];
    if (content === undefined) {
      const abs = resolveUnder(paperDir, rel);
      if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 12 * 1024 * 1024) continue;
      content = readFileSync(abs, "utf8");
    }
    const masked = maskTex(content);
    for (const m of masked.matchAll(/\\label\s*\{([^}]+)\}/g)) {
      const lb = m[1].trim();
      if (lb) labels.add(lb);
    }
  }
  return labels;
}

function inspectAndPatchPreamblePackages(
  preambleTex: string,
  tableLatex: string,
): { updatedTex: string; addedPackages: string[]; insertByteDeltaBeforeOffset: (offset: number) => number } {
  const masked = maskTex(preambleTex);
  const beginDoc = /\\begin\s*\{document\}/.exec(masked);
  if (!/\\documentclass\b/.test(masked) || !beginDoc) {
    return {
      updatedTex: preambleTex,
      addedPackages: [],
      insertByteDeltaBeforeOffset: () => 0,
    };
  }
  const preambleMasked = masked.slice(0, beginDoc.index);
  const loadedPackages = new Set<string>();
  for (const m of preambleMasked.matchAll(/\\usepackage(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    for (const pkg of m[1].split(",")) {
      const trimmed = pkg.trim();
      if (trimmed) loadedPackages.add(trimmed);
    }
  }
  const preloadsBooktabs = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{(?:memoir|acmart|beamer)\}/.test(
    preambleMasked,
  );
  const preloadsGraphicx = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{beamer\}/.test(preambleMasked);
  if (preloadsBooktabs) loadedPackages.add("booktabs");
  if (preloadsGraphicx) loadedPackages.add("graphicx");

  const needed: string[] = [];
  if (/\\(?:toprule|midrule|bottomrule|cmidrule)\b/.test(tableLatex) && !loadedPackages.has("booktabs")) {
    needed.push("booktabs");
  }
  if (
    /\\(?:resizebox|includegraphics)\b/.test(tableLatex) &&
    !loadedPackages.has("graphicx") &&
    !loadedPackages.has("graphics")
  ) {
    needed.push("graphicx");
  }
  if (!needed.length) {
    return {
      updatedTex: preambleTex,
      addedPackages: [],
      insertByteDeltaBeforeOffset: () => 0,
    };
  }
  const eol = preambleTex.includes("\r\n") ? "\r\n" : "\n";
  const pkgLine = `\\usepackage{${needed.join(",")}}${eol}`;
  const insertAt = beginDoc.index;
  const updatedTex = preambleTex.slice(0, insertAt) + pkgLine + preambleTex.slice(insertAt);
  return {
    updatedTex,
    addedPackages: needed,
    insertByteDeltaBeforeOffset: (offset: number) => (offset >= insertAt ? pkgLine.length : 0),
  };
}

function resolveProjectEntryTexSafe(paperDir: string, requestedEntry?: string): string | null {
  try {
    const cfg = loadPaperProjectConfig(paperDir);
    return entryFor(paperDir, requestedEntry, cfg.mainTexFile);
  } catch {
    return null;
  }
}

export function prepareTableInsertionInManuscript(params: {
  paperDir: string;
  targetTexFile: string;
  targetTexContent?: string;
  cursorOffset?: number;
  entryTex?: string;
  tableLatex: string;
  unsavedBuffers?: Record<string, string>;
  persistBinding?: boolean;
  registerBinding?: {
    source?: BoundDatasetSource;
    params?: TableGenerationParams;
    sourceRows?: string[][];
    bestSummary?: Record<string, { winner: string; value: string }>;
  };
}): {
  finalLabel: string;
  finalTableLatex: string;
  updatedTargetTex: string;
  updatedEntryTex?: string;
  entryTexFile?: string;
  addedPackages: string[];
  notes: string[];
  binding?: TrackedTableBinding;
} {
  const targetRel = params.targetTexFile.replace(/\\/g, "/");
  if (!isManuscript(targetRel)) {
    throw new AppError(400, "目标文件必须是论文 TeX 源文件");
  }
  const targetAbs = resolveUnder(params.paperDir, targetRel);
  const initialTargetTex =
    params.targetTexContent !== undefined
      ? params.targetTexContent
      : existsSync(targetAbs)
        ? readFileSync(targetAbs, "utf8")
        : "";

  const overrides: Record<string, string> = {
    ...(params.unsavedBuffers ?? {}),
    [targetRel]: initialTargetTex,
  };
  const existingLabels = collectAllLabelsInManuscript(params.paperDir, overrides);

  let finalTableLatex = params.tableLatex.trim();
  const notes: string[] = [];
  let finalLabel = "tab:comparison";
  const labelMatch = finalTableLatex.match(/\\label\s*\{([^}]+)\}/);
  if (labelMatch) {
    const baseLabel = labelMatch[1].trim();
    finalLabel = baseLabel;
    if (existingLabels.has(baseLabel)) {
      let idx = 2;
      let candidate = `${baseLabel}-${idx}`;
      while (existingLabels.has(candidate)) {
        idx++;
        candidate = `${baseLabel}-${idx}`;
      }
      finalLabel = candidate;
      finalTableLatex = finalTableLatex.replace(labelMatch[0], `\\label{${finalLabel}}`);
      notes.push(`标签已跨文件自动去重为 ${finalLabel}`);
    }
  }

  let workingTargetTex = initialTargetTex;
  const eol = workingTargetTex.includes("\r\n") ? "\r\n" : "\n";
  const normalizedBlock = finalTableLatex.replace(/\r\n?|\n/g, eol);

  // Determine default insertion position (cursorOffset or right before \end{document} or EOF)
  let insertPos = params.cursorOffset;
  if (insertPos === undefined || insertPos < 0 || insertPos > workingTargetTex.length) {
    const maskedTarget = maskTex(workingTargetTex);
    const endDoc = /\\end\s*\{document\}/.exec(maskedTarget);
    insertPos = endDoc ? endDoc.index : workingTargetTex.length;
  }

  let addedPackages: string[] = [];
  let updatedEntryTex: string | undefined;
  let entryTexFile: string | undefined;

  const targetMasked = maskTex(workingTargetTex);
  if (/\\documentclass\b/.test(targetMasked) && /\\begin\s*\{document\}/.test(targetMasked)) {
    const patched = inspectAndPatchPreamblePackages(workingTargetTex, normalizedBlock);
    workingTargetTex = patched.updatedTex;
    insertPos += patched.insertByteDeltaBeforeOffset(insertPos);
    addedPackages = patched.addedPackages;
    if (addedPackages.length) {
      notes.push(`导言区已补齐宏包 ${addedPackages.join(", ")}`);
    }
  } else {
    const mainRel = resolveProjectEntryTexSafe(params.paperDir, params.entryTex);
    if (mainRel && mainRel !== targetRel) {
      const mainAbs = resolveUnder(params.paperDir, mainRel);
      const mainContent =
        params.unsavedBuffers?.[mainRel] ?? (existsSync(mainAbs) ? readFileSync(mainAbs, "utf8") : "");
      if (mainContent) {
        const patchedMain = inspectAndPatchPreamblePackages(mainContent, normalizedBlock);
        if (patchedMain.addedPackages.length) {
          entryTexFile = mainRel;
          updatedEntryTex = patchedMain.updatedTex;
          addedPackages = patchedMain.addedPackages;
          notes.push(`主稿 ${mainRel} 导言区已补齐宏包 ${addedPackages.join(", ")}`);
        }
      }
    } else if (/\\toprule\b/.test(normalizedBlock)) {
      notes.push("请确认主稿导言区已加载 booktabs 宏包");
    }
  }

  const beforeSlice = workingTargetTex.slice(0, insertPos);
  const afterSlice = workingTargetTex.slice(insertPos);
  const needLeadNewline = beforeSlice.length > 0 && !beforeSlice.endsWith("\n");
  const updatedTargetTex = beforeSlice + (needLeadNewline ? eol : "") + normalizedBlock + eol + afterSlice;

  let binding: TrackedTableBinding | undefined;
  if (params.registerBinding?.source && params.persistBinding !== false) {
    binding = upsertTrackedTableBinding(params.paperDir, {
      label: finalLabel,
      targetTexFile: targetRel,
      source: params.registerBinding.source,
      params: params.registerBinding.params ?? {},
      templateId: "booktabs-v1",
      outputLatex: finalTableLatex.replace(/\r\n?/g, "\n").trim(),
      outputVersion: versionOf(finalTableLatex.replace(/\r\n?/g, "\n").trim()),
      sourceRows: params.registerBinding.sourceRows ?? [],
      bestSummary: params.registerBinding.bestSummary ?? {},
    });
  }

  return {
    finalLabel,
    finalTableLatex,
    updatedTargetTex,
    ...(updatedEntryTex !== undefined && entryTexFile ? { updatedEntryTex, entryTexFile } : {}),
    addedPackages,
    notes,
    ...(binding ? { binding } : {}),
  };
}

export function insertTableIntoManuscriptFile(params: {
  paperDir: string;
  targetTexFile: string;
  cursorOffset?: number;
  entryTex?: string;
  tableLatex: string;
  expectedTargetVersion?: string;
  registerBinding?: {
    source?: BoundDatasetSource;
    params?: TableGenerationParams;
    sourceRows?: string[][];
    bestSummary?: Record<string, { winner: string; value: string }>;
  };
}) {
  const targetRel = params.targetTexFile.replace(/\\/g, "/");
  const targetAbs = resolveUnder(params.paperDir, targetRel);
  if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) {
    throw new AppError(404, `未找到目标 TeX 文件 ${targetRel}`);
  }
  const currentTargetVer = fileVersion(targetAbs);
  if (params.expectedTargetVersion && params.expectedTargetVersion !== currentTargetVer) {
    throw new AppError(409, `${targetRel} 已在磁盘发生变更，请刷新后再插入表格`);
  }
  const targetContent = readFileSync(targetAbs, "utf8");
  const plan = prepareTableInsertionInManuscript({
    paperDir: params.paperDir,
    targetTexFile: targetRel,
    targetTexContent: targetContent,
    cursorOffset: params.cursorOffset,
    entryTex: params.entryTex,
    tableLatex: params.tableLatex,
    registerBinding: params.registerBinding,
  });

  const edits: Edit[] = [
    {
      file: targetAbs,
      before: currentTargetVer,
      data: plan.updatedTargetTex,
    },
  ];
  const versions: Record<string, string> = {
    [targetRel]: versionOf(plan.updatedTargetTex),
  };

  if (plan.entryTexFile && plan.updatedEntryTex !== undefined && plan.entryTexFile !== targetRel) {
    const entryAbs = resolveUnder(params.paperDir, plan.entryTexFile);
    const entryVer = fileVersion(entryAbs);
    edits.push({
      file: entryAbs,
      before: entryVer,
      data: plan.updatedEntryTex,
    });
    versions[plan.entryTexFile] = versionOf(plan.updatedEntryTex);
  }

  const backupDir = publish(edits, `插入三线表 ${plan.finalLabel}`, { paperDir: params.paperDir });
  const backupId = backupDir ? path.basename(backupDir) : undefined;
  return {
    ok: true,
    ...plan,
    backupId,
    versions,
  };
}

function readDatasetCurrentState(
  paperDir: string,
  codeDir: string | undefined,
  source: BoundDatasetSource,
): {
  exists: boolean;
  version: string | null;
  rawText: string;
  matrix: string[][];
} {
  const base = source.scope === "code" ? codeDir : paperDir;
  if (!base || !existsSync(base)) {
    return { exists: false, version: null, rawText: "", matrix: [] };
  }
  let abs: string;
  try {
    abs = resolveUnder(base, source.fileRelPath);
  } catch {
    return { exists: false, version: null, rawText: "", matrix: [] };
  }
  if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > MAX_TABULAR_FILE_BYTES) {
    return { exists: false, version: null, rawText: "", matrix: [] };
  }
  const bytes = readFileSync(abs);
  const rawText = bytes.toString("utf8");
  const version = versionOf(bytes);
  const parsed = parseStructuredTabularWithLines(rawText);
  return {
    exists: true,
    version,
    rawText,
    matrix: [parsed.headers, ...parsed.rows.map((r) => r.cells)],
  };
}

function computeMatrixCellDiff(
  paperDir: string,
  datasetKey: string,
  oldMatrix: string[][],
  newMatrix: string[][],
): {
  changedCells: CellChangeItem[];
  changedColumns: Set<string>;
  changedRowKeys: Set<string>;
  addedColumns: string[];
  removedColumns: string[];
  addedRows: string[];
  removedRows: string[];
} {
  const changedCells: CellChangeItem[] = [];
  const changedColumns = new Set<string>();
  const changedRowKeys = new Set<string>();

  if (!oldMatrix.length || !newMatrix.length) {
    for (const col of newMatrix[0] ?? []) changedColumns.add(col);
    return {
      changedCells,
      changedColumns,
      changedRowKeys,
      addedColumns: [],
      removedColumns: [],
      addedRows: [],
      removedRows: [],
    };
  }

  const oldHeaders = oldMatrix[0].map((h) => h.trim());
  const newHeaders = newMatrix[0].map((h) => h.trim());
  const addedColumns = newHeaders.filter((h) => !oldHeaders.includes(h));
  const removedColumns = oldHeaders.filter((h) => !newHeaders.includes(h));
  for (const h of [...addedColumns, ...removedColumns]) changedColumns.add(h);

  const savedDict = loadSavedDatasetDictionary(paperDir, datasetKey);
  let keyColName = oldHeaders[0] || "";
  if (savedDict?.columns) {
    const explicitKey = Object.entries(savedDict.columns).find(
      ([name, spec]) =>
        (spec.role === "row_label" || spec.fieldType === "identifier") &&
        oldHeaders.includes(name) &&
        newHeaders.includes(name),
    );
    if (explicitKey) keyColName = explicitKey[0];
  }
  const oldKeyIdx = Math.max(0, oldHeaders.indexOf(keyColName));
  const newKeyIdx = Math.max(0, newHeaders.indexOf(keyColName));

  const oldRows = oldMatrix.slice(1);
  const newRows = newMatrix.slice(1);
  const oldKeyVals = oldRows.map((r) => (r[oldKeyIdx] ?? "").trim());
  const newKeyVals = newRows.map((r) => (r[newKeyIdx] ?? "").trim());
  const uniqueKeys =
    oldKeyVals.every(Boolean) &&
    newKeyVals.every(Boolean) &&
    new Set(oldKeyVals).size === oldKeyVals.length &&
    new Set(newKeyVals).size === newKeyVals.length;

  const addedRows: string[] = [];
  const removedRows: string[] = [];

  if (uniqueKeys) {
    const oldByKey = new Map(oldRows.map((r, i) => [(r[oldKeyIdx] ?? "").trim(), { row: r, idx: i }]));
    const newByKey = new Map(newRows.map((r, i) => [(r[newKeyIdx] ?? "").trim(), { row: r, idx: i }]));
    for (const key of newByKey.keys()) {
      if (!oldByKey.has(key)) {
        addedRows.push(key);
        changedRowKeys.add(key);
        for (const h of newHeaders) changedColumns.add(h);
      }
    }
    for (const key of oldByKey.keys()) {
      if (!newByKey.has(key)) {
        removedRows.push(key);
        changedRowKeys.add(key);
        for (const h of oldHeaders) changedColumns.add(h);
      }
    }
    for (const [key, cur] of newByKey.entries()) {
      const prev = oldByKey.get(key);
      if (!prev) continue;
      for (let nc = 0; nc < newHeaders.length; nc++) {
        const colName = newHeaders[nc];
        const oc = oldHeaders.indexOf(colName);
        if (oc < 0) continue;
        const oldVal = (prev.row[oc] ?? "").trim();
        const newVal = (cur.row[nc] ?? "").trim();
        if (oldVal !== newVal) {
          changedCells.push({
            rowKey: key,
            sourceRow: cur.idx + 2,
            column: colName,
            oldValue: oldVal,
            newValue: newVal,
          });
          changedColumns.add(colName);
          changedRowKeys.add(key);
        }
      }
    }
  } else {
    const maxLen = Math.max(oldRows.length, newRows.length);
    for (let ri = 0; ri < maxLen; ri++) {
      const prev = oldRows[ri];
      const cur = newRows[ri];
      const rowKey = (cur?.[newKeyIdx] ?? prev?.[oldKeyIdx] ?? `Row ${ri + 1}`).trim() || `Row ${ri + 1}`;
      if (!prev) {
        addedRows.push(rowKey);
        changedRowKeys.add(rowKey);
        for (const h of newHeaders) changedColumns.add(h);
        continue;
      }
      if (!cur) {
        removedRows.push(rowKey);
        changedRowKeys.add(rowKey);
        for (const h of oldHeaders) changedColumns.add(h);
        continue;
      }
      for (let nc = 0; nc < newHeaders.length; nc++) {
        const colName = newHeaders[nc];
        const oc = oldHeaders.indexOf(colName);
        if (oc < 0) continue;
        const oldVal = (prev[oc] ?? "").trim();
        const newVal = (cur[nc] ?? "").trim();
        if (oldVal !== newVal) {
          changedCells.push({
            rowKey,
            sourceRow: ri + 2,
            column: colName,
            oldValue: oldVal,
            newValue: newVal,
          });
          changedColumns.add(colName);
          changedRowKeys.add(rowKey);
        }
      }
    }
  }

  return {
    changedCells,
    changedColumns,
    changedRowKeys,
    addedColumns,
    removedColumns,
    addedRows,
    removedRows,
  };
}

function computeWinnerChanges(
  oldBest: Record<string, { winner: string; value: string }>,
  newBest: Record<string, { winner: string; value: string }>,
): WinnerChangeItem[] {
  const changes: WinnerChangeItem[] = [];
  const allCols = new Set([...Object.keys(oldBest), ...Object.keys(newBest)]);
  for (const col of allCols) {
    const prev = oldBest[col];
    const cur = newBest[col];
    if (!prev || !cur) continue;
    if (prev.winner !== cur.winner || prev.value !== cur.value) {
      changes.push({
        column: col,
        oldWinner: prev.winner,
        oldValue: prev.value,
        newWinner: cur.winner,
        newValue: cur.value,
      });
    }
  }
  return changes;
}

export function locateTableBlockByLabel(
  texContent: string,
  label: string,
): { start: number; end: number; block: string } | null {
  const masked = maskTex(texContent);
  const envRe = /\\begin\s*\{(table\*?)\}[\s\S]*?\\end\s*\{\1\}/g;
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const labelRe = new RegExp(`\\\\label\\s*\\{\\s*${escapedLabel}\\s*\\}`);
  for (const m of masked.matchAll(envRe)) {
    if (labelRe.test(m[0])) {
      const start = m.index!;
      const end = start + m[0].length;
      return {
        start,
        end,
        block: texContent.slice(start, end),
      };
    }
  }
  return null;
}

function findTableAcrossManuscript(
  paperDir: string,
  preferredTexFile: string,
  label: string,
  unsavedBuffers?: Record<string, string>,
): { texFile: string; texContent: string; start: number; end: number; block: string } | null {
  const candidates = [
    preferredTexFile,
    ...walkFiles(paperDir)
      .filter(isManuscript)
      .filter((f) => f !== preferredTexFile),
  ];
  for (const rel of candidates) {
    if (!rel || !isManuscript(rel)) continue;
    let content = unsavedBuffers?.[rel];
    if (content === undefined) {
      const abs = resolveUnder(paperDir, rel);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      content = readFileSync(abs, "utf8");
    }
    const found = locateTableBlockByLabel(content, label);
    if (found) {
      return { texFile: rel, texContent: content, ...found };
    }
  }
  return null;
}

function normalizeMethodIdentifier(texCell: string): string {
  return texCell
    .replace(/\$[^$]*\$/g, "")
    .replace(/\\(?:textbf|underline|emph|textit|textrm|texttt)\s*\{([^}]*)\}/g, "$1")
    .replace(/\\[a-zA-Z]+/g, "")
    .replace(/[*†‡§¶(){}]/g, "")
    .trim()
    .toLowerCase();
}

function splitLatexRowCells(rowLine: string): {
  indent: string;
  cells: string[];
  trailing: string;
} | null {
  const m = rowLine.match(/^(\s*)([\s\S]*?)(\\\\(?:\s*\[[^\]]*\])?\s*(?:%.*)?)$/);
  if (!m || !m[2].includes("&")) return null;
  const cells: string[] = [];
  let cur = "";
  let depth = 0;
  const body = m[2];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && i + 1 < body.length) {
      cur += ch + body[i + 1];
      i++;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    if (ch === "&" && depth === 0) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return { indent: m[1], cells, trailing: m[3] };
}

function extractCaptionContent(block: string): string | null {
  const m = block.match(/\\caption(?:\[[^\]]*\])?\s*\{/);
  if (!m || m.index === undefined) return null;
  let i = m.index + m[0].length;
  let depth = 1;
  const start = i;
  while (i < block.length && depth > 0) {
    if (block[i] === "\\") {
      i += 2;
      continue;
    }
    if (block[i] === "{") depth++;
    else if (block[i] === "}") depth--;
    i++;
  }
  return depth === 0 ? block.slice(start, i - 1).trim() : null;
}

export function inspectManualTableDifferences(
  baselineLatex: string,
  currentLatex: string,
): { hasManualEdits: boolean; differences: string[] } {
  const normBase = baselineLatex.replace(/\r\n?/g, "\n").trim();
  const normCur = currentLatex.replace(/\r\n?/g, "\n").trim();
  if (normBase === normCur) {
    return { hasManualEdits: false, differences: [] };
  }
  const differences: string[] = [];
  const baseCap = extractCaptionContent(normBase);
  const curCap = extractCaptionContent(normCur);
  if (baseCap !== curCap) {
    differences.push("表题 \\caption 已手工修改");
  }
  const baseTab = normBase.match(/\\begin\s*\{tabular\}\s*\{([^}]*)\}([\s\S]*?)\\end\s*\{tabular\}/);
  const curTab = normCur.match(/\\begin\s*\{tabular\}\s*\{([^}]*)\}([\s\S]*?)\\end\s*\{tabular\}/);
  if (baseTab && curTab) {
    if (baseTab[1].trim() !== curTab[1].trim()) {
      differences.push(`列对齐格式已手工调整 (${baseTab[1].trim()} -> ${curTab[1].trim()})`);
    }
    const baseOuter = normBase
      .replace(baseTab[0], "__TAB__")
      .replace(/\\caption(?:\[[^\]]*\])?\s*\{[\s\S]*?\}/, "__CAP__");
    const curOuter = normCur
      .replace(curTab[0], "__TAB__")
      .replace(/\\caption(?:\[[^\]]*\])?\s*\{[\s\S]*?\}/, "__CAP__");
    if (baseOuter.trim() !== curOuter.trim()) {
      differences.push("表格浮动体排版壳（位置参数、字号或表注）已手工调整");
    }
    const baseRows = baseTab[2]
      .split("\n")
      .map(splitLatexRowCells)
      .filter((r): r is NonNullable<typeof r> => r !== null);
    const curRows = curTab[2]
      .split("\n")
      .map(splitLatexRowCells)
      .filter((r): r is NonNullable<typeof r> => r !== null);
    if (baseRows.length > 1 && curRows.length > 1) {
      const labelTweaked = curRows.slice(1).some((r, idx) => {
        const b = baseRows[idx + 1];
        return b && b.cells[0] !== r.cells[0];
      });
      if (labelTweaked) {
        differences.push("首列方法名/上标标记已手工修饰");
      }
      const cellTweaked = curRows.slice(1).some((r, idx) => {
        const b = baseRows[idx + 1];
        return b && r.cells.slice(1).some((c, ci) => c !== b.cells[ci + 1]);
      });
      if (cellTweaked) {
        differences.push("部分表格数据单元格存在手工微调");
      }
    }
  } else {
    differences.push("表格结构已手工改写");
  }
  if (!differences.length) {
    differences.push("表格存在手工格式调整");
  }
  return { hasManualEdits: true, differences };
}

export function mergeTablePreservingManualEdits(currentLatex: string, freshLatex: string): string {
  const eol = currentLatex.includes("\r\n") ? "\r\n" : "\n";
  const curNorm = currentLatex.replace(/\r\n?/g, "\n");
  const freshNorm = freshLatex.replace(/\r\n?/g, "\n");

  const curTabMatch = /\\begin\s*\{tabular\}\s*\{([^}]*)\}([\s\S]*?)\\end\s*\{tabular\}/.exec(curNorm);
  const freshTabMatch = /\\begin\s*\{tabular\}\s*\{([^}]*)\}([\s\S]*?)\\end\s*\{tabular\}/.exec(freshNorm);
  if (!curTabMatch || !freshTabMatch) {
    return freshNorm.replace(/\n/g, eol);
  }

  const curRows = curTabMatch[2]
    .split("\n")
    .map(splitLatexRowCells)
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const freshLines = freshTabMatch[2].split("\n");
  const freshParsedRows = freshLines
    .map((line, lineIdx) => ({ lineIdx, parsed: splitLatexRowCells(line) }))
    .filter((x): x is { lineIdx: number; parsed: NonNullable<ReturnType<typeof splitLatexRowCells>> } =>
      Boolean(x.parsed),
    );

  const curColCount = curRows[0]?.cells.length ?? 0;
  const freshColCount = freshParsedRows[0]?.parsed.cells.length ?? 0;
  const sameColCount = curColCount > 0 && curColCount === freshColCount;
  const mergedAlign = sameColCount ? curTabMatch[1] : freshTabMatch[1];

  // Map current data rows by normalized base identifier AND index so hand-added footnotes/macros on col 0 survive
  const curDataRows = curRows.slice(1);
  const curByNormKey = new Map<string, string>();
  for (const r of curDataRows) {
    const key = normalizeMethodIdentifier(r.cells[0] || "");
    if (key && !curByNormKey.has(key)) {
      curByNormKey.set(key, r.cells[0]);
    }
  }

  const rebuiltTabLines = [...freshLines];
  if (freshParsedRows.length > 0) {
    // Preserve customized header cells when column count is unchanged
    if (sameColCount && curRows[0]) {
      const hdr = freshParsedRows[0];
      rebuiltTabLines[hdr.lineIdx] =
        `${hdr.parsed.indent}${curRows[0].cells.join(" & ")} ${hdr.parsed.trailing}`;
    }
    // Refresh data cells while preserving hand-decorated first-column row labels
    for (let di = 1; di < freshParsedRows.length; di++) {
      const entry = freshParsedRows[di];
      const freshFirst = entry.parsed.cells[0] || "";
      const normKey = normalizeMethodIdentifier(freshFirst);
      let preservedFirst = freshFirst;
      const byIndex = curDataRows[di - 1];
      if (
        curDataRows.length === freshParsedRows.length - 1 &&
        byIndex &&
        (normalizeMethodIdentifier(byIndex.cells[0] || "") === normKey ||
          normalizeMethodIdentifier(byIndex.cells[0] || "").startsWith(normKey))
      ) {
        preservedFirst = byIndex.cells[0];
      } else if (normKey && curByNormKey.has(normKey)) {
        preservedFirst = curByNormKey.get(normKey)!;
      }
      const nextCells = [preservedFirst, ...entry.parsed.cells.slice(1)];
      rebuiltTabLines[entry.lineIdx] =
        `${entry.parsed.indent}${nextCells.join(" & ")} ${entry.parsed.trailing}`;
    }
  }

  const mergedTabular = `\\begin{tabular}{${mergedAlign}}${rebuiltTabLines.join("\n")}\\end{tabular}`;
  const mergedFull =
    curNorm.slice(0, curTabMatch.index) +
    mergedTabular +
    curNorm.slice(curTabMatch.index + curTabMatch[0].length);
  return mergedFull.replace(/\n/g, eol);
}

function scanAffectedProseSentences(params: {
  paperDir: string;
  unsavedBuffers?: Record<string, string>;
  affectedLabels: Set<string>;
  changedCells: CellChangeItem[];
}): AffectedSentenceItem[] {
  if (!params.affectedLabels.size && !params.changedCells.length) return [];

  const mainRel = resolveProjectEntryTexSafe(params.paperDir);
  let texFiles: string[] = [];
  if (mainRel) {
    try {
      const graph = dependencyGraph(
        params.paperDir,
        mainRel,
        (abs) => {
          const rel = path.relative(params.paperDir, abs).replace(/\\/g, "/");
          return params.unsavedBuffers?.[rel] ?? readFileSync(abs, "utf8");
        },
        undefined,
        { respectIncludeOnly: false },
      );
      texFiles = graph.files;
    } catch {
      texFiles = [];
    }
  }
  if (!texFiles.length) {
    texFiles = walkFiles(params.paperDir).filter(isManuscript);
  }
  for (const extra of Object.keys(params.unsavedBuffers ?? {})) {
    if (isManuscript(extra) && !texFiles.includes(extra)) texFiles.push(extra);
  }

  // Prepare value matchers for changed rows (require rowKey length >= 2 and numeric oldValue)
  const factMatchers = params.changedCells
    .filter((c) => c.rowKey.trim().length >= 2 && /\d/.test(c.oldValue))
    .map((c) => {
      const numMatch = c.oldValue.match(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/);
      const rawNum = numMatch ? numMatch[0] : c.oldValue.trim();
      const escapedRow = c.rowKey.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const escapedNum = rawNum.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      // Also check percentage form when metric is in (0, 1), e.g. 0.81 -> 81.0% or 81%
      const altNums = [escapedNum];
      const parsedFloat = Number(rawNum);
      if (Number.isFinite(parsedFloat) && parsedFloat > 0 && parsedFloat < 1 && rawNum.startsWith("0.")) {
        const pct = (parsedFloat * 100).toFixed(Math.max(0, (rawNum.split(".")[1]?.length ?? 2) - 2));
        altNums.push(pct.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      }
      return {
        cell: c,
        rowRe: new RegExp(`(?<![A-Za-z0-9])${escapedRow}(?![A-Za-z0-9])`, "i"),
        numRe: new RegExp(`(?<![0-9.])${altNums.map((n) => `(?:${n})`).join("|")}(?![0-9])`),
      };
    });

  const results: AffectedSentenceItem[] = [];

  for (const rel of texFiles) {
    let raw = params.unsavedBuffers?.[rel];
    if (raw === undefined) {
      const abs = resolveUnder(params.paperDir, rel);
      if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 12 * 1024 * 1024) continue;
      raw = readFileSync(abs, "utf8");
    }
    const normalized = raw.replace(/\r\n?/g, "\n");
    // Mask comments & verbatim while preserving 1:1 byte offsets and newlines, and blank out table environments
    let proseMasked = maskTex(normalized).replace(/\\begin\s*\{(table\*?)\}[\s\S]*?\\end\s*\{\1\}/g, (m) =>
      m.replace(/[^\n]/g, " "),
    );
    // Also blank preamble through \begin{document} (inclusive) and \end{document}, plus structural section headers
    const beginDoc = /\\begin\s*\{document\}/.exec(proseMasked);
    if (beginDoc) {
      const endOfBeginDoc = beginDoc.index + beginDoc[0].length;
      proseMasked =
        proseMasked.slice(0, endOfBeginDoc).replace(/[^\n]/g, " ") + proseMasked.slice(endOfBeginDoc);
    }
    proseMasked = proseMasked.replace(
      /\\(?:end\s*\{document\}|(?:begin|end)\s*\{abstract\}|(?:sub)*section\*?\s*\{[^{}]*\})/g,
      (m) => m.replace(/[^\n]/g, " "),
    );

    const lineStarts: number[] = [0];
    for (let i = 0; i < proseMasked.length; i++) {
      if (proseMasked[i] === "\n") lineStarts.push(i + 1);
    }
    const lineOfOffset = (offset: number): number => {
      let lo = 0,
        hi = lineStarts.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= offset) lo = mid + 1;
        else hi = mid - 1;
      }
      return Math.max(1, lo);
    };

    // Split paragraphs and academic sentences while preserving exact start offsets (never splitting on Fig., et al., or 0.81)
    const abbrevRe =
      /(?:^|[\s~({])(?:Fig|Figs|Tab|Tabs|Eq|Eqs|Sec|Secs|al|vs|cf|No|Dr|Prof|Ref|Refs|Ch|Vol|App|Supp|e\.g|i\.e)$/i;
    const sentenceSpans: Array<{ start: number; end: number }> = [];
    let spanStart = 0;
    let braceDepth = 0;
    let inMath = false;
    for (let idx = 0; idx < proseMasked.length; idx++) {
      const ch = proseMasked[idx];
      if (ch === "\\" && idx + 1 < proseMasked.length) {
        idx++;
        continue;
      }
      if (ch === "$" && proseMasked[idx + 1] !== "$") {
        inMath = !inMath;
        continue;
      }
      if (ch === "{") {
        braceDepth++;
        continue;
      }
      if (ch === "}" && braceDepth > 0) {
        braceDepth--;
        continue;
      }
      if (ch === "\n") {
        // Blank line always ends a sentence/paragraph
        if (proseMasked[idx + 1] === "\n") {
          if (idx > spanStart) sentenceSpans.push({ start: spanStart, end: idx });
          while (proseMasked[idx + 1] === "\n") idx++;
          spanStart = idx + 1;
          braceDepth = 0;
          inMath = false;
        }
        continue;
      }
      if (
        braceDepth === 0 &&
        !inMath &&
        (ch === "." || ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？")
      ) {
        if (ch === ".") {
          const prevCh = idx > 0 ? proseMasked[idx - 1] : "";
          const nextCh = idx + 1 < proseMasked.length ? proseMasked[idx + 1] : "";
          if (/\d/.test(prevCh) && /\d/.test(nextCh)) continue;
          const prefix = proseMasked.slice(Math.max(spanStart, idx - 16), idx);
          if (abbrevRe.test(prefix)) continue;
          if (nextCh && !/[\s~)}\]"']/.test(nextCh)) continue;
        }
        let endIdx = idx + 1;
        while (endIdx < proseMasked.length && /[.!?。！？"')]/.test(proseMasked[endIdx])) endIdx++;
        sentenceSpans.push({ start: spanStart, end: endIdx });
        spanStart = endIdx;
        idx = endIdx - 1;
      }
    }
    if (spanStart < proseMasked.length) {
      sentenceSpans.push({ start: spanStart, end: proseMasked.length });
    }

    for (const sp of sentenceSpans) {
      const frag = proseMasked.slice(sp.start, sp.end);
      const trimmed = frag.trim();
      if (!trimmed || trimmed.length < 4) continue;
      if (
        /^\\(?:begin|end|section|subsection|subsubsection|label|centering|includegraphics)\b/.test(trimmed)
      ) {
        continue;
      }

      const reasons: string[] = [];
      const relatedLabels = new Set<string>();

      // 1. Check references to affected tables or figures
      for (const rm of frag.matchAll(/\\(?:auto|c|C|sub)?ref\s*\{([^}]+)\}/g)) {
        for (const key of rm[1].split(",")) {
          const lb = key.trim();
          if (params.affectedLabels.has(lb)) {
            relatedLabels.add(lb);
          }
        }
      }
      if (relatedLabels.size > 0) {
        reasons.push(`引用了受数据更新影响的图表 (${[...relatedLabels].join(", ")})`);
      }

      // 2. Check mentions of changed row + old numeric value
      for (const fm of factMatchers) {
        if (fm.rowRe.test(frag) && fm.numRe.test(frag)) {
          reasons.push(
            `提及 ${fm.cell.rowKey} 的旧 ${fm.cell.column} 数值 ${fm.cell.oldValue}（新数据为 ${fm.cell.newValue}）`,
          );
        }
      }

      if (reasons.length > 0) {
        const leadWs = frag.length - frag.trimStart().length;
        const line = lineOfOffset(sp.start + leadWs);
        const rawSlice = normalized.slice(sp.start + leadWs, sp.start + frag.trimEnd().length).trim();
        results.push({
          file: rel,
          line,
          sentence: rawSlice.replace(/\s+/g, " "),
          relatedLabels: [...relatedLabels],
          reasons: [...new Set(reasons)],
        });
      }
    }
  }

  return results;
}

export function scanDataImpactAcrossPaper(params: {
  paperDir: string;
  codeDir?: string;
  unsavedBuffers?: Record<string, string>;
}): DataImpactReport {
  const store = loadDataBindings(params.paperDir);
  const datasetCache = new Map<string, ReturnType<typeof readDatasetCurrentState>>();
  const getDatasetState = (source: BoundDatasetSource) => {
    const key = `${source.scope}:${source.fileRelPath}`;
    if (!datasetCache.has(key)) {
      datasetCache.set(key, readDatasetCurrentState(params.paperDir, params.codeDir, source));
    }
    return datasetCache.get(key)!;
  };

  // Remember dataset baseline matrices from table bindings so sibling figure bindings can reuse them if needed
  const baselineRowsByDataset = new Map<string, string[][]>();
  for (const tbl of store.tables) {
    const key = `${tbl.source.scope}:${tbl.source.fileRelPath}:${tbl.source.sourceVersion}`;
    if (tbl.sourceRows?.length && !baselineRowsByDataset.has(key)) {
      baselineRowsByDataset.set(key, tbl.sourceRows);
    }
  }
  for (const fig of store.figures) {
    const key = `${fig.source.scope}:${fig.source.fileRelPath}:${fig.source.sourceVersion}`;
    if (fig.sourceRows?.length && !baselineRowsByDataset.has(key)) {
      baselineRowsByDataset.set(key, fig.sourceRows);
    }
  }

  const affectedTables: AffectedTableItem[] = [];
  const unaffectedTables: DataImpactReport["unaffectedTables"] = [];
  const affectedFigures: AffectedFigureItem[] = [];
  const unaffectedFigures: DataImpactReport["unaffectedFigures"] = [];
  const allRelevantChangedCells: CellChangeItem[] = [];

  for (const tbl of store.tables) {
    const ds = getDatasetState(tbl.source);
    const located = findTableAcrossManuscript(
      params.paperDir,
      tbl.targetTexFile,
      tbl.label,
      params.unsavedBuffers,
    );
    const manualCheck = located
      ? inspectManualTableDifferences(tbl.outputLatex, located.block)
      : { hasManualEdits: false, differences: [] };

    if (!ds.exists || !ds.version) {
      affectedTables.push({
        bindingId: tbl.id,
        label: tbl.label,
        targetTexFile: located?.texFile ?? tbl.targetTexFile,
        datasetKey: tbl.source.datasetKey,
        fileRelPath: tbl.source.fileRelPath,
        scope: tbl.source.scope,
        status: "source_missing",
        oldSourceVersion: tbl.source.sourceVersion,
        currentSourceVersion: null,
        hasManualEdits: manualCheck.hasManualEdits,
        manualDifferences: manualCheck.differences,
        changedCells: [],
        winnerChanges: [],
      });
      continue;
    }

    if (ds.version === tbl.source.sourceVersion) {
      unaffectedTables.push({
        bindingId: tbl.id,
        label: tbl.label,
        targetTexFile: located?.texFile ?? tbl.targetTexFile,
        datasetKey: tbl.source.datasetKey,
      });
      continue;
    }

    const diff = computeMatrixCellDiff(params.paperDir, tbl.source.datasetKey, tbl.sourceRows, ds.matrix);
    let winnerChanges: WinnerChangeItem[] = [];
    let renderedChanged =
      diff.changedCells.length > 0 || diff.addedRows.length > 0 || diff.removedRows.length > 0;
    try {
      const fresh = generateJournalBooktabsLatex({
        paperDir: params.paperDir,
        rawDataText: ds.rawText,
        datasetKey: tbl.source.datasetKey,
        label: tbl.label,
        ...tbl.params,
      });
      winnerChanges = computeWinnerChanges(tbl.bestSummary ?? {}, fresh.bestSummary ?? {});
      if (fresh.latexTable.trim() !== tbl.outputLatex.trim()) renderedChanged = true;
    } catch {
      renderedChanged = true;
    }

    if (!renderedChanged) {
      unaffectedTables.push({
        bindingId: tbl.id,
        label: tbl.label,
        targetTexFile: located?.texFile ?? tbl.targetTexFile,
        datasetKey: tbl.source.datasetKey,
      });
      continue;
    }

    allRelevantChangedCells.push(...diff.changedCells);
    affectedTables.push({
      bindingId: tbl.id,
      label: tbl.label,
      targetTexFile: located?.texFile ?? tbl.targetTexFile,
      datasetKey: tbl.source.datasetKey,
      fileRelPath: tbl.source.fileRelPath,
      scope: tbl.source.scope,
      status: "stale",
      oldSourceVersion: tbl.source.sourceVersion,
      currentSourceVersion: ds.version,
      hasManualEdits: manualCheck.hasManualEdits,
      manualDifferences: manualCheck.differences,
      changedCells: diff.changedCells,
      winnerChanges,
    });
  }

  for (const fig of store.figures) {
    const ds = getDatasetState(fig.source);
    if (!ds.exists || !ds.version) {
      affectedFigures.push({
        bindingId: fig.id,
        label: fig.label,
        figureRelPath: fig.figureRelPath,
        specRelPath: fig.specRelPath,
        datasetKey: fig.source.datasetKey,
        fileRelPath: fig.source.fileRelPath,
        scope: fig.source.scope,
        plotType: fig.plotType,
        plottedColumns: fig.plottedColumns,
        status: "source_missing",
        oldSourceVersion: fig.source.sourceVersion,
        currentSourceVersion: null,
        changedColumns: [],
        changedCells: [],
      });
      continue;
    }

    if (ds.version === fig.source.sourceVersion) {
      unaffectedFigures.push({
        bindingId: fig.id,
        label: fig.label,
        figureRelPath: fig.figureRelPath,
        datasetKey: fig.source.datasetKey,
      });
      continue;
    }

    const baseKey = `${fig.source.scope}:${fig.source.fileRelPath}:${fig.source.sourceVersion}`;
    const baselineMatrix = fig.sourceRows ?? baselineRowsByDataset.get(baseKey) ?? [];
    const diff = computeMatrixCellDiff(params.paperDir, fig.source.datasetKey, baselineMatrix, ds.matrix);

    const relevantCols = fig.plottedColumns.length
      ? fig.plottedColumns.filter((col) => diff.changedColumns.has(col))
      : [...diff.changedColumns];

    const relevantCells = diff.changedCells.filter((cell) => {
      const colOk = !fig.plottedColumns.length || fig.plottedColumns.includes(cell.column);
      const rowOk = !fig.filterRows?.length || fig.filterRows.includes(cell.rowKey);
      return colOk && rowOk;
    });

    const rowCountChanged = diff.addedRows.length > 0 || diff.removedRows.length > 0;
    const isFigAffected =
      !baselineMatrix.length ||
      (fig.plottedColumns.length > 0
        ? relevantCells.length > 0 || (rowCountChanged && relevantCols.length > 0)
        : diff.changedColumns.size > 0 || rowCountChanged);

    if (!isFigAffected) {
      unaffectedFigures.push({
        bindingId: fig.id,
        label: fig.label,
        figureRelPath: fig.figureRelPath,
        datasetKey: fig.source.datasetKey,
      });
      continue;
    }

    allRelevantChangedCells.push(...relevantCells);
    affectedFigures.push({
      bindingId: fig.id,
      label: fig.label,
      figureRelPath: fig.figureRelPath,
      specRelPath: fig.specRelPath,
      datasetKey: fig.source.datasetKey,
      fileRelPath: fig.source.fileRelPath,
      scope: fig.source.scope,
      plotType: fig.plotType,
      plottedColumns: fig.plottedColumns,
      status: "stale",
      oldSourceVersion: fig.source.sourceVersion,
      currentSourceVersion: ds.version,
      changedColumns: relevantCols,
      changedCells: relevantCells,
    });
  }

  // Deduplicate changed cells for prose scanning
  const seenCellKeys = new Set<string>();
  const uniqueChangedCells = allRelevantChangedCells.filter((c) => {
    const k = `${c.rowKey}::${c.column}::${c.oldValue}::${c.newValue}`;
    if (seenCellKeys.has(k)) return false;
    seenCellKeys.add(k);
    return true;
  });

  const affectedLabels = new Set<string>([
    ...affectedTables.map((t) => t.label).filter(Boolean),
    ...affectedFigures.map((f) => f.label).filter(Boolean),
  ]);

  const affectedSentences = scanAffectedProseSentences({
    paperDir: params.paperDir,
    unsavedBuffers: params.unsavedBuffers,
    affectedLabels,
    changedCells: uniqueChangedCells,
  });

  return {
    affectedTables,
    unaffectedTables,
    affectedFigures,
    unaffectedFigures,
    affectedSentences,
  };
}

export function planTrackedTableRefresh(params: {
  paperDir: string;
  codeDir?: string;
  bindingId: string;
  unsavedBuffers?: Record<string, string>;
}) {
  const store = loadDataBindings(params.paperDir);
  const binding = store.tables.find((t) => t.id === params.bindingId || t.label === params.bindingId);
  if (!binding) {
    throw new AppError(404, "未找到指定的数据绑定表格记录");
  }
  const ds = readDatasetCurrentState(params.paperDir, params.codeDir, binding.source);
  if (!ds.exists || !ds.version) {
    throw new AppError(404, `绑定的数据文件 ${binding.source.fileRelPath} 已不存在或无法读取`);
  }
  const located = findTableAcrossManuscript(
    params.paperDir,
    binding.targetTexFile,
    binding.label,
    params.unsavedBuffers,
  );
  if (!located) {
    throw new AppError(404, `未在稿件中找到标签为 \\label{${binding.label}} 的表格环境`);
  }
  const targetAbs = resolveUnder(params.paperDir, located.texFile);
  const targetFileVersion = existsSync(targetAbs) ? fileVersion(targetAbs) : null;

  const fresh = generateJournalBooktabsLatex({
    paperDir: params.paperDir,
    rawDataText: ds.rawText,
    datasetKey: binding.source.datasetKey,
    label: binding.label,
    ...binding.params,
  });

  const manual = inspectManualTableDifferences(binding.outputLatex, located.block);
  const mergedPreserveManualLatex = manual.hasManualEdits
    ? mergeTablePreservingManualEdits(located.block, fresh.latexTable)
    : fresh.latexTable;

  const diff = computeMatrixCellDiff(
    params.paperDir,
    binding.source.datasetKey,
    binding.sourceRows,
    ds.matrix,
  );
  const winnerChanges = computeWinnerChanges(binding.bestSummary ?? {}, fresh.bestSummary ?? {});

  return {
    bindingId: binding.id,
    label: binding.label,
    targetTexFile: located.texFile,
    targetFileVersion,
    hasUnsavedBuffer: Boolean(params.unsavedBuffers && located.texFile in params.unsavedBuffers),
    sourceVersion: ds.version,
    previousSourceVersion: binding.source.sourceVersion,
    hasManualEdits: manual.hasManualEdits,
    manualDifferences: manual.differences,
    baselineOutputLatex: binding.outputLatex,
    currentManuscriptLatex: located.block,
    freshRegeneratedLatex: fresh.latexTable,
    mergedPreserveManualLatex,
    changedCells: diff.changedCells,
    winnerChanges,
    warnings: fresh.warnings,
  };
}

export type TableRefreshMergeStrategy = "preserve_manual" | "overwrite_regenerated" | "keep_manual";

export function applyTrackedTableRefresh(params: {
  paperDir: string;
  codeDir?: string;
  bindingId: string;
  strategy: TableRefreshMergeStrategy;
  expectedFileVersion?: string;
  expectedSourceVersion?: string;
}) {
  if (params.strategy === "keep_manual") {
    return {
      ok: true,
      applied: false,
      cancelled: true,
      strategy: params.strategy,
    };
  }

  const store = loadDataBindings(params.paperDir);
  const idx = store.tables.findIndex((t) => t.id === params.bindingId || t.label === params.bindingId);
  if (idx < 0) {
    throw new AppError(404, "未找到指定的数据绑定表格记录");
  }
  const binding = store.tables[idx];
  const ds = readDatasetCurrentState(params.paperDir, params.codeDir, binding.source);
  if (!ds.exists || !ds.version) {
    throw new AppError(404, `绑定的数据文件 ${binding.source.fileRelPath} 已不存在`);
  }
  if (params.expectedSourceVersion && params.expectedSourceVersion !== ds.version) {
    throw new AppError(409, "数据文件在确认前已再次更新，请重新预览差异后再刷新");
  }

  const located = findTableAcrossManuscript(params.paperDir, binding.targetTexFile, binding.label);
  if (!located) {
    throw new AppError(404, `磁盘稿件中未找到标签为 \\label{${binding.label}} 的表格`);
  }
  const targetAbs = resolveUnder(params.paperDir, located.texFile);
  const currentDiskVer = fileVersion(targetAbs);
  if (params.expectedFileVersion && params.expectedFileVersion !== currentDiskVer) {
    throw new AppError(409, `${located.texFile} 在磁盘上已发生变更，请刷新对比后再写入`);
  }

  const fresh = generateJournalBooktabsLatex({
    paperDir: params.paperDir,
    rawDataText: ds.rawText,
    datasetKey: binding.source.datasetKey,
    label: binding.label,
    ...binding.params,
  });

  const manual = inspectManualTableDifferences(binding.outputLatex, located.block);
  const eol = located.texContent.includes("\r\n") ? "\r\n" : "\n";
  const chosenBlockRaw =
    params.strategy === "preserve_manual" && manual.hasManualEdits
      ? mergeTablePreservingManualEdits(located.block, fresh.latexTable)
      : fresh.latexTable;
  const chosenBlock = chosenBlockRaw.replace(/\r\n?|\n/g, eol);

  const updatedTex =
    located.texContent.slice(0, located.start) + chosenBlock + located.texContent.slice(located.end);

  const backupDir = publish(
    [{ file: targetAbs, before: currentDiskVer, data: updatedTex }],
    `刷新三线表 ${binding.label} (${params.strategy})`,
    { paperDir: params.paperDir },
  );
  const backupId = backupDir ? path.basename(backupDir) : undefined;

  const previousSnapshot: TrackedTableBinding = JSON.parse(JSON.stringify(binding));
  const normalizedOutput = chosenBlock.replace(/\r\n?/g, "\n").trim();
  const updatedBinding: TrackedTableBinding = {
    ...binding,
    targetTexFile: located.texFile,
    source: {
      ...binding.source,
      sourceVersion: ds.version,
    },
    outputLatex: normalizedOutput,
    outputVersion: versionOf(normalizedOutput),
    sourceRows: fresh.sourceRows,
    bestSummary: fresh.bestSummary,
    updatedAt: Date.now(),
  };
  store.tables[idx] = updatedBinding;
  if (backupId) {
    store.undoSnapshots = [
      ...(store.undoSnapshots ?? []),
      {
        backupId,
        bindingId: binding.id,
        previousBinding: previousSnapshot,
        createdAt: Date.now(),
      },
    ];
  }
  saveDataBindings(params.paperDir, store);

  return {
    ok: true,
    applied: true,
    cancelled: false,
    strategy: params.strategy,
    binding: updatedBinding,
    targetTexFile: located.texFile,
    version: versionOf(updatedTex),
    backupId,
    appliedLatex: chosenBlock,
  };
}

export async function undoTrackedTableRefresh(params: {
  paperDir: string;
  backupId: string;
  bindingId?: string;
}) {
  const restored = await undoBatchChanges(params.paperDir, params.backupId);
  const store = loadDataBindings(params.paperDir);
  const snapIdx = (store.undoSnapshots ?? []).findIndex(
    (s) => s.backupId === params.backupId && (!params.bindingId || s.bindingId === params.bindingId),
  );
  if (snapIdx >= 0 && store.undoSnapshots) {
    const snap = store.undoSnapshots[snapIdx];
    const tIdx = store.tables.findIndex((t) => t.id === snap.bindingId);
    if (tIdx >= 0) {
      store.tables[tIdx] = snap.previousBinding;
    } else {
      store.tables.push(snap.previousBinding);
    }
    store.undoSnapshots.splice(snapIdx, 1);
    saveDataBindings(params.paperDir, store);
  }
  return restored;
}
