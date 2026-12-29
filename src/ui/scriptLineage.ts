import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { AppError, fileVersion, resolveUnder, withFileLocks, writeJson } from "../lib/files.js";
import { recordExternalPaperBackup } from "./backupManager.js";
import { walkFiles } from "./paperTree.js";

const execFileAsync = promisify(execFile);

export type ScriptRuntimeKind = "python" | "r" | "quarto" | "notebook";

export interface DiscoveredScriptInfo {
  relPath: string;
  scope: "paper" | "code";
  runtime: ScriptRuntimeKind;
  sha256: string;
  detectedSeeds: string[];
  detectedReadPaths: string[];
  detectedWritePaths: string[];
  hasExternalPathCue: boolean;
  hasNetworkCue: boolean;
  autoExecuted: false;
}

export interface ArtifactSnapshotRecord {
  relPath: string;
  exists: boolean;
  byteSize: number;
  sha256: string;
  kind: "csv_tsv" | "json" | "png" | "svg" | "pdf" | "text" | "binary";
  pngMeta?: { width: number; height: number; bitDepth: number; colorType: number };
  pdfNormalizedSha256?: string;
  svgNormalizedSha256?: string;
  textPreview?: string;
}

export interface ArtifactComparisonResult {
  relPath: string;
  status:
    | "identical"
    | "metadata_only_diff"
    | "numeric_or_text_diff"
    | "image_changed"
    | "new_artifact"
    | "missing_artifact";
  explanation: string;
  previousSha256?: string;
  currentSha256?: string;
  numericDeltaSummary?: string;
}

export interface ScriptRunRecord {
  runId: string;
  startedAt: number;
  finishedAt: number;
  exitCode: number;
  runtimeCommand: string;
  runtimeVersion: string;
  scriptSha256: string;
  gitCommit: string | null;
  seed: string | null;
  inputHashes: Record<string, string>;
  outputs: ArtifactSnapshotRecord[];
  comparisons: ArtifactComparisonResult[];
  backupId?: string;
  stdoutTail: string;
  stderrTail: string;
}

export interface LinkedResearchScript {
  linkId: string;
  label: string;
  scriptRelPath: string;
  scriptScope: "paper" | "code";
  runtime: ScriptRuntimeKind;
  workingDirScope: "paper" | "code";
  inputFiles: string[];
  outputFiles: string[];
  linkedLabels: string[]; // e.g. ["tab:main", "fig:auc"]
  randomSeed: string;
  autoRunAllowed: false;
  lastRun?: ScriptRunRecord;
  history: ScriptRunRecord[];
  updatedAt: number;
}

export interface StoredScriptLineageFile {
  schemaVersion: 1;
  updatedAt: number;
  links: LinkedResearchScript[];
}

export interface ScriptExecutionScopePreview {
  linkId: string;
  scriptRelPath: string;
  scriptScope: "paper" | "code";
  scriptSha256: string;
  runtime: ScriptRuntimeKind;
  workingDirAbs: string;
  randomSeed: string;
  declaredInputs: Array<{ relPath: string; exists: boolean; sha256: string | null }>;
  declaredOutputs: Array<{ relPath: string; exists: boolean; sha256: string | null }>;
  staticWriteTargets: string[];
  externalPathWarnings: string[];
  networkWarnings: string[];
  gitCommit: string | null;
  requiresExplicitConfirmation: true;
  autoExecuted: false;
}

function lineagePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/script-lineage.json", true);
}

function resolveScopedArtifactPath(
  rawSpec: string,
  defaultScope: "paper" | "code",
  paperDir: string,
  codeDir?: string,
): { absPath: string; scope: "paper" | "code"; innerRel: string; rawSpec: string } {
  const trimmed = rawSpec.trim().replace(/\\/g, "/");
  let scope: "paper" | "code" = defaultScope;
  let innerRel = trimmed;
  if (/^paper:/i.test(trimmed)) {
    scope = "paper";
    innerRel = trimmed.slice(6).trim();
  } else if (/^code:/i.test(trimmed)) {
    scope = "code";
    innerRel = trimmed.slice(5).trim();
  }
  const baseDir = scope === "code" ? codeDir : paperDir;
  if (!baseDir) {
    throw new AppError(400, `产物路径 "${rawSpec}" 指向关联代码目录，但当前工作区尚未配置 codeDir`);
  }
  return {
    absPath: resolveUnder(baseDir, innerRel),
    scope,
    innerRel,
    rawSpec: trimmed,
  };
}

