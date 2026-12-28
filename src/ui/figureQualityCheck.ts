import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { AppError, fileVersion, resolveUnder, writeJson } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { readImageDimensions, resolveFigureContextInPaper } from "./figureContext.js";
import { entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";

const execFileAsync = promisify(execFile);

export type ConfirmedFigureKind = "unconfirmed" | "photo" | "combo" | "line_art";

export const KIND_PPI_THRESHOLDS: Record<
  Exclude<ConfirmedFigureKind, "unconfirmed">,
  { minPpi: number; label: string }
> = {
  photo: { minPpi: 300, label: "照片/显微/实拍影像 (≥ 300 ppi)" },
  combo: { minPpi: 500, label: "图文混合/带字标注图像 (≥ 500 ppi)" },
  line_art: { minPpi: 1000, label: "纯线条图/曲线框图位图 (≥ 1000 ppi，建议矢量 PDF)" },
};

interface StoredFigureKindEntry {
  figureKind: ConfirmedFigureKind;
  lockedSeriesColors?: string[];
  updatedAt: number;
}

interface StoredFigureChecksFile {
  schemaVersion: 1;
  entries: Record<string, StoredFigureKindEntry>;
}

export interface PdfRasterPlacementReport {
  figureKey: string;
  page: number;
  pdfObjectNum: number;
  matchedFigurePath?: string;
  figureNumber?: number;
  panelId?: string;
  label?: string;
  parentLabel?: string;
  texFile?: string;
  lineStart?: number;
  widthSpec?: string;
  pixelWidth: number;
  pixelHeight: number;
  colorSpace: string;
  xPpi: number;
  yPpi: number;
  effectivePpi: number;
  placedWidthMm: number;
  placedHeightMm: number;
  figureKind: ConfirmedFigureKind;
  requiredMinPpi: number | null;
  status: "pending_kind_confirmation" | "pass" | "low_ppi";
  referenceThresholds: {
    photoMinPpi: number;
    comboMinPpi: number;
    lineArtMinPpi: number;
  };
  message: string;
}

export interface PdfFontEntryReport {
  name: string;
  type: string;
  embedded: boolean;
  subset: boolean;
  unicode: boolean;
}

export interface FigureLabelLegendIssue {
  figurePath: string;
  panelId?: string;
  texFile?: string;
  lineStart?: number;
  kind: "missing_caption" | "missing_label" | "unreferenced_figure" | "missing_legend" | "tiny_font";
  severity: "warn" | "info";
  message: string;
}

export interface CompiledPdfFigureQualityReport {
  pdfRelPath: string;
  pdfVersion: string;
  overallStatus: "pass" | "issues_found" | "pending_confirmation" | "unchecked";
  rasterCheckStatus: "checked" | "unchecked";
  fontCheckStatus: "checked" | "unchecked";
  missingTools: string[];
  rasterPlacements: PdfRasterPlacementReport[];
  fontsSummary: {
    totalFonts: number;
    embeddedAll: boolean;
    unembeddedFonts: string[];
    type3Fonts: string[];
    fonts: PdfFontEntryReport[];
  };
  labelAndLegendIssues: FigureLabelLegendIssue[];
}

function figureChecksStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/figure-checks.json", true);
}

export function loadFigureChecksStore(paperDir: string): StoredFigureChecksFile {
  const fp = figureChecksStorePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, entries: {} };
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8"));
    return {
      schemaVersion: 1,
      entries: parsed?.entries && typeof parsed.entries === "object" ? parsed.entries : {},
    };
  } catch {
    return { schemaVersion: 1, entries: {} };
  }
}

