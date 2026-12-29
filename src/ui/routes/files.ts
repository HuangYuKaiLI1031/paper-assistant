import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  AppError,
  type Edit,
  fileVersion,
  inside,
  publish,
  resolveUnder,
  sameFile,
  singleName,
  type UploadFile,
  uploadData,
  versionOf,
  withFileLocks,
  writeJson,
} from "../../lib/files.js";
import { classifyWorkspaceFilePool } from "../backupManager.js";
import type { WorkspaceFile } from "../contracts.js";
import { loadDataBindings, saveDataBindings } from "../dataTraceability.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { isManuscript, maskTex, walkFiles } from "../paperTree.js";
import type { PaperWorkspace } from "../store.js";
import { applyChanges, undoBatchChanges } from "./edits.js";

function collectNestedFilesAndDirs(
  root: string,
  relDir: string,
): { files: Array<{ rel: string; abs: string }>; dirsBottomUp: string[] } {
  const files: Array<{ rel: string; abs: string }> = [];
  const dirsBottomUp: string[] = [];
  const visit = (curRel: string) => {
    const absDir = resolveUnder(root, curRel);
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const e of entries) {
      const childRel = curRel ? `${curRel}/${e.name}` : e.name;
      const childAbs = resolveUnder(root, childRel);
      if (e.isDirectory()) {
        visit(childRel);
      } else if (e.isFile()) {
        files.push({ rel: childRel.replace(/\\/g, "/"), abs: childAbs });
      } else {
        throw new AppError(409, `目录包含非常规文件或链接: ${childRel}`);
      }
    }
    dirsBottomUp.push(absDir);
  };
  visit(relDir.replace(/\\/g, "/"));
  return { files, dirsBottomUp };
}