function detectRuntimeFromExt(relPath: string): ScriptRuntimeKind | null {
  if (/\.py$/i.test(relPath)) return "python";
  if (/\.r$/i.test(relPath)) return "r";
  if (/\.qmd$/i.test(relPath)) return "quarto";
  if (/\.ipynb$/i.test(relPath)) return "notebook";
  return null;
}

function extractSourceTextForScan(absPath: string, runtime: ScriptRuntimeKind): string {
  const raw = readFileSync(absPath, "utf8");
  if (runtime !== "notebook") return raw;
  try {
    const nb = JSON.parse(raw) as { cells?: Array<{ cell_type?: string; source?: string[] | string }> };
    return (nb.cells || [])
      .filter((c) => c.cell_type === "code")
      .map((c) => (Array.isArray(c.source) ? c.source.join("") : String(c.source || "")))
      .join("\n");
  } catch {
    return raw;
  }
}

function analyzeScriptStaticScope(code: string): {
  detectedSeeds: string[];
  detectedReadPaths: string[];
  detectedWritePaths: string[];
  hasExternalPathCue: boolean;
  hasNetworkCue: boolean;
} {
  const seeds = new Set<string>();
  for (const m of code.matchAll(
    /(?:random\.seed|np\.random\.seed|torch\.manual_seed|set\.seed)\s*\(\s*([^)\n]+)\s*\)/g,
  )) {
    seeds.add(m[1].trim());
  }
  for (const m of code.matchAll(/\b(?:RANDOM_)?SEED\s*=\s*([0-9]+)/gi)) {
    seeds.add(m[1]);
  }

  const reads = new Set<string>();
  const writes = new Set<string>();
  for (const m of code.matchAll(/(?:read_csv|read_excel|read\.csv|read_tsv|open)\s*\(\s*["']([^"']+)["']/g)) {
    reads.add(m[1]);
  }
  for (const m of code.matchAll(
    /(?:to_csv|savefig|write\.csv|write_csv|ggsave|writeFileSync|write_text|dump)\s*\(\s*["']([^"']+)["']/g,
  )) {
    writes.add(m[1]);
  }
  for (const m of code.matchAll(/open\s*\(\s*["']([^"']+)["']\s*,\s*["'](?:w|a|wb|ab|x)/g)) {
    writes.add(m[1]);
  }

  const allPaths = [...reads, ...writes];
  const hasExternalPathCue =
    allPaths.some((p) => p.includes("..") || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/")) ||
    /\b(?:shutil\.rmtree|os\.remove|unlink\(|rm\s+-rf)\b/.test(code);
  const hasNetworkCue = /\b(?:requests\.|urllib\.request|http\.client|fetch\(|curl|wget|httr::)\b/.test(code);

  return {
    detectedSeeds: [...seeds],
    detectedReadPaths: [...reads].slice(0, 20),
    detectedWritePaths: [...writes].slice(0, 20),
    hasExternalPathCue,
    hasNetworkCue,
  };
}

/**
 * Discovers Python, R, Quarto, and Jupyter Notebook scripts strictly READ-ONLY.
 * Importing or opening a project NEVER auto-executes any code!
 */
export function discoverResearchScripts(paperDir: string, codeDir?: string): DiscoveredScriptInfo[] {
  const found: DiscoveredScriptInfo[] = [];
  const scanDir = (baseDir: string, scope: "paper" | "code") => {
    if (!baseDir || !existsSync(baseDir)) return;
    const files = walkFiles(baseDir);
    for (const rel of files) {
      const runtime = detectRuntimeFromExt(rel);
      if (!runtime) continue;
      if (/^(?:tmp|exports|corpora|\.paper-assistant|\.git|node_modules)\//i.test(rel)) continue;
      try {
        const abs = resolveUnder(baseDir, rel);
        if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 4 * 1024 * 1024) continue;
        const buf = readFileSync(abs);
        const sha256 = createHash("sha256").update(buf).digest("hex");
        const code = extractSourceTextForScan(abs, runtime);
        const scanned = analyzeScriptStaticScope(code);
        found.push({
          relPath: rel,
          scope,
          runtime,
          sha256,
          ...scanned,
          autoExecuted: false,
        });
      } catch {
        // Ignore unreadable script files during discovery
      }
    }
  };
  scanDir(paperDir, "paper");
  if (codeDir) scanDir(codeDir, "code");
  return found;
}

export function loadScriptLineageStore(paperDir: string): StoredScriptLineageFile {
  const fp = lineagePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, updatedAt: 0, links: [] };
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    links: Array.isArray(parsed?.links) ? parsed.links : [],
  };
}

export function restoreScriptLineageFromBackup(paperDir: string): {
  ok: true;
  store: StoredScriptLineageFile;
} {
  const fp = lineagePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到脚本关联配置备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, store: loadScriptLineageStore(paperDir) };
  });
}

export function saveScriptLink(params: {
  paperDir: string;
  codeDir?: string;
  ifUpdatedAt?: number;
  linkId?: string;
  label: string;
  scriptRelPath: string;
  scriptScope?: "paper" | "code";
  workingDirScope?: "paper" | "code";
  inputFiles?: string[];
  outputFiles?: string[];
  linkedLabels?: string[];
  randomSeed?: string;
  deleteLinkId?: string;
}): { ok: true; linkId: string; updatedAt: number; store: StoredScriptLineageFile } {
  const fp = lineagePath(params.paperDir);
  return withFileLocks([fp], () => {
    const store = loadScriptLineageStore(params.paperDir);
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "脚本关联配置已被其他操作更新，请刷新后重试");
    }
    if (params.deleteLinkId) {
      const updatedAt = Math.max(Date.now(), store.updatedAt + 1);
      const next: StoredScriptLineageFile = {
        schemaVersion: 1,
        updatedAt,
        links: store.links.filter((l) => l.linkId !== params.deleteLinkId),
      };
      writeJson(fp, next);
      return { ok: true, linkId: params.deleteLinkId, updatedAt, store: next };
    }

    const scope = params.scriptScope === "code" ? "code" : "paper";
    const baseDir = scope === "code" ? params.codeDir : params.paperDir;
    if (!baseDir) throw new AppError(400, "尚未配置关联代码目录");
    const rel = params.scriptRelPath.trim().replace(/\\/g, "/");
    const runtime = detectRuntimeFromExt(rel);
    if (!runtime) throw new AppError(400, "仅支持关联 .py / .R / .qmd / .ipynb 数据与制图脚本");
    const abs = resolveUnder(baseDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new AppError(404, `找不到脚本文件: ${rel}`);
    }

    const updatedAt = Math.max(Date.now(), store.updatedAt + 1);
    const links = structuredClone(store.links);
    let existing = params.linkId ? links.find((l) => l.linkId === params.linkId) : undefined;
    const linkId = existing?.linkId || `scr-${randomUUID().slice(0, 8)}`;

    const cleanList = (arr?: string[]) => [
      ...new Set((arr || []).map((s) => s.trim().replace(/\\/g, "/")).filter(Boolean)),
    ];

    const record: LinkedResearchScript = {
      linkId,
      label: params.label.trim() || path.basename(rel),
      scriptRelPath: rel,
      scriptScope: scope,
      runtime,
      workingDirScope: params.workingDirScope === "code" && params.codeDir ? "code" : "paper",
      inputFiles: cleanList(params.inputFiles),
      outputFiles: cleanList(params.outputFiles),
      linkedLabels: cleanList(params.linkedLabels),
      randomSeed: (params.randomSeed ?? "").trim(),
      autoRunAllowed: false,
      lastRun: existing?.lastRun,
      history: existing?.history ?? [],
      updatedAt,
    };

    const nextLinks = existing ? links.map((l) => (l.linkId === linkId ? record : l)) : [...links, record];
    const nextStore: StoredScriptLineageFile = { schemaVersion: 1, updatedAt, links: nextLinks };
    writeJson(fp, nextStore);
    return { ok: true, linkId, updatedAt, store: nextStore };
  });
}