export function saveConfirmedFigureKind(params: {
  paperDir: string;
  figureKey: string;
  figureKind: ConfirmedFigureKind;
  lockedSeriesColors?: string[];
}) {
  const key = params.figureKey.trim().replace(/\\/g, "/");
  if (!key) throw new AppError(400, "缺少图形标识 figureKey");
  const store = loadFigureChecksStore(params.paperDir);
  const prev = store.entries[key];
  store.entries[key] = {
    figureKind: params.figureKind,
    lockedSeriesColors: params.lockedSeriesColors ?? prev?.lockedSeriesColors,
    updatedAt: Date.now(),
  };
  writeJson(figureChecksStorePath(params.paperDir), store);
  return {
    ok: true,
    figureKey: key,
    entry: store.entries[key],
  };
}

function defaultWhichBinary(binary: string): boolean {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(cmd, [binary], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 3500,
  });
  return res.status === 0;
}

export function parsePhysicalTexWidthMm(widthSpec?: string): number | undefined {
  if (!widthSpec) return undefined;
  const trimmed = widthSpec.trim();
  const m = trimmed.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(mm|cm|in|pt|bp)$/i);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2].toLowerCase();
  if (unit === "mm") return val;
  if (unit === "cm") return val * 10;
  if (unit === "in") return val * 25.4;
  if (unit === "bp") return (val / 72) * 25.4;
  if (unit === "pt") return (val / 72.27) * 25.4;
  return undefined;
}

interface ManuscriptFigureOccurrenceSlot {
  figurePath: string;
  isRaster: boolean;
  pixelWidth?: number;
  pixelHeight?: number;
  figureNumber?: number;
  panelId?: string;
  label?: string;
  parentLabel?: string;
  caption: string;
  texFile: string;
  lineStart: number;
  widthSpec?: string;
  expectedWidthMm?: number;
  proseMentionCount: number;
}

function collectManuscriptFigureSlots(
  paperDir: string,
  allFiles: string[],
): ManuscriptFigureOccurrenceSlot[] {
  const imageExt = /\.(pdf|png|jpe?g|eps|svg|ai)$/i;
  const rasterExt = /\.(png|jpe?g|bmp|tif?f)$/i;
  const imageFiles = allFiles.filter((f) => imageExt.test(f));

  const slots: ManuscriptFigureOccurrenceSlot[] = [];
  for (const imgRel of imageFiles) {
    let ctx;
    try {
      ctx = resolveFigureContextInPaper(paperDir, imgRel, allFiles);
    } catch {
      continue;
    }
    if (!ctx.occurrences.length) continue;
    const abs = resolveUnder(paperDir, imgRel);
    const dims = rasterExt.test(imgRel) ? readImageDimensions(abs) : {};
    for (const occ of ctx.occurrences) {
      slots.push({
        figurePath: ctx.figurePath,
        isRaster: rasterExt.test(imgRel),
        pixelWidth: dims.width ?? ctx.pixelWidth,
        pixelHeight: dims.height ?? ctx.pixelHeight,
        figureNumber: occ.figureNumber,
        panelId: occ.panelId,
        label: occ.label || undefined,
        parentLabel: occ.parentLabel,
        caption: occ.caption,
        texFile: occ.texFile,
        lineStart: occ.lineStart,
        widthSpec: occ.widthSpec,
        expectedWidthMm: parsePhysicalTexWidthMm(occ.widthSpec),
        proseMentionCount: ctx.proseMentions.length,
      });
    }
  }

  // Sort slots by figureNumber & panelId / file line order
  const texFiles = allFiles.filter(isManuscript);
  let orderedTex = texFiles;
  try {
    const main = entryFor(paperDir, undefined, loadPaperProjectConfig(paperDir).mainTexFile, texFiles);
    orderedTex = [...new Set([main, ...texFiles])];
  } catch {
    orderedTex = texFiles;
  }
  slots.sort((a, b) => {
    if ((a.figureNumber ?? 9999) !== (b.figureNumber ?? 9999)) {
      return (a.figureNumber ?? 9999) - (b.figureNumber ?? 9999);
    }
    const fa = orderedTex.indexOf(a.texFile);
    const fb = orderedTex.indexOf(b.texFile);
    if (fa !== fb) return fa - fb;
    return a.lineStart - b.lineStart;
  });

  return slots;
}

