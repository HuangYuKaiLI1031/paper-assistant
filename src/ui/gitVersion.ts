import {
  AppError,
  atomicWrite,
  type Edit,
  fileVersion,
  publish,
  resolveUnder,
  sameFile,
  versionOf,
} from "../lib/files.js";
import { ensurePaperGitIgnoreExcludesCorpora } from "./configManager.js";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  lstatSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runLatexDiff } from "../tools/latexDiff.js";

const execFileAsync = promisify(execFile);

export interface GitCommitEntry {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  dateIso: string;
  timestamp: number;
  tags: string[];
  roundLabel: string;
}

export interface GitDirtyFile {
  status: string;
  path: string;
}

export interface PaperGitOverview {
  initialized: boolean;
  isDedicatedRepo: boolean;
  ignoredByParentRepo: boolean;
  repoRoot: string;
  relPrefix: string;
  branch: string;
  isDirty: boolean;
  hasStagedChanges?: boolean;
  dirtyFiles: GitDirtyFile[];
  commits: GitCommitEntry[];
  recommendedBaseRev: string;
  recommendedTargetRev: string; // "WORKTREE" or commit hash
  recommendationReason: string;
}

const DEFAULT_LATEX_GITIGNORE = [
  "# LaTeX intermediate build artifacts",
  "*.aux",
  "*.bbl",
  "*.bcf",
  "*.blg",
  "*.fdb_latexmk",
  "*.fls",
  "*.log",
  "*.out",
  "*.run.xml",
  "*.synctex.gz",
  "*.toc",
  "*.lof",
  "*.lot",
  "*.xdv",
  "*.nav",
  "*.snm",
  "*.vrb",
  "*.idx",
  "*.ilg",
  "*.ind",
  "*.acn",
  "*.acr",
  "*.alg",
  "*.glg",
  "*.glo",
  "*.gls",
  "*.ist",
  "",
  "# Paper Assistant generated diff & archive outputs",
  "paper_diff.*",
  "*_gitdiff.*",
  ".paper-git-tmp/",
  "/tmp/backups/",
  "/tmp/submission-bundles/",
  "/tmp/revision-exports/",
  "/exports/",
  "",
].join("\n");

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 25 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { stdout, stderr };
}

function gitRev(value: string): string {
  if (!value || value.startsWith("-") || !/^[\w./~^-]+$/u.test(value) || value.includes(".."))
    throw new AppError(400, "无效的 Git 版本");
  return value;
}
const ignoredLocal =
  /(?:^|\/)tmp\/(?:backups|submission-bundles|revision-exports)(?:\/|$)|(?:^|\/)exports(?:\/|$)|(?:^|\/)\.pa-(?:failed-)?[\da-f-]+\.tmp$|(?:^|\/)(?:corpora|\.paper-assistant)(?:\/|$)|(?:^|\/)(?:paper_diff|[^/]+_gitdiff)(?:-\d+)?\./i;
async function pendingPaths(root: string, prefix: string, selected?: string[]) {
  const { stdout } = await runGit(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "-uall",
    "--",
    prefix ? ":(literal)" + prefix : ".",
  ]);
  const result: string[] = [];
  for (const row of stdout.split("\0")) {
    if (row.length < 4) continue;
    const name = row.slice(3);
    const rel = prefix ? name.slice(prefix.length + 1) : name;
    if (ignoredLocal.test(rel) || (selected && !selected.includes(rel))) continue;
    if (row[0] !== " " && row[0] !== "?") throw new AppError(409, "论文中已有暂存修改，已保留，请先单独处理");
    result.push(name);
  }
  return result;
}

async function commitPaths(root: string, paths: string[], message: string) {
  if (!paths.length) return;
  // A fallback author applies only to this Git command. Never change a parent repository's identity.
  const config: string[] = [];
  for (const [field, value] of [
    ["user.name", "Paper Author"],
    ["user.email", "author@paper-assistant.local"],
  ]) {
    const name = await runGit(root, ["config", field]).catch(() => null);
    if (!name?.stdout.trim()) config.push("-c", field + "=" + value);
  }
  const run = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const p = execFile(
        "git",
        [...config, "--literal-pathspecs", ...args, "--pathspec-from-file=-", "--pathspec-file-nul"],
        { cwd: root, windowsHide: true, timeout: 30000 },
        (err) => (err ? reject(err) : resolve()),
      );
      p.stdin?.on("error", reject);
      p.stdin?.end(paths.join("\0") + "\0");
    });
  await run(["add", "-A"]);
  try {
    await run(["commit", "--only", "-m", message]);
  } catch (error) {
    await run(["reset", "-q"]).catch(() => {});
    throw error;
  }
}

