import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  AppError,
  type Edit,
  ensurePaperTmp,
  fileVersion,
  inside,
  publish,
  resolveUnder,
  versionOf,
  writeJson,
} from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { loadDataBindings } from "./dataTraceability.js";
import { renderVectorPdfOrAiToPng } from "./figureContext.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, scanTree } from "./paperTree.js";

export type WorkspacePoolKind =
  "manuscript" | "figure" | "table" | "data" | "script" | "bib" | "draft" | "other";

export const BACKUP_ID_RE = /^\d+-[0-9a-f-]+$/i;

const FIGURE_DIR_RE =
  /(?:^|\/)(?:fig(?:ure)?s?|supplementary[_-]?fig(?:ure)?s?|supp[_-]?fig(?:ure)?s?|img|images|plots?|assets|graphics|illustrations?)\//i;
const TABLE_TEX_RE = /(?:^|\/)tables?\/|(?:^|\/)table[_.\-0-9s]/i;

export function classifyWorkspaceFilePool(relPath: string, allFilesSet?: Set<string>): WorkspacePoolKind {
  const norm = relPath.replace(/\\/g, "/");
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);

  if (lower.endsWith(".bib")) return "bib";
  if (/\.(?:py|r|qmd|ipynb|sh|ps1|m)$/i.test(lower)) return "script";
  if (/\.(?:csv|tsv|xlsx|xlsm|xls|parquet|feather|json)$/i.test(lower)) return "data";
  if (/\.(?:png|jpe?g|svg|ai|eps|tiff?|webp|bmp|gif)$/i.test(lower)) return "figure";
  if (/\.(?:tikz|pgf)$/i.test(lower)) {
    return FIGURE_DIR_RE.test(norm) ? "figure" : "manuscript";
  }
  if (lower.endsWith(".pdf")) {
    if (FIGURE_DIR_RE.test(norm)) return "figure";
    if (allFilesSet) {
      const stem = norm.slice(0, -4);
      const hasTexSibling = allFilesSet.has(stem + ".tex");
      const hasFigSibling =
        allFilesSet.has(stem + ".ai") ||
        allFilesSet.has(stem + ".svg") ||
        allFilesSet.has(stem + ".eps") ||
        allFilesSet.has(stem + ".plot.json");
      if (!hasTexSibling && hasFigSibling) return "figure";
    }
    return "other";
  }
  if (lower.endsWith(".tex")) {
    if (TABLE_TEX_RE.test(norm) || /^table/i.test(base)) return "table";
    return isManuscript(norm) ? "manuscript" : "other";
  }
  if (/\.(?:cls|sty|bst|clo|def|bbx|cbx|lbx)$/i.test(lower)) return "manuscript";
  if (/\.(?:md|txt)$/i.test(lower)) return "draft";
  return "other";
}

interface ManifestFileEntry {
  index: number;
  file: string;
  stored?: string;
  before: string | null;
  after: string | null;
}

interface BackupManifest {
  reason?: string;
  files?: ManifestFileEntry[];
}

export interface BackupFileSummary {
  relPath: string;
  pool: WorkspacePoolKind;
  action: "created" | "modified" | "deleted";
  byteSize: number;
  storedExists: boolean;
  beforeVersion: string | null;
  afterVersion: string | null;
  currentVersion: string | null;
  hasDriftedSinceBackup: boolean;
}

export interface BackupTransactionSummary {
  backupId: string;
  timestamp: number;
  reason: string;
  totalBytes: number;
  pools: WorkspacePoolKind[];
  files: BackupFileSummary[];
}

function getBackupsRoot(paperDir: string, create = false): string {
  if (create) ensurePaperTmp(paperDir);
  const root = resolveUnder(paperDir, "tmp/backups", true);
  if (create) {
    if (existsSync(root) && !lstatSync(root).isDirectory()) {
      throw new AppError(409, "论文目录中已有名为 tmp/backups 的文件，请先改名");
    }
    mkdirSync(root, { recursive: true });
    const ignore = resolveUnder(paperDir, "tmp/backups/.gitignore", true);
    if (!existsSync(ignore)) {
      writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
    }
  }
  return root;
}

function calcDirBytes(dirAbs: string): number {
  let sum = 0;
  let entries;
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const child = path.join(dirAbs, e.name);
    if (e.isDirectory()) sum += calcDirBytes(child);
    else if (e.isFile()) {
      try {
        sum += statSync(child).size;
      } catch {}
    }
  }
  return sum;
}

/**
 * Records a standard `tmp/backups/<id>` transaction for files modified in-place by an
 * explicitly confirmed external script run, enabling 1-click preview & rollback in Backup Center.
 */