function rewriteTexReferencesOnRename(
  paperDir: string,
  renameMap: Map<string, string>,
): { edits: Edit[]; updatedTexFiles: string[] } {
  const edits: Edit[] = [];
  const updatedTexFiles: string[] = [];
  if (!renameMap.size) return { edits, updatedTexFiles };

  const lowerToNew = new Map<string, { oldRel: string; newRel: string }>();
  for (const [oldRel, newRel] of renameMap.entries()) {
    lowerToNew.set(oldRel.toLowerCase(), { oldRel, newRel });
  }

  const texFiles = walkFiles(paperDir).filter((f) => isManuscript(f) && !renameMap.has(f));
  const macroRe =
    /\\(input|include|subfile|includegraphics|bibliography|addbibresource)(?![a-zA-Z@])(\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;

  for (const texRel of texFiles) {
    const abs = resolveUnder(paperDir, texRel);
    if (!existsSync(abs) || !statSync(abs).isFile() || statSync(abs).size > 8 * 1024 * 1024) continue;
    const raw = readFileSync(abs, "utf8");
    const masked = maskTex(raw);
    const texDir = path.posix.dirname(texRel);
    const replacements: Array<{ start: number; end: number; text: string }> = [];

    for (const m of masked.matchAll(macroRe)) {
      const kind = m[1];
      const fullMatch = m[0];
      const braceOpenOffset = fullMatch.lastIndexOf("{");
      if (braceOpenOffset < 0) continue;
      const argStart = (m.index ?? 0) + braceOpenOffset + 1;
      const argEnd = (m.index ?? 0) + fullMatch.length - 1;
      const rawArg = raw.slice(argStart, argEnd);

      const parts = kind === "bibliography" ? rawArg.split(",") : [rawArg];
      let changed = false;
      const nextParts = parts.map((part) => {
        const trimmed = part.trim().replace(/\\/g, "/");
        if (!trimmed) return part;
        const hadExt = Boolean(path.posix.extname(trimmed));
        const candidateExts =
          kind === "bibliography"
            ? hadExt
              ? [""]
              : [".bib"]
            : kind === "input" || kind === "include" || kind === "subfile"
              ? hadExt
                ? [""]
                : [".tex"]
              : hadExt
                ? [""]
                : ["", ".pdf", ".png", ".jpg", ".jpeg", ".eps", ".svg"];

        for (const baseDir of ["", ...(texDir !== "." ? [texDir] : [])]) {
          for (const ext of candidateExts) {
            const norm = path.posix.normalize((baseDir ? baseDir + "/" : "") + trimmed + ext);
            const hit = lowerToNew.get(norm.toLowerCase());
            if (hit) {
              changed = true;
              const newTarget =
                baseDir && hit.newRel.startsWith(baseDir + "/")
                  ? hit.newRel.slice(baseDir.length + 1)
                  : hit.newRel;
              const oldExt = path.posix.extname(hit.oldRel);
              const newExt = path.posix.extname(newTarget);
              const formatted =
                !hadExt && oldExt.toLowerCase() === newExt.toLowerCase() && newExt
                  ? newTarget.slice(0, -newExt.length)
                  : newTarget;
              return part.replace(part.trim(), formatted);
            }
          }
        }
        return part;
      });

      if (changed) {
        replacements.push({ start: argStart, end: argEnd, text: nextParts.join(",") });
      }
    }

    if (replacements.length) {
      let nextTex = raw;
      for (let i = replacements.length - 1; i >= 0; i--) {
        const r = replacements[i];
        nextTex = nextTex.slice(0, r.start) + r.text + nextTex.slice(r.end);
      }
      if (nextTex !== raw) {
        edits.push({ file: abs, before: fileVersion(abs), data: nextTex });
        updatedTexFiles.push(texRel);
      }
    }
  }
  return { edits, updatedTexFiles };
}

function updateMetadataBindingsOnRename(
  paperDir: string,
  scope: "paper" | "code",
  renameMap: Map<string, string>,
): void {
  if (!renameMap.size) return;
  const mapPath = (p?: string) => (p && renameMap.has(p) ? renameMap.get(p)! : p);

  try {
    const store = loadDataBindings(paperDir);
    let dirty = false;
    for (const t of store.tables) {
      if (scope === "paper" && renameMap.has(t.targetTexFile)) {
        t.targetTexFile = renameMap.get(t.targetTexFile)!;
        dirty = true;
      }
      if (t.source.scope === scope && renameMap.has(t.source.fileRelPath)) {
        const nextRel = renameMap.get(t.source.fileRelPath)!;
        if (t.source.datasetKey === `${scope}:${t.source.fileRelPath}`) {
          t.source.datasetKey = `${scope}:${nextRel}`;
        }
        t.source.fileRelPath = nextRel;
        dirty = true;
      }
    }
    for (const f of store.figures) {
      if (scope === "paper") {
        for (const key of [
          "figureRelPath",
          "pdfRelPath",
          "specRelPath",
          "scriptRelPath",
          "targetTexFile",
        ] as const) {
          const cur = f[key];
          const mapped = mapPath(cur);
          if (mapped !== cur) {
            (f as unknown as Record<string, unknown>)[key] = mapped;
            dirty = true;
          }
        }
      }
      if (f.source.scope === scope && renameMap.has(f.source.fileRelPath)) {
        const nextRel = renameMap.get(f.source.fileRelPath)!;
        if (f.source.datasetKey === `${scope}:${f.source.fileRelPath}`) {
          f.source.datasetKey = `${scope}:${nextRel}`;
        }
        f.source.fileRelPath = nextRel;
        dirty = true;
      }
    }
    if (dirty) saveDataBindings(paperDir, store);
  } catch {}

  try {
    const lineageFp = resolveUnder(paperDir, ".paper-assistant/script-lineage.json", true);
    if (existsSync(lineageFp)) {
      withFileLocks([lineageFp], () => {
        const parsed = JSON.parse(readFileSync(lineageFp, "utf8")) as {
          schemaVersion: 1;
          updatedAt: number;
          links: Array<{
            scriptRelPath: string;
            scriptScope: "paper" | "code";
            workingDirScope: "paper" | "code";
            inputFiles: string[];
            outputFiles: string[];
          }>;
        };
        let dirty = false;
        const mapScoped = (item: string, defaultScope: "paper" | "code") => {
          if (item.startsWith(`${scope}:`)) {
            const inner = item.slice(scope.length + 1);
            if (renameMap.has(inner)) {
              dirty = true;
              return `${scope}:${renameMap.get(inner)!}`;
            }
          } else if (!item.startsWith("paper:") && !item.startsWith("code:") && defaultScope === scope) {
            if (renameMap.has(item)) {
              dirty = true;
              return renameMap.get(item)!;
            }
          }
          return item;
        };
        for (const l of parsed.links || []) {
          if (l.scriptScope === scope && renameMap.has(l.scriptRelPath)) {
            l.scriptRelPath = renameMap.get(l.scriptRelPath)!;
            dirty = true;
          }
          l.inputFiles = (l.inputFiles || []).map((x) => mapScoped(x, l.workingDirScope));
          l.outputFiles = (l.outputFiles || []).map((x) => mapScoped(x, l.workingDirScope));
        }
        if (dirty) {
          parsed.updatedAt = Math.max(Date.now(), (parsed.updatedAt || 0) + 1);
          writeJson(lineageFp, parsed);
        }
      });
    }
  } catch {}
}

export async function filesRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  active: PaperWorkspace,
) {
  const route = url.pathname;
  const post = req.method === "POST";
  const body = post ? await readRequestBody(req) : Object.fromEntries(url.searchParams);

  if (post && route === "/api/file/sync-pool") {
    if (!active.codeDir || !existsSync(active.codeDir)) {
      throw new AppError(400, "尚未关联或找不到项目代码目录 (codeDir)");
    }
    if (!existsSync(active.paperDir)) {
      throw new AppError(404, "论文目录不存在");
    }
    const direction = body.direction === "paper_to_code" ? "paper_to_code" : "code_to_paper";
    const srcRoot = direction === "code_to_paper" ? active.codeDir : active.paperDir;
    const dstRoot = direction === "code_to_paper" ? active.paperDir : active.codeDir;
    const sourceRel = String(body.sourcePath ?? "")
      .trim()
      .replace(/\\/g, "/");
    const srcAbs = resolveUnder(srcRoot, sourceRel);
    if (!existsSync(srcAbs) || !statSync(srcAbs).isFile()) {
      throw new AppError(404, `找不到要同步的源文件: ${sourceRel}`);
    }
    if (statSync(srcAbs).size > 64 * 1024 * 1024) {
      throw new AppError(413, "单次同步文件超过 64 MiB 上限");
    }

    let targetRel = String(body.targetPath ?? "")
      .trim()
      .replace(/\\/g, "/");
    if (!targetRel) {
      const pool = classifyWorkspaceFilePool(sourceRel);
      const baseName = path.posix.basename(sourceRel);
      targetRel =
        direction === "code_to_paper"
          ? pool === "figure"
            ? `figures/${baseName}`
            : pool === "table"
              ? `table/${baseName}`
              : pool === "data"
                ? `data/${baseName}`
                : baseName
          : sourceRel;
    }
    const dstAbs = resolveUnder(dstRoot, targetRel);
    if (sameFile(srcAbs, dstAbs)) {
      throw new AppError(400, "源路径与目标路径指向同一文件");
    }
    const dstExists = existsSync(dstAbs);
    if (dstExists && !statSync(dstAbs).isFile()) {
      throw new AppError(409, "目标路径已存在同名目录");
    }
    if (dstExists && body.overwrite !== true) {
      throw new AppError(409, `目标位置已存在同名文件 (${targetRel})，确认覆盖后将自动备份旧版本`);
    }
    const data = readFileSync(srcAbs);
    const before = dstExists ? fileVersion(dstAbs) : null;
    const backupDir =
      before === versionOf(data)
        ? undefined
        : publish(
            [{ file: dstAbs, before, data }],
            direction === "code_to_paper"
              ? `从代码库同步产物 ${sourceRel} → ${targetRel}`
              : `同步论文文件至代码库 ${sourceRel} → ${targetRel}`,
            direction === "code_to_paper" ? { paperDir: active.paperDir } : true,
          );
    return sendJson(res, 200, {
      ok: true,
      direction,
      sourcePath: sourceRel,
      targetPath: targetRel,
      unchanged: before === versionOf(data),
      sha256: versionOf(data),
      byteSize: data.length,
      backupId: backupDir ? path.basename(backupDir) : undefined,
    });
  }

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
    const dir = String(body.subDir ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    const allowOverwrite = body.overwrite === true || body.overwrite === "1" || body.overwrite === "true";
    const uploaded = items.map((i) => (dir ? dir + "/" : "") + singleName(i.name));
    const edits = items.map((item, i) => {
      const dest = resolveUnder(root, uploaded[i]);
      const exists = existsSync(dest);
      if (exists && !allowOverwrite) {
        throw new AppError(409, "已存在同名文件，整批未写入，请先改名");
      }
      if (exists && !statSync(dest).isFile()) {
        throw new AppError(409, `目标路径为目录，无法覆盖: ${uploaded[i]}`);
      }
      return {
        file: dest,
        before: exists ? fileVersion(dest) : null,
        data: uploadData(item),
      };
    });
    const backupDir = publish(
      edits,
      allowOverwrite ? "覆盖上传文件" : "上传文件",
      scope === "paper" ? { paperDir: root } : true,
    );
    return sendJson(res, 200, {
      ok: true,
      uploaded,
      scope,
      overwritten: allowOverwrite,
      backupId: backupDir ? path.basename(backupDir) : undefined,
    });
  }

  const target = resolveUnder(root, rel);
  if (!rel || target === resolveUnder(root, "")) throw new AppError(400, "请提供文件路径");

  if (post && route === "/api/file/rename") {
    const oldRel = rel
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    const newRel = String(body.newPath ?? "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+|\/+$/g, "");
    if (!newRel) throw new AppError(400, "请提供新路径");
    const newTarget = resolveUnder(root, newRel);
    if (newTarget === resolveUnder(root, "")) throw new AppError(400, "新路径无效");
    if (!existsSync(target)) throw new AppError(404, "找不到原文件或目录");
    if (sameFile(target, newTarget) && oldRel === newRel) {
      return sendJson(res, 200, { ok: true, oldPath: oldRel, newPath: newRel, scope, updatedTexFiles: [] });
    }
    if (existsSync(newTarget) && !sameFile(target, newTarget)) {
      throw new AppError(409, "目标位置已存在同名文件或目录");
    }

    const st = lstatSync(target);
    const renameMap = new Map<string, string>();
    const moveEdits: Edit[] = [];
    let dirsToRemove: string[] = [];

    if (st.isDirectory()) {
      if (inside(target, newTarget)) {
        throw new AppError(400, "不能将目录移动到其自身或子目录中");
      }
      const nested = collectNestedFilesAndDirs(root, oldRel);
      dirsToRemove = nested.dirsBottomUp;
      if (!nested.files.length) {
        mkdirSync(newTarget, { recursive: true });
        for (const d of dirsToRemove) {
          if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d);
        }
        return sendJson(res, 200, { ok: true, oldPath: oldRel, newPath: newRel, scope, updatedTexFiles: [] });
      }
      for (const nf of nested.files) {
        const subSuffix = nf.rel.slice(oldRel.length);
        const mappedRel = newRel + subSuffix;
        const mappedAbs = resolveUnder(root, mappedRel);
        if (existsSync(mappedAbs) && !sameFile(nf.abs, mappedAbs)) {
          throw new AppError(409, `目标路径冲突: ${mappedRel}`);
        }
        renameMap.set(nf.rel, mappedRel);
        moveEdits.push(
          { file: nf.abs, before: fileVersion(nf.abs), data: null },
          { file: mappedAbs, before: null, data: readFileSync(nf.abs) },
        );
      }
    } else if (st.isFile()) {
      renameMap.set(oldRel, newRel);
      moveEdits.push(
        { file: target, before: fileVersion(target), data: null },
        { file: newTarget, before: null, data: readFileSync(target) },
      );
    } else {
      throw new AppError(409, "仅支持重命名常规文件或目录");
    }

    let updatedTexFiles: string[] = [];
    if (scope === "paper" && body.updateReferences !== false) {
      const refPatch = rewriteTexReferencesOnRename(root, renameMap);
      moveEdits.push(...refPatch.edits);
      updatedTexFiles = refPatch.updatedTexFiles;
    }

    const backupDir = publish(
      moveEdits,
      `重命名/移动 ${oldRel} → ${newRel}`,
      scope === "paper" ? { paperDir: root } : true,
    );
    for (const d of dirsToRemove) {
      try {
        if (existsSync(d) && readdirSync(d).length === 0) rmdirSync(d);
      } catch {}
    }
    if (existsSync(active.paperDir)) {
      updateMetadataBindingsOnRename(active.paperDir, scope, renameMap);
    }
    return sendJson(res, 200, {
      ok: true,
      oldPath: oldRel,
      newPath: newRel,
      scope,
      updatedTexFiles,
      backupDir,
      backupId: backupDir ? path.basename(backupDir) : undefined,
    });
  }

  if (route === "/api/folder/create" && post) {
    mkdirSync(target, { recursive: true });
    return sendJson(res, 200, { ok: true, path: rel, scope });
  }
  if (route === "/api/folder/delete" && post) {
    if (!existsSync(target) || !statSync(target).isDirectory()) throw new AppError(404, "目录不存在");
    const entries = readdirSync(target);
    if (entries.length && body.recursive !== true) {
      throw new AppError(409, "保留非空目录");
    }
    let backupDir: string | undefined;
    if (entries.length) {
      const nested = collectNestedFilesAndDirs(root, rel);
      if (nested.files.length) {
        for (const nf of nested.files) {
          try {
            chmodSync(nf.abs, 0o666);
          } catch {}
        }
        const delEdits: Edit[] = nested.files.map((nf) => ({
          file: nf.abs,
          before: fileVersion(nf.abs),
          data: null,
        }));
        backupDir = publish(delEdits, `递归删除目录 ${rel}`, scope === "paper" ? { paperDir: root } : true);
      }
      for (const d of nested.dirsBottomUp) {
        if (existsSync(d)) rmdirSync(d);
      }
    } else {
      rmdirSync(target);
    }
    return sendJson(res, 200, {
      ok: true,
      path: rel,
      scope,
      backupDir,
      backupId: backupDir ? path.basename(backupDir) : undefined,
    });
  }
  if (route === "/api/file/create" && post) {
    if (existsSync(target)) throw new AppError(409, "同名文件已存在");
    const content = String(body.content ?? "");
    publish(
      [{ file: target, before: null, data: content }],
      "创建文件",
      scope === "paper" ? { paperDir: root } : true,
    );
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
      scope === "paper" ? { paperDir: root } : true,
    );
  return sendJson(res, 200, { ok: true, version: versionOf(data) });
}
