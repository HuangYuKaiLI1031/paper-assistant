import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AppError,
  ensurePaperTmp,
  fileVersion,
  inside,
  resolveUnder,
  versionOf,
  withFileLocks,
  writeJson,
} from "../lib/files.js";
import { compileLatex, type CompileLatexInput } from "../tools/compileLatex.js";
import {
  evaluateVenueSubmissionRules,
  getJournalById,
  loadPaperProjectConfig,
  type JournalProfile,
  type SubmissionArticleType,
  type SubmissionStage,
  type VenueReviewModel,
} from "./configManager.js";
import {
  dependencyGraph,
  entryFor,
  isManuscript,
  maskTex,
  redactTexComments,
  walkFiles,
} from "./paperTree.js";
import { extractPdfLayout } from "./pdfInteractive.js";

export type BundleFileRole = "tex" | "style" | "figure" | "bibliography" | "bbl" | "supplementary";

export interface BundleIncludedFile {
  relPath: string;
  role: BundleFileRole;
  sourceSha256: string;
  packagedSha256?: string;
  bytes: number;
  commentsRedacted?: number;
}

export interface BundleExcludedItem {
  relPath: string;
  reason:
    | "backup"
    | "reference_corpus"
    | "internal_config"
    | "bundle_or_export_output"
    | "diff_artifact"
    | "private_or_unreferenced_file"
    | "git_or_system";
  description: string;
}

export interface AnonymityLeakFinding {
  surface: "pdf_metadata" | "pdf_body" | "pdf_links" | "attachments" | "source_bundle";
  severity: "high" | "medium";
  file: string;
  location: string;
  matchedTerm: string;
  reason: string;
}

export interface BundleConfigState {
  schemaVersion: 1;
  updatedAt: number;
  watchTerms: string[];
  anonymousMode: boolean;
  requireBbl: boolean;
  supplementaryFiles: string[];
}

export interface VenueAnonymityPolicy {
  reviewModel: VenueReviewModel;
  required: boolean;
  recommendedDefault: boolean;
  summary: string;
}

export function resolveVenueAnonymityPolicy(
  journal: JournalProfile | undefined,
  stage: SubmissionStage,
): VenueAnonymityPolicy {
  const reviewModel: VenueReviewModel =
    journal?.reviewModel ?? (journal?.category === "conference" ? "double_blind" : "single_blind");
  const label = journal ? `${journal.shortName}${journal.edition ? " " + journal.edition : ""}` : "当前目标";

  if (stage === "camera_ready") {
    return {
      reviewModel,
      required: false,
      recommendedDefault: false,
      summary: `${label} 终稿阶段 (Camera-Ready) 需保留完整实名作者与致谢，不需要匿名包；此模块用于冻结纯净源包、核查缺图/缺样式/缺 .bbl 并离线验证编译。`,
    };
  }
  if (reviewModel === "double_blind") {
    return {
      reviewModel,
      required: true,
      recommendedDefault: true,
      summary: `${label} 采用双盲评审，当前阶段必须提交匿名稿件；已默认开启双盲剥离注释与五面实名/假名泄漏扫描。`,
    };
  }
  if (reviewModel === "optional_double_blind") {
    return {
      reviewModel,
      required: false,
      recommendedDefault: false,
      summary: `${label} 默认单盲（可选双盲通道）：默认无需匿名去署名，仅核查纯净源包依赖与离线编译；若打算主动申请双盲评审可手动勾选匿名检查。`,
    };
  }
  return {
    reviewModel,
    required: false,
    recommendedDefault: false,
    summary: `${label} 采用单盲评审，不需要匿名包；默认仅冻结纯净源包、核查缺图/缺样式/缺 .bbl、隔离参考库与备份并验证离线副本编译。`,
  };
}

export interface SubmissionBundlePlan {
  plannedAt: number;
  entryTex: string;
  entryTexVersion: string;
  venueId: string;
  venueName: string;
  stage: SubmissionStage;
  articleType: SubmissionArticleType;
  anonymityPolicy: VenueAnonymityPolicy;
  anonymousMode: boolean;
  requireBbl: boolean;
  watchTerms: string[];
  includedFiles: BundleIncludedFile[];
  excludedItems: BundleExcludedItem[];
  missingTexFiles: string[];
  missingFigures: Array<{ ref: string; file: string; line: number; reason: string }>;
  missingStyles: Array<{
    name: string;
    kind: "cls" | "sty" | "bst";
    file: string;
    line: number;
    reason: string;
  }>;
  missingBibFiles: Array<{ ref: string; file: string; line: number }>;
  bblStatus: {
    usesBibliography: boolean;
    expectedFile: string | null;
    status: "not_needed" | "present" | "missing" | "stale";
    message: string;
  };
  anonymityAudit: {
    checkedPdfPath: string | null;
    missingPdfTools: string[];
    passed: boolean;
    findings: AnonymityLeakFinding[];
  };
  readyToBuild: boolean;
  blockingReasons: string[];
}

export interface CleanRoomRebuildResult {
  cleanRoomBuilt: boolean;
  deliverable: boolean;
  engine: NonNullable<CompileLatexInput["engine"]>;
  command: string;
  errors: string[];
  warnings: string[];
  rebuiltPdfSha256: string | null;
  rebuiltPdfBytes: number;
}

export interface SubmissionBundleBuildResult {
  bundleId: string;
  createdAt: number;
  bundleRootRel: string;
  packageDirAbs: string;
  manifestPathAbs: string;
  rebuiltPdfPathAbs: string | null;
  plan: SubmissionBundlePlan;
  rebuild: CleanRoomRebuildResult;
  rebuiltPdfAnonymityFindings: AnonymityLeakFinding[];
  frozenRulesSnapshot: ReturnType<typeof evaluateVenueSubmissionRules> | null;
  deliverable: boolean;
}

const CORE_SYSTEM_PACKAGES = new Set([
  "article",
  "report",
  "book",
  "letter",
  "minimal",
  "ieeetran",
  "elsarticle",
  "acmart",
  "llncs",
  "ctexart",
  "ctex",
  "xeCJK",
  "xecjk",
  "fontspec",
  "inputenc",
  "fontenc",
  "babel",
  "amsmath",
  "amssymb",
  "amsfonts",
  "amsthm",
  "mathtools",
  "bm",
  "graphicx",
  "graphics",
  "epsfig",
  "booktabs",
  "multirow",
  "multicol",
  "array",
  "tabularx",
  "longtable",
  "threeparttable",
  "caption",
  "subcaption",
  "subfig",
  "subfigure",
  "float",
  "wrapfig",
  "geometry",
  "hyperref",
  "url",
  "xcolor",
  "color",
  "tikz",
  "pgfplots",
  "cite",
  "natbib",
  "biblatex",
  "setspace",
  "microtype",
  "enumitem",
  "algorithm",
  "algorithmic",
  "algorithmicx",
  "algpseudocode",
  "algorithm2e",
  "listings",
  "verbatim",
  "comment",
  "siunitx",
  "cleveref",
  "balance",
  "flushend",
  "stfloats",
  "dblfloatfix",
  "lipsum",
  "plain",
  "unsrt",
  "abbrv",
  "alpha",
  "plainnat",
  "unsrtnat",
  "abbrvnat",
  "ieeetran.bst",
  "elsarticle-num",
  "elsarticle-harv",
  "elsarticle-num-names",
  "acm-reference-format",
  "splncs04",
]);

const CONFERENCE_PORTABLE_STYLES = new Set([
  "cvpr",
  "neurips_2026",
  "neurips_2025",
  "icml2027",
  "icml2026",
  "iclr2027_conference",
  "iclr2026_conference",
  "aaai26",
  "aaai27",
  "ieeenat_fullname",
]);