export async function inspectPaperGitContext(paperDir: string): Promise<{
  initialized: boolean;
  isDedicatedRepo: boolean;
  ignoredByParentRepo: boolean;
  repoRoot: string;
  relPrefix: string;
}> {
  const absPaper = path.resolve(paperDir);
  if (!existsSync(absPaper)) {
    return {
      initialized: false,
      isDedicatedRepo: false,
      ignoredByParentRepo: false,
      repoRoot: absPaper,
      relPrefix: "",
    };
  }

  // 1. Direct .git inside paperDir -> dedicated standalone paper repo
  if (existsSync(path.join(absPaper, ".git"))) {
    return {
      initialized: true,
      isDedicatedRepo: true,
      ignoredByParentRepo: false,
      repoRoot: absPaper,
      relPrefix: "",
    };
  }

  // 2. Check if tracked inside a parent Git repo (or gitignored by parent repo!)
  try {
    const { stdout } = await runGit(absPaper, ["rev-parse", "--show-toplevel"]);
    const topLevel = path.resolve(stdout.trim());
    const sameRoot = topLevel.toLowerCase() === absPaper.toLowerCase();
    if (sameRoot) {
      return {
        initialized: true,
        isDedicatedRepo: true,
        ignoredByParentRepo: false,
        repoRoot: absPaper,
        relPrefix: "",
      };
    }

    // Check if paperDir itself is gitignored by the parent repo (e.g. tmp/e2e-paper inside a code repo)
    let isIgnored = false;
    try {
      await runGit(topLevel, ["check-ignore", "-q", absPaper]);
      isIgnored = true;
    } catch {
      isIgnored = false;
    }

    if (isIgnored) {
      return {
        initialized: false,
        isDedicatedRepo: false,
        ignoredByParentRepo: true,
        repoRoot: absPaper,
        relPrefix: "",
      };
    }

    const relPrefix = path.relative(topLevel, absPaper).replace(/\\/g, "/");
    return {
      initialized: true,
      isDedicatedRepo: false,
      ignoredByParentRepo: false,
      repoRoot: topLevel,
      relPrefix,
    };
  } catch {
    return {
      initialized: false,
      isDedicatedRepo: false,
      ignoredByParentRepo: false,
      repoRoot: absPaper,
      relPrefix: "",
    };
  }
}