function inspectSvgAndPlotLegendsAndFonts(
  paperDir: string,
  allFiles: string[],
  slots: ManuscriptFigureOccurrenceSlot[],
): FigureLabelLegendIssue[] {
  const issues: FigureLabelLegendIssue[] = [];
  const checkedCaptions = new Set<string>();

  for (const s of slots) {
    const occKey = `${s.texFile}:${s.lineStart}:${s.figurePath}`;
    if (checkedCaptions.has(occKey)) continue;
    checkedCaptions.add(occKey);

    if (!s.caption.trim()) {
      issues.push({
        figurePath: s.figurePath,
        panelId: s.panelId,
        texFile: s.texFile,
        lineStart: s.lineStart,
        kind: "missing_caption",
        severity: "warn",
        message: `图 ${s.panelId || s.figurePath} 缺少可唯一识别的 \\caption 图注`,
      });
    }
    if (!s.label && !s.parentLabel) {
      issues.push({
        figurePath: s.figurePath,
        panelId: s.panelId,
        texFile: s.texFile,
        lineStart: s.lineStart,
        kind: "missing_label",
        severity: "warn",
        message: `图 ${s.panelId || s.figurePath} 缺少 \\label 标签，无法在正文交叉引用`,
      });
    } else if (s.proseMentionCount === 0) {
      issues.push({
        figurePath: s.figurePath,
        panelId: s.panelId,
        texFile: s.texFile,
        lineStart: s.lineStart,
        kind: "unreferenced_figure",
        severity: "info",
        message: `图 ${s.panelId || s.figurePath} (${s.label || s.parentLabel}) 尚未在正文通过 \\ref 引用`,
      });
    }
  }

  // Check SVG font sizes and .plot.json multi-series legend presence
  for (const rel of allFiles) {
    if (/\.svg$/i.test(rel)) {
      const abs = resolveUnder(paperDir, rel);
      if (!existsSync(abs) || statSync(abs).size > 2 * 1024 * 1024) continue;
      const svg = readFileSync(abs, "utf8");
      const tinySizes: number[] = [];
      for (const m of svg.matchAll(/font-size\s*=\s*["']([\d.]+)(?:pt|px)?["']/gi)) {
        const sz = Number(m[1]);
        if (Number.isFinite(sz) && sz > 0 && sz < 6) tinySizes.push(sz);
      }
      if (tinySizes.length > 0) {
        issues.push({
          figurePath: rel,
          kind: "tiny_font",
          severity: "warn",
          message: `矢量图 ${rel} 含有小于 6pt 的过小字号 (${Math.min(...tinySizes)}pt)，成稿缩印后可能难以辨认`,
        });
      }
    }
    if (/\.plot\.json$/i.test(rel)) {
      const abs = resolveUnder(paperDir, rel);
      if (!existsSync(abs)) continue;
      try {
        const spec = JSON.parse(readFileSync(abs, "utf8"));
        const seriesCount = spec?.lockedSeriesColors ? Object.keys(spec.lockedSeriesColors).length : 0;
        const svgRel = `${spec.subDir || "figures"}/${spec.figureBaseName}.svg`;
        const svgAbs = resolveUnder(paperDir, svgRel);
        if (seriesCount > 1 && existsSync(svgAbs)) {
          const svg = readFileSync(svgAbs, "utf8");
          const missingSeriesInSvg = Object.keys(spec.lockedSeriesColors).filter(
            (name) => !svg.includes(name),
          );
          if (missingSeriesInSvg.length > 0) {
            issues.push({
              figurePath: svgRel,
              kind: "missing_legend",
              severity: "warn",
              message: `多系列图稿 ${svgRel} 缺少系列图例项 (${missingSeriesInSvg.join("、")})`,
            });
          }
        }
      } catch {
        // ignore malformed custom json
      }
    }
  }

  // Also check raw TeX tikzpicture / pgfplots multi-plot blocks without \legend or \addlegendentry
  for (const texRel of allFiles.filter(isManuscript)) {
    const abs = resolveUnder(paperDir, texRel);
    if (!existsSync(abs) || statSync(abs).size > 4 * 1024 * 1024) continue;
    const masked = maskTex(readFileSync(abs, "utf8"));
    for (const m of masked.matchAll(/\\begin\s*\{axis\}([\s\S]*?)\\end\s*\{axis\}/g)) {
      const addPlots = [...m[1].matchAll(/\\addplot\b/g)].length;
      const hasLegend = /\\(?:legend|addlegendentry)\b/.test(m[1]);
      if (addPlots >= 2 && !hasLegend) {
        const lineStart = masked.slice(0, m.index).split("\n").length;
        issues.push({
          figurePath: texRel,
          texFile: texRel,
          lineStart,
          kind: "missing_legend",
          severity: "warn",
          message: `${texRel}:L${lineStart} 的 pgfplots 坐标轴绘制了 ${addPlots} 条曲线但未声明 \\legend 或 \\addlegendentry`,
        });
      }
    }
  }

  return issues;
}

function resolveDefaultCompiledPdf(paperDir: string, allFiles: string[], requestedPdf?: string): string {
  if (requestedPdf?.trim()) {
    return requestedPdf.trim().replace(/\\/g, "/");
  }
  try {
    const cfgMain = loadPaperProjectConfig(paperDir).mainTexFile;
    const mainTex = entryFor(paperDir, undefined, cfgMain, allFiles.filter(isManuscript));
    const candidatePdf = mainTex.replace(/\.tex$/i, ".pdf");
    if (existsSync(resolveUnder(paperDir, candidatePdf))) return candidatePdf;
  } catch {
    // fallback below
  }
  const rootPdf = allFiles.find((f) => /\.pdf$/i.test(f) && !f.includes("/"));
  if (rootPdf) return rootPdf;
  throw new AppError(404, "尚未找到已编译的成稿 PDF，请先编译论文后再执行成稿图形检查");
}

export async function inspectCompiledPdfFigures(params: {
  paperDir: string;
  pdfRelPath?: string;
  which?: (binary: string) => boolean;
}): Promise<CompiledPdfFigureQualityReport> {
  const which = params.which ?? defaultWhichBinary;
  const allFiles = walkFiles(params.paperDir);
  const pdfRelPath = resolveDefaultCompiledPdf(params.paperDir, allFiles, params.pdfRelPath);
  const pdfAbs = resolveUnder(params.paperDir, pdfRelPath);
  if (!existsSync(pdfAbs) || !statSync(pdfAbs).isFile()) {
    throw new AppError(404, `未找到成稿 PDF 文件: ${pdfRelPath}`);
  }
  const pdfVersion = fileVersion(pdfAbs) || "";
  const store = loadFigureChecksStore(params.paperDir);
  const slots = collectManuscriptFigureSlots(params.paperDir, allFiles);
  const labelAndLegendIssues = inspectSvgAndPlotLegendsAndFonts(params.paperDir, allFiles, slots);

  const missingTools: string[] = [];
  const hasPdfimages = which("pdfimages");
  const hasPdffonts = which("pdffonts");

  let rasterCheckStatus: "checked" | "unchecked" = "unchecked";
  const rasterPlacements: PdfRasterPlacementReport[] = [];

  if (!hasPdfimages) {
    missingTools.push("pdfimages");
  } else {
    const { stdout } = await execFileAsync("pdfimages", ["-list", pdfAbs], {
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    rasterCheckStatus = "checked";

    const rasterSlots = slots.filter((s) => s.isRaster);
    const usedSlotIndices = new Set<number>();

    const lines = stdout.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!/^\d+\s+\d+\s+image\s+/.test(trimmed)) continue;
      const cols = trimmed.split(/\s+/);
      if (cols.length < 14) continue;
      const page = Number(cols[0]);
      const pdfObjectNum = Number(cols[1]);
      const pixelWidth = Number(cols[3]);
      const pixelHeight = Number(cols[4]);
      const colorSpace = cols[5];
      const xPpi = Number(cols[12]);
      const yPpi = Number(cols[13]);
      if (!Number.isFinite(page) || !Number.isFinite(xPpi) || !Number.isFinite(yPpi)) continue;

      const effectivePpi = Math.min(xPpi, yPpi);
      const placedWidthMm = xPpi > 0 ? Number(((pixelWidth / xPpi) * 25.4).toFixed(1)) : 0;
      const placedHeightMm = yPpi > 0 ? Number(((pixelHeight / yPpi) * 25.4).toFixed(1)) : 0;

      // Match back to manuscript figure/subpanel slot by (pixelWidth, pixelHeight, expectedWidthMm) then reading order
      let matchedIdx = rasterSlots.findIndex(
        (s, idx) =>
          !usedSlotIndices.has(idx) &&
          s.pixelWidth === pixelWidth &&
          s.pixelHeight === pixelHeight &&
          s.expectedWidthMm !== undefined &&
          Math.abs(s.expectedWidthMm - placedWidthMm) <= 2.5,
      );
      if (matchedIdx < 0) {
        matchedIdx = rasterSlots.findIndex(
          (s, idx) =>
            !usedSlotIndices.has(idx) && s.pixelWidth === pixelWidth && s.pixelHeight === pixelHeight,
        );
      }
      if (matchedIdx < 0) {
        matchedIdx = rasterSlots.findIndex((_, idx) => !usedSlotIndices.has(idx));
      }

      let matchedSlot: ManuscriptFigureOccurrenceSlot | undefined;
      if (matchedIdx >= 0) {
        usedSlotIndices.add(matchedIdx);
        matchedSlot = rasterSlots[matchedIdx];
      }

      const figureKey = matchedSlot?.figurePath || `pdf:${pdfRelPath}:p${page}:img${pdfObjectNum}`;
      const savedKind = store.entries[figureKey]?.figureKind ?? "unconfirmed";

      let status: PdfRasterPlacementReport["status"] = "pending_kind_confirmation";
      let requiredMinPpi: number | null = null;
      let message = "";

      const locTag = `第 ${page} 页${matchedSlot?.panelId ? ` · 图 ${matchedSlot.panelId}` : ""}${
        matchedSlot?.figurePath ? ` (${matchedSlot.figurePath})` : ""
      }`;

      if (savedKind === "unconfirmed") {
        status = "pending_kind_confirmation";
        requiredMinPpi = null;
        const lowHint =
          effectivePpi < 300 ? `（注意：${effectivePpi} ppi 已低于实拍图最低 300 ppi 参考线）` : "";
        message = `${locTag}：实测放置宽度 ${placedWidthMm} mm，有效分辨率 ${effectivePpi} ppi${lowHint}。请先人工确认图种（照片 ≥300 / 混合 ≥500 / 线条 ≥1000 ppi）后再启用对应合规判定。`;
      } else {
        const rule = KIND_PPI_THRESHOLDS[savedKind];
        requiredMinPpi = rule.minPpi;
        if (effectivePpi >= rule.minPpi) {
          status = "pass";
          message = `✓ ${locTag}：放置宽度 ${placedWidthMm} mm，有效分辨率 ${effectivePpi} ppi，符合已确认图种「${rule.label}」要求。`;
        } else {
          status = "low_ppi";
          const maxSafeWidthMm = ((pixelWidth / rule.minPpi) * 25.4).toFixed(1);
          const minNeededPx = Math.ceil((placedWidthMm / 25.4) * rule.minPpi);
          message = `⚠ ${locTag}：有效分辨率仅 ${effectivePpi} ppi（放置宽 ${placedWidthMm} mm），低于「${rule.label}」要求；请将放置宽度缩至 ≤ ${maxSafeWidthMm} mm 或替换为宽度 ≥ ${minNeededPx} px 的高清图/矢量 PDF。`;
        }
      }

      rasterPlacements.push({
        figureKey,
        page,
        pdfObjectNum,
        matchedFigurePath: matchedSlot?.figurePath,
        figureNumber: matchedSlot?.figureNumber,
        panelId: matchedSlot?.panelId,
        label: matchedSlot?.label,
        parentLabel: matchedSlot?.parentLabel,
        texFile: matchedSlot?.texFile,
        lineStart: matchedSlot?.lineStart,
        widthSpec: matchedSlot?.widthSpec,
        pixelWidth,
        pixelHeight,
        colorSpace,
        xPpi,
        yPpi,
        effectivePpi,
        placedWidthMm,
        placedHeightMm,
        figureKind: savedKind,
        requiredMinPpi,
        status,
        referenceThresholds: {
          photoMinPpi: 300,
          comboMinPpi: 500,
          lineArtMinPpi: 1000,
        },
        message,
      });
    }
  }

  let fontCheckStatus: "checked" | "unchecked" = "unchecked";
  const fonts: PdfFontEntryReport[] = [];
  const unembeddedFonts: string[] = [];
  const type3Fonts: string[] = [];

  if (!hasPdffonts) {
    missingTools.push("pdffonts");
  } else {
    const { stdout } = await execFileAsync("pdffonts", [pdfAbs], {
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    fontCheckStatus = "checked";
    const lines = stdout.split(/\r?\n/);
    let pastSeparator = false;
    for (const line of lines) {
      if (/^-{5,}/.test(line.trim())) {
        pastSeparator = true;
        continue;
      }
      if (!pastSeparator || !line.trim()) continue;
      const tailMatch = line.match(/\s+(yes|no)\s+(yes|no)\s+(yes|no)\s+(?:\d+\s+\d+|\[none\])\s*$/i);
      if (!tailMatch || tailMatch.index === undefined) continue;
      const embedded = tailMatch[1].toLowerCase() === "yes";
      const subset = tailMatch[2].toLowerCase() === "yes";
      const unicode = tailMatch[3].toLowerCase() === "yes";
      const leftCols = line.slice(0, tailMatch.index).trim().split(/\s+/);
      const name = leftCols[0] || "(unnamed)";
      const type = leftCols.slice(1, Math.max(2, leftCols.length - 1)).join(" ") || "Unknown";

      fonts.push({ name, type, embedded, subset, unicode });
      if (!embedded && !unembeddedFonts.includes(name)) unembeddedFonts.push(name);
      if (/type\s*3\b/i.test(type) && !type3Fonts.includes(name)) type3Fonts.push(name);
    }
  }

  let overallStatus: CompiledPdfFigureQualityReport["overallStatus"];
  if (rasterCheckStatus === "unchecked" || fontCheckStatus === "unchecked") {
    overallStatus = "unchecked";
  } else if (
    rasterPlacements.some((r) => r.status === "low_ppi") ||
    unembeddedFonts.length > 0 ||
    type3Fonts.length > 0 ||
    labelAndLegendIssues.some((i) => i.severity === "warn")
  ) {
    overallStatus = "issues_found";
  } else if (rasterPlacements.some((r) => r.status === "pending_kind_confirmation")) {
    overallStatus = "pending_confirmation";
  } else {
    overallStatus = "pass";
  }

  return {
    pdfRelPath,
    pdfVersion,
    overallStatus,
    rasterCheckStatus,
    fontCheckStatus,
    missingTools,
    rasterPlacements,
    fontsSummary: {
      totalFonts: fonts.length,
      embeddedAll: fontCheckStatus === "checked" && unembeddedFonts.length === 0,
      unembeddedFonts,
      type3Fonts,
      fonts,
    },
    labelAndLegendIssues,
  };
}