const kpseCache = new Map<string, boolean>();
const toolCache = new Map<string, boolean>();

function hasBinary(name: string): boolean {
  const cached = toolCache.get(name);
  if (cached !== undefined) return cached;
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const r = spawnSync(cmd, [name], { windowsHide: true, stdio: "ignore", timeout: 3000 });
  const ok = r.status === 0;
  toolCache.set(name, ok);
  return ok;
}

function canResolveInTexDistribution(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  const stem = lower.replace(/\.(?:cls|sty|bst)$/i, "");
  if (CORE_SYSTEM_PACKAGES.has(lower) || CORE_SYSTEM_PACKAGES.has(stem)) return true;
  if (kpseCache.has(lower)) return kpseCache.get(lower)!;
  if (!hasBinary("kpsewhich")) {
    kpseCache.set(lower, false);
    return false;
  }
  const r = spawnSync("kpsewhich", [fileName], {
    windowsHide: true,
    encoding: "utf8",
    timeout: 3000,
  });
  const ok = r.status === 0 && Boolean(r.stdout?.trim());
  kpseCache.set(lower, ok);
  return ok;
}

function bundleConfigPath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/submission-bundle-config.json", true);
}

export function loadBundleConfig(paperDir: string): BundleConfigState {
  const fp = bundleConfigPath(paperDir);
  if (!existsSync(fp)) {
    return {
      schemaVersion: 1,
      updatedAt: 0,
      watchTerms: [],
      anonymousMode: true,
      requireBbl: true,
      supplementaryFiles: [],
    };
  }
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    watchTerms: Array.isArray(parsed?.watchTerms)
      ? parsed.watchTerms.map((s: unknown) => String(s).trim()).filter(Boolean)
      : [],
    anonymousMode: parsed?.anonymousMode !== false,
    requireBbl: parsed?.requireBbl !== false,
    supplementaryFiles: Array.isArray(parsed?.supplementaryFiles)
      ? parsed.supplementaryFiles.map((s: unknown) => String(s).trim()).filter(Boolean)
      : [],
  };
}

export function saveBundleConfig(params: {
  paperDir: string;
  watchTerms?: string[];
  anonymousMode?: boolean;
  requireBbl?: boolean;
  supplementaryFiles?: string[];
  ifUpdatedAt?: number;
}): { ok: true; config: BundleConfigState } {
  const fp = bundleConfigPath(params.paperDir);
  return withFileLocks([fp], () => {
    let cur: BundleConfigState;
    try {
      cur = loadBundleConfig(params.paperDir);
    } catch {
      throw new AppError(409, "匿名交付包配置已损坏，请先从 .bak 备份恢复");
    }
    if (params.ifUpdatedAt !== undefined && cur.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "匿名交付包配置已被其他操作修改，请刷新后重试");
    }
    const nextSupp = params.supplementaryFiles ?? cur.supplementaryFiles;
    for (const rel of nextSupp) {
      validateOutboundSupplementaryPath(params.paperDir, rel);
    }
    const next: BundleConfigState = {
      schemaVersion: 1,
      updatedAt: Math.max(Date.now(), cur.updatedAt + 1),
      watchTerms: params.watchTerms
        ? [...new Set(params.watchTerms.map((s) => s.trim()).filter(Boolean))]
        : cur.watchTerms,
      anonymousMode: params.anonymousMode ?? cur.anonymousMode,
      requireBbl: params.requireBbl ?? cur.requireBbl,
      supplementaryFiles: [...new Set(nextSupp.map((s) => s.replace(/\\/g, "/")))],
    };
    writeJson(fp, next);
    return { ok: true, config: next };
  });
}

export function restoreBundleConfigFromBackup(paperDir: string): {
  ok: true;
  config: BundleConfigState;
} {
  const fp = bundleConfigPath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到可恢复的交付包配置备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    const restored: BundleConfigState = {
      schemaVersion: 1,
      updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : Date.now(),
      watchTerms: Array.isArray(parsed?.watchTerms) ? parsed.watchTerms : [],
      anonymousMode: parsed?.anonymousMode !== false,
      requireBbl: parsed?.requireBbl !== false,
      supplementaryFiles: Array.isArray(parsed?.supplementaryFiles) ? parsed.supplementaryFiles : [],
    };
    writeJson(fp, restored);
    return { ok: true, config: restored };
  });
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function isForbiddenOutboundRelPath(rel: string): BundleExcludedItem["reason"] | null {
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (/^(?:\.git|\.svn)(?:\/|$)/i.test(norm) || /(?:^|\/)(?:\.DS_Store|Thumbs\.db|\.gitignore)$/i.test(norm))
    return "git_or_system";
  if (/^\.paper-assistant(?:\/|$)/i.test(norm)) return "internal_config";
  if (/^corpora(?:\/|$)/i.test(norm)) return "reference_corpus";
  if (/^tmp\/backups(?:\/|$)/i.test(norm) || /\.(?:bak|orig|tmp)$/i.test(norm) || /~$/.test(norm))
    return "backup";
  if (/^tmp\/(?:submission-bundles|revision-exports)(?:\/|$)/i.test(norm)) return "bundle_or_export_output";
  if (/(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\./i.test(norm)) return "diff_artifact";
  if (
    /(?:^|\/)(?:private[-_]?|secret[-_]?|internal[-_]?|todo\b|notes?\.(?:md|txt|tex)$|scratch[-_]?)/i.test(
      norm,
    )
  )
    return "private_or_unreferenced_file";
  return null;
}

function validateOutboundSupplementaryPath(paperDir: string, rel: string): string {
  const clean = rel.trim().replace(/\\/g, "/");
  const forbidden = isForbiddenOutboundRelPath(clean);
  if (forbidden) {
    throw new AppError(422, `禁止将备份、参考库全文、内部配置或私有笔记加入外发交付包: ${clean}`);
  }
  const abs = resolveUnder(paperDir, clean);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new AppError(404, `找不到指定的附加提交文件: ${clean}`);
  }
  return clean;
}

function parseGraphicsPaths(maskedDocs: Array<{ file: string; masked: string }>): string[] {
  const dirs: string[] = [];
  for (const d of maskedDocs) {
    for (const m of d.masked.matchAll(/\\graphicspath\s*\{([\s\S]*?)\}\s*(?=%|\n|\\|$)/g)) {
      for (const sub of m[1].matchAll(/\{([^}]+)\}/g)) {
        const clean = sub[1].trim().replace(/\\/g, "/").replace(/\/+$/, "");
        if (clean && !clean.startsWith("/") && !clean.includes("..")) {
          dirs.push(clean);
        }
      }
    }
  }
  return [...new Set(dirs)];
}

function decodePdfLiteralString(raw: string): string {
  // Handle UTF-16BE BOM (\376\377 or \xfe\xff) and basic octal/backslash escapes in PDF literal strings
  const unescapedBytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)?.[0] || next;
        unescapedBytes.push(parseInt(oct, 8) & 0xff);
        i += oct.length;
        continue;
      }
      const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, "(": 40, ")": 41, "\\": 92 };
      if (next in map) {
        unescapedBytes.push(map[next]);
        i += 1;
        continue;
      }
      if (next === "\n" || next === "\r") {
        i += 1;
        continue;
      }
    }
    unescapedBytes.push(raw.charCodeAt(i) & 0xff);
  }
  const buf = Buffer.from(unescapedBytes);
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = "";
    for (let j = 2; j + 1 < buf.length; j += 2) {
      out += String.fromCharCode((buf[j] << 8) | buf[j + 1]);
    }
    return out.trim();
  }
  return buf.toString("latin1").trim();
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  if (!clean.length) return "";
  const padded = clean.length % 2 === 1 ? clean + "0" : clean;
  const buf = Buffer.from(padded, "hex");
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = "";
    for (let j = 2; j + 1 < buf.length; j += 2) {
      out += String.fromCharCode((buf[j] << 8) | buf[j + 1]);
    }
    return out.trim();
  }
  return buf.toString("utf8").trim();
}