/** Check the repository itself and the selected index paths before a multi-file migration. */
export async function gitPublicationBase(paperDir: string, files?: string[]) {
  const ctx = await inspectPaperGitContext(paperDir);
  if (!ctx.initialized) return undefined;
  const { repoRoot, relPrefix } = ctx;
  const { stdout } = await runGit(repoRoot, ["status", "--porcelain=v2", "--branch", "--untracked-files=no"]);
  const head = stdout.match(/^# branch\.head (.+)$/m)?.[1];
  const oid = stdout.match(/^# branch\.oid (.+)$/m)?.[1];
  if (!oid || !head) throw new AppError(409, "无法确认 Git 版本，请检查版本库");
  if (files?.length) {
    await pendingPaths(repoRoot, relPrefix, files);
    const ignored = await runGit(paperDir, ["check-ignore", "--", ...files]).catch((error) => {
      if (error?.code === 1) return undefined;
      throw error;
    });
    if (ignored?.stdout.trim())
      throw new AppError(
        409,
        "目标文稿或模板文件被 Git 忽略，无法记录换刊版本。请调整忽略规则或仅生成候选副本。",
      );
  }
  return versionOf(JSON.stringify([repoRoot, relPrefix, head, oid]));
}

/** Simulate first status using an isolated gitdir. A preview must not initialize or stage the working tree. */
export async function planGitCommit(paperDir: string) {
  const ctx = await inspectPaperGitContext(paperDir);
  const { repoRoot, relPrefix } = ctx;
  const root = path.resolve(paperDir);
  if (!existsSync(root)) throw new AppError(404, "论文目录不存在");
  const relative = (file: string) => (relPrefix ? file.slice(relPrefix.length + 1) : file);
  const ignore = resolveUnder(root, ".gitignore");
  const oldIgnore = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  const ignoreChange =
    !ctx.initialized ||
    ["corpora/", ".paper-assistant/", "/tmp/backups/"].some(
      (item) => !oldIgnore.split(/\r?\n/).includes(item),
    );
  let trackedLocal: string[] = [],
    paths: string[] = [];
  if (ctx.initialized) {
    const tracked = (
      await runGit(root, ["ls-files", "-z", "--", "corpora", ".paper-assistant", "tmp/backups"])
    ).stdout;
    trackedLocal = tracked.split("\0").filter(Boolean);
    paths = (await pendingPaths(repoRoot, relPrefix)).map(relative);
  } else {
    const parent = realpathSync(os.tmpdir());
    const temp = mkdtempSync(path.join(parent, "paper-git-plan-"));
    try {
      await runGit(temp, ["init", "--bare", "-q"]);
      mkdirSync(path.join(temp, "info"), { recursive: true });
      writeFileSync(path.join(temp, "info", "exclude"), oldIgnore ? "" : DEFAULT_LATEX_GITIGNORE);
      const { stdout } = await runGit(root, [
        "--git-dir=" + temp,
        "--work-tree=" + root,
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
      ]);
      paths = stdout.split("\0").filter((p) => p && !ignoredLocal.test(p));
    } finally {
      if (path.dirname(temp) === parent && realpathSync(temp) === temp)
        rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (ignoreChange && !paths.includes(".gitignore")) paths.push(".gitignore");
  paths.sort();
  const changes = paths.map((file) => {
    const abs = resolveUnder(root, file);
    if (existsSync(abs) && !lstatSync(abs).isFile()) throw new AppError(409, "请先单独处理嵌套仓库 " + file);
    return { file, version: fileVersion(abs) };
  });
  return {
    repoRoot,
    initialized: ctx.initialized,
    relPrefix,
    paths,
    trackedLocal,
    ignoreChange,
    planVersion: versionOf(JSON.stringify([repoRoot, ctx.initialized, trackedLocal, changes])),
  };
}
export async function initPaperGitRepo(
  paperDir: string,
  selected?: string[],
): Promise<{
  ok: boolean;
  initialCommitHash?: string;
  overview: PaperGitOverview;
}> {
  const absPaper = path.resolve(paperDir);
  mkdirSync(absPaper, { recursive: true });

  if ((await inspectPaperGitContext(absPaper)).initialized)
    throw new AppError(409, "当前目录已纳入 Git，请使用提交版本");
  await runGit(absPaper, ["init"]);

  const gitignorePath = resolveUnder(absPaper, ".gitignore");
  if (!existsSync(gitignorePath)) {
    atomicWrite(gitignorePath, DEFAULT_LATEX_GITIGNORE);
  } else {
    const cur = readFileSync(gitignorePath, "utf8");
    if (!cur.includes("paper_diff.")) {
      atomicWrite(
        gitignorePath,
        cur.trimEnd() + "\n\n# Paper Assistant generated diff outputs\npaper_diff.*\n*_gitdiff.*\n",
      );
    }
  }
  ensurePaperGitIgnoreExcludesCorpora(absPaper);
  const paths = await pendingPaths(absPaper, "", selected);
  let initialCommitHash: string | undefined;
  if (paths.length) {
    await commitPaths(absPaper, paths, "初始化论文基线版本");
    initialCommitHash = (await runGit(absPaper, ["rev-parse", "HEAD"])).stdout.trim();
    const tag = await runGit(absPaper, ["tag", "--list", "v1-baseline"]);
    if (!tag.stdout.trim()) await runGit(absPaper, ["tag", "v1-baseline"]);
  }

  const overview = await getPaperGitOverview(absPaper);
  return { ok: true, initialCommitHash, overview };
}

export async function getPaperGitOverview(paperDir: string, maxCommits = 60): Promise<PaperGitOverview> {
  const ctx = await inspectPaperGitContext(paperDir);
  if (!ctx.initialized) {
    return {
      ...ctx,
      branch: "",
      isDirty: false,
      dirtyFiles: [],
      commits: [],
      recommendedBaseRev: "",
      recommendedTargetRev: "WORKTREE",
      recommendationReason: ctx.ignoredByParentRepo
        ? "当前论文目录位于父仓库忽略目录中，点击「初始化论文 Git 版本库」即可开启独立版本管理"
        : "当前论文目录尚未开启 Git 版本管理，点击「初始化论文 Git 版本库」即可替代手动复制 V1/V2 文件",
    };
  }

  let branch = "main";
  try {
    const { stdout } = await runGit(ctx.repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    branch = stdout.trim() || "main";
  } catch {
    // unborn branch before first commit
  }

  const pathSpecArgs = ctx.relPrefix ? ["--", ctx.relPrefix] : [];

  // Parse working tree dirty status (excluding paper_diff.* outputs)
  const dirtyFiles: GitDirtyFile[] = [];
  let hasStagedChanges = false;
  try {
    const { stdout: stOut } = await runGit(ctx.repoRoot, [
      "status",
      "--porcelain",
      "-z",
      "-uall",
      ...pathSpecArgs,
    ]);
    const records = stOut.split("\0");
    for (let index = 0; index < records.length; index++) {
      const rawLine = records[index];
      if (!rawLine || rawLine.length < 4) continue;
      const indexStatus = rawLine[0];
      const st = rawLine.slice(0, 2).trim() || "M";
      if (/[RC]/.test(st)) index++;
      let fileRel = rawLine.slice(3);
      if (ctx.relPrefix && fileRel.startsWith(ctx.relPrefix + "/")) {
        fileRel = fileRel.slice(ctx.relPrefix.length + 1);
      }
      if (ignoredLocal.test(fileRel)) continue;
      if (indexStatus !== " " && indexStatus !== "?") hasStagedChanges = true;
      dirtyFiles.push({ status: st, path: fileRel });
    }
  } catch {
    // ignore
  }

  // Parse commit log scoped to paperDir
  const commits: GitCommitEntry[] = [];
  try {
    const sep = "\x1f";
    const fmt = `%H${sep}%h${sep}%s${sep}%an${sep}%aI${sep}%at${sep}%D`;
    const { stdout: logOut } = await runGit(ctx.repoRoot, [
      "log",
      `-n`,
      String(maxCommits),
      `--format=${fmt}`,
      ...pathSpecArgs,
    ]);
    const lines = logOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const total = lines.length;
    lines.forEach((line, idx) => {
      const [hash, shortHash, subject, author, dateIso, tsStr, refNames] = line.split(sep);
      if (!hash) return;
      const tags: string[] = [];
      if (refNames) {
        for (const part of refNames.split(",")) {
          const t = part.trim();
          if (t.startsWith("tag: ")) {
            tags.push(t.slice("tag: ".length).trim());
          }
        }
      }
      const roundNum = total - idx;
      commits.push({
        hash,
        shortHash: shortHash || hash.slice(0, 7),
        subject: subject || "(无提交说明)",
        author: author || "Author",
        dateIso: dateIso || "",
        timestamp: (Number(tsStr) || 0) * 1000,
        tags,
        roundLabel: tags[0] || `R${roundNum}`,
      });
    });
  } catch {
    // no commits yet
  }

  const isDirty = dirtyFiles.length > 0;
  let recommendedBaseRev = "";
  let recommendedTargetRev = "WORKTREE";
  let recommendationReason = "";

  if (isDirty && commits.length >= 1) {
    recommendedBaseRev = commits[0].hash;
    recommendedTargetRev = "WORKTREE";
    recommendationReason = `当前有 ${dirtyFiles.length} 个文件未提交修改：默认与上一轮已存版本 [${commits[0].roundLabel} · ${commits[0].shortHash}] 对比`;
  } else if (!isDirty && commits.length >= 2) {
    recommendedBaseRev = commits[1].hash;
    recommendedTargetRev = commits[0].hash;
    recommendationReason = `当前工作区已归档：默认用最新版本 [${commits[0].roundLabel} · ${commits[0].shortHash}] 与前一轮 [${commits[1].roundLabel} · ${commits[1].shortHash}] 对比`;
  } else if (commits.length === 1) {
    recommendedBaseRev = commits[0].hash;
    recommendedTargetRev = "WORKTREE";
    recommendationReason = `当前处于初始基线版本 [${commits[0].roundLabel}]，编辑论文后点 Diff 即可直接与该基线对比`;
  } else {
    recommendationReason = "版本库尚无初始提交，请先保存一次基线版本";
  }

  return {
    ...ctx,
    branch,
    isDirty,
    hasStagedChanges,
    dirtyFiles,
    commits,
    recommendedBaseRev,
    recommendedTargetRev,
    recommendationReason,
  };
}

export async function unstagePaperGitChanges(paperDir: string): Promise<{
  ok: true;
  overview: PaperGitOverview;
}> {
  const ctx = await inspectPaperGitContext(paperDir);
  if (!ctx.initialized) throw new AppError(400, "当前论文目录尚未初始化 Git 版本库");
  const pathArgs = ctx.relPrefix ? ["--", ":(literal)" + ctx.relPrefix] : [];
  const hasHead = await runGit(ctx.repoRoot, ["rev-parse", "--verify", "HEAD"]).then(
    () => true,
    () => false,
  );
  if (hasHead) {
    await runGit(ctx.repoRoot, ["reset", "-q", "HEAD", ...pathArgs]);
  } else {
    await runGit(ctx.repoRoot, [
      "rm",
      "--cached",
      "-r",
      "-q",
      ...(pathArgs.length ? pathArgs : ["--", "."]),
    ]).catch(() => {});
  }
  return { ok: true, overview: await getPaperGitOverview(paperDir) };
}

export async function commitPaperVersion(params: {
  paperDir: string;
  codeDir?: string;
  message: string;
  tag?: string;
  autoInitIfMissing?: boolean;
  files?: string[];
}): Promise<{
  committed: boolean;
  hash?: string;
  message: string;
  overview: PaperGitOverview;
}> {
  let ctx = await inspectPaperGitContext(params.paperDir);
  if (!ctx.initialized) {
    if (params.autoInitIfMissing) {
      await initPaperGitRepo(params.paperDir);
      ctx = await inspectPaperGitContext(params.paperDir);
    } else {
      throw new Error("当前论文目录尚未初始化 Git 版本库");
    }
  }

  const rawTag = (params.tag ?? "").trim();
  const cleanTag = rawTag
    ? rawTag
        .replace(/[\s~^:?*[\\\x00-\x1f\x7f]+/g, "-")
        .replace(/\.{2,}/g, "-")
        .replace(/-{2,}/g, "-")
        .replace(/^[./-]+|[./-]+$/g, "")
    : "";
  if (rawTag && !cleanTag) throw new AppError(400, "无效版本标签");
  if (cleanTag) {
    if (cleanTag.startsWith("-")) throw new AppError(400, "无效版本标签");
    await runGit(ctx.repoRoot, ["check-ref-format", "refs/tags/" + cleanTag]).catch(() => {
      throw new AppError(400, "无效版本标签");
    });
    if ((await runGit(ctx.repoRoot, ["tag", "--list", cleanTag])).stdout.trim())
      throw new AppError(409, "版本标签已存在，禁止覆盖");
  }
  for (const item of params.files ?? []) resolveUnder(params.paperDir, item);
  if (!params.files || params.files.includes(".gitignore"))
    ensurePaperGitIgnoreExcludesCorpora(params.paperDir);
  const paths = await pendingPaths(ctx.repoRoot, ctx.relPrefix, params.files);
  const commitSubject = params.message.trim() || `论文版本快照 (${new Date().toLocaleString("zh-CN")})`;
  let codeCommitTrailer = "";
  if (params.codeDir && existsSync(params.codeDir)) {
    const codeHead = await runGit(params.codeDir, ["rev-parse", "--short=10", "HEAD"]).catch(() => null);
    if (codeHead?.stdout.trim()) {
      codeCommitTrailer = `\n\nCode-Repo-Commit: ${codeHead.stdout.trim()}`;
    }
  }
  const commitMsg = commitSubject + codeCommitTrailer;

  let committed = false;
  let hash: string | undefined;

  if (paths.length) {
    await commitPaths(ctx.repoRoot, paths, commitMsg);
    committed = true;
    const { stdout: h } = await runGit(ctx.repoRoot, ["rev-parse", "HEAD"]);
    hash = h.trim();
  } else {
    const { stdout: h } = await runGit(ctx.repoRoot, ["rev-parse", "HEAD"]).catch(() => ({
      stdout: "",
    }));
    hash = h.trim() || undefined;
  }

  if (cleanTag && hash) {
    await runGit(ctx.repoRoot, ["tag", cleanTag, hash]);
  }

  const overview = await getPaperGitOverview(params.paperDir);
  return {
    committed,
    hash,
    message: committed
      ? `已保存新版本${cleanTag ? ` [${cleanTag}]` : ""}：${commitSubject}`
      : cleanTag
        ? `当前无新增文件改动，已为最新版本打上标签 [${cleanTag}]`
        : "当前工作区没有未保存的文件改动",
    overview,
  };
}

export async function getPaperGitTextDiff(params: {
  paperDir: string;
  baseRev: string;
  targetRev?: string; // "WORKTREE" or commit hash
  filePath?: string;
}): Promise<{ diffText: string; changedFiles: string[] }> {
  const ctx = await inspectPaperGitContext(params.paperDir);
  if (!ctx.initialized) {
    throw new Error("尚未初始化 Git 版本库");
  }
  const base = gitRev(params.baseRev.trim());
  if (!base) {
    throw new Error("缺少基准版本 (baseRev)");
  }
  const target = gitRev((params.targetRev ?? "WORKTREE").trim());

  const scopePaths: string[] = [];
  if (params.filePath) {
    resolveUnder(params.paperDir, params.filePath);
    scopePaths.push(":(literal)" + (ctx.relPrefix ? ctx.relPrefix + "/" + params.filePath : params.filePath));
  } else if (ctx.relPrefix) {
    scopePaths.push(ctx.relPrefix);
  }

  const revArgs = target && target !== "WORKTREE" ? [base, target] : [base];
  const excludeArgs = [
    "tmp/backups",
    "tmp/submission-bundles",
    "tmp/revision-exports",
    "exports",
    "corpora",
    ".paper-assistant",
  ].map((p) => ":(glob,icase,exclude)**/" + p + "/**");
  const namesPathArgs = scopePaths.length ? ["--", ...scopePaths, ...excludeArgs] : ["--", ...excludeArgs];
  const diffPathArgs = scopePaths.length
    ? ["--", ...scopePaths, ...excludeArgs]
    : [
        "--",
        "*.tex",
        "*.bib",
        "*.md",
        "*.csv",
        "*.tsv",
        "*.json",
        "*.svg",
        "*.sty",
        "*.cls",
        "*.bst",
        "*.tikz",
        "*.pgf",
        "*.py",
        "*.R",
        ...excludeArgs,
      ];
  const [{ stdout: namesOut }, { stdout: diffOut }] = await Promise.all([
    runGit(ctx.repoRoot, ["diff", "--name-only", "-z", ...revArgs, ...namesPathArgs]).catch(() => ({
      stdout: "",
    })),
    runGit(ctx.repoRoot, ["diff", "--unified=3", ...revArgs, ...diffPathArgs]).catch(() => ({
      stdout: "",
    })),
  ]);

  const changedFiles = namesOut
    .split("\0")
    .filter(Boolean)
    .map((p) => (ctx.relPrefix && p.startsWith(ctx.relPrefix + "/") ? p.slice(ctx.relPrefix.length + 1) : p))
    .filter((p) => !ignoredLocal.test(p));

  return {
    diffText: diffOut.slice(0, 120_000),
    changedFiles,
  };
}

// Read blobs in a single batch. Git paths are NUL-delimited and never C-quoted.
async function revisionFiles(root: string, prefix: string, rev: string, match: (rel: string) => boolean) {
  const { stdout } = await runGit(root, [
    "ls-tree",
    "-rz",
    gitRev(rev),
    ...(prefix ? ["--", ":(literal)" + prefix] : []),
  ]);
  const files: Array<{ oid: string; rel: string }> = [];
  for (const line of stdout.split("\0")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid] = line.slice(0, tab).split(" ");
    if (type !== "blob" || !/^100/.test(mode)) continue;
    const name = line.slice(tab + 1);
    if (prefix && !name.startsWith(prefix + "/")) continue;
    const rel = prefix ? name.slice(prefix.length + 1) : name;
    if (!ignoredLocal.test(rel) && match(rel)) files.push({ oid, rel });
  }
  if (!files.length) return [];
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const p = execFile(
      "git",
      ["cat-file", "--batch"],
      { cwd: root, encoding: "buffer", windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
      (error, out) => {
        if (error) reject(error);
        else resolve(out);
      },
    );
    p.stdin?.on("error", reject);
    p.stdin?.end(files.map((f) => f.oid + "\n").join(""));
  });
  let cursor = 0;
  return files.map(({ oid, rel }) => {
    const end = bytes.indexOf(10, cursor);
    const [key, type, size] = bytes.subarray(cursor, end).toString().split(" ");
    const len = Number(size);
    if (
      end < 0 ||
      key !== oid ||
      type !== "blob" ||
      !Number.isSafeInteger(len) ||
      len < 0 ||
      end + 1 + len >= bytes.length
    )
      throw new Error("Git 文件数据不完整");
    const data = bytes.subarray(end + 1, end + 1 + len);
    cursor = end + 2 + len;
    return { rel, data };
  });
}

export async function restorePaperFromGitRevision(params: {
  paperDir: string;
  revision: string;
  filePath?: string;
  includeAssets?: boolean;
  preview?: boolean;
  planVersion?: string;
}) {
  const ctx = await inspectPaperGitContext(params.paperDir);
  if (!ctx.initialized) throw new AppError(400, "尚未初始化 Git");
  if (params.filePath) resolveUnder(params.paperDir, params.filePath);
  const allowAllAssets = params.includeAssets === true || Boolean(params.filePath);
  const blobs = await revisionFiles(
    ctx.repoRoot,
    ctx.relPrefix,
    params.revision,
    (rel) =>
      (allowAllAssets || /\.(?:tex|md|bib)$/i.test(rel)) && (!params.filePath || params.filePath === rel),
  );
  if (!blobs.length) throw new AppError(404, "该版本没有可恢复的文稿或文件");
  const edits: Edit[] = [],
    restoredFiles: string[] = [];
  for (const { rel, data } of blobs) {
    const file = resolveUnder(params.paperDir, rel);
    const before = fileVersion(file);
    if (versionOf(data) === before) continue;
    edits.push({ file, before, data });
    restoredFiles.push(rel);
  }
  const planVersion = versionOf(JSON.stringify(edits.map((e) => [e.file, e.before, versionOf(e.data!)])));
  if (params.planVersion && params.planVersion !== planVersion)
    throw new AppError(409, "文件已经变化，请重新预览");
  const backupDir = params.preview
    ? undefined
    : publish(edits, "Git 文稿恢复", { paperDir: params.paperDir });
  const created = restoredFiles.filter((_, i) => edits[i].before === null);
  const modified = restoredFiles.filter((_, i) => edits[i].before !== null);
  const backupParent = modified.length ? path.join(params.paperDir, "tmp", "backups") : undefined;
  return {
    restoredFiles,
    created,
    modified,
    backupParent,
    backupDir,
    planVersion,
    preview: !!params.preview,
    overview: await getPaperGitOverview(params.paperDir),
  };
}

const DIFF_TEX_TREE_EXTS = new Set([
  ".tex",
  ".bib",
  ".bst",
  ".sty",
  ".cls",
  ".def",
  ".clo",
  ".tikz",
  ".pgf",
  ".cfg",
  ".bbx",
  ".cbx",
  ".lbx",
]);

function copyWorkingTexTree(srcRoot: string, dstRoot: string): void {
  const copyExts = DIFF_TEX_TREE_EXTS;
  const walk = (curDir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(curDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (
        entry === ".git" ||
        entry === "node_modules" ||
        entry === ".paper-git-tmp" ||
        entry === ".paper-assistant" ||
        entry === "corpora" ||
        (entry.toLowerCase() === "backups" && path.basename(curDir).toLowerCase() === "tmp") ||
        /^paper_diff\.|_gitdiff\./i.test(entry)
      ) {
        continue;
      }
      const full = path.join(curDir, entry);
      let st;
      try {
        st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (copyExts.has(path.extname(entry).toLowerCase())) {
        const rel = path.relative(srcRoot, full);
        const dest = path.join(dstRoot, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(full));
      }
    }
  };
  walk(srcRoot);
}

async function materializeRevisionTexTree(
  repoRoot: string,
  relPrefix: string,
  revision: string,
  dstRoot: string,
): Promise<string[]> {
  const copyExts = DIFF_TEX_TREE_EXTS;
  const blobs = await revisionFiles(repoRoot, relPrefix, revision, (r) =>
    copyExts.has(path.posix.extname(r).toLowerCase()),
  );
  for (const { rel, data } of blobs) {
    const dest = resolveUnder(dstRoot, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, data, { flag: "wx" });
  }
  return blobs.map((b) => b.rel);
}

/**
 * Materializes `baseRev` and `targetRev` ("WORKTREE" or any Git commit/tag) into isolated
 * temporary directories and runs `latexdiff --flatten` so multi-file `\input{sections/...}`
 * papers produce a unified red/blue marked-up `paper_diff.tex` inside `paperDir`!
 */
export async function generateGitLatexDiffFile(params: {
  paperDir: string;
  entryTex: string;
  baseRev?: string; // defaults to previous round automatically!
  targetRev?: string; // defaults to "WORKTREE" (if dirty) or HEAD (if clean)
  outputTexFile?: string;
  signal?: AbortSignal;
}): Promise<{
  success: boolean;
  outputTexFile: string;
  baseRevUsed: string;
  targetRevUsed: string;
  message: string;
}> {
  const overview = await getPaperGitOverview(params.paperDir);
  if (!overview.initialized) {
    return {
      success: false,
      outputTexFile: "",
      baseRevUsed: "",
      targetRevUsed: "",
      message: "当前论文尚未初始化 Git 版本库，请先初始化或保存基线版本。",
    };
  }
  if (!overview.commits.length) {
    return {
      success: false,
      outputTexFile: "",
      baseRevUsed: "",
      targetRevUsed: "",
      message: "Git 版本库中尚无已提交的历史版本可供对比，请先保存一次版本快照。",
    };
  }

  const baseRev = (params.baseRev || overview.recommendedBaseRev || overview.commits[0].hash).trim();
  const targetRev = (params.targetRev || overview.recommendedTargetRev || "WORKTREE").trim();
  const outRel = (params.outputTexFile || "paper_diff.tex").trim();
  const outAbs = resolveUnder(params.paperDir, outRel);
  const src = resolveUnder(params.paperDir, params.entryTex);
  if (sameFile(src, outAbs))
    return {
      success: false,
      outputTexFile: outAbs,
      baseRevUsed: baseRev,
      targetRevUsed: targetRev,
      message: "差异输出不能覆盖主稿",
    };
  params.signal?.throwIfAborted();

  const tmpBase = mkdtempSync(path.join(os.tmpdir(), "pa-git-latexdiff-"));
  const oldDir = path.join(tmpBase, "old");
  const newDir = path.join(tmpBase, "new");
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });

  try {
    const oldFiles = await materializeRevisionTexTree(overview.repoRoot, overview.relPrefix, baseRev, oldDir);

    if (targetRev === "WORKTREE") {
      copyWorkingTexTree(params.paperDir, newDir);
    } else {
      await materializeRevisionTexTree(overview.repoRoot, overview.relPrefix, targetRev, newDir);
    }

    const cleanEntry = params.entryTex.replace(/\\/g, "/");
    let oldEntryAbs = path.join(oldDir, cleanEntry);
    const newEntryAbs = path.join(newDir, cleanEntry);

    if (!existsSync(newEntryAbs)) {
      return {
        success: false,
        outputTexFile: outAbs,
        baseRevUsed: baseRev,
        targetRevUsed: targetRev,
        message: `目标版本中不存在主文件 ${cleanEntry}`,
      };
    }

    if (!existsSync(oldEntryAbs)) {
      // Fallback if there was only 1 .tex file in baseRev that was later renamed
      const oldRootTex = oldFiles.filter((f) => f.endsWith(".tex") && !f.includes("/"));
      if (oldRootTex.length === 1) {
        oldEntryAbs = path.join(oldDir, oldRootTex[0]);
      } else {
        return {
          success: false,
          outputTexFile: outAbs,
          baseRevUsed: baseRev,
          targetRevUsed: targetRev,
          message: `基准历史版本 (${baseRev.slice(0, 7)}) 中尚未创建文件 ${cleanEntry}，请选择更晚的基准版本或检查主文件名。`,
        };
      }
    }

    const diffRes = await runLatexDiff({
      oldTexFile: oldEntryAbs,
      newTexFile: newEntryAbs,
      outputTexFile: outAbs,
      signal: params.signal,
      flatten: true,
    });

    return {
      success: diffRes.success,
      outputTexFile: outAbs,
      baseRevUsed: baseRev,
      targetRevUsed: targetRev,
      message: diffRes.message,
    };
  } finally {
    try {
      rmSync(tmpBase, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
}