async function getGitCommitIfPresent(dirPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--short=10", "HEAD"], {
      cwd: dirPath,
      timeout: 3000,
      windowsHide: true,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function previewScriptExecutionScope(params: {
  paperDir: string;
  codeDir?: string;
  linkId: string;
}): Promise<ScriptExecutionScopePreview> {
  const store = loadScriptLineageStore(params.paperDir);
  const link = store.links.find((l) => l.linkId === params.linkId);
  if (!link) throw new AppError(404, `找不到已关联的脚本记录 (${params.linkId})`);

  const scriptBase = link.scriptScope === "code" ? params.codeDir : params.paperDir;
  if (!scriptBase) throw new AppError(400, "缺少关联代码目录");
  const scriptAbs = resolveUnder(scriptBase, link.scriptRelPath);
  if (!existsSync(scriptAbs)) throw new AppError(404, `脚本文件已不存在: ${link.scriptRelPath}`);
  const scriptSha256 = createHash("sha256").update(readFileSync(scriptAbs)).digest("hex");

  const workScope: "paper" | "code" = link.workingDirScope === "code" && params.codeDir ? "code" : "paper";
  const workDir = workScope === "code" ? params.codeDir! : params.paperDir;
  const code = extractSourceTextForScan(scriptAbs, link.runtime);
  const scanned = analyzeScriptStaticScope(code);

  const hashList = (files: string[]) =>
    files.map((relPath) => {
      const resolvedTarget = resolveScopedArtifactPath(relPath, workScope, params.paperDir, params.codeDir);
      const abs = resolvedTarget.absPath;
      const exists = existsSync(abs) && statSync(abs).isFile();
      return {
        relPath,
        exists,
        sha256: exists ? createHash("sha256").update(readFileSync(abs)).digest("hex") : null,
      };
    });

  const externalPathWarnings: string[] = [];
  if (scanned.hasExternalPathCue) {
    externalPathWarnings.push(
      "静态扫描检测到父目录引用 (..)、绝对路径或删除命令，执行前请人工核对脚本读写范围",
    );
  }
  const networkWarnings: string[] = [];
  if (scanned.hasNetworkCue) {
    networkWarnings.push("静态扫描检测到网络请求调用，离线环境或复现运行时可能受影响");
  }

  const gitCommit = await getGitCommitIfPresent(scriptBase);

  return {
    linkId: link.linkId,
    scriptRelPath: link.scriptRelPath,
    scriptScope: link.scriptScope,
    scriptSha256,
    runtime: link.runtime,
    workingDirAbs: workDir,
    randomSeed: link.randomSeed || scanned.detectedSeeds[0] || "",
    declaredInputs: hashList(link.inputFiles),
    declaredOutputs: hashList(link.outputFiles),
    staticWriteTargets: scanned.detectedWritePaths,
    externalPathWarnings,
    networkWarnings,
    gitCommit,
    requiresExplicitConfirmation: true,
    autoExecuted: false,
  };
}

function readPngHeader(buf: Buffer): ArtifactSnapshotRecord["pngMeta"] | undefined {
  if (buf.length < 26) return undefined;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf.toString("ascii", 12, 16) !== "IHDR"
  ) {
    return undefined;
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

function snapshotArtifactResolved(abs: string, relPath: string): ArtifactSnapshotRecord {
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { relPath, exists: false, byteSize: 0, sha256: "", kind: "binary" };
  }
  const buf = readFileSync(abs);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const lower = relPath.toLowerCase();

  if (lower.endsWith(".png")) {
    return { relPath, exists: true, byteSize: buf.length, sha256, kind: "png", pngMeta: readPngHeader(buf) };
  }
  if (lower.endsWith(".svg")) {
    const normalized = buf
      .toString("utf8")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\b(?:id|clip-path)="[^"]*"/g, "");
    return {
      relPath,
      exists: true,
      byteSize: buf.length,
      sha256,
      kind: "svg",
      svgNormalizedSha256: createHash("sha256").update(normalized).digest("hex"),
      textPreview: buf.toString("utf8").slice(0, 600),
    };
  }
  if (lower.endsWith(".pdf")) {
    // Strip volatile PDF /CreationDate, /ModDate, /ID metadata so real graphic changes can be separated from timestamps!
    const stripped = buf
      .toString("latin1")
      .replace(/\/(?:CreationDate|ModDate)\s*\([^)]*\)/g, "")
      .replace(/\/ID\s*\[[^\]]*\]/g, "");
    return {
      relPath,
      exists: true,
      byteSize: buf.length,
      sha256,
      kind: "pdf",
      pdfNormalizedSha256: createHash("sha256").update(stripped, "latin1").digest("hex"),
    };
  }
  if (lower.endsWith(".csv") || lower.endsWith(".tsv")) {
    return {
      relPath,
      exists: true,
      byteSize: buf.length,
      sha256,
      kind: "csv_tsv",
      textPreview: buf.toString("utf8").slice(0, 4000),
    };
  }
  if (lower.endsWith(".json")) {
    return {
      relPath,
      exists: true,
      byteSize: buf.length,
      sha256,
      kind: "json",
      textPreview: buf.toString("utf8").slice(0, 4000),
    };
  }
  if (/\.(?:tex|txt|md)$/i.test(lower)) {
    return {
      relPath,
      exists: true,
      byteSize: buf.length,
      sha256,
      kind: "text",
      textPreview: buf.toString("utf8").slice(0, 4000),
    };
  }
  return { relPath, exists: true, byteSize: buf.length, sha256, kind: "binary" };
}

