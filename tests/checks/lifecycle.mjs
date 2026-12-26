import { dir, write, read, log, save, simple, git } from "./common.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
const { fileVersion } = await import("./dist/lib/files.js");
const { compileLatex } = await import("./dist/tools/compileLatex.js");
const { runLatexDiff } = await import("./dist/tools/latexDiff.js");
const { extractPdfLayout, renderPdfPagePng } = await import("./dist/ui/pdfInteractive.js");
const { applyChanges } = await import("./dist/ui/routes/edits.js");
const { revise } = await import("./dist/ui/routes/revisions.js");
const { loadPaperProjectConfig, updatePaperProjectConfig, getPaperLocalConfigPath, loadPaperBindings } =
  await import("./dist/ui/configManager.js");
const { planGitCommit, initPaperGitRepo, commitPaperVersion } = await import("./dist/ui/gitVersion.js");
const { switchPaperToJournalTemplate } = await import("./dist/ui/templateManager.js");
const { httpDownloadPdfFile } = await import("./dist/tools/httpClient.js");
const { addUploadedFilesToCorpus, loadCorpusIndex } = await import("./dist/ui/referenceCorpus.js");
async function check(id, title, run) {
  try {
    await run();
    log(id, { pass: true, title });
  } catch (e) {
    console.error(id, e);
    log(id, { pass: false, title, error: e.stack });
  }
}
const plain = dir("pdf");
const entry = write(plain, "main.tex", simple("Page One \\ref{missing}.\n\\newpage\nPage Two."));
const engine = "pdflatex";
const comp = (texFile) => compileLatex({ texFile, engine });
const pdf = path.join(plain, "main.pdf");
await check("BUILD1", "编译生成时间、源稿版本、缓存诊断与未解析引用均准确", async () => {
  const first = await comp(entry);
  assert(first.success, first.errors.join(" | "));
  assert.equal(first.sourceVersion, fileVersion(entry));
  assert(first.generatedAt > 0);
  assert(first.warnings.some((w) => /undefined/i.test(w)));
  assert.equal(new Set(first.warnings).size, first.warnings.length);
  const again = await comp(entry);
  assert(again.success, again.errors.join(" | "));
  assert.deepEqual(again.warnings, first.warnings);
});
await check("PDFX", "同页并发渲染合并，过期页面被拒收，输出为完整 PNG", async () => {
  const [a, b] = await Promise.all([extractPdfLayout(pdf), extractPdfLayout(pdf)]);
  assert.equal(a, b);
  assert.equal(a.pageCount, 2);
  const images = await Promise.all(Array.from({ length: 6 }, () => renderPdfPagePng(pdf, 2, 90, a.cacheKey)));
  assert.equal(new Set(images).size, 1);
  assert(fs.readFileSync(images[0]).subarray(1, 4).equals(Buffer.from("PNG")));
  await assert.rejects(renderPdfPagePng(pdf, 0, 90, a.cacheKey), { status: 400 });
  const t = Date.now() / 1000 + 2;
  fs.utimesSync(pdf, t, t);
  await assert.rejects(renderPdfPagePng(pdf, 1, 90, a.cacheKey), { status: 409 });
});
await check("BUILD2", "第二页编译失败后 PDF 逐字节恢复且结果指明上次成功版本", async () => {
  const version = fileVersion(pdf);
  write(plain, "main.tex", simple("Partial output\n\\newpage\nFatal \\ThisCommandIsNotValid"));
  const bad = await comp(entry);
  assert.equal(bad.success, false);
  assert.equal(bad.pdfPath, null);
  assert.equal(bad.previousPdfPath, pdf);
  assert.equal(fileVersion(pdf), version);
  assert(bad.errors.some((e) => e.includes("Undefined")));
});
await check("BUILD3", "首次编译在后续页失败，部分输出不会进入可预览 PDF 列表", async () => {
  const partial = write(plain, "partial.tex", simple("First page.\\newpage\n\\MissingControl"));
  const failed = await compileLatex({ texFile: partial, engine, useLatexmk: false });
  assert(!failed.success);
  assert(!failed.previousPdfPath);
  assert(!fs.existsSync(path.join(plain, "partial.pdf")));
  if (failed.incompletePdfPath) assert(fs.existsSync(failed.incompletePdfPath));
});
await check("NET4", "真实 PDF 经过本地下载、解析验证与参考库导入，保留同名已有文件", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/pdf" });
    fs.createReadStream(pdf).pipe(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const file = path.join(plain, "download.pdf");
    const url = "http://127.0.0.1:" + server.address().port + "/sample";
    assert(await httpDownloadPdfFile(url, file, 3));
    assert.equal(fileVersion(file), fileVersion(pdf));
    assert.equal(await httpDownloadPdfFile(url, file, 3), false);
    const paperDir = dir("pdf-corpus");
    await addUploadedFilesToCorpus({
      paperDir,
      track: "journal",
      files: [{ name: "journal.pdf", base64: fs.readFileSync(file).toString("base64") }],
    });
    const [item] = loadCorpusIndex(paperDir);
    assert.equal(item.fullTextStatus, "available");
    assert(item.textExcerpt.includes("Page One"));
    assert.equal(fileVersion(path.join(paperDir, item.localFileRel)), fileVersion(pdf));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
const root = dir("revision");
const ws = { paperDir: root, name: "test", id: "roundtrip" };
const main = write(root, "main.tex", simple("\\input{chapter/a}"));
write(root, "chapter/a.tex", "\\input{chapter/b}");
const part = write(root, "chapter/b.tex", "Old text \\label{p:test}.\r\n");
const nonEntry = write(root, "notes.tex", "\\parev{unrelated}\n");
const beforeNote = fileVersion(nonEntry);
const other = write(root, "other.tex", simple("\\newcommand{\\parev}[1]{#1}\n\\parev{user text}"));
const beforeOther = fileVersion(other);
await check("HILITE5", "高亮候选稿无法编译或找不到所属主稿时原文不变", async () => {
  const previous = [main, part, other].map(fileVersion);
  await assert.rejects(
    applyChanges(
      root,
      {
        path: "chapter/b.tex",
        originalLatex: "Old text",
        replacementLatex: "\\BadTestControl",
        version: fileVersion(part),
        engine,
        highlightChange: true,
      },
      false,
    ),
    { status: 422 },
  );
  await assert.rejects(
    applyChanges(
      root,
      {
        path: "notes.tex",
        originalLatex: "unrelated",
        replacementLatex: "Changed",
        version: beforeNote,
        engine,
        highlightChange: true,
      },
      false,
    ),
    { status: 422 },
  );
  assert.deepEqual([main, part, other].map(fileVersion), previous);
  assert.equal(fileVersion(nonEntry), beforeNote);
  assert.equal(fileVersion(other), beforeOther);
});
const revision = (strip, extra = {}) =>
  revise(ws, { entryTex: "main.tex", engine, autoCompile: true, ...extra }, strip);
await check("HILITE4", "真实多层 TeX 主稿可加入、关闭和重新显示修订，生成独立备份", async () => {
  updatePaperProjectConfig(root, { mainTexFile: "main.tex" });
  const change = await applyChanges(
    root,
    {
      path: "chapter/b.tex",
      originalLatex: "Old text",
      replacementLatex: "New text",
      version: fileVersion(part),
      engine,
      highlightChange: true,
    },
    false,
  );
  assert(change.backupDir);
  assert(read(root, "chapter/b.tex").includes("\\parev"));
  assert(read(root, "main.tex").includes("\\providecommand{\\parev}"));
  assert((await comp(main)).success);
  const hide = await revision(false, { enabledInPdf: false });
  assert(hide.compileSuccess);
  assert.equal(loadPaperProjectConfig(root).revisionHighlight.enabledInPdf, false);
  const show = await revision(false, { enabledInPdf: true, color: "Teal" });
  assert(show.compileSuccess);
  assert.equal(loadPaperProjectConfig(root).revisionHighlight.enabledInPdf, true);
  assert.equal(fileVersion(nonEntry), beforeNote);
  assert.equal(fileVersion(other), beforeOther);
});
await check("REV5", "剥离前刷新版本，冲突及试编译失败时原稿、配置、PDF 均不变", async () => {
  const preview = await revision(true, { preview: true });
  assert.equal(preview.removedSpans, 1);
  const previous = read(root, "chapter/b.tex");
  write(root, "chapter/b.tex", previous + "\\UndefinedMacro");
  const versions = () =>
    [main, part, getPaperLocalConfigPath(root), path.join(root, "main.pdf")].map(fileVersion);
  const unchanged = versions();
  await assert.rejects(revision(true, { planVersion: preview.planVersion }), { status: 409 });
  const broken = await revision(true, { preview: true });
  await assert.rejects(revision(true, { planVersion: broken.planVersion }), { status: 422 });
  assert.deepEqual(versions(), unchanged);
  write(root, "chapter/b.tex", previous);
});
await check("REV6", "剥离后内容、标签、换行和无关稿件保留，可再次独立编译", async () => {
  const preview = await revision(true, { preview: true });
  const stripped = await revision(true, { planVersion: preview.planVersion });
  assert(stripped.compileSuccess);
  assert.equal(stripped.removedSpans, 1);
  assert.equal(read(root, "chapter/b.tex"), "New text \\label{p:test}.\r\n");
  assert(!read(root, "main.tex").includes("parev"));
  assert.equal(fileVersion(nonEntry), beforeNote);
  assert.equal(fileVersion(other), beforeOther);
  assert((await comp(main)).success);
});

const paperDir = dir("switch");
const original =
  "\\documentclass{article}\n\\title{Study}\n\\author{Author One}\n\\begin{document}\n\\maketitle\nTest paper.\\end{document}\n";
const target = write(paperDir, "main.tex", original);
write(paperDir, "corpora/notes.txt", "local");
write(paperDir, "tmp/backups/old/files/other.tex", "Excluded backup");
write(paperDir, ".paper-assistant/note.txt", "personal");
const req = {
  paperDir,
  workspaceId: "example",
  entryTex: "main.tex",
  targetJournalId: "ieee-tmi",
  mode: "inplace",
  engine,
};
const change = (opt) => switchPaperToJournalTemplate({ ...req, ...opt });
await check("GITX", "无 Git 时拒绝原地换刊，首次提交预演不建库且排除本地资料", async () => {
  const blocked = await change({ preview: true });
  assert.equal(blocked.ok, false);
  assert.equal(read(paperDir, "main.tex"), original);
  assert(!fs.existsSync(getPaperLocalConfigPath(paperDir)));
  const preview = await planGitCommit(paperDir);
  assert.deepEqual(preview.paths, [".gitignore", "main.tex"]);
  assert.equal(fs.existsSync(path.join(paperDir, ".git")), false);
  await initPaperGitRepo(paperDir, preview.paths);
  assert.deepEqual(git(paperDir, "ls-files").split("\n"), preview.paths);
});
await check("MIG3", "过期预览与破损文稿拒绝切换，原件和项目配置不变", async () => {
  const preview = await change({ preview: true });
  assert.ok(preview.ok, preview.error);
  write(paperDir, "main.tex", original.replace("Test paper.", "\\NonexistentTestControl"));
  await assert.rejects(change({ planVersion: preview.planVersion }), { status: 409 });
  const invalid = await change({ preview: true });
  const before = fileVersion(target);
  const failed = await change({ planVersion: invalid.planVersion });
  assert.equal(failed.ok, false);
  assert.equal(fileVersion(target), before);
  assert(!fs.existsSync(getPaperLocalConfigPath(paperDir)));
  write(paperDir, "main.tex", original);
});
await check("MIG5", "已暂存的同一文稿禁止原地换刊，预览后切换 Git 分支需再次核对", async () => {
  write(paperDir, "main.tex", original.replace("Test paper.", "Pending user edit."));
  git(paperDir, "add", "main.tex");
  const staged = git(paperDir, "show", ":main.tex");
  await assert.rejects(change({ preview: true }), { status: 409 });
  assert.equal(git(paperDir, "show", ":main.tex"), staged);
  git(paperDir, "restore", "--staged", "main.tex");
  write(paperDir, "main.tex", original);
  const preview = await change({ preview: true });
  const prior = git(paperDir, "branch", "--show-current");
  git(paperDir, "switch", "-c", "review-only");
  await assert.rejects(change({ planVersion: preview.planVersion }), { status: 409 });
  assert.equal(read(paperDir, "main.tex"), original);
  git(paperDir, "switch", prior);
});
await check("MIG6", "Git 提交被拒绝时完整回滚换刊源稿、配置、PDF 与忽略规则", async () => {
  const before = git(paperDir, "rev-parse", "HEAD");
  const hooks = dir("isolated-hooks");
  const hook = write(hooks, "pre-commit", "#!/bin/sh\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  git(paperDir, "config", "core.hooksPath", hooks.replace(/\\/g, "/"));
  const ignore = read(paperDir, ".gitignore");
  write(paperDir, ".gitignore", "# existing user rules\n");
  const pdf = write(paperDir, "main.pdf", "Keep previous PDF");
  try {
    const preview = await change({ preview: true });
    await assert.rejects(
      change({ planVersion: preview.planVersion }),
      (e) => e.status === 409 && e.message.includes("已撤回") && !!e.details.backupDir,
    );
    assert.equal(read(paperDir, "main.tex"), original);
    assert.equal(read(paperDir, "main.pdf"), "Keep previous PDF");
    assert.equal(read(paperDir, ".gitignore"), "# existing user rules\n");
    assert(!fs.existsSync(getPaperLocalConfigPath(paperDir)));
    assert.equal(git(paperDir, "rev-parse", "HEAD"), before);
    assert(!loadPaperBindings().some((b) => b.workspaceId === "example"));
    assert.equal(git(paperDir, "diff", "--cached", "--name-only"), "");
  } finally {
    git(paperDir, "config", "--unset", "core.hooksPath");
    write(paperDir, ".gitignore", ignore);
    fs.unlinkSync(pdf);
  }
});
await check("MIG4", "明确同意原地换刊后备份可恢复，Git 仅记录待切换文稿并保留其他暂存文件", async () => {
  write(paperDir, "other.md", "staged");
  git(paperDir, "add", "other.md");
  const preview = await change({ preview: true });
  const old = git(paperDir, "rev-parse", "HEAD");
  const result = await change({ planVersion: preview.planVersion });
  assert.ok(result.ok, result.error);
  assert.equal(result.warning, undefined);
  assert.notEqual(git(paperDir, "rev-parse", "HEAD"), old);
  assert.equal(git(paperDir, "diff", "--cached", "--name-only"), "other.md");
  assert.equal(loadPaperProjectConfig(paperDir).activeTemplateId, "ieee-tmi");
  assert.equal(path.dirname(result.backupDir), path.join(paperDir, "tmp", "backups"));
  assert.equal(read(result.backupDir, "files/main.tex"), original);
  assert.equal(loadPaperBindings().find((b) => b.workspaceId === "example").activeTemplateId, "ieee-tmi");
});
await check("GITY", "同名标签不能移动，父仓库中变更仅展示论文范围", async () => {
  const parent = dir("git-parent");
  git(parent, "init", "-q");
  write(parent, "outside.txt", "keep");
  write(parent, "paper/first.tex", "one");
  git(parent, "add", ".");
  git(parent, "commit", "-qm", "first");
  git(parent, "tag", "v1");
  write(parent, "outside.txt", "other");
  write(parent, "paper/first.tex", "two");
  const folder = path.join(parent, "paper");
  write(folder, ".pa-failed-00000000-0000-0000-0000-000000000000.tmp", "partial");
  const before = git(parent, "rev-parse", "v1");
  const planned = await planGitCommit(folder);
  assert(planned.paths.includes("first.tex"));
  assert(!planned.paths.some((p) => p.includes("outside") || p.endsWith(".tmp")));
  await assert.rejects(commitPaperVersion({ paperDir: folder, message: "new", tag: "v1" }), { status: 409 });
  assert.equal(git(parent, "rev-parse", "v1"), before);
});
await check("DIFFX", "差异输出为任一原文的硬链接、大小写别名或现有非差异稿时拒绝", async () => {
  const root = dir("aliases");
  const oldTexFile = write(root, "draft.tex", simple("A"));
  const newTexFile = write(root, "main.tex", simple("B"));
  fs.linkSync(newTexFile, path.join(root, "alias.tex"));
  write(root, "existing.tex", simple("C"));
  for (const f of ["alias.tex", "existing.tex", ...(process.platform === "win32" ? ["MAIN.TEX"] : [])]) {
    const result = await runLatexDiff({ oldTexFile, newTexFile, outputTexFile: path.join(root, f) });
    assert.equal(result.success, false);
  }
  assert.equal(read(root, "main.tex"), simple("B"));
});
save("lifecycle-results");
