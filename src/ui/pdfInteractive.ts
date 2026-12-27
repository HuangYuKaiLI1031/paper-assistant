import { parsePdfPages } from "./pdfReadingOrder.js";
import { AppError } from "../lib/files.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, renameSync, readdirSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface PdfWordBox {
  x: number;
  y: number;
  w: number;
  h: number;
  t: string;
  eol?: boolean;
  line: number;
  sentence: number;
  paragraph: number;
  marginal?: true;
  join?: "tight" | "dehyphenate";
}

export type PdfColumnMode = "auto" | "single" | "two_column";

export interface PdfPageLayoutMeta {
  layoutKind: "single_column" | "two_column" | "sparse_two_column" | "mixed_spanning";
  confidence: "high" | "medium" | "low";
  columnGap?: number;
  note?: string;
}

export interface PdfPageLayout {
  page: number;
  width: number;
  height: number;
  words: PdfWordBox[];
  fullText: string;
  layoutMeta?: PdfPageLayoutMeta;
}

export interface PdfDocumentLayout {
  cacheKey: string;
  pageCount: number;
  pages: PdfPageLayout[];
  columnMode?: PdfColumnMode;
  layoutSummary?: {
    detectedMode: "single_column" | "two_column" | "mixed";
    sparseTwoColumnPages: number[];
    lowConfidencePages: number[];
  };
}

const CACHE_ROOT = path.join(os.tmpdir(), "paper-assistant-pdf-cache");
const layoutMemoryCache = new Map<string, { layout: PdfDocumentLayout; bytes: number; time: number }>();
const layoutPending = new Map<string, Promise<PdfDocumentLayout>>();
const imagePending = new Map<string, Promise<string>>();
const ttl = 24 * 3600 * 1000;
let lastSweep = 0;
function evictPngs(keep: string) {
  if (Date.now() - lastSweep < 60000) return;
  lastSweep = Date.now();
  try {
    const entries = [];
    for (const dir of readdirSync(CACHE_ROOT, { withFileTypes: true })) {
      if (!dir.isDirectory() || !/^[a-f0-9]{20}-r\d+$/.test(dir.name)) continue;
      const folder = path.join(CACHE_ROOT, dir.name);
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !/^page-\d+\.png$/.test(entry.name)) continue;
        const file = path.join(folder, entry.name),
          stat = statSync(file);
        entries.push({ file, bytes: stat.size, time: stat.mtimeMs });
      }
    }
    let size = entries.reduce((sum, x) => sum + x.bytes, 0);
    for (const e of entries.sort((a, b) => a.time - b.time)) {
      if (e.file !== keep && (lastSweep - e.time > ttl || size > 256 * 1024 ** 2)) {
        unlinkSync(e.file);
        size -= e.bytes;
      }
    }
  } catch {
    /* Cache eviction can race another process. */
  }
}
function verify(file: string, expected: string) {
  if (!existsSync(file) || getPdfCacheKey(file) !== expected)
    throw new AppError(409, "PDF 版本已变化，请刷新预览");
}

export function getPdfCacheKey(pdfAbsPath: string): string {
  const st = statSync(pdfAbsPath, { bigint: true });
  return createHash("sha1")
    .update(`${pdfAbsPath}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`)
    .digest("hex")
    .slice(0, 20);
}

