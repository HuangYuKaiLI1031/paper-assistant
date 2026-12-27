import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, rmdirSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AppError,
  type UploadFile,
  uploadData,
  fileVersion,
  publish,
  resolveUnder,
  singleName,
  versionOf,
} from "../../lib/files.js";
import { sendJson, readRequestBody } from "../httpBoundary.js";
import type { WorkspaceFile } from "../contracts.js";
import { applyChanges, undoBatchChanges } from "./edits.js";
import type { PaperWorkspace } from "../store.js";

export async function filesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  active: PaperWorkspace,
) {
  const route = url.pathname;
  const post = req.method === "POST";
  const body = post ? await readRequestBody(req) : Object.fromEntries(url.searchParams);
  const scope = body.scope === "code" ? "code" : "paper";
  const root = scope === "code" ? active.codeDir : active.paperDir;
  if (!root || !existsSync(root)) throw new AppError(404, "工作区目录不存在");
  const rel = String(body.path ?? "");
  if (post && (route === "/api/file/replace" || route === "/api/file/batch-replace")) {
    if (scope !== "paper") throw new AppError(400, "论文修订只适用于论文目录");
    return sendJson(res, 200, await applyChanges(root, body, route.endsWith("batch-replace")));
  }
  if (post && route === "/api/file/undo-batch") {
    if (scope !== "paper") throw new AppError(400, "批次撤销只适用于论文目录");
    return sendJson(res, 200, await undoBatchChanges(root, String(body.backupId ?? "")));
  }
  if (post && route === "/api/file/upload") {
    const items = body.files as UploadFile[];
    const dir = String(body.subDir ?? "");
    const uploaded = items.map((i) => (dir ? dir + "/" : "") + singleName(i.name));
    const edits = items.map((item, i) => ({
      file: resolveUnder(root, uploaded[i]),
      before: null,
      data: uploadData(item),
    }));
    if (edits.some((edit) => existsSync(edit.file)))
      throw new AppError(409, "已存在同名文件，整批未写入，请先改名");
    publish(edits, "上传文件");
    return sendJson(res, 200, { ok: true, uploaded, scope });
  }
  const target = resolveUnder(root, rel);
  if (!rel || target === resolveUnder(root, "")) throw new AppError(400, "请提供文件路径");
  if (route === "/api/folder/create" && post) {
    mkdirSync(target, { recursive: true });
    return sendJson(res, 200, { ok: true, path: rel, scope });
  }
  if (route === "/api/folder/delete" && post) {
    if (!existsSync(target) || !statSync(target).isDirectory()) throw new AppError(404, "目录不存在");
    if (readdirSync(target).length) throw new AppError(409, "保留非空目录");
    rmdirSync(target);
    return sendJson(res, 200, { ok: true, path: rel, scope });
  }
  if (route === "/api/file/create" && post) {
    if (existsSync(target)) throw new AppError(409, "同名文件已存在");
    const content = String(body.content ?? "");
    publish([{ file: target, before: null, data: content }], "创建文件");
    return sendJson(res, 200, { ok: true, path: rel, scope, version: versionOf(content) });
  }
  if (!existsSync(target) || !statSync(target).isFile()) throw new AppError(404, "找不到文件");
  if (post && route === "/api/file/delete") {
    const before = fileVersion(target);
    if (body.version !== before) throw new AppError(409, "删除前文件已变更，请重新确认");
    const backupDir = publish(
      [{ file: target, before, data: null }],
      "删除文件",
      scope === "paper" ? { paperDir: root } : true,
    );
    return sendJson(res, 200, { ok: true, path: rel, backupDir });
  }
  if (route !== "/api/file") throw new AppError(404, "未知文件操作");
  if (!post && url.searchParams.has("stat"))
    return sendJson(res, 200, { path: rel, scope, version: fileVersion(target) });
  if (statSync(target).size > 12 * 1024 * 1024)
    throw new AppError(413, "文本超过编辑器大小上限，请使用外部编辑器");
  const raw = readFileSync(target);
  const text = raw.toString("utf8");
  if (!Buffer.from(text).equals(raw) || text.includes("\0")) throw new AppError(415, "只可编辑 UTF-8 文本");
  const version = versionOf(raw);
  if (!post) return sendJson(res, 200, { path: rel, scope, content: text, version } satisfies WorkspaceFile);
  if (body.version !== version)
    throw new AppError(409, "磁盘文件已变更，草稿已保留，请对比后再保存", { content: text, version });
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let data = String(body.content).replace(/\r\n?|\n/g, eol);
  if (text.startsWith("\uFEFF") && !data.startsWith("\uFEFF")) data = "\uFEFF" + data;
  if (data !== text)
    publish(
      [{ file: target, before: version, data }],
      "编辑器保存",
      scope === "paper" ? { paperDir: root } : false,
    );
  return sendJson(res, 200, { ok: true, version: versionOf(data) });
}
