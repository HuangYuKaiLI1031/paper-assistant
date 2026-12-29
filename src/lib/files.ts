import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  linkSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export class AppError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const dataRoot = path.join(os.homedir(), ".paper-assistant");
export const versionOf = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function fileVersion(file: string): string | null {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new AppError(409, "目标必须是普通文件");
  if (info.size < 1024 * 1024) return versionOf(readFileSync(file));
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, "r");
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) return hash.digest("hex");
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

export function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Resolve existing parents as well as the lexical path. Never follow a link in user-supplied segments. */
export function resolveUnder(root: string, relative: string, internal = false): string {
  if (
    !root ||
    typeof relative !== "string" ||
    relative.includes("\0") ||
    path.isAbsolute(relative) ||
    /^[a-z]:/i.test(relative) ||
    relative.split(/[\\/]+/).includes("..")
  ) {
    throw new AppError(400, "路径必须是工作区内的相对路径");
  }
  const base = path.resolve(root);
  const target = path.resolve(base, relative);
  if (!inside(base, target)) throw new AppError(400, "路径超出工作区");
  const parts = path.relative(base, target).split(path.sep).filter(Boolean);
  if (!internal && parts.some((part, i) => /^tmp$/i.test(part) && /^backups$/i.test(parts[i + 1])))
    throw new AppError(403, "请在文件管理器中查看论文备份");
  let current = base;
  for (const part of parts) {
    if (
      /^\.git$/i.test(part) ||
      (!internal && /^(?:\.paper-assistant|corpora)$/i.test(part)) ||
      (process.platform === "win32" && /[:]|[. ]$/.test(part))
    ) {
      throw new AppError(403, "禁止访问内部目录或特殊路径");
    }
    if (process.platform === "win32") singleName(part);
    current = path.join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (entry?.isSymbolicLink()) throw new AppError(403, "工作区路径包含目录链接或符号链接");
  }
  if (existsSync(base)) {
    let parent = target;
    while (!existsSync(parent) && parent !== base) parent = path.dirname(parent);
    if (!inside(realpathSync.native(base), realpathSync.native(parent)))
      throw new AppError(403, "文件实际位置超出工作区");
  }
  return target;
}