export function recordExternalPaperBackup(params: {
  paperDir: string;
  reason: string;
  snapshots: Array<{ absPath: string; beforeVersion: string | null; beforeBytes: Buffer | null }>;
}): string | undefined {
  const changed = params.snapshots
    .map((snap) => {
      if (!inside(params.paperDir, snap.absPath)) return null;
      const rel = path.relative(params.paperDir, snap.absPath).replace(/\\/g, "/");
      try {
        resolveUnder(params.paperDir, rel);
      } catch {
        return null;
      }
      const afterVersion =
        existsSync(snap.absPath) && statSync(snap.absPath).isFile() ? fileVersion(snap.absPath) : null;
      if (afterVersion === snap.beforeVersion) return null;
      return { ...snap, rel, afterVersion };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  if (!changed.length) return undefined;
  const backupsRoot = getBackupsRoot(params.paperDir, true);
  const backupId = `${Date.now()}-${randomUUID()}`;
  const txDir = resolveUnder(params.paperDir, `tmp/backups/${backupId}`, true);
  mkdirSync(txDir, { recursive: true });

  const manifestFiles: ManifestFileEntry[] = changed.map((item, idx) => {
    let stored: string | undefined;
    if (item.beforeVersion !== null && item.beforeBytes !== null) {
      const dest = resolveUnder(txDir, `files/${item.rel}`, true);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, item.beforeBytes, { flag: "wx", mode: 0o600 });
      stored = `files/${item.rel}`;
    }
    return {
      index: idx,
      file: item.absPath,
      ...(stored ? { stored } : {}),
      before: item.beforeVersion,
      after: item.afterVersion,
    };
  });

  writeJson(path.join(txDir, "manifest.json"), {
    reason: params.reason,
    files: manifestFiles,
  });
  // Touch backupsRoot reference so compiler keeps lint clean
  void backupsRoot;
  return backupId;
}

export function listPaperBackups(
  paperDir: string,
  limit = 80,
): {
  totalCount: number;
  totalBytes: number;
  backups: BackupTransactionSummary[];
} {
  const root = getBackupsRoot(paperDir, false);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    return { totalCount: 0, totalBytes: 0, backups: [] };
  }
  const allPaperFiles = new Set(scanTree(paperDir).files);
  const entries = readdirSync(root, { withFileTypes: true }).filter(
    (d) => d.isDirectory() && !d.isSymbolicLink() && BACKUP_ID_RE.test(d.name),
  );

  const parsed: Array<{
    backupId: string;
    timestamp: number;
    dirAbs: string;
    byteSize: number;
  }> = [];
  let totalBytes = 0;

  for (const d of entries) {
    const dirAbs = path.join(root, d.name);
    const tsPrefix = Number(d.name.split("-")[0]);
    let timestamp = Number.isFinite(tsPrefix) && tsPrefix > 0 ? tsPrefix : 0;
    if (!timestamp) {
      try {
        timestamp = statSync(dirAbs).mtimeMs;
      } catch {
        timestamp = 0;
      }
    }
    const byteSize = calcDirBytes(dirAbs);
    totalBytes += byteSize;
    parsed.push({ backupId: d.name, timestamp, dirAbs, byteSize });
  }

  parsed.sort((a, b) => b.timestamp - a.timestamp);
  const cap = Math.max(1, Math.min(300, Math.floor(limit)));
  const backups: BackupTransactionSummary[] = [];

  for (const tx of parsed.slice(0, cap)) {
    const manifestAbs = path.join(tx.dirAbs, "manifest.json");
    if (!existsSync(manifestAbs) || !statSync(manifestAbs).isFile()) continue;
    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as BackupManifest;
    } catch {
      continue;
    }
    const files: BackupFileSummary[] = [];
    const poolsSet = new Set<WorkspacePoolKind>();

    for (const f of manifest.files || []) {
      if (!f?.file || !inside(paperDir, f.file)) continue;
      const relPath = path.relative(paperDir, f.file).replace(/\\/g, "/");
      let targetAbs: string;
      try {
        targetAbs = resolveUnder(paperDir, relPath);
      } catch {
        continue;
      }
      const pool = classifyWorkspaceFilePool(relPath, allPaperFiles);
      poolsSet.add(pool);

      let storedExists = false;
      let byteSize = 0;
      if (f.stored) {
        try {
          const storedAbs = resolveUnder(tx.dirAbs, f.stored, true);
          if (existsSync(storedAbs) && statSync(storedAbs).isFile()) {
            storedExists = true;
            byteSize = statSync(storedAbs).size;
          }
        } catch {}
      }
      const currentVersion =
        existsSync(targetAbs) && statSync(targetAbs).isFile() ? fileVersion(targetAbs) : null;
      const action: BackupFileSummary["action"] =
        f.before === null ? "created" : f.after === null ? "deleted" : "modified";

      files.push({
        relPath,
        pool,
        action,
        byteSize,
        storedExists,
        beforeVersion: f.before ?? null,
        afterVersion: f.after ?? null,
        currentVersion,
        hasDriftedSinceBackup: currentVersion !== (f.after ?? null),
      });
    }

    if (!files.length) continue;
    backups.push({
      backupId: tx.backupId,
      timestamp: tx.timestamp,
      reason: String(manifest.reason || "历史自动备份"),
      totalBytes: tx.byteSize,
      pools: [...poolsSet],
      files,
    });
  }

  return {
    totalCount: parsed.length,
    totalBytes,
    backups,
  };
}