export function compareArtifactSnapshots(
  prev: ArtifactSnapshotRecord | undefined,
  curr: ArtifactSnapshotRecord,
): ArtifactComparisonResult {
  if (!curr.exists) {
    return {
      relPath: curr.relPath,
      status: "missing_artifact",
      explanation: `本次运行后未生成预期产物 ${curr.relPath}`,
      previousSha256: prev?.sha256,
    };
  }
  if (!prev || !prev.exists) {
    return {
      relPath: curr.relPath,
      status: "new_artifact",
      explanation: `首次记录产物 ${curr.relPath}（${curr.byteSize} 字节）`,
      currentSha256: curr.sha256,
    };
  }
  if (prev.sha256 === curr.sha256) {
    return {
      relPath: curr.relPath,
      status: "identical",
      explanation: "逐字节完全一致（SHA-256 相同，完全复现）",
      previousSha256: prev.sha256,
      currentSha256: curr.sha256,
    };
  }
  if (
    curr.kind === "pdf" &&
    prev.pdfNormalizedSha256 &&
    prev.pdfNormalizedSha256 === curr.pdfNormalizedSha256
  ) {
    return {
      relPath: curr.relPath,
      status: "metadata_only_diff",
      explanation: "PDF 内容流一致，仅时间戳/文档 ID 元数据不同（可判定为图形复现一致）",
      previousSha256: prev.sha256,
      currentSha256: curr.sha256,
    };
  }
  if (
    curr.kind === "svg" &&
    prev.svgNormalizedSha256 &&
    prev.svgNormalizedSha256 === curr.svgNormalizedSha256
  ) {
    return {
      relPath: curr.relPath,
      status: "metadata_only_diff",
      explanation: "SVG 矢量路径一致，仅内部自动生成 ID 或注释存在差异",
      previousSha256: prev.sha256,
      currentSha256: curr.sha256,
    };
  }
  if (curr.kind === "png") {
    const p = prev.pngMeta;
    const c = curr.pngMeta;
    const dimChanged = p && c && (p.width !== c.width || p.height !== c.height);
    const dimText =
      p && c
        ? dimChanged
          ? `图像像素尺寸由 ${p.width}×${p.height} 变为 ${c.width}×${c.height}`
          : `图像尺寸保持 ${c.width}×${c.height}，但像素内容或编码字节变化 (${prev.byteSize} → ${curr.byteSize} B)`
        : `PNG 文件字节变化 (${prev.byteSize} → ${curr.byteSize} B)`;
    return {
      relPath: curr.relPath,
      status: "image_changed",
      explanation: dimText,
      previousSha256: prev.sha256,
      currentSha256: curr.sha256,
    };
  }
  if (curr.kind === "pdf" || curr.kind === "svg") {
    return {
      relPath: curr.relPath,
      status: "image_changed",
      explanation: `${curr.kind.toUpperCase()} 图形内容已变化（体积 ${prev.byteSize} → ${curr.byteSize} 字节），请检查数据变化或随机种子`,
      previousSha256: prev.sha256,
      currentSha256: curr.sha256,
    };
  }

  // Numeric/text diff summary for CSV/TSV/JSON/text
  const oldLines = (prev.textPreview || "").replace(/\r\n?/g, "\n").split("\n");
  const newLines = (curr.textPreview || "").replace(/\r\n?/g, "\n").split("\n");
  let firstDiffLine = -1;
  const maxLines = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLines; i++) {
    if ((oldLines[i] ?? "") !== (newLines[i] ?? "")) {
      firstDiffLine = i + 1;
      break;
    }
  }
  const numericDeltaSummary =
    firstDiffLine > 0
      ? `首处差异位于第 ${firstDiffLine} 行：旧 "${(oldLines[firstDiffLine - 1] ?? "").slice(0, 80)}" → 新 "${(newLines[firstDiffLine - 1] ?? "").slice(0, 80)}"`
      : `文本字节变化 (${prev.byteSize} → ${curr.byteSize} B)`;
  return {
    relPath: curr.relPath,
    status: "numeric_or_text_diff",
    explanation: `数据结果已变化：${numericDeltaSummary}`,
    previousSha256: prev.sha256,
    currentSha256: curr.sha256,
    numericDeltaSummary,
  };
}