export function singleName(value: string): string {
  if (
    !value ||
    /[\\/:*?"<>|\x00-\x1f]/.test(value) ||
    /[. ]$/.test(value) ||
    value === "." ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(value)
  ) {
    throw new AppError(400, "文件名无效");
  }
  return value;
}

function identity(file: string): string {
  let parent = path.resolve(file);
  while (!existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
  const result = path.resolve(realpathSync.native(parent), path.relative(parent, path.resolve(file)));
  return process.platform === "win32" ? result.toLowerCase() : result;
}

export function sameFile(a: string, b: string): boolean {
  if (identity(a) === identity(b)) return true;
  if (!existsSync(a) || !existsSync(b)) return false;
  const x = statSync(a, { bigint: true }),
    y = statSync(b, { bigint: true });
  return x.dev === y.dev && x.ino === y.ino;
}

// Only the multipart reader can construct a staged source. JSON cannot supply a local path.
export class StagedUpload {
  constructor(
    readonly path: string,
    readonly size: number,
  ) {}
}
export interface Attachment {
  base64?: string;
  staged?: StagedUpload;
}
export type UploadFile = Attachment & { name: string };
export function uploadData(source: Attachment) {
  if (source.staged instanceof StagedUpload && source.base64 === undefined) return source.staged;
  if (typeof source.base64 === "string" && !source.staged) return Buffer.from(source.base64, "base64");
  throw new AppError(400, "缺少文件数据或文件来源不唯一");
}
type Payload = string | Buffer | StagedUpload;
function payloadVersion(data: Payload | null) {
  if (data === null) return null;
  if (data instanceof StagedUpload) return fileVersion(data.path);
  return versionOf(data);
}

/** Never truncate a destination on failed writes. The temporary file is on the same volume. */
function stageWrite(file: string, data: Payload): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const old = lstatSync(file, { throwIfNoEntry: false });
  if (old && !old.isFile()) throw new AppError(409, "目标必须是普通文件");
  const tmp = path.join(path.dirname(file), ".pa-" + randomUUID() + ".tmp");
  if (data instanceof StagedUpload) {
    copyFileSync(data.path, tmp, constants.COPYFILE_EXCL);
    try {
      const fd = openSync(tmp, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (statSync(tmp).size !== data.size) throw new AppError(409, "附件大小发生变化");
      return tmp;
    } catch (e) {
      unlinkSync(tmp);
      throw e;
    }
  }
  const fd = openSync(tmp, "wx", old ? old.mode & 0o777 : 0o600);
  try {
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return tmp;
  } catch (error) {
    if (existsSync(tmp)) unlinkSync(tmp);
    throw error;
  }
}

export function atomicWrite(file: string, data: string | Buffer): void {
  const tmp = stageWrite(file, data);
  try {
    renameSync(tmp, file);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

/** A lock is held only for the synchronous read/check/publish section, never for network or TeX work. */
export function withFileLocks<T>(files: string[], action: () => T): T {
  const release = acquireFileLocks(files);
  try {
    return action();
  } finally {
    release();
  }
}
export function acquireFileLocks(files: string[]) {
  const locks: string[] = [];
  const release = () => {
    for (const file of locks.splice(0)) unlinkSync(file);
  };
  const root = path.join(dataRoot, "locks");
  mkdirSync(root, { recursive: true });
  try {
    for (const id of [...new Set(files.map(identity))].sort()) {
      const lock = path.join(root, versionOf(id) + ".lock");
      try {
        writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw new AppError(409, "文件正在写入，请刷新后重试。若上次程序异常退出，请核对锁文件 " + lock);
        }
        throw err;
      }
      locks.push(lock);
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function writeJson(file: string, value: unknown): void {
  const body = JSON.stringify(value, null, 2) + "\n";
  if (existsSync(file)) {
    const before = readFileSync(file);
    if (before.toString("utf8") === body) return;
    try {
      JSON.parse(before.toString("utf8"));
    } catch {
      throw new AppError(409, "配置已损坏，已保留原文件，请先恢复 " + file);
    }
    atomicWrite(file + ".bak", before);
  }
  atomicWrite(file, body);
}

export interface Edit {
  file: string;
  before: string | null;
  data: string | Buffer | null;
}

type Publication = Edit | { file: string; before: string | null; data: Payload };

/** Publish a fully staged file with create-only semantics, including on FAT/exFAT. */
export function publishNewFile(staged: string, target: string) {
  try {
    linkSync(staged, target);
  } catch (error) {
    // Windows returns EISDIR for CreateHardLink on exFAT even for regular files.
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EINVAL", "EISDIR", "EXDEV"].includes(code))
      throw error;
    // COPYFILE_EXCL prevents overwriting a file created between validation and publication.
    copyFileSync(staged, target, constants.COPYFILE_EXCL);
  }
}

/** Keep generated recovery files below the project without following a redirected tmp folder. */
export function ensurePaperTmp(paperDir: string) {
  const tmp = resolveUnder(paperDir, "tmp");
  if (existsSync(tmp) && !lstatSync(tmp).isDirectory())
    throw new AppError(409, "论文目录中已有名为 tmp 的文件，请先改名");
  mkdirSync(tmp, { recursive: true });
  return resolveUnder(paperDir, "tmp");
}

function createPaperBackup(paperDir: string, id: string) {
  ensurePaperTmp(paperDir);
  const root = resolveUnder(paperDir, "tmp/backups", true);
  if (existsSync(root) && !lstatSync(root).isDirectory())
    throw new AppError(409, "论文目录中已有名为 tmp/backups 的文件，请先改名");
  mkdirSync(root, { recursive: true });
  const ignore = resolveUnder(paperDir, "tmp/backups/.gitignore", true);
  let localIgnore = false;
  try {
    writeFileSync(ignore, "*\n", { flag: "wx", mode: 0o600 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const rule = lstatSync(ignore);
    if (!rule.isFile()) throw new AppError(409, "备份目录中的 .gitignore 不是普通文件");
    // Preserve custom rules and keep the new transaction private even if
    // the user has explicitly included other files from this folder.
    localIgnore = rule.size > 3 || !/^\*\r?\n?$/.test(readFileSync(ignore, "utf8"));
  }
  const directory = resolveUnder(paperDir, "tmp/backups/" + id, true);
  mkdirSync(directory);
  if (localIgnore)
    writeFileSync(resolveUnder(paperDir, "tmp/backups/" + id + "/.gitignore", true), "*\n", {
      flag: "wx",
      mode: 0o600,
    });
  return directory;
}

/** Legacy user-wide backups use a numeric name. Project backups preserve relative paths. */
function backupPath(dir: string, index: number, original: string) {
  const parent = path.dirname(dir);
  const tmp = path.dirname(parent);
  if (path.basename(parent) !== "backups" || path.basename(tmp) !== "tmp")
    return path.join(dir, String(index));
  // A project transaction may include private user settings. They are never
  // listed in its manifest. Match their isolated backup by transaction and index.
  if (inside(dataRoot, original)) {
    const privateFile = resolveUnder(dataRoot, path.join("backups", path.basename(dir), String(index)), true);
    if (existsSync(privateFile)) return privateFile;
  }
  const root = path.dirname(tmp);
  const relative = path.relative(root, original);
  resolveUnder(root, relative, true);
  return resolveUnder(root, path.join("tmp", "backups", path.basename(dir), "files", relative), true);
}

/** Optimistic concurrency for a set of files. With backup=false, rollback data lives only in memory. */
export function publish(
  edits: Publication[],
  reason: string,
  backup: boolean | { paperDir: string; privateFiles?: string[] } = true,
): string | undefined {
  if (!edits.length) return;
  const files = edits.map((e) => e.file);
  if (new Set(files.map(identity)).size !== files.length)
    throw new AppError(409, "单次事务不能重复写入同一文件");
  return withFileLocks(files, () => {
    function verify(e: Publication) {
      if (e.before !== fileVersion(e.file))
        throw new AppError(409, "文件已发生变化，请对比磁盘版本后再保存", { file: path.basename(e.file) });
    }
    edits.forEach(verify);
    let dir: string | undefined;
    let privateDir: string | undefined;
    const privateFiles = new Set<string>();
    if (backup && edits.some((e) => e.before !== null)) {
      const id = Date.now() + "-" + randomUUID();
      if (typeof backup === "object") {
        for (const file of backup.privateFiles ?? []) {
          resolveUnder(dataRoot, path.relative(dataRoot, file), true);
          privateFiles.add(path.resolve(file));
        }
        for (const e of edits) {
          if (!privateFiles.has(path.resolve(e.file)))
            resolveUnder(backup.paperDir, path.relative(backup.paperDir, e.file), true);
        }
        dir = createPaperBackup(backup.paperDir, id);
        if (edits.some((e) => privateFiles.has(path.resolve(e.file)))) {
          privateDir = resolveUnder(dataRoot, path.join("backups", id), true);
          mkdirSync(privateDir, { recursive: true });
        }
      } else {
        dir = path.join(dataRoot, "backups", id);
        mkdirSync(dir, { recursive: true });
      }
    }
    if (dir) {
      const manifest = edits.map((e, i) => {
        const hidden = privateFiles.has(path.resolve(e.file));
        const base = hidden ? privateDir! : dir;
        let stored: string | undefined;
        if (e.before !== null) {
          const dest = backupPath(base, i, e.file);
          mkdirSync(path.dirname(dest), { recursive: true });
          copyFileSync(e.file, dest, constants.COPYFILE_EXCL);
          if (fileVersion(dest) !== e.before) throw new AppError(409, "备份校验失败，请重试");
          stored = path.relative(base, dest).replace(/\\/g, "/");
        }
        return {
          index: i,
          file: e.file,
          stored,
          before: e.before,
          after: payloadVersion(e.data),
        };
      });
      const hidden = ({ file }: { file: string }) => privateFiles.has(path.resolve(file));
      writeJson(path.join(dir, "manifest.json"), {
        reason,
        files: manifest.filter((entry) => !hidden(entry)),
      });
      if (privateDir)
        writeJson(path.join(privateDir, "manifest.json"), { reason, files: manifest.filter(hidden) });
    }
    const staged = new Map<Publication, string>();
    const originals = new Map<Publication, Buffer>();
    let finished = 0;
    try {
      for (const e of edits) {
        if (!dir && edits.length > 1 && e.before !== null) {
          const original = readFileSync(e.file);
          if (versionOf(original) !== e.before) throw new AppError(409, "文件在写入前已发生变化");
          originals.set(e, original);
        }
        if (e.data !== null) staged.set(e, stageWrite(e.file, e.data));
      }
      edits.forEach(verify);
      for (const e of edits) {
        verify(e);
        if (e.data === null) unlinkSync(e.file);
        // An intervening creation must never be replaced.
        else if (e.before === null) publishNewFile(staged.get(e)!, e.file);
        else renameSync(staged.get(e)!, e.file);
        finished++;
      }
    } catch (error) {
      const failed: string[] = [];
      while (finished > 0) {
        const i = --finished,
          e = edits[i];
        try {
          if (fileVersion(e.file) !== payloadVersion(e.data)) throw new Error("modified");
          if (e.before === null) unlinkSync(e.file);
          else {
            const original = dir ? readFileSync(backupPath(dir, i, e.file)) : originals.get(e)!;
            if (versionOf(original) !== e.before) throw new Error("invalid backup");
            atomicWrite(e.file, original);
          }
        } catch {
          failed.push(e.file);
        }
      }
      if (failed.length)
        throw new AppError(
          409,
          dir ? "部分文件发生新变更，请从备份恢复" : "部分文件已发生新变更，无法自动撤回，请核对磁盘文件",
          { failed, dir },
        );
      throw error;
    } finally {
      for (const file of staged.values()) if (existsSync(file)) unlinkSync(file);
    }
    return dir;
  });
}

/** Restore only if every output still matches what this transaction wrote. */
export function revertPublication(edits: Edit[], dir?: string) {
  const inverse: Edit[] = edits.map(({ file, before, data }, index) => {
    const previous = before === null ? null : dir ? readFileSync(backupPath(dir, index, file)) : undefined;
    if (previous === undefined || (previous !== null && versionOf(previous) !== before))
      throw new AppError(409, "无法验证备份，请人工核对 " + file, { dir });
    return { file, before: data === null ? null : versionOf(data), data: previous };
  });
  publish(inverse, "撤回未完成的变更", false);
}
