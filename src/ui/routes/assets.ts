import { pipeline } from "node:stream/promises";
import { type RouteContext, safeResolve } from "./context.js";
import { corpusFile } from "../referenceCorpus.js";
import { AppError } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { createReadStream, existsSync, statSync } from "node:fs";
import path from "node:path";
import { renderVectorPdfOrAiToPng } from "../figureContext.js";
import { extractPdfLayout, getPdfCacheKey, renderPdfPagePng, type PdfColumnMode } from "../pdfInteractive.js";
import { pdfSentences } from "../pdfReadingOrder.js";
import { makeSourceReader, locatePdfSource } from "../suggestionSource.js";
import { locatePdfSentencesWithConfidence } from "../suggestionAlignment.js";

function parseColumnMode(raw: unknown): PdfColumnMode {
  if (raw === undefined || raw === null || raw === "") return "auto";
  if (raw === "auto" || raw === "single" || raw === "two_column") return raw;
  throw new AppError(400, "无效的 PDF 分栏模式，仅支持 auto / single / two_column");
}

function checkAsset(file: string, limit = 512 * 1024 ** 2) {
  const item = statSync(file);
  if (!item.isFile()) throw new AppError(404, "文件不存在");
  if (item.size > limit) throw new AppError(413, "文件过大，请用外部程序预览");
}
export async function assetsRoute({ req, res, url, active }: RouteContext) {
  async function sendFile(file: string, contentType: string, cache = false) {
    checkAsset(file);
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": cache ? "private, max-age=3600" : "no-store",
      "Content-Security-Policy":
        contentType === "image/svg+xml"
          ? "default-src 'none'; style-src 'unsafe-inline'; sandbox"
          : "default-src 'none'",
    });
    await pipeline(createReadStream(file), res);
  }
  // --- Interactive Selectable PDF APIs ---
  if (req.method === "POST" && (url.pathname === "/api/pdf/source" || url.pathname === "/api/pdf/locate")) {
    const body = await readRequestBody(req);
    const pdfFile = String(body.pdfFile);
    const target = safeResolve(active.paperDir, pdfFile);
    if (!target || !existsSync(target)) throw new AppError(404, "找不到当前 PDF，请重新编译。");
    checkAsset(target);
    if (getPdfCacheKey(target) !== body.cacheKey) throw new AppError(409, "PDF 已变化，请刷新预览后再定位。");
    if (url.pathname === "/api/pdf/source") {
      const docs = makeSourceReader(active.paperDir).suggestionDocs();
      const result = locatePdfSource(docs, String(body.selectedText), [
        String(body.activeTex ?? ""),
        pdfFile.replace(/\.pdf$/i, ".tex"),
      ]);
      sendJson(res, 200, result);
    } else {
      const columnMode = parseColumnMode(body.columnMode);
      const layout = await extractPdfLayout(target, columnMode);
      if (layout.cacheKey !== body.cacheKey) throw new AppError(409, "PDF 已变化，请刷新预览后再定位。");
      const located = locatePdfSentencesWithConfidence(
        String(body.excerpt),
        Number(body.start),
        Number(body.end),
        pdfSentences(layout.pages),
      );
      sendJson(res, 200, located);
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/pdf/layout") {
    const rel = url.searchParams.get("path") ?? "";
    if (!/\.pdf$/i.test(rel)) throw new AppError(400, "请选择 PDF 文件");
    const columnMode = parseColumnMode(url.searchParams.get("columnMode"));
    const target = safeResolve(active.paperDir, rel);
    if (!target || !existsSync(target)) {
      sendJson(res, 404, { error: "PDF not found" });
      return;
    }
    checkAsset(target);
    const layout = await extractPdfLayout(target, columnMode);
    sendJson(res, 200, layout);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/pdf/page-image") {
    const rel = url.searchParams.get("path") ?? "";
    const page = Number(url.searchParams.get("page") ?? 1);
    if (!/\.pdf$/i.test(rel)) throw new AppError(400, "请选择 PDF 文件");
    const target = safeResolve(active.paperDir, rel);
    if (!target || !existsSync(target)) {
      res.writeHead(404);
      res.end("PDF not found");
      return;
    }
    checkAsset(target);
    const pngPath = await renderPdfPagePng(target, page, 150, url.searchParams.get("k") ?? undefined);
    await sendFile(pngPath, "image/png", true);
    return;
  }

  // --- Stream PDF ---
  if (req.method === "GET" && url.pathname.startsWith("/pdf/")) {
    const rel = decodeURIComponent(url.pathname.slice("/pdf/".length));
    if (!/\.pdf$/i.test(rel)) throw new AppError(400, "请选择 PDF 文件");
    const target = safeResolve(active.paperDir, rel);
    if (!target || !existsSync(target)) {
      res.writeHead(404);
      res.end("PDF not found");
      return;
    }
    await sendFile(target, "application/pdf");
    return;
  }

  // --- Stream & Auto-Rasterize Figure / Image Assets (PNG, JPG, SVG, WebP, .AI, .PDF) ---
  if (req.method === "GET" && url.pathname === "/api/asset") {
    const rel = url.searchParams.get("path") ?? "";
    const scope = url.searchParams.get("scope") === "code" ? "code" : "paper";
    const baseDir = scope === "code" ? (active.codeDir ?? "") : active.paperDir;
    const target = safeResolve(baseDir, rel);
    if (!rel || !target || !existsSync(target)) {
      res.writeHead(404);
      res.end("Asset not found");
      return;
    }

    checkAsset(target, 128 * 1024 ** 2);
    const ext = path.extname(target).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".bmp": "image/bmp",
      ".svg": "image/svg+xml",
    };

    if (mimeMap[ext]) {
      await sendFile(target, mimeMap[ext]);
      return;
    }

    // For .ai / .pdf / .eps figures, auto-rasterize via pdftoppm in <200ms (or fallback to sibling .png)
    if (ext === ".ai" || ext === ".pdf" || ext === ".eps") {
      const renderedPng = await renderVectorPdfOrAiToPng(target, 200);
      if (renderedPng && existsSync(renderedPng)) {
        await sendFile(renderedPng, "image/png");
        return;
      }
      const siblingPng = safeResolve(baseDir, rel.replace(/\.(ai|pdf|eps)$/i, ".png"))!;
      if (existsSync(siblingPng)) {
        await sendFile(siblingPng, "image/png");
        return;
      }
    }

    res.writeHead(415);
    res.end("Unsupported preview format");
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/corpora/pdf") {
    const rel = url.searchParams.get("path") ?? "";
    const target = corpusFile(active.paperDir, rel);
    if (!rel || !/\.pdf$/i.test(rel) || !target || !existsSync(target)) {
      res.writeHead(404);
      res.end("Reference PDF not found");
      return;
    }
    await sendFile(target, "application/pdf");
    return;
  }

  throw new AppError(404, "未知的工作台请求");
}