function isUtf8TextBuffer(buf: Buffer): boolean {
  if (!buf.length) return true;
  const sample = buf.subarray(0, Math.min(buf.length, 32768));
  if (sample.includes(0)) return false;
  const text = sample.toString("utf8");
  return !text.includes("\uFFFD");
}

function buildCompactLineDiff(backupText: string, currentText: string, maxHunkLines = 160): string {
  const oldLines = backupText.replace(/\r\n?/g, "\n").split("\n");
  const newLines = currentText.replace(/\r\n?/g, "\n").split("\n");
  if (backupText === currentText) return "（备份版本与当前磁盘文件内容完全一致）";

  const out: string[] = [];
  const maxLen = Math.max(oldLines.length, newLines.length);
  let emitted = 0;
  let i = 0;
  while (i < maxLen && emitted < maxHunkLines) {
    if (oldLines[i] === newLines[i]) {
      i++;
      continue;
    }
    const ctxStart = Math.max(0, i - 2);
    out.push(`@@ 第 ${i + 1} 行附近 (备份 ${oldLines.length} 行 vs 当前 ${newLines.length} 行) @@`);
    for (let c = ctxStart; c < i; c++) {
      out.push(`  ${oldLines[c] ?? ""}`);
      emitted++;
    }
    let j = i;
    while (j < maxLen && oldLines[j] !== newLines[j] && j - i < 24 && emitted < maxHunkLines) {
      if (j < oldLines.length) {
        out.push(`- ${oldLines[j]}`);
        emitted++;
      }
      if (j < newLines.length) {
        out.push(`+ ${newLines[j]}`);
        emitted++;
      }
      j++;
    }
    const ctxEnd = Math.min(maxLen, j + 2);
    for (let c = j; c < ctxEnd && emitted < maxHunkLines; c++) {
      out.push(`  ${newLines[c] ?? oldLines[c] ?? ""}`);
      emitted++;
    }
    i = Math.max(j, i + 1);
  }
  if (emitted >= maxHunkLines) {
    out.push("...（其余差异行已省略）");
  }
  return out.join("\n");
}

async function fileToPreviewDataUrl(absPath: string, extHint: string): Promise<string | null> {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) return null;
  const ext = extHint.toLowerCase();
  const directMime: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
  };
  if (directMime[ext]) {
    const size = statSync(absPath).size;
    if (size > 8 * 1024 * 1024) return null;
    return `data:${directMime[ext]};base64,${readFileSync(absPath).toString("base64")}`;
  }
  if (ext === ".pdf" || ext === ".ai" || ext === ".eps") {
    const rendered = await renderVectorPdfOrAiToPng(absPath, 150).catch(() => null);
    if (rendered && existsSync(rendered) && statSync(rendered).size <= 8 * 1024 * 1024) {
      return `data:image/png;base64,${readFileSync(rendered).toString("base64")}`;
    }
  }
  return null;
}

