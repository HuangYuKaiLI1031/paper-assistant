import busboy from "busboy";
import { createWriteStream, existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import os from "node:os";
import path from "node:path";
import { AppError, singleName, StagedUpload } from "../lib/files.js";

export const MAX_FILE = 32 * 1024 * 1024;
const maxEnvelope = MAX_FILE + 128 * 1024;
export const uploadRoutes = new Set([
  "/api/file/upload",
  "/api/templates/upload",
  "/api/corpora/upload",
  "/api/corpora/attach-pdf",
]);
const staging = new WeakMap<IncomingMessage, string>();
export function releaseUploads(req: IncomingMessage) {
  const folder = staging.get(req);
  if (!folder) return;
  staging.delete(req);
  if (
    path.dirname(folder) === realpathSync(os.tmpdir()) &&
    path.basename(folder).startsWith("pa-upload-") &&
    existsSync(folder) &&
    realpathSync(folder) === folder
  )
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
}

export async function readMultipart(req: IncomingMessage, route: string) {
  if (!uploadRoutes.has(route)) throw new AppError(415, "该接口不支持附件");
  const over = () => new AppError(413, "最多 64 个附件，合计不超过 32 MiB");
  if (Number(req.headers["content-length"]) > maxEnvelope) throw over();
  let parser;
  try {
    parser = busboy({
      headers: req.headers,
      preservePath: true,
      defParamCharset: "utf8",
      limits: { files: 64, fields: 6, fieldSize: 4096, parts: 72, fileSize: MAX_FILE + 1 },
    });
  } catch {
    throw new AppError(400, "上传表单缺少有效边界");
  }
  const folder = mkdtempSync(path.join(realpathSync(os.tmpdir()), "pa-upload-"));
  staging.set(req, folder);
  const fields: Record<string, string> = Object.create(null);
  const files: { name: string; path: string; size: number }[] = [];
  const writes: Promise<void>[] = [];
  let received = 0,
    total = 0;
  let error: AppError | undefined;
  const tooMuch = () => {
    error ??= over();
  };
  const invalid = () => {
    error ??= new AppError(400, "上传文件名、表单字段或附件内容无效");
  };
  parser.on("fieldsLimit", tooMuch).on("filesLimit", tooMuch).on("partsLimit", tooMuch);
  parser.on("field", (key, value, info) => {
    if (
      info.nameTruncated ||
      info.valueTruncated ||
      !["scope", "subDir", "overwrite", "journalId", "itemId", "track"].includes(key) ||
      Object.hasOwn(fields, key)
    )
      invalid();
    else fields[key] = value;
  });
  parser.on("file", (key, stream, { filename }) => {
    let name = "";
    try {
      name = singleName(filename ?? "");
    } catch {
      invalid();
    }
    if (key !== "files" || !name || name.length > 255 || name.includes("\uFFFD")) invalid();
    if (error) {
      stream.on("error", invalid);
      stream.resume();
      return;
    }
    const item = { name, path: path.join(folder, String(files.length)), size: 0 };
    files.push(item);
    stream.on("limit", tooMuch);
    stream.on("data", (chunk: Buffer) => {
      item.size += chunk.length;
      total += chunk.length;
      if (total > MAX_FILE) tooMuch();
    });
    writes.push(
      pipeline(stream, createWriteStream(item.path, { flags: "wx", mode: 0o600, flush: true })).catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code === "ENOSPC" || e.code === "EACCES")
            error ??= new AppError(507, "无法暂存附件，请检查磁盘空间或权限");
          else invalid();
          parser.destroy(e);
        },
      ),
    );
  });
  async function* bounded() {
    // Keep the socket available for a structured error reply even for chunked requests.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      received += chunk.length;
      if (received > maxEnvelope) throw over();
      yield chunk;
    }
  }
  try {
    await pipeline(Readable.from(bounded()), parser, { signal: AbortSignal.timeout(120000) });
  } catch (e) {
    if (e instanceof AppError) error = e;
    else invalid();
    req.resume();
  } finally {
    await Promise.all(writes);
  }
  if (error) throw error;
  if (!req.complete || !files.length) throw new AppError(400, "附件未上传完整");
  const items = files.map((f) => ({ name: f.name, staged: new StagedUpload(f.path, f.size) }));
  if (route === "/api/corpora/attach-pdf") {
    if (items.length !== 1) throw new AppError(400, "请一次补充一个 PDF");
    return { ...fields, fileName: items[0].name, staged: items[0].staged };
  }
  return { ...fields, files: items };
}