function findMatchedWatchTerm(haystack: string, watchTerms: string[]): string | null {
  const lower = haystack.toLowerCase();
  for (const term of watchTerms) {
    const t = term.trim();
    if (t.length < 2) continue;
    if (lower.includes(t.toLowerCase())) return t;
  }
  return null;
}

function scanUrlForIdentityLeak(urlStr: string, watchTerms: string[]): string | null {
  const wt = findMatchedWatchTerm(urlStr, watchTerms);
  if (wt) return `链接包含受控身份词/假名「${wt}」`;
  if (/^mailto:/i.test(urlStr)) {
    const addr = urlStr.replace(/^mailto:/i, "").trim();
    if (!/^(?:anon|anonymous|blind|noreply)@/i.test(addr)) {
      return `存在实名或个人邮箱链接 (${urlStr})`;
    }
  }
  if (/orcid\.org\/\d{4}-\d{4}/i.test(urlStr)) {
    return `存在暴露作者身份的 ORCID 链接 (${urlStr})`;
  }
  const repoM = urlStr.match(
    /https?:\/\/(?:www\.)?(?:github\.com|gitlab\.com|huggingface\.co|bitbucket\.org)\/([A-Za-z0-9_.-]+)/i,
  );
  if (repoM) {
    const owner = repoM[1].toLowerCase();
    if (!/^(?:anon|anonymous|4open|blind|review|placeholder|example)/.test(owner)) {
      return `代码/模型链接包含非匿名账号或假名句柄 (${repoM[1]})`;
    }
  }
  const tildeM = urlStr.match(/https?:\/\/[^/\s]+\/~([A-Za-z0-9_.-]+)/i);
  if (tildeM) {
    return `个人主页路径包含用户名/假名句柄 (~${tildeM[1]})`;
  }
  return null;
}