export async function previewPaperBackupFile(
  paperDir: string,
  backupId: string,
  relPath: string,
): Promise<{
  backupId: string;
  relPath: string;
  reason: string;
  pool: WorkspacePoolKind;
  action: "created" | "modified" | "deleted";
  kind: "text" | "image" | "binary";
  backupExists: boolean;
  currentExists: boolean;
  backupByteSize: number;
  currentByteSize: number;
  backupSha256: string | null;
  currentSha256: string | null;
  diffPreview?: string;
  backupTextPreview?: string;
  backupImageDataUrl?: string | null;
  currentImageDataUrl?: string | null;
}> {
  if (!BACKUP_ID_RE.test(backupId)) throw new AppError(400, "无效的备份批次标识");
  const normRel = relPath.trim().replace(/\\/g, "/");
  const currentAbs = resolveUnder(paperDir, normRel);
  const txDir = resolveUnder(paperDir, `tmp/backups/${backupId}`, true);
  const manifestAbs = path.join(txDir, "manifest.json");
  if (!existsSync(manifestAbs)) throw new AppError(404, "找不到该备份批次清单");
  const manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as BackupManifest;
  const entry = (manifest.files || []).find(
    (f) =>
      f?.file && inside(paperDir, f.file) && path.relative(paperDir, f.file).replace(/\\/g, "/") === normRel,
  );
  if (!entry) throw new AppError(404, `该备份批次中不包含文件 ${normRel}`);

  const storedAbs = entry.stored ? resolveUnder(txDir, entry.stored, true) : null;
  const backupExists = Boolean(storedAbs && existsSync(storedAbs) && statSync(storedAbs).isFile());
  const currentExists = existsSync(currentAbs) && statSync(currentAbs).isFile();

  const backupBuf = backupExists && storedAbs ? readFileSync(storedAbs) : null;
  const currentBuf = currentExists ? readFileSync(currentAbs) : null;

  const backupSha256 = backupBuf ? versionOf(backupBuf) : null;
  const currentSha256 = currentBuf ? versionOf(currentBuf) : null;
  const pool = classifyWorkspaceFilePool(normRel);
  const action = entry.before === null ? "created" : entry.after === null ? "deleted" : "modified";
  const ext = path.posix.extname(normRel).toLowerCase();

  const isVisualFigure = /\.(?:png|jpe?g|webp|gif|bmp|pdf|ai|eps)$/i.test(ext);
  if (isVisualFigure) {
    const [backupImageDataUrl, currentImageDataUrl] = await Promise.all([
      storedAbs && backupExists ? fileToPreviewDataUrl(storedAbs, ext) : Promise.resolve(null),
      currentExists ? fileToPreviewDataUrl(currentAbs, ext) : Promise.resolve(null),
    ]);
    return {
      backupId,
      relPath: normRel,
      reason: String(manifest.reason || "历史自动备份"),
      pool,
      action,
      kind: "image",
      backupExists,
      currentExists,
      backupByteSize: backupBuf?.length ?? 0,
      currentByteSize: currentBuf?.length ?? 0,
      backupSha256,
      currentSha256,
      backupImageDataUrl,
      currentImageDataUrl,
    };
  }

  const sampleBuf = backupBuf ?? currentBuf;
  const isText =
    sampleBuf !== null &&
    sampleBuf.length <= 2 * 1024 * 1024 &&
    isUtf8TextBuffer(backupBuf ?? Buffer.alloc(0)) &&
    isUtf8TextBuffer(currentBuf ?? Buffer.alloc(0));

  if (isText) {
    const bText = backupBuf ? backupBuf.toString("utf8") : "";
    const cText = currentBuf ? currentBuf.toString("utf8") : "";
    return {
      backupId,
      relPath: normRel,
      reason: String(manifest.reason || "历史自动备份"),
      pool,
      action,
      kind: "text",
      backupExists,
      currentExists,
      backupByteSize: backupBuf?.length ?? 0,
      currentByteSize: currentBuf?.length ?? 0,
      backupSha256,
      currentSha256,
      diffPreview:
        entry.before === null
          ? `（该事务新建了 ${normRel}；恢复将移除该新建文件，若当前存在将自动备份）`
          : buildCompactLineDiff(bText, cText),
      backupTextPreview: bText.slice(0, 20000),
    };
  }

  return {
    backupId,
    relPath: normRel,
    reason: String(manifest.reason || "历史自动备份"),
    pool,
    action,
    kind: "binary",
    backupExists,
    currentExists,
    backupByteSize: backupBuf?.length ?? 0,
    currentByteSize: currentBuf?.length ?? 0,
    backupSha256,
    currentSha256,
  };
}

/**
 * Restores selected files (or all files) from any historical `tmp/backups/<backupId>` transaction.
 * Unlike strict single-step `undoBatchChanges`, this works even after newer edits have occurred,
 * and always creates a new pre-restore safety backup in `tmp/backups/` so nothing is ever lost.
 */