async function resolveRuntimeCommand(runtime: ScriptRuntimeKind): Promise<{
  cmd: string;
  prefixArgs: string[];
  versionText: string;
}> {
  if (runtime === "python" || runtime === "notebook") {
    for (const [cmd, prefixArgs] of [
      ["py", ["-3.13"]],
      ["py", ["-3"]],
      ["python", []],
      ["python3", []],
    ] as Array<[string, string[]]>) {
      try {
        const { stdout, stderr } = await execFileAsync(cmd, [...prefixArgs, "--version"], {
          timeout: 5000,
          windowsHide: true,
        });
        return { cmd, prefixArgs, versionText: (stdout || stderr).trim() };
      } catch {
        // Try next candidate
      }
    }
    throw new AppError(422, "本机未找到可用的 Python 运行环境（py / python / python3）");
  }
  if (runtime === "r") {
    try {
      const { stdout, stderr } = await execFileAsync("Rscript", ["--version"], {
        timeout: 5000,
        windowsHide: true,
      });
      return { cmd: "Rscript", prefixArgs: [], versionText: (stdout || stderr).trim() };
    } catch {
      throw new AppError(422, "本机未找到 Rscript 运行环境");
    }
  }
  try {
    const { stdout } = await execFileAsync("quarto", ["--version"], {
      timeout: 5000,
      windowsHide: true,
    });
    return { cmd: "quarto", prefixArgs: ["render"], versionText: `Quarto ${stdout.trim()}` };
  } catch {
    throw new AppError(422, "本机未找到 Quarto CLI 运行环境");
  }
}