function scanLocalOsUserPath(text: string): string | null {
  const winM = text.match(/[A-Za-z]:\\Users\\([A-Za-z0-9_.-]+)\\/i);
  if (winM && !/^(?:public|default|anon|anonymous)$/i.test(winM[1])) {
    return winM[0];
  }
  const unixM = text.match(/\/(?:Users|home)\/([A-Za-z0-9_.-]+)\//);
  if (unixM && !/^(?:ubuntu|root|runner|anon|anonymous)$/i.test(unixM[1])) {
    return unixM[0];
  }
  return null;
}

export async function auditPdfAnonymitySurfaces(params: {
  pdfAbsPath: string;
  pdfLabel: string;
  watchTerms: string[];
}): Promise<{ missingPdfTools: string[]; findings: AnonymityLeakFinding[] }> {
  const findings: AnonymityLeakFinding[] = [];
  const missingPdfTools: string[] = [];
  if (!existsSync(params.pdfAbsPath) || !statSync(params.pdfAbsPath).isFile()) {
    return { missingPdfTools, findings };
  }

  const seen = new Set<string>();
  const pushFinding = (f: AnonymityLeakFinding) => {
    const key = `${f.surface}|${f.location}|${f.matchedTerm}|${f.reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(f);
  };

  // 1. PDF Metadata (pdfinfo + raw PDF dictionary & XMP stream)
  if (hasBinary("pdfinfo")) {
    const r = spawnSync("pdfinfo", [params.pdfAbsPath], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 10000,
    });
    if (r.status === 0 && r.stdout) {
      for (const line of r.stdout.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        const val = line.slice(idx + 1).trim();
        if (!val) continue;
        if (/^Author$/i.test(key)) {
          if (!/^(?:anonymous(?:\s+authors?|\s+submission)?|blind(?:\s+review)?|none|n\/a)$/i.test(val)) {
            pushFinding({
              surface: "pdf_metadata",
              severity: "high",
              file: params.pdfLabel,
              location: `PDF 属性 ${key}`,
              matchedTerm: val,
              reason: `PDF 元数据 Author 字段含有非匿名标识或假名「${val}」`,
            });
          }
        }
        const wt = findMatchedWatchTerm(val, params.watchTerms);
        if (wt) {
          pushFinding({
            surface: "pdf_metadata",
            severity: "high",
            file: params.pdfLabel,
            location: `PDF 属性 ${key}`,
            matchedTerm: wt,
            reason: `PDF 元数据 ${key} 字段匹配受控身份词/假名「${wt}」`,
          });
        }
      }
    }
  } else {
    missingPdfTools.push("pdfinfo");
  }

  // Raw PDF byte inspection for /Author, XMP, /URI links, /Annots author (/T), and /EmbeddedFiles
  const rawBuf = readFileSync(params.pdfAbsPath);
  const rawLatin = rawBuf.toString("latin1");

  for (const metaM of rawLatin.matchAll(
    /\/(Author|Title|Subject|Keywords|Creator|Producer)\s*(?:\(([^)\\]*(?:\\.[^)\\]*)*)\)|<([0-9A-Fa-f\s]+)>)/g,
  )) {
    const key = metaM[1];
    const val =
      metaM[2] !== undefined ? decodePdfLiteralString(metaM[2]) : decodePdfHexString(metaM[3] || "");
    if (!val) continue;
    if (
      key === "Author" &&
      !/^(?:anonymous(?:\s+authors?|\s+submission)?|blind(?:\s+review)?|none|n\/a)$/i.test(val)
    ) {
      pushFinding({
        surface: "pdf_metadata",
        severity: "high",
        file: params.pdfLabel,
        location: `PDF 字典 /${key}`,
        matchedTerm: val,
        reason: `PDF 内部字典 /Author 暴露非匿名标识或假名「${val}」`,
      });
    }
    const wt = findMatchedWatchTerm(val, params.watchTerms);
    if (wt) {
      pushFinding({
        surface: "pdf_metadata",
        severity: "high",
        file: params.pdfLabel,
        location: `PDF 字典 /${key}`,
        matchedTerm: wt,
        reason: `PDF 内部字典 /${key} 匹配受控身份词/假名「${wt}」`,
      });
    }
  }

  // XMP dc:creator / pdf:Author
  for (const xmpM of rawLatin.matchAll(
    /<(?:dc:creator|pdf:Author|xmp:Author)[^>]*>([\s\S]{1,600}?)<\/(?:dc:creator|pdf:Author|xmp:Author)>/gi,
  )) {
    const inner = xmpM[1]
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!inner) continue;
    if (!/^(?:anonymous(?:\s+authors?|\s+submission)?|blind(?:\s+review)?)$/i.test(inner)) {
      pushFinding({
        surface: "pdf_metadata",
        severity: "high",
        file: params.pdfLabel,
        location: "PDF XMP 元数据流",
        matchedTerm: inner.slice(0, 80),
        reason: `PDF XMP 元数据流含有非匿名作者/假名「${inner.slice(0, 80)}」`,
      });
    }
  }

  // 2. PDF Links (/URI) & Sticky-Note Annotation Authors (/Subtype /Text ... /T (...))
  for (const uriM of rawLatin.matchAll(/\/URI\s*(?:\(([^)\\]*(?:\\.[^)\\]*)*)\)|<([0-9A-Fa-f\s]+)>)/g)) {
    const uri = uriM[1] !== undefined ? decodePdfLiteralString(uriM[1]) : decodePdfHexString(uriM[2] || "");
    if (!uri) continue;
    const leakReason = scanUrlForIdentityLeak(uri, params.watchTerms);
    if (leakReason) {
      pushFinding({
        surface: "pdf_links",
        severity: "high",
        file: params.pdfLabel,
        location: "PDF 超链接 /URI",
        matchedTerm: uri,
        reason: leakReason,
      });
    }
  }

  for (const annotM of rawLatin.matchAll(
    /\/Subtype\s*\/(?:Text|FreeText|Highlight|Underline|Squiggly|StrikeOut|Caret|Stamp|Ink)\b[\s\S]{0,450}?\/T\s*\(([^)\\]*(?:\\.[^)\\]*)*)\)/g,
  )) {
    const annotAuthor = decodePdfLiteralString(annotM[1]);
    if (annotAuthor && !/^(?:anonymous|reviewer|reader|agent)$/i.test(annotAuthor)) {
      pushFinding({
        surface: "pdf_links",
        severity: "high",
        file: params.pdfLabel,
        location: "PDF 批注属性 /T",
        matchedTerm: annotAuthor,
        reason: `PDF 内嵌批注保留了批注人署名/假名「${annotAuthor}」`,
      });
    }
  }

  // 3. PDF Embedded File Attachments (/EmbeddedFiles / /Filespec)
  for (const embM of rawLatin.matchAll(
    /\/Type\s*\/Filespec[\s\S]{0,350}?\/(?:UF|F)\s*\(([^)\\]*(?:\\.[^)\\]*)*)\)/g,
  )) {
    const embName = decodePdfLiteralString(embM[1]);
    const wt = findMatchedWatchTerm(embName, params.watchTerms);
    pushFinding({
      surface: "attachments",
      severity: wt ? "high" : "medium",
      file: params.pdfLabel,
      location: `PDF 内嵌附件 (${embName})`,
      matchedTerm: wt || embName,
      reason: wt
        ? `PDF 内嵌附件名「${embName}」包含受控身份词/假名「${wt}」`
        : `PDF 含有内嵌附件「${embName}」，双盲投稿前请确认附件不含实名或假名元数据`,
    });
  }

  // 4. PDF Visible Body Text (pdftotext)
  if (hasBinary("pdftotext")) {
    try {
      const layout = await extractPdfLayout(params.pdfAbsPath);
      for (const pg of layout.pages) {
        const text = pg.fullText;
        for (const term of params.watchTerms) {
          const t = term.trim();
          if (t.length < 2) continue;
          if (text.toLowerCase().includes(t.toLowerCase())) {
            pushFinding({
              surface: "pdf_body",
              severity: "high",
              file: params.pdfLabel,
              location: `第 ${pg.page} 页`,
              matchedTerm: t,
              reason: `PDF 第 ${pg.page} 页可见正文或图表文字出现身份词/假名「${t}」`,
            });
          }
        }
        for (const em of text.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
          if (!/^(?:anon|anonymous|blind|noreply)@|@example\.(?:com|org)$/i.test(em[0])) {
            pushFinding({
              surface: "pdf_body",
              severity: "high",
              file: params.pdfLabel,
              location: `第 ${pg.page} 页`,
              matchedTerm: em[0],
              reason: `PDF 第 ${pg.page} 页可见正文包含非匿名邮箱「${em[0]}」`,
            });
          }
        }
        for (const um of text.matchAll(/https?:\/\/[^\s)>\]"']+/gi)) {
          const leak = scanUrlForIdentityLeak(um[0], params.watchTerms);
          if (leak) {
            pushFinding({
              surface: "pdf_body",
              severity: "high",
              file: params.pdfLabel,
              location: `第 ${pg.page} 页`,
              matchedTerm: um[0],
              reason: `PDF 第 ${pg.page} 页可见网址泄漏: ${leak}`,
            });
          }
        }
      }
    } catch {
      missingPdfTools.push("pdftotext");
    }
  } else {
    missingPdfTools.push("pdftotext");
  }

  return { missingPdfTools: [...new Set(missingPdfTools)], findings };
}

function scanSourceAndAttachmentAnonymity(params: {
  paperDir: string;
  texDocs: Array<{ file: string; packagedText: string }>;
  bibFiles: string[];
  bblFile: string | null;
  figureFiles: string[];
  supplementaryFiles: string[];
  watchTerms: string[];
}): AnonymityLeakFinding[] {
  const findings: AnonymityLeakFinding[] = [];
  const seen = new Set<string>();
  const push = (f: AnonymityLeakFinding) => {
    const k = `${f.surface}|${f.file}|${f.location}|${f.matchedTerm}`;
    if (seen.has(k)) return;
    seen.add(k);
    findings.push(f);
  };

  const scanPlainText = (
    surface: "source_bundle" | "attachments",
    relFile: string,
    content: string,
    isTex: boolean,
  ) => {
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const wt = findMatchedWatchTerm(ln, params.watchTerms);
      if (wt) {
        push({
          surface,
          severity: "high",
          file: relFile,
          location: `L${i + 1}`,
          matchedTerm: wt,
          reason: `${surface === "source_bundle" ? "源包文件" : "附件"}包含身份词/假名「${wt}」`,
        });
      }
      const osPath = scanLocalOsUserPath(ln);
      if (osPath) {
        push({
          surface,
          severity: "high",
          file: relFile,
          location: `L${i + 1}`,
          matchedTerm: osPath,
          reason: `包含本机系统用户目录绝对路径 (${osPath})`,
        });
      }
      for (const um of ln.matchAll(/(?:mailto:[^\s}"')]+|https?:\/\/[^\s}"')]+)/gi)) {
        const leak = scanUrlForIdentityLeak(um[0], params.watchTerms);
        if (leak) {
          push({
            surface,
            severity: "high",
            file: relFile,
            location: `L${i + 1}`,
            matchedTerm: um[0],
            reason: leak,
          });
        }
      }
    }

    if (isTex) {
      const masked = maskTex(content);
      for (const am of masked.matchAll(/\\author(?:\[[^\]]*\])?\s*\{([^}]{1,400})\}/g)) {
        const rawAuthor = content
          .slice(am.index, am.index + am[0].length)
          .replace(/\s+/g, " ")
          .trim();
        if (!/anonymous|anonymized|blind|paper\s*id|\*\*\*/i.test(rawAuthor)) {
          push({
            surface: "source_bundle",
            severity: "high",
            file: relFile,
            location: `L${lineNumberAt(content, am.index)}`,
            matchedTerm: rawAuthor.slice(0, 90),
            reason: "\\author 署名命令未匿名化",
          });
        }
      }
      for (const hm of masked.matchAll(/pdfauthor\s*=\s*\{([^}]+)\}/gi)) {
        const val = content
          .slice(hm.index, hm.index + hm[0].length)
          .match(/\{([^}]+)\}/)?.[1]
          ?.trim();
        if (val && !/^(?:anonymous|blind)$/i.test(val)) {
          push({
            surface: "source_bundle",
            severity: "high",
            file: relFile,
            location: `L${lineNumberAt(content, hm.index)}`,
            matchedTerm: val,
            reason: `hyperref pdfauthor 设置了非匿名标识或假名「${val}」`,
          });
        }
      }
      for (const ackM of masked.matchAll(
        /\\(?:sub)*section\*?\s*\{[^}]*Acknowledg(?:e)?ments?[^}]*\}|\\begin\s*\{acks\}/gi,
      )) {
        push({
          surface: "source_bundle",
          severity: "medium",
          file: relFile,
          location: `L${lineNumberAt(content, ackM.index)}`,
          matchedTerm: "Acknowledgments",
          reason: "双盲源稿中仍保留致谢章节",
        });
      }
    }
  };

  for (const td of params.texDocs) {
    scanPlainText("source_bundle", td.file, td.packagedText, true);
  }
  for (const bf of params.bibFiles) {
    const abs = resolveUnder(params.paperDir, bf);
    if (existsSync(abs)) {
      const raw = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n");
      const stripped = raw.replace(/^[ \t]*%[^\n]*/gm, "");
      scanPlainText("source_bundle", bf, stripped, false);
    }
  }
  if (params.bblFile) {
    const abs = resolveUnder(params.paperDir, params.bblFile);
    if (existsSync(abs)) {
      scanPlainText(
        "source_bundle",
        params.bblFile,
        readFileSync(abs, "utf8").replace(/\r\n?/g, "\n"),
        false,
      );
    }
  }

  // Scan figure & supplementary attachments (both filenames and embedded metadata/text)
  const inspectAttachmentFile = (relFile: string, surface: "source_bundle" | "attachments") => {
    const wtName = findMatchedWatchTerm(relFile, params.watchTerms);
    if (wtName) {
      push({
        surface,
        severity: "high",
        file: relFile,
        location: "文件名",
        matchedTerm: wtName,
        reason: `文件名包含受控身份词/假名「${wtName}」`,
      });
    }
    const abs = resolveUnder(params.paperDir, relFile);
    if (!existsSync(abs) || !statSync(abs).isFile()) return;
    const st = statSync(abs);
    if (st.size > 16 * 1024 * 1024) return;
    if (/\.(?:txt|md|tex|csv|tsv|json|py|m|r|sh|yaml|yml|svg|html)$/i.test(relFile)) {
      scanPlainText(
        surface,
        relFile,
        readFileSync(abs, "utf8").replace(/\r\n?/g, "\n"),
        /\.tex$/i.test(relFile),
      );
    } else if (/\.(?:pdf|png|jpe?g|eps)$/i.test(relFile)) {
      const latin = readFileSync(abs).toString("latin1");
      const wtMeta = findMatchedWatchTerm(latin, params.watchTerms);
      if (wtMeta) {
        push({
          surface,
          severity: "high",
          file: relFile,
          location: "二进制元数据/内嵌文本",
          matchedTerm: wtMeta,
          reason: `图像或附件二进制元数据检出受控身份词/假名「${wtMeta}」`,
        });
      }
      if (/\.pdf$/i.test(relFile)) {
        for (const am of latin.matchAll(/\/Author\s*\(([^)\\]*(?:\\.[^)\\]*)*)\)/g)) {
          const val = decodePdfLiteralString(am[1]);
          if (val && !/^(?:anonymous|blind|none|n\/a)$/i.test(val)) {
            const wt = findMatchedWatchTerm(val, params.watchTerms);
            if (wt) {
              push({
                surface,
                severity: "high",
                file: relFile,
                location: "嵌入 PDF /Author",
                matchedTerm: wt,
                reason: `插图/附件 PDF 属性 /Author 含身份词/假名「${wt}」`,
              });
            }
          }
        }
      }
    }
  };

  for (const fig of params.figureFiles) {
    inspectAttachmentFile(fig, "attachments");
  }
  for (const sup of params.supplementaryFiles) {
    inspectAttachmentFile(sup, "attachments");
  }

  return findings;
}

function collectDirectoryExclusions(paperDir: string, includedRelSet: Set<string>): BundleExcludedItem[] {
  const excluded: BundleExcludedItem[] = [];
  const keyOf = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const includedKeys = new Set([...includedRelSet].map(keyOf));

  function walkRaw(relDir: string, depth: number) {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(path.join(paperDir, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const childRel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const forbidden = isForbiddenOutboundRelPath(childRel);
      if (forbidden) {
        const descMap: Record<BundleExcludedItem["reason"], string> = {
          backup: "本地编辑备份目录或 .bak 历史副本，永不随交付包外发",
          reference_corpus: "本地参考库全文 PDF 与精读笔记，永不随交付包外发",
          internal_config: "Paper Assistant 内部项目配置与私有状态",
          bundle_or_export_output: "历史生成的交付包或返修导出产物",
          diff_artifact: "本地修订对比临时差异稿",
          private_or_unreferenced_file: "私有研究笔记或待办草稿，已自动隔离",
          git_or_system: "Git 仓库元数据或系统隐藏文件",
        };
        excluded.push({
          relPath: entry.isDirectory() ? `${childRel}/` : childRel,
          reason: forbidden,
          description: descMap[forbidden],
        });
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.toLowerCase() === "node_modules" || entry.name.toLowerCase() === "dist") continue;
        walkRaw(childRel, depth + 1);
      } else if (entry.isFile()) {
        if (
          /\.(?:aux|bcf|blg|fdb_latexmk|fls|log|out|run\.xml|synctex\.gz|toc|xdv|lof|lot)$/i.test(entry.name)
        ) {
          continue;
        }
        if (!includedKeys.has(keyOf(childRel))) {
          // Also ignore the compiled main PDF in root from noisy unreferenced warnings unless it's a private note
          excluded.push({
            relPath: childRel,
            reason: "private_or_unreferenced_file",
            description: "未被主稿依赖树引用的本地文件/笔记，默认不随源包外发",
          });
        }
      }
    }
  }
  walkRaw("", 0);
  return excluded;
}

export async function planSubmissionBundle(params: {
  paperDir: string;
  entryTex?: string;
  journalId?: string;
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
  anonymousMode?: boolean;
  requireBbl?: boolean;
  watchTerms?: string[];
  supplementaryFiles?: string[];
  pdfRelPath?: string;
  signal?: AbortSignal;
}): Promise<SubmissionBundlePlan> {
  if (params.signal?.aborted) throw new AppError(499, "交付包检查已取消");
  const cfg = loadPaperProjectConfig(params.paperDir);
  const savedBundleCfg = loadBundleConfig(params.paperDir);
  const rawJournalId = (params.journalId ?? cfg.targetJournalId ?? "").trim();
  const journalId = rawJournalId || "general";
  const journal = rawJournalId ? getJournalById(rawJournalId) : undefined;
  const stage: SubmissionStage = params.stage ?? cfg.submissionStage ?? "initial";
  const articleType: SubmissionArticleType = params.articleType ?? cfg.submissionArticleType ?? "regular";

  const anonymityPolicy = resolveVenueAnonymityPolicy(journal, stage);
  const anonymousMode = params.anonymousMode ?? anonymityPolicy.recommendedDefault;
  const requireBbl = params.requireBbl ?? savedBundleCfg.requireBbl;
  const watchTerms = [
    ...new Set([
      ...savedBundleCfg.watchTerms,
      ...(params.watchTerms ?? []).map((s) => s.trim()).filter(Boolean),
    ]),
  ];
  const suppInput = params.supplementaryFiles ?? savedBundleCfg.supplementaryFiles;
  const validSuppFiles = suppInput.map((rel) => validateOutboundSupplementaryPath(params.paperDir, rel));

  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  if (!texFiles.length) throw new AppError(422, "当前论文目录内没有可打包的 .tex 源文件");

  const entryFile = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
  const graph = dependencyGraph(params.paperDir, entryFile, undefined, undefined, {
    respectIncludeOnly: true,
  });

  const activeDocs = graph.files.map((rel) => {
    const abs = resolveUnder(params.paperDir, rel);
    const raw = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n");
    const masked = maskTex(raw);
    const redacted = anonymousMode ? redactTexComments(raw) : { text: raw, removedComments: 0 };
    return {
      file: rel,
      abs,
      raw,
      masked,
      packagedText: redacted.text,
      commentsRedacted: redacted.removedComments,
      sourceSha256: fileVersion(abs) || versionOf(raw),
      bytes: statSync(abs).size,
    };
  });

  const entryDoc = activeDocs[0];
  const entryDir = path.posix.dirname(entryFile);
  const graphicsDirs = parseGraphicsPaths(activeDocs);

  const includedMap = new Map<string, BundleIncludedFile>();
  const keyOf = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const addIncluded = (item: BundleIncludedFile) => {
    const k = keyOf(item.relPath);
    if (!includedMap.has(k)) includedMap.set(k, item);
  };

  for (const d of activeDocs) {
    addIncluded({
      relPath: d.file,
      role: "tex",
      sourceSha256: d.sourceSha256,
      packagedSha256: versionOf(d.packagedText),
      bytes: d.bytes,
      commentsRedacted: d.commentsRedacted,
    });
  }

  const findLocalProjectFile = (candidateRel: string): string | null => {
    const norm = path.posix.normalize(candidateRel.replace(/\\/g, "/"));
    if (!norm || norm.startsWith("../") || path.posix.isAbsolute(norm)) return null;
    if (isForbiddenOutboundRelPath(norm)) return null;
    try {
      const abs = resolveUnder(params.paperDir, norm);
      if (existsSync(abs) && statSync(abs).isFile()) return norm;
    } catch {
      return null;
    }
    return null;
  };

  // Scan Styles (.cls, .sty, .bst) & Figures (\includegraphics) & Bibliographies (\bibliography / \addbibresource)
  const missingFigures: SubmissionBundlePlan["missingFigures"] = [];
  const missingStyles: SubmissionBundlePlan["missingStyles"] = [];
  const missingBibFiles: SubmissionBundlePlan["missingBibFiles"] = [];
  const bibFilesFound: string[] = [];
  let usesBibCommand = false;
  let usesTheBibliography = false;

  const checkStyleReference = (name: string, kind: "cls" | "sty" | "bst", docFile: string, line: number) => {
    const clean = name.trim().replace(new RegExp(`\\.${kind}$`, "i"), "");
    if (!clean) return;
    const fileName = `${clean}.${kind}`;
    const localHit =
      findLocalProjectFile(fileName) ||
      (entryDir !== "." ? findLocalProjectFile(path.posix.join(entryDir, fileName)) : null) ||
      allFiles.find((f) => path.posix.basename(f).toLowerCase() === fileName.toLowerCase()) ||
      null;

    if (localHit) {
      const abs = resolveUnder(params.paperDir, localHit);
      addIncluded({
        relPath: localHit,
        role: "style",
        sourceSha256: fileVersion(abs)!,
        bytes: statSync(abs).size,
      });
      // Include companion .clo / .def files in the same folder matching the class/style stem
      const dirPrefix = path.posix.dirname(localHit);
      for (const f of allFiles) {
        if (
          path.posix.dirname(f) === dirPrefix &&
          /\.(?:clo|def|cfg)$/i.test(f) &&
          path.posix.basename(f).toLowerCase().startsWith(clean.toLowerCase())
        ) {
          const compAbs = resolveUnder(params.paperDir, f);
          addIncluded({
            relPath: f,
            role: "style",
            sourceSha256: fileVersion(compAbs)!,
            bytes: statSync(compAbs).size,
          });
        }
      }
      return;
    }

    const isPortableConfStyle = CONFERENCE_PORTABLE_STYLES.has(clean.toLowerCase());
    if (isPortableConfStyle) {
      missingStyles.push({
        name: fileName,
        kind,
        file: docFile,
        line,
        reason: `当届会议/专用样式文件 ${fileName} 未放入论文目录，外部环境离线编译源包将失败`,
      });
      return;
    }
    if (!canResolveInTexDistribution(fileName)) {
      missingStyles.push({
        name: fileName,
        kind,
        file: docFile,
        line,
        reason: `论文目录及本机 TeX 发行版均未找到样式文件 ${fileName}`,
      });
    }
  };

  for (const doc of activeDocs) {
    // \documentclass
    for (const cm of doc.masked.matchAll(/\\documentclass(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      checkStyleReference(cm[1], "cls", doc.file, lineNumberAt(doc.raw, cm.index));
    }
    // \usepackage
    for (const pm of doc.masked.matchAll(/\\usepackage(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      const ln = lineNumberAt(doc.raw, pm.index);
      for (const pkg of pm[1].split(",")) {
        checkStyleReference(pkg, "sty", doc.file, ln);
      }
    }
    // \bibliographystyle
    for (const bm of doc.masked.matchAll(/\\bibliographystyle\s*\{([^}]+)\}/g)) {
      checkStyleReference(bm[1], "bst", doc.file, lineNumberAt(doc.raw, bm.index));
    }
    // \begin{thebibliography}
    if (/\\begin\s*\{thebibliography\}/.test(doc.masked)) {
      usesTheBibliography = true;
    }
    // \bibliography{a,b} & \addbibresource{a.bib}
    for (const bibM of doc.masked.matchAll(/\\(?:bibliography|addbibresource)\s*\{([^}]+)\}/g)) {
      usesBibCommand = true;
      const ln = lineNumberAt(doc.raw, bibM.index);
      for (const part of bibM[1].split(",")) {
        const rawBib = part.trim();
        if (!rawBib) continue;
        const withExt = /\.bib$/i.test(rawBib) ? rawBib : `${rawBib}.bib`;
        const resolvedBib =
          findLocalProjectFile(withExt) ||
          (entryDir !== "." ? findLocalProjectFile(path.posix.join(entryDir, withExt)) : null);
        if (resolvedBib) {
          const abs = resolveUnder(params.paperDir, resolvedBib);
          bibFilesFound.push(resolvedBib);
          addIncluded({
            relPath: resolvedBib,
            role: "bibliography",
            sourceSha256: fileVersion(abs)!,
            bytes: statSync(abs).size,
          });
        } else {
          missingBibFiles.push({ ref: withExt, file: doc.file, line: ln });
        }
      }
    }
    if (/\\printbibliography\b/.test(doc.masked)) {
      usesBibCommand = true;
    }

    // \includegraphics[...]{target}
    for (const gm of doc.masked.matchAll(/\\includegraphics\*?(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
      const rawRef = gm[1].trim();
      const ln = lineNumberAt(doc.raw, gm.index);
      if (
        !rawRef ||
        path.isAbsolute(rawRef) ||
        /^[A-Za-z]:/i.test(rawRef) ||
        rawRef.replace(/\\/g, "/").split("/").includes("..")
      ) {
        missingFigures.push({
          ref: rawRef,
          file: doc.file,
          line: ln,
          reason: "插图路径引用了工作区外部或上级目录 (..)，移除原目录后无法编译",
        });
        continue;
      }
      const docDir = path.posix.dirname(doc.file);
      const searchPrefixes = [...new Set([".", entryDir, docDir, ...graphicsDirs])];
      const hasExt = /\.[A-Za-z0-9]{2,5}$/.test(rawRef);
      const exts = hasExt ? [""] : ["", ".pdf", ".png", ".jpg", ".jpeg", ".eps", ".mps"];
      let foundFig: string | null = null;
      for (const pref of searchPrefixes) {
        for (const ext of exts) {
          const cand = pref === "." ? `${rawRef}${ext}` : path.posix.join(pref, `${rawRef}${ext}`);
          const hit = findLocalProjectFile(cand);
          if (hit) {
            foundFig = hit;
            break;
          }
        }
        if (foundFig) break;
      }
      if (foundFig) {
        const abs = resolveUnder(params.paperDir, foundFig);
        addIncluded({
          relPath: foundFig,
          role: "figure",
          sourceSha256: fileVersion(abs)!,
          bytes: statSync(abs).size,
        });
      } else {
        missingFigures.push({
          ref: rawRef,
          file: doc.file,
          line: ln,
          reason: `未在论文目录中定位到插图文件 (${rawRef})`,
        });
      }
    }
  }

  // .bbl Verification (缺所需 bbl)
  const expectedBblRel = entryFile.replace(/\.tex$/i, ".bbl");
  let bblStatus: SubmissionBundlePlan["bblStatus"] = {
    usesBibliography: usesBibCommand || usesTheBibliography,
    expectedFile: usesBibCommand ? expectedBblRel : null,
    status: "not_needed",
    message: "主稿未使用外部 BibTeX/biblatex 数据库（无需额外 .bbl 文件）",
  };

  let includedBblRel: string | null = null;
  if (usesBibCommand) {
    const bblAbs = resolveUnder(params.paperDir, expectedBblRel);
    if (!existsSync(bblAbs) || !statSync(bblAbs).isFile() || statSync(bblAbs).size === 0) {
      bblStatus = {
        usesBibliography: true,
        expectedFile: expectedBblRel,
        status: "missing",
        message: `缺少预编译参考文献文件 ${expectedBblRel}（arXiv 及多数期刊源包交付需包含与主稿同名的 .bbl）`,
      };
    } else {
      const bblMtime = statSync(bblAbs).mtimeMs;
      const newerBib = bibFilesFound.find((bf) => {
        const ba = resolveUnder(params.paperDir, bf);
        return existsSync(ba) && statSync(ba).mtimeMs > bblMtime + 200;
      });
      includedBblRel = expectedBblRel;
      addIncluded({
        relPath: expectedBblRel,
        role: "bbl",
        sourceSha256: fileVersion(bblAbs)!,
        bytes: statSync(bblAbs).size,
      });
      if (newerBib) {
        bblStatus = {
          usesBibliography: true,
          expectedFile: expectedBblRel,
          status: "stale",
          message: `${expectedBblRel} 早于 ${newerBib} 的最新修改时间，建议重新编译更新 .bbl 后再打包`,
        };
      } else {
        bblStatus = {
          usesBibliography: true,
          expectedFile: expectedBblRel,
          status: "present",
          message: `已包含最新预编译文献 ${expectedBblRel}`,
        };
      }
    }
  }

  for (const sup of validSuppFiles) {
    const abs = resolveUnder(params.paperDir, sup);
    addIncluded({
      relPath: sup,
      role: "supplementary",
      sourceSha256: fileVersion(abs)!,
      bytes: statSync(abs).size,
    });
  }

  const includedFiles = [...includedMap.values()];
  const excludedItems = collectDirectoryExclusions(
    params.paperDir,
    new Set(includedFiles.map((f) => f.relPath)),
  );

  if (params.signal?.aborted) throw new AppError(499, "交付包检查已取消");

  // 5-Surface Anonymity Audit (when anonymousMode is true, or when watchTerms are provided)
  const defaultPdfRel = params.pdfRelPath?.trim() || entryFile.replace(/\.tex$/i, ".pdf");
  const pdfAbs = resolveUnder(params.paperDir, defaultPdfRel);
  const hasPdf = existsSync(pdfAbs) && statSync(pdfAbs).isFile();

  let anonymityFindings: AnonymityLeakFinding[] = [];
  let missingPdfTools: string[] = [];

  if (anonymousMode) {
    const srcFindings = scanSourceAndAttachmentAnonymity({
      paperDir: params.paperDir,
      texDocs: activeDocs.map((d) => ({ file: d.file, packagedText: d.packagedText })),
      bibFiles: bibFilesFound,
      bblFile: includedBblRel,
      figureFiles: includedFiles.filter((f) => f.role === "figure").map((f) => f.relPath),
      supplementaryFiles: validSuppFiles,
      watchTerms,
    });
    anonymityFindings.push(...srcFindings);

    if (hasPdf) {
      const pdfAudit = await auditPdfAnonymitySurfaces({
        pdfAbsPath: pdfAbs,
        pdfLabel: defaultPdfRel,
        watchTerms,
      });
      missingPdfTools = pdfAudit.missingPdfTools;
      anonymityFindings.push(...pdfAudit.findings);
    }
  }

  const blockingReasons: string[] = [];
  if (graph.missing.length > 0) {
    blockingReasons.push(`存在 ${graph.missing.length} 个未找到的子稿文件: ${graph.missing.join(", ")}`);
  }
  if (missingFigures.length > 0) {
    blockingReasons.push(
      `缺少 ${missingFigures.length} 张被引用插图（首项: ${missingFigures[0].ref} @ ${missingFigures[0].file}:L${missingFigures[0].line}）`,
    );
  }
  if (missingStyles.length > 0) {
    blockingReasons.push(
      `缺少 ${missingStyles.length} 个样式文件（首项: ${missingStyles[0].name} @ ${missingStyles[0].file}:L${missingStyles[0].line}）`,
    );
  }
  if (missingBibFiles.length > 0) {
    blockingReasons.push(
      `缺少 ${missingBibFiles.length} 个参考文献库文件（首项: ${missingBibFiles[0].ref}）`,
    );
  }
  if (requireBbl && usesBibCommand && (bblStatus.status === "missing" || bblStatus.status === "stale")) {
    blockingReasons.push(bblStatus.message);
  }
  if (anonymousMode && anonymityFindings.length > 0) {
    blockingReasons.push(
      `检出 ${anonymityFindings.length} 处匿名/假名泄漏风险（首处: [${anonymityFindings[0].surface}] ${anonymityFindings[0].reason}）`,
    );
  }

  return {
    plannedAt: Date.now(),
    entryTex: entryFile,
    entryTexVersion: entryDoc.sourceSha256,
    venueId: journalId,
    venueName: journal?.name || journalId,
    stage,
    articleType,
    anonymityPolicy,
    anonymousMode,
    requireBbl,
    watchTerms,
    includedFiles,
    excludedItems,
    missingTexFiles: graph.missing,
    missingFigures,
    missingStyles,
    missingBibFiles,
    bblStatus,
    anonymityAudit: {
      checkedPdfPath: hasPdf ? defaultPdfRel : null,
      missingPdfTools,
      passed: anonymityFindings.length === 0,
      findings: anonymityFindings,
    },
    readyToBuild: blockingReasons.length === 0,
    blockingReasons,
  };
}

export async function rebuildPackageInCleanRoom(params: {
  packageDir: string;
  entryTex: string;
  engine?: CompileLatexInput["engine"];
  requireOriginalDirAbsent?: string;
  signal?: AbortSignal;
}): Promise<{
  result: CleanRoomRebuildResult;
  rebuiltPdfBuffer: Buffer | null;
}> {
  if (params.signal?.aborted) throw new AppError(499, "副本重建已取消");
  if (params.requireOriginalDirAbsent && existsSync(params.requireOriginalDirAbsent)) {
    throw new AppError(409, "洁净室验证要求原目录已移走或不可见");
  }
  const tmpParent = realpathSync(os.tmpdir());
  const cleanRoom = mkdtempSync(path.join(tmpParent, "pa-cleanroom-"));
  const engine = params.engine ?? "xelatex";
  try {
    cpSync(params.packageDir, cleanRoom, {
      recursive: true,
      dereference: false,
      filter: (src) => !lstatSync(src).isSymbolicLink(),
    });
    const entryAbs = resolveUnder(cleanRoom, params.entryTex);
    const compiled = await compileLatex({
      texFile: entryAbs,
      engine,
      useLatexmk: true,
      isolated: true,
      signal: params.signal,
    });
    const hasPdf = Boolean(compiled.success && compiled.pdfPath && existsSync(compiled.pdfPath));
    const buf = hasPdf ? readFileSync(compiled.pdfPath!) : null;
    return {
      result: {
        cleanRoomBuilt: compiled.success,
        deliverable: Boolean(compiled.success && compiled.deliverable !== false && buf && buf.length > 0),
        engine,
        command: compiled.command,
        errors: compiled.errors,
        warnings: compiled.warnings,
        rebuiltPdfSha256: buf ? versionOf(buf) : null,
        rebuiltPdfBytes: buf ? buf.length : 0,
      },
      rebuiltPdfBuffer: buf,
    };
  } finally {
    if (path.dirname(cleanRoom) === tmpParent && realpathSync(cleanRoom) === cleanRoom) {
      rmSync(cleanRoom, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

export async function buildAndVerifySubmissionBundle(params: {
  paperDir: string;
  entryTex?: string;
  expectedEntryVersion?: string;
  journalId?: string;
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
  anonymousMode?: boolean;
  requireBbl?: boolean;
  watchTerms?: string[];
  supplementaryFiles?: string[];
  engine?: CompileLatexInput["engine"];
  allowBuildWithWarnings?: boolean;
  externalOutputDir?: string;
  signal?: AbortSignal;
}): Promise<SubmissionBundleBuildResult> {
  const plan = await planSubmissionBundle(params);
  if (params.expectedEntryVersion && plan.entryTexVersion !== params.expectedEntryVersion) {
    throw new AppError(409, "主稿内容已发生变化，请刷新交付包清单后再构建");
  }
  if (!plan.readyToBuild && !params.allowBuildWithWarnings) {
    throw new AppError(422, `交付包存在未解决的阻塞项：${plan.blockingReasons.join("；")}`, { plan });
  }

  const bundleId = `${new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14)}-${randomUUID().slice(0, 8)}`;
  let bundleRootAbs: string;
  let bundleRootRel: string;
  if (params.externalOutputDir) {
    bundleRootAbs = path.resolve(params.externalOutputDir, bundleId);
    if (inside(path.resolve(params.paperDir), bundleRootAbs)) {
      throw new AppError(400, "externalOutputDir 应位于论文目录之外，或留空使用默认隔离输出区");
    }
    bundleRootRel = bundleRootAbs;
  } else {
    ensurePaperTmp(params.paperDir);
    const bundlesBase = resolveUnder(params.paperDir, "tmp/submission-bundles", true);
    mkdirSync(bundlesBase, { recursive: true });
    const bundlesIgnore = path.join(bundlesBase, ".gitignore");
    if (!existsSync(bundlesIgnore)) {
      writeFileSync(bundlesIgnore, "*\n", "utf8");
    }
    bundleRootRel = `tmp/submission-bundles/${bundleId}`;
    bundleRootAbs = resolveUnder(params.paperDir, bundleRootRel, true);
  }

  const packageDirAbs = path.join(bundleRootAbs, "package");
  mkdirSync(packageDirAbs, { recursive: true });

  try {
    // Stage every positively-included dependency into package/ and verify no concurrent mutation
    for (const item of plan.includedFiles) {
      if (params.signal?.aborted) throw new AppError(499, "交付包构建已取消");
      if (isForbiddenOutboundRelPath(item.relPath)) {
        throw new AppError(422, `安全拦截：禁止外发受保护路径 ${item.relPath}`);
      }
      const srcAbs = resolveUnder(params.paperDir, item.relPath);
      const currentSha = fileVersion(srcAbs);
      if (currentSha !== item.sourceSha256) {
        throw new AppError(409, `打包过程中源文件发生变化 (${item.relPath})，已中止并清理本次构建`);
      }
      const destAbs = resolveUnder(packageDirAbs, item.relPath);
      mkdirSync(path.dirname(destAbs), { recursive: true });

      if (item.role === "tex" && plan.anonymousMode) {
        const raw = readFileSync(srcAbs, "utf8").replace(/\r\n?/g, "\n");
        const redacted = redactTexComments(raw);
        writeFileSync(destAbs, redacted.text, "utf8");
        item.packagedSha256 = versionOf(redacted.text);
      } else if (item.role === "bibliography" && plan.anonymousMode) {
        const raw = readFileSync(srcAbs, "utf8").replace(/\r\n?/g, "\n");
        const stripped = raw.replace(/^[ \t]*%[^\n]*/gm, "");
        writeFileSync(destAbs, stripped, "utf8");
        item.packagedSha256 = versionOf(stripped);
      } else {
        copyFileSync(srcAbs, destAbs);
        item.packagedSha256 = currentSha!;
      }
    }

    // Rebuild strictly from an isolated copy of package/ in os.tmpdir()
    const { result: rebuild, rebuiltPdfBuffer } = await rebuildPackageInCleanRoom({
      packageDir: packageDirAbs,
      entryTex: plan.entryTex,
      engine: params.engine ?? "xelatex",
      signal: params.signal,
    });

    let rebuiltPdfPathAbs: string | null = null;
    let rebuiltPdfAnonymityFindings: AnonymityLeakFinding[] = [];
    if (rebuiltPdfBuffer) {
      rebuiltPdfPathAbs = path.join(bundleRootAbs, "rebuilt.pdf");
      writeFileSync(rebuiltPdfPathAbs, rebuiltPdfBuffer);
      if (plan.anonymousMode) {
        const postPdfAudit = await auditPdfAnonymitySurfaces({
          pdfAbsPath: rebuiltPdfPathAbs,
          pdfLabel: "rebuilt.pdf",
          watchTerms: plan.watchTerms,
        });
        rebuiltPdfAnonymityFindings = postPdfAudit.findings;
      }
    }

    const journal = getJournalById(plan.venueId);
    const frozenRulesSnapshot = journal
      ? evaluateVenueSubmissionRules({
          journal,
          stage: plan.stage,
          articleType: plan.articleType,
        })
      : null;

    const deliverable =
      plan.readyToBuild &&
      rebuild.deliverable &&
      (!plan.anonymousMode || rebuiltPdfAnonymityFindings.length === 0);

    const manifestPathAbs = path.join(bundleRootAbs, "build-manifest.json");
    writeJson(manifestPathAbs, {
      schemaVersion: 1,
      bundleId,
      createdAt: Date.now(),
      deliverable,
      entryTex: plan.entryTex,
      entryTexVersion: plan.entryTexVersion,
      venueId: plan.venueId,
      venueName: plan.venueName,
      stage: plan.stage,
      articleType: plan.articleType,
      anonymousMode: plan.anonymousMode,
      watchTermsCount: plan.watchTerms.length,
      frozenRulesSnapshot,
      files: plan.includedFiles,
      excludedCount: plan.excludedItems.length,
      rebuild,
      rebuiltPdfAnonymityFindings,
    });

    return {
      bundleId,
      createdAt: Date.now(),
      bundleRootRel,
      packageDirAbs,
      manifestPathAbs,
      rebuiltPdfPathAbs,
      plan,
      rebuild,
      rebuiltPdfAnonymityFindings,
      frozenRulesSnapshot,
      deliverable,
    };
  } catch (err) {
    if (existsSync(bundleRootAbs)) {
      rmSync(bundleRootAbs, { recursive: true, force: true, maxRetries: 3 });
    }
    throw err;
  }
}