export async function extractPdfLayout(
  pdfAbsPath: string,
  columnMode: PdfColumnMode = "auto",
): Promise<PdfDocumentLayout> {
  if (!existsSync(pdfAbsPath)) {
    throw new Error(`PDF not found: ${pdfAbsPath}`);
  }
  const cacheKey = getPdfCacheKey(pdfAbsPath);
  const memKey = `${cacheKey}:${columnMode}`;
  const cached = layoutMemoryCache.get(memKey);
  if (cached && Date.now() - cached.time < ttl) return cached.layout;
  const pending = layoutPending.get(memKey);
  if (pending) return pending;
  const run = extract(pdfAbsPath, cacheKey, memKey, columnMode).finally(() => layoutPending.delete(memKey));
  layoutPending.set(memKey, run);
  return run;
}
async function extract(pdfAbsPath: string, cacheKey: string, memKey: string, columnMode: PdfColumnMode) {
  const { stdout } = await execFileAsync("pdftotext", ["-bbox-layout", pdfAbsPath, "-"], {
    maxBuffer: 40 * 1024 * 1024,
    timeout: 45_000,
    windowsHide: true,
  });

  const pages = parsePdfPages(stdout, { columnMode });
  const sparseTwoColumnPages = pages
    .filter((p) => p.layoutMeta?.layoutKind === "sparse_two_column")
    .map((p) => p.page);
  const lowConfidencePages = pages.filter((p) => p.layoutMeta?.confidence === "low").map((p) => p.page);
  const twoColCount = pages.filter(
    (p) =>
      p.layoutMeta?.layoutKind === "two_column" ||
      p.layoutMeta?.layoutKind === "sparse_two_column" ||
      p.layoutMeta?.layoutKind === "mixed_spanning",
  ).length;
  const detectedMode =
    twoColCount === 0 ? "single_column" : twoColCount === pages.length ? "two_column" : "mixed";

  const docLayout: PdfDocumentLayout = {
    cacheKey,
    pageCount: pages.length,
    pages,
    columnMode,
    layoutSummary: {
      detectedMode,
      sparseTwoColumnPages,
      lowConfidencePages,
    },
  };

  verify(pdfAbsPath, cacheKey);
  const bytes = pages.reduce((sum, p) => sum + p.words.length * 220 + p.fullText.length * 4, 0);
  layoutMemoryCache.set(memKey, { layout: docLayout, bytes, time: Date.now() });
  let total = Array.from(layoutMemoryCache.values()).reduce((sum, item) => sum + item.bytes, 0);
  for (const [key, record] of layoutMemoryCache) {
    if (total > 64 * 1024 ** 2 || layoutMemoryCache.size > 20 || Date.now() - record.time > ttl) {
      layoutMemoryCache.delete(key);
      total -= record.bytes;
    }
  }
  return docLayout;
}
let rendering = 0;
const queue: Array<() => void> = [];
async function renderImage(file: string, page: number, dpi: number, cacheKey: string, dest: string) {
  if (rendering >= 3) await new Promise<void>((resolve) => queue.push(resolve));
  else rendering++;
  const temp = dest + "." + randomUUID();
  try {
    verify(file, cacheKey);
    await execFileAsync(
      "pdftoppm",
      ["-png", "-r", String(dpi), "-f", String(page), "-l", String(page), "-singlefile", file, temp],
      { timeout: 45000, windowsHide: true },
    );
    verify(file, cacheKey);
    if (!existsSync(temp + ".png") || !statSync(temp + ".png").size)
      throw new AppError(422, "PDF 页面渲染失败");
    renameSync(temp + ".png", dest);
    evictPngs(dest);
    return dest;
  } finally {
    const wake = queue.shift();
    if (wake) wake();
    else rendering--;
    if (existsSync(temp + ".png")) unlinkSync(temp + ".png");
  }
}
export async function renderPdfPagePng(
  file: string,
  page: number,
  dpi = 150,
  expected?: string,
): Promise<string> {
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000 ||
    !Number.isInteger(dpi) ||
    dpi < 36 ||
    dpi > 600
  )
    throw new AppError(400, "无效页码或分辨率");
  const cacheKey = expected ?? getPdfCacheKey(file);
  verify(file, cacheKey);
  const dir = path.join(CACHE_ROOT, cacheKey + "-r" + dpi);
  const dest = path.join(dir, "page-" + page + ".png");
  if (existsSync(dest) && statSync(dest).size > 0) {
    evictPngs(dest);
    return dest;
  }
  const hit = imagePending.get(dest);
  if (hit) return hit;
  mkdirSync(dir, { recursive: true });
  const pending = renderImage(file, page, dpi, cacheKey, dest).finally(() => imagePending.delete(dest));
  imagePending.set(dest, pending);
  return pending;
}