export function restoreFromPaperBackup(
  paperDir: string,
  params: {
    backupId: string;
    paths?: string[];
    preview?: boolean;
  },
): {
  ok: true;
  backupId: string;
  preview: boolean;
  restoredFiles: string[];
  deletedCreatedFiles: string[];
  driftedFiles: string[];
  safetyBackupId?: string;
  versions: Record<string, string>;
} {
  if (!BACKUP_ID_RE.test(params.backupId)) throw new AppError(400, "无效的备份批次标识");
  const txDir = resolveUnder(paperDir, `tmp/backups/${params.backupId}`, true);
  const manifestAbs = path.join(txDir, "manifest.json");
  if (!existsSync(manifestAbs) || !statSync(manifestAbs).isFile()) {
    throw new AppError(404, "未找到该备份批次清单");
  }
  const manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as BackupManifest;
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    throw new AppError(409, "备份清单中没有可恢复的文件");
  }

  const filterSet =
    params.paths && params.paths.length
      ? new Set(params.paths.map((p) => p.trim().replace(/\\/g, "/")).filter(Boolean))
      : null;

  const edits: Edit[] = [];
  const restoredFiles: string[] = [];
  const deletedCreatedFiles: string[] = [];
  const driftedFiles: string[] = [];
  const versions: Record<string, string> = {};

  for (const entry of manifest.files) {
    if (!entry?.file || !inside(paperDir, entry.file)) continue;
    const rel = path.relative(paperDir, entry.file).replace(/\\/g, "/");
    if (filterSet && !filterSet.has(rel)) continue;
    const targetAbs = resolveUnder(paperDir, rel);
    const currentVer = existsSync(targetAbs) && statSync(targetAbs).isFile() ? fileVersion(targetAbs) : null;
    if (currentVer !== (entry.after ?? null)) driftedFiles.push(rel);

    if (entry.before === null) {
      if (currentVer === null) continue;
      edits.push({ file: targetAbs, before: currentVer, data: null });
      deletedCreatedFiles.push(rel);
      restoredFiles.push(rel);
    } else {
      if (!entry.stored) throw new AppError(409, `${rel} 缺少原始备份文件`);
      const storedAbs = resolveUnder(txDir, entry.stored, true);
      if (!existsSync(storedAbs) || !statSync(storedAbs).isFile()) {
        throw new AppError(409, `${rel} 的备份文件已缺失`);
      }
      const prevBytes = readFileSync(storedAbs);
      if (versionOf(prevBytes) !== entry.before) {
        throw new AppError(409, `${rel} 的备份校验摘要不一致`);
      }
      if (currentVer === entry.before) continue;
      edits.push({ file: targetAbs, before: currentVer, data: prevBytes });
      restoredFiles.push(rel);
      versions[rel] = entry.before;
    }
  }

  let safetyBackupId: string | undefined;
  if (!params.preview && edits.length) {
    const safetyDir = publish(edits, `从备份中心恢复 (${params.backupId.slice(0, 18)})`, {
      paperDir,
    });
    safetyBackupId = safetyDir ? path.basename(safetyDir) : undefined;
  }

  return {
    ok: true,
    backupId: params.backupId,
    preview: Boolean(params.preview),
    restoredFiles,
    deletedCreatedFiles,
    driftedFiles,
    ...(safetyBackupId ? { safetyBackupId } : {}),
    versions,
  };
}

export function prunePaperBackups(
  paperDir: string,
  params?: { keepLatest?: number; onlyRoutineSaves?: boolean },
): {
  ok: true;
  deletedCount: number;
  freedBytes: number;
  remainingCount: number;
} {
  const root = getBackupsRoot(paperDir, false);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    return { ok: true, deletedCount: 0, freedBytes: 0, remainingCount: 0 };
  }
  const keepLatest = Math.max(5, Math.min(500, Math.floor(params?.keepLatest ?? 30)));
  const onlyRoutineSaves = params?.onlyRoutineSaves !== false;
  const realRoot = realpathSync.native(root);

  const entries = readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.isSymbolicLink() && BACKUP_ID_RE.test(d.name))
    .map((d) => {
      const dirAbs = path.join(root, d.name);
      const tsPrefix = Number(d.name.split("-")[0]);
      const timestamp = Number.isFinite(tsPrefix) && tsPrefix > 0 ? tsPrefix : statSync(dirAbs).mtimeMs;
      return { name: d.name, dirAbs, timestamp };
    })
    .sort((a, b) => b.timestamp - a.timestamp);

  let deletedCount = 0;
  let freedBytes = 0;

  for (let i = keepLatest; i < entries.length; i++) {
    const item = entries[i];
    if (onlyRoutineSaves) {
      const manifestAbs = path.join(item.dirAbs, "manifest.json");
      let reason = "";
      try {
        reason = String(
          (JSON.parse(readFileSync(manifestAbs, "utf8")) as BackupManifest).reason || "",
        ).trim();
      } catch {
        continue;
      }
      if (reason !== "编辑器保存") continue;
    }
    const realDir = realpathSync.native(item.dirAbs);
    if (path.dirname(realDir) !== realRoot) continue;
    freedBytes += calcDirBytes(realDir);
    rmSync(realDir, { recursive: true, force: true, maxRetries: 3 });
    deletedCount++;
  }

  return {
    ok: true,
    deletedCount,
    freedBytes,
    remainingCount: entries.length - deletedCount,
  };
}