/**
 * Executes an explicitly user-confirmed linked script in its designated workspace directory,
 * passing deterministic seed env variables, capturing runtime/code/input provenance,
 * and explaining every output artifact difference vs the previous recorded run.
 */
export async function executeLinkedScriptAndCompare(params: {
  paperDir: string;
  codeDir?: string;
  linkId: string;
  explicitUserConfirm: boolean;
  seedOverride?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: true;
  run: ScriptRunRecord;
  link: LinkedResearchScript;
}> {
  if (params.explicitUserConfirm !== true) {
    throw new AppError(400, "出于安全保护，禁止自动执行脚本；必须先预览读写范围并由用户明确确认后运行");
  }
  if (params.signal?.aborted) throw new AppError(499, "脚本运行已取消");

  const store = loadScriptLineageStore(params.paperDir);
  const link = store.links.find((l) => l.linkId === params.linkId);
  if (!link) throw new AppError(404, `找不到已关联的脚本记录 (${params.linkId})`);

  const scriptBase = link.scriptScope === "code" ? params.codeDir : params.paperDir;
  if (!scriptBase) throw new AppError(400, "缺少脚本所在目录");
  const scriptAbs = resolveUnder(scriptBase, link.scriptRelPath);
  if (!existsSync(scriptAbs)) throw new AppError(404, `找不到脚本文件: ${link.scriptRelPath}`);
  const workScope: "paper" | "code" = link.workingDirScope === "code" && params.codeDir ? "code" : "paper";
  const workDir = workScope === "code" ? params.codeDir! : params.paperDir;

  const resolvedOutputs = link.outputFiles.map((rel) =>
    resolveScopedArtifactPath(rel, workScope, params.paperDir, params.codeDir),
  );
  const preRunPaperSnapshots = resolvedOutputs
    .filter((o) => o.scope === "paper")
    .map((o) => {
      const exists = existsSync(o.absPath) && statSync(o.absPath).isFile();
      return {
        absPath: o.absPath,
        beforeVersion: exists ? fileVersion(o.absPath) : null,
        beforeBytes: exists && statSync(o.absPath).size <= 64 * 1024 * 1024 ? readFileSync(o.absPath) : null,
      };
    });

  const prevSnapshots = new Map<string, ArtifactSnapshotRecord>();
  for (const out of link.lastRun?.outputs || []) prevSnapshots.set(out.relPath, out);
  for (const o of resolvedOutputs) {
    if (!prevSnapshots.has(o.rawSpec)) {
      const existingOnDisk = snapshotArtifactResolved(o.absPath, o.rawSpec);
      if (existingOnDisk.exists) prevSnapshots.set(o.rawSpec, existingOnDisk);
    }
  }

  const inputHashes: Record<string, string> = {};
  for (const rel of link.inputFiles) {
    const resolvedInput = resolveScopedArtifactPath(rel, workScope, params.paperDir, params.codeDir);
    inputHashes[rel] = existsSync(resolvedInput.absPath)
      ? createHash("sha256").update(readFileSync(resolvedInput.absPath)).digest("hex")
      : "MISSING";
  }

  const scriptSha256 = createHash("sha256").update(readFileSync(scriptAbs)).digest("hex");
  const gitCommit = await getGitCommitIfPresent(scriptBase);
  const resolved = await resolveRuntimeCommand(link.runtime);
  const seed = (params.seedOverride ?? link.randomSeed ?? "").trim();
  const validPythonHashSeed = seed === "random" || (/^\d+$/.test(seed) && Number(seed) <= 4294967295);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PA_PAPER_DIR: params.paperDir,
    ...(params.codeDir ? { PA_CODE_DIR: params.codeDir } : {}),
    ...(seed ? { PA_SEED: seed } : {}),
    ...(validPythonHashSeed ? { PYTHONHASHSEED: seed } : {}),
  };

  let runArgs: string[];
  if (link.runtime === "notebook") {
    // Execute code cells sequentially in Python without needing Jupyter kernel daemon
    const runner = [
      "import json, os, sys",
      "sys.path.insert(0, os.path.dirname(os.path.abspath(sys.argv[1])))",
      "with open(sys.argv[1], encoding='utf-8') as _f:",
      "    nb = json.load(_f)",
      "ns = {'__name__': '__main__', '__file__': sys.argv[1]}",
      "for c in nb.get('cells', []):",
      "    if c.get('cell_type') == 'code':",
      "        src = c.get('source') or []",
      "        exec(src if isinstance(src, str) else ''.join(src), ns)",
    ].join("\n");
    runArgs = [...resolved.prefixArgs, "-c", runner, scriptAbs];
  } else {
    runArgs = [...resolved.prefixArgs, scriptAbs];
  }

  const startedAt = Date.now();
  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  try {
    const res = await execFileAsync(resolved.cmd, runArgs, {
      cwd: workDir,
      env,
      timeout: Math.max(2000, Math.min(120_000, params.timeoutMs ?? 60_000)),
      maxBuffer: 8 * 1024 * 1024,
      signal: params.signal,
      windowsHide: true,
    });
    stdout = res.stdout || "";
    stderr = res.stderr || "";
  } catch (err: unknown) {
    if (params.signal?.aborted) throw new AppError(499, "脚本运行已取消");
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    exitCode = typeof e.code === "number" ? e.code : 1;
    stdout = e.stdout || "";
    stderr = e.stderr || e.message || String(err);
  }
  const finishedAt = Date.now();

  const backupId = recordExternalPaperBackup({
    paperDir: params.paperDir,
    reason: `脚本运行覆盖前备份: ${link.label} (${link.scriptRelPath})`,
    snapshots: preRunPaperSnapshots,
  });

  const outputs = resolvedOutputs.map((o) => snapshotArtifactResolved(o.absPath, o.rawSpec));
  const comparisons = outputs.map((curr) => compareArtifactSnapshots(prevSnapshots.get(curr.relPath), curr));

  const runRecord: ScriptRunRecord = {
    runId: `run-${randomUUID().slice(0, 8)}`,
    startedAt,
    finishedAt,
    exitCode,
    runtimeCommand: `${resolved.cmd} ${resolved.prefixArgs.join(" ")}`.trim(),
    runtimeVersion: resolved.versionText,
    scriptSha256,
    gitCommit,
    seed: seed || null,
    inputHashes,
    outputs,
    comparisons,
    ...(backupId ? { backupId } : {}),
    stdoutTail: stdout.slice(-2000),
    stderrTail: stderr.slice(-2000),
  };

  const fp = lineagePath(params.paperDir);
  const updatedLink = withFileLocks([fp], () => {
    const latest = loadScriptLineageStore(params.paperDir);
    const updatedAt = Math.max(Date.now(), latest.updatedAt + 1);
    const nextLinks = latest.links.map((l) =>
      l.linkId === link.linkId
        ? {
            ...l,
            lastRun: runRecord,
            history: [...l.history.slice(-19), runRecord],
            updatedAt,
          }
        : l,
    );
    writeJson(fp, { schemaVersion: 1, updatedAt, links: nextLinks });
    return nextLinks.find((l) => l.linkId === link.linkId)!;
  });

  return { ok: true, run: runRecord, link: updatedLink };
}