export interface CodeToPaperSyncCandidate {
  codeRelPath: string;
  paperRelPath: string;
  pool: WorkspacePoolKind;
  reason: "linked_script_output" | "matching_filename_changed";
  codeSha256: string;
  paperSha256: string | null;
}

export interface WorkspacePoolsAuditReport {
  entryTex: string | null;
  paperCounts: Record<WorkspacePoolKind, number>;
  codeCounts: Record<WorkspacePoolKind, number>;
  missingFigures: Array<{ texFile: string; ref: string }>;
  unreferencedFigures: string[];
  missingTexInputs: string[];
  unreferencedTables: string[];
  brokenBindings: Array<{ kind: "table" | "figure" | "script"; label: string; targetPath: string }>;
  staleBindings: Array<{ kind: "table" | "figure" | "script"; label: string; targetPath: string }>;
  codeSyncCandidates: CodeToPaperSyncCandidate[];
  backupSummary: { totalCount: number; totalBytes: number };
}

function emptyPoolCounts(): Record<WorkspacePoolKind, number> {
  return {
    manuscript: 0,
    figure: 0,
    table: 0,
    data: 0,
    script: 0,
    bib: 0,
    draft: 0,
    other: 0,
  };
}

export function auditWorkspacePools(paperDir: string, codeDir?: string): WorkspacePoolsAuditReport {
  const paperFiles = scanTree(paperDir).files;
  const codeFiles = codeDir && existsSync(codeDir) ? scanTree(codeDir).files : [];
  const paperSet = new Set(paperFiles);
  const codeSet = new Set(codeFiles);
  const paperLowerMap = new Map<string, string>();
  for (const f of paperFiles) paperLowerMap.set(f.toLowerCase(), f);

  const paperCounts = emptyPoolCounts();
  const codeCounts = emptyPoolCounts();
  const paperPoolByFile = new Map<string, WorkspacePoolKind>();

  for (const f of paperFiles) {
    const p = classifyWorkspaceFilePool(f, paperSet);
    paperCounts[p]++;
    paperPoolByFile.set(f, p);
  }
  for (const f of codeFiles) {
    const p = classifyWorkspaceFilePool(f, codeSet);
    codeCounts[p]++;
  }

  let resolvedEntry: string | null = null;
  let reachableTex: string[] = [];
  let missingTexInputs: string[] = [];
  try {
    const cfg = loadPaperProjectConfig(paperDir);
    resolvedEntry = entryFor(paperDir, undefined, cfg.mainTexFile, paperFiles);
    const graph = dependencyGraph(paperDir, resolvedEntry);
    reachableTex = graph.files;
    missingTexInputs = graph.missing;
  } catch {
    reachableTex = paperFiles.filter(isManuscript);
  }

  // Also include standalone supplementary manuscripts (e.g. supplementary_information.tex) when scanning figure/table usage!
  const allRootManuscripts = paperFiles.filter((f) => {
    if (!isManuscript(f) || reachableTex.includes(f)) return false;
    try {
      const abs = resolveUnder(paperDir, f);
      return (
        statSync(abs).size <= 8 * 1024 * 1024 && /\\documentclass\b/.test(maskTex(readFileSync(abs, "utf8")))
      );
    } catch {
      return false;
    }
  });
  const scannedTexSet = new Set<string>(reachableTex);
  for (const extraMain of allRootManuscripts) {
    try {
      for (const f of dependencyGraph(paperDir, extraMain).files) scannedTexSet.add(f);
    } catch {
      scannedTexSet.add(extraMain);
    }
  }

  const graphicsDirs = new Set<string>([""]);
  for (const texRel of scannedTexSet) {
    try {
      const masked = maskTex(readFileSync(resolveUnder(paperDir, texRel), "utf8"));
      for (const gm of masked.matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}]*\}\s*)+)\}/g)) {
        for (const sub of gm[1].matchAll(/\{([^{}]+)\}/g)) {
          const clean = sub[1].trim().replace(/\\/g, "/").replace(/^\.\//, "");
          if (clean) graphicsDirs.add(clean.endsWith("/") ? clean : clean + "/");
        }
      }
    } catch {}
  }

  const referencedFigures = new Set<string>();
  const missingFigures: Array<{ texFile: string; ref: string }> = [];
  const figExts = ["", ".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg", ".ai", ".tif", ".tiff"];

  for (const texRel of scannedTexSet) {
    let masked = "";
    try {
      masked = maskTex(readFileSync(resolveUnder(paperDir, texRel), "utf8"));
    } catch {
      continue;
    }
    const texDir = path.posix.dirname(texRel);
    for (const m of masked.matchAll(/\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      const rawRef = m[1].trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!rawRef || rawRef.includes("#") || rawRef.startsWith("\\")) continue;
      let matched: string | undefined;
      for (const gDir of ["", ...(texDir !== "." ? [texDir + "/"] : []), ...graphicsDirs]) {
        for (const ext of figExts) {
          if (ext && path.posix.extname(rawRef).toLowerCase() === ext) continue;
          const cand = path.posix.normalize(gDir + rawRef + ext);
          const hit = paperLowerMap.get(cand.toLowerCase());
          if (hit) {
            matched = hit;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) {
        referencedFigures.add(matched);
        // Mark vector/source siblings of a referenced figure (e.g. fig1.ai / fig1.svg next to fig1.pdf) as referenced too
        const stem = matched.slice(0, matched.length - path.posix.extname(matched).length).toLowerCase();
        for (const f of paperFiles) {
          if (
            paperPoolByFile.get(f) === "figure" &&
            f.slice(0, f.length - path.posix.extname(f).length).toLowerCase() === stem
          ) {
            referencedFigures.add(f);
          }
        }
      } else {
        missingFigures.push({ texFile: texRel, ref: rawRef });
      }
    }
  }

  const unreferencedFigures = paperFiles.filter(
    (f) => paperPoolByFile.get(f) === "figure" && !referencedFigures.has(f),
  );
  const scannedTexLower = new Set([...scannedTexSet].map((f) => f.toLowerCase()));
  const unreferencedTables = paperFiles.filter(
    (f) => paperPoolByFile.get(f) === "table" && !scannedTexLower.has(f.toLowerCase()),
  );

  const brokenBindings: WorkspacePoolsAuditReport["brokenBindings"] = [];
  const staleBindings: WorkspacePoolsAuditReport["staleBindings"] = [];

  try {
    const bindings = loadDataBindings(paperDir);
    for (const t of bindings.tables) {
      const base = t.source.scope === "code" ? codeDir : paperDir;
      const abs = base
        ? (() => {
            try {
              return resolveUnder(base, t.source.fileRelPath);
            } catch {
              return "";
            }
          })()
        : "";
      if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
        brokenBindings.push({
          kind: "table",
          label: t.label,
          targetPath: `${t.source.scope}:${t.source.fileRelPath}`,
        });
      } else if (fileVersion(abs) !== t.source.sourceVersion) {
        staleBindings.push({
          kind: "table",
          label: t.label,
          targetPath: `${t.source.scope}:${t.source.fileRelPath}`,
        });
      }
    }
    for (const fig of bindings.figures) {
      const base = fig.source.scope === "code" ? codeDir : paperDir;
      const abs = base
        ? (() => {
            try {
              return resolveUnder(base, fig.source.fileRelPath);
            } catch {
              return "";
            }
          })()
        : "";
      if (!abs || !existsSync(abs) || !statSync(abs).isFile()) {
        brokenBindings.push({
          kind: "figure",
          label: fig.label || fig.figureRelPath,
          targetPath: `${fig.source.scope}:${fig.source.fileRelPath}`,
        });
      } else if (fileVersion(abs) !== fig.source.sourceVersion) {
        staleBindings.push({
          kind: "figure",
          label: fig.label || fig.figureRelPath,
          targetPath: `${fig.source.scope}:${fig.source.fileRelPath}`,
        });
      }
    }
  } catch {}

  const codeSyncCandidates: CodeToPaperSyncCandidate[] = [];
  const seenSyncKey = new Set<string>();

  try {
    const lineageFile = resolveUnder(paperDir, ".paper-assistant/script-lineage.json", true);
    if (existsSync(lineageFile)) {
      const lineage = JSON.parse(readFileSync(lineageFile, "utf8")) as {
        links?: Array<{
          label: string;
          scriptRelPath: string;
          scriptScope: "paper" | "code";
          workingDirScope: "paper" | "code";
          outputFiles?: string[];
          lastRun?: { scriptSha256?: string };
        }>;
      };
      for (const link of lineage.links || []) {
        const sBase = link.scriptScope === "code" ? codeDir : paperDir;
        const sAbs = sBase
          ? (() => {
              try {
                return resolveUnder(sBase, link.scriptRelPath);
              } catch {
                return "";
              }
            })()
          : "";
        if (!sAbs || !existsSync(sAbs) || !statSync(sAbs).isFile()) {
          brokenBindings.push({
            kind: "script",
            label: link.label,
            targetPath: `${link.scriptScope}:${link.scriptRelPath}`,
          });
        } else if (link.lastRun?.scriptSha256) {
          const curSha = createHash("sha256").update(readFileSync(sAbs)).digest("hex");
          if (curSha !== link.lastRun.scriptSha256) {
            staleBindings.push({
              kind: "script",
              label: link.label,
              targetPath: `${link.scriptScope}:${link.scriptRelPath}`,
            });
          }
        }
        if (codeDir && link.workingDirScope === "code") {
          for (const outRel of link.outputFiles || []) {
            if (outRel.startsWith("paper:")) continue;
            const cleanCodeRel = outRel.replace(/^code:/, "");
            try {
              const cAbs = resolveUnder(codeDir, cleanCodeRel);
              if (!existsSync(cAbs) || !statSync(cAbs).isFile()) continue;
              const matchPaper =
                paperLowerMap.get(cleanCodeRel.toLowerCase()) ||
                paperFiles.find(
                  (pf) =>
                    path.posix.basename(pf).toLowerCase() === path.posix.basename(cleanCodeRel).toLowerCase(),
                );
              const targetPaperRel =
                matchPaper ||
                (classifyWorkspaceFilePool(cleanCodeRel) === "figure"
                  ? `figures/${path.posix.basename(cleanCodeRel)}`
                  : `data/${path.posix.basename(cleanCodeRel)}`);
              const pAbs = resolveUnder(paperDir, targetPaperRel);
              const cSha = fileVersion(cAbs)!;
              const pSha = existsSync(pAbs) && statSync(pAbs).isFile() ? fileVersion(pAbs) : null;
              if (cSha !== pSha && !seenSyncKey.has(`${cleanCodeRel}->${targetPaperRel}`)) {
                seenSyncKey.add(`${cleanCodeRel}->${targetPaperRel}`);
                codeSyncCandidates.push({
                  codeRelPath: cleanCodeRel,
                  paperRelPath: targetPaperRel,
                  pool: classifyWorkspaceFilePool(cleanCodeRel),
                  reason: "linked_script_output",
                  codeSha256: cSha,
                  paperSha256: pSha,
                });
              }
            } catch {}
          }
        }
      }
    }
  } catch {}

  if (codeDir && existsSync(codeDir)) {
    const paperByBasename = new Map<string, string[]>();
    for (const pf of paperFiles) {
      const pool = paperPoolByFile.get(pf);
      if (pool !== "figure" && pool !== "data" && pool !== "table") continue;
      const bn = path.posix.basename(pf).toLowerCase();
      const arr = paperByBasename.get(bn) ?? [];
      arr.push(pf);
      paperByBasename.set(bn, arr);
    }
    for (const cf of codeFiles) {
      const bn = path.posix.basename(cf).toLowerCase();
      const matches = paperByBasename.get(bn);
      if (!matches || matches.length !== 1) continue;
      const pf = matches[0];
      if (seenSyncKey.has(`${cf}->${pf}`)) continue;
      try {
        const cAbs = resolveUnder(codeDir, cf);
        const pAbs = resolveUnder(paperDir, pf);
        if (statSync(cAbs).size > 32 * 1024 * 1024) continue;
        const cSha = fileVersion(cAbs)!;
        const pSha = fileVersion(pAbs);
        if (cSha !== pSha) {
          seenSyncKey.add(`${cf}->${pf}`);
          codeSyncCandidates.push({
            codeRelPath: cf,
            paperRelPath: pf,
            pool: paperPoolByFile.get(pf) ?? "other",
            reason: "matching_filename_changed",
            codeSha256: cSha,
            paperSha256: pSha,
          });
        }
      } catch {}
    }
  }

  let backupTotalCount = 0;
  let backupTotalBytes = 0;
  const bRoot = getBackupsRoot(paperDir, false);
  if (existsSync(bRoot) && lstatSync(bRoot).isDirectory()) {
    const bDirs = readdirSync(bRoot, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && !d.isSymbolicLink() && BACKUP_ID_RE.test(d.name),
    );
    backupTotalCount = bDirs.length;
    for (const d of bDirs) backupTotalBytes += calcDirBytes(path.join(bRoot, d.name));
  }

  return {
    entryTex: resolvedEntry,
    paperCounts,
    codeCounts,
    missingFigures,
    unreferencedFigures,
    missingTexInputs,
    unreferencedTables,
    brokenBindings,
    staleBindings,
    codeSyncCandidates: codeSyncCandidates.slice(0, 40),
    backupSummary: { totalCount: backupTotalCount, totalBytes: backupTotalBytes },
  };
}