export function evaluateScriptLineageStaleness(
  paperDir: string,
  codeDir?: string,
): Record<string, { isStale: boolean; reasons: string[] }> {
  const store = loadScriptLineageStore(paperDir);
  const out: Record<string, { isStale: boolean; reasons: string[] }> = {};
  for (const link of store.links) {
    const reasons: string[] = [];
    const sBase = link.scriptScope === "code" ? codeDir : paperDir;
    if (!sBase) {
      reasons.push("缺少关联代码目录 (codeDir)");
    } else {
      try {
        const sAbs = resolveUnder(sBase, link.scriptRelPath);
        if (!existsSync(sAbs) || !statSync(sAbs).isFile()) {
          reasons.push(`脚本文件缺失: ${link.scriptRelPath}`);
        } else if (link.lastRun?.scriptSha256) {
          const curSha = createHash("sha256").update(readFileSync(sAbs)).digest("hex");
          if (curSha !== link.lastRun.scriptSha256) reasons.push("脚本源码自上次运行后已修改");
        }
      } catch {
        reasons.push(`脚本路径不可访问: ${link.scriptRelPath}`);
      }
    }
    if (link.lastRun?.inputHashes) {
      const workScope: "paper" | "code" = link.workingDirScope === "code" && codeDir ? "code" : "paper";
      for (const [inp, prevSha] of Object.entries(link.lastRun.inputHashes)) {
        try {
          const resInp = resolveScopedArtifactPath(inp, workScope, paperDir, codeDir);
          const curSha =
            existsSync(resInp.absPath) && statSync(resInp.absPath).isFile()
              ? createHash("sha256").update(readFileSync(resInp.absPath)).digest("hex")
              : "MISSING";
          if (curSha !== prevSha) reasons.push(`输入数据 ${inp} 已更新`);
        } catch {
          reasons.push(`输入数据 ${inp} 无法读取`);
        }
      }
    }
    out[link.linkId] = { isStale: reasons.length > 0, reasons };
  }
  return out;
}
