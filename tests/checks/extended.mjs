import { dir, write, read, log, save, simple } from "./common.mjs";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
const {
  fileVersion,
  versionOf,
  dataRoot,
  withFileLocks,
  publish,
  revertPublication,
  resolveUnder,
  sameFile,
} = await import("./dist/lib/files.js");
const { applyChanges } = await import("./dist/ui/routes/edits.js");
const { dependencyGraph, scanTree, entryFor } = await import("./dist/ui/paperTree.js");
const { reviewParts, checkReview, loadReviewDocuments, partText } =
  await import("./dist/ui/reviewDocuments.js");
const { generateJournalBooktabsLatex, runNotationAndAcronymGuard } =
  await import("./dist/ui/academicTools.js");
const {
  updateGlobalSettings,
  loadGlobalSettings,
  loadPaperProjectConfig,
  updatePaperProjectConfig,
  listJournalsCatalog,
  loadPaperBindings,
} = await import("./dist/ui/configManager.js");
const { loadCorpusIndex, loadDistilledProfiles, addUploadedFilesToCorpus, deleteCorpusItem } =
  await import("./dist/ui/referenceCorpus.js");
const { modelResult, direction, overview, domainSummary, journalSummary } =
  await import("./dist/ui/corpusContracts.js");
const { httpGetText, httpDownloadPdfFile } = await import("./dist/tools/httpClient.js");
const { planStrip, planPreamble } = await import("./dist/ui/revisionHighlight.js");
const status = (number) => (e) => e?.status === number;
async function check(id, title, run) {
  try {
    await run();
    log(id, { pass: true, title });
  } catch (e) {
    console.error(id, e);
    log(id, { pass: false, title, error: e.stack });
  }
}
await check("WRITE-EXFAT", "不支持硬链接时独占创建，保留先出现的同名文件并撤销其他写入", () => {
  const folder = dir("exfat");
  const first = path.join(folder, "first.ai"),
    second = path.join(folder, "second.pdf");
  const original = fs.linkSync;
  let race = false;
  fs.linkSync = (_staged, target) => {
    if (race && target === second) fs.writeFileSync(second, "concurrent", { flag: "wx" });
    throw Object.assign(new Error("FAT"), { code: "EISDIR" });
  };
  syncBuiltinESMExports();
  try {
    const batch = [
      { file: first, before: null, data: "asset" },
      { file: second, before: null, data: "pdf" },
    ];
    race = true;
    assert.throws(() => publish(batch, "fixture"));
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.readFileSync(second, "utf8"), "concurrent");
    race = false;
    publish([batch[0]], "fixture");
    assert.equal(fs.readFileSync(first, "utf8"), "asset");
    assert.deepEqual(fs.readdirSync(folder).sort(), ["first.ai", "second.pdf"]);
  } finally {
    fs.linkSync = original;
    syncBuiltinESMExports();
  }
});
await check("WRITE1", "整个批次失败时回滚，保留可核验的原件且不遗留临时文件", () => {
  const root = dir("write");
  const a = write(root, "a.tex", "A"),
    b = write(root, "b.tex", "B");
  const edits = [a, b].map((file) => ({ file, before: fileVersion(file), data: "C" }));
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === b) throw Error("second publication failed");
      return rename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => publish(edits, "forced rollback"), /second publication failed/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(read(root, "a.tex"), "A");
  assert.equal(read(root, "b.tex"), "B");
  assert.deepEqual(fs.readdirSync(root).sort(), ["a.tex", "b.tex"]);
  const backup = publish(edits, "success");
  const meta = JSON.parse(read(backup, "manifest.json"));
  for (const [i, e] of meta.files.entries())
    assert.equal(fileVersion(path.join(backup, String(i))), e.before);
  assert.equal(read(root, "b.tex"), "C");
});
await check("WRITE4", "撤回时若有后续修改或备份被改动，整批保留当前编辑", () => {
  const root = dir("undo");
  const a = write(root, "a.tex", "A"),
    b = write(root, "b.tex", "B");
  const changes = [a, b].map((file) => ({ file, before: fileVersion(file), data: "updated" }));
  const backup = publish(changes, "test");
  write(root, "b.tex", "external");
  assert.throws(() => revertPublication(changes, backup), status(409));
  assert.equal(read(root, "a.tex"), "updated");
  assert.equal(read(root, "b.tex"), "external");
  write(root, "b.tex", "updated");
  write(backup, "0", "wrong bytes");
  assert.throws(() => revertPublication(changes, backup), status(409));
  assert.equal(read(root, "a.tex"), "updated");
  assert.equal(read(root, "b.tex"), "updated");
});
await check("WRITE2", "锁冲突、备份失败和过期版本都不会覆盖磁盘", () => {
  const root = dir("locks");
  const file = write(root, "doc.tex", "original");
  const edits = [{ file, before: fileVersion(file), data: "changed" }];
  assert.throws(() => withFileLocks([file], () => publish(edits, "conflict")), status(409));
  const copy = fs.copyFileSync;
  try {
    fs.copyFileSync = () => {
      throw Error("failed to copy");
    };
    syncBuiltinESMExports();
    assert.throws(() => publish(edits, "backup failure"), /failed to copy/);
  } finally {
    fs.copyFileSync = copy;
    syncBuiltinESMExports();
  }
  assert.equal(read(root, "doc.tex"), "original");
  write(root, "doc.tex", "modified");
  assert.throws(() => publish(edits, "stale"), status(409));
  assert.equal(read(root, "doc.tex"), "modified");
  const big = Buffer.alloc(3 * 1024 ** 2 + 7, 25);
  assert.equal(fileVersion(write(root, "big.pdf", big)), versionOf(big));
});
await check("WRITE3", "批量写入保留原句空格和 CRLF，重复 ID 按输入项报告，数值变动要求确认", async () => {
  const root = dir("changes");
  const file = write(root, "doc.tex", "  row   \r\nX 12\r\n");
  const item = {
    id: "item",
    targetTexFile: "doc.tex",
    version: fileVersion(file),
    originalLatex: "  row   ",
    replacementLatex: " new ",
  };
  const n = { ...item, id: "second", originalLatex: "X 12", replacementLatex: "X 13" };
  const run = (items, confirmAnchors = false) =>
    applyChanges(root, { items, confirmAnchors, highlightChange: false }, true);
  await assert.rejects(
    run([item, item, n]),
    (e) =>
      e.status === 409 &&
      e.details.failed.length === 3 &&
      new Set(e.details.failed.map((f) => f.index)).size === 3,
  );
  await assert.rejects(run([item, n]), status(422));
  assert.equal(fileVersion(file), item.version);
  await run([item, n], true);
  assert.equal(read(root, "doc.tex"), " new \r\nX 13\r\n");
});
await check("IO4", "禁止穿过目录链接或操作内部目录，识别硬链接别名", () => {
  const root = dir("root");
  const other = dir("outside");
  fs.symlinkSync(other, path.join(root, "ref"), process.platform === "win32" ? "junction" : "dir");
  for (const rel of [
    "ref/new.tex",
    "../outside/o",
    ".git/config",
    "corpora/index.json",
    ".paper-assistant/project-config.json",
  ])
    assert.throws(() => resolveUnder(root, rel));
  assert.equal(scanTree(root).folders.length, 0);
  const original = write(root, "a.tex", "same");
  fs.linkSync(original, path.join(root, "b.tex"));
  assert(sameFile(original, path.join(root, "b.tex")));
});
await check("DOC-GRAPHICS", "图片、编码和 includeonly 命令不误报缺失章节，真实缺失项仍需报告", () => {
  const root = dir("graph-graphics");
  write(
    root,
    "main.tex",
    simple(String.raw`\includeonly{methods}
\includegraphics[width=\linewidth]{overview}
\includegraphics*{inset}
\inputencoding{utf8}
\include{methods}
\input extra
\input{real-missing}`),
  );
  write(root, "methods.tex", "Methods");
  write(root, "extra.tex", "Extra");
  write(root, "graphics.tex", "Unrelated");
  assert.deepEqual(dependencyGraph(root, "main.tex"), {
    files: ["main.tex", "methods.tex", "extra.tex"],
    missing: ["real-missing"],
  });
});
await check("DOC1", "章节、注释、逐字环境和循环引用不会改变主稿范围", () => {
  const root = dir("tree");
  write(
    root,
    "z.tex",
    simple(
      "% \\input{ignored}\n\\begin{verbatim}\n\\input{demo}\n\\end{verbatim}\n\\input{sections/intro}\n\\input{unresolved}",
    ),
  );
  write(root, "sections/intro.tex", "\\input{details}");
  write(root, "sections/details.tex", "\\input{z}");
  write(root, "diffusion.tex", "top");
  write(root, "paper_diff.tex", "ignored");
  write(root, "unused_gitdiff.tex", "ignored");
  assert.equal(entryFor(root), "z.tex");
  assert.deepEqual(dependencyGraph(root, "z.tex"), {
    files: ["z.tex", "sections/intro.tex", "sections/details.tex"],
    missing: ["unresolved"],
  });
  assert.equal(loadReviewDocuments(root, "all", "").texDocuments.length, 4);
});
await check("DOC4", "仅使用当前、成功、范围内的 TeX 编译记录补充动态引用", () => {
  const root = dir("fls");
  const entry = write(root, "main.tex", simple("intro"));
  write(root, "dynamic.tex", "loaded by a macro");
  write(root, "main.log", "Output written on main.pdf.");
  write(root, "main.pdf", "fixture");
  write(root, "main.fls", "INPUT ./main.tex\nINPUT ./dynamic.tex\nINPUT ../outside.tex\n");
  const docs = () => loadReviewDocuments(root, "main", "");
  assert.equal(docs().source, "recorder+source");
  assert.deepEqual(
    docs().texDocuments.map((d) => d.file),
    ["main.tex", "dynamic.tex"],
  );
  const t = Date.now() / 1000 + 5;
  fs.utimesSync(entry, t, t);
  assert.equal(docs().source, "source");
  assert.equal(docs().texDocuments.length, 1);
});
await check("DOC2", "长中文、引号、代理对与 TikZ 分块后逐字符还原，行号连续", () => {
  const doc = {
    file: "章节 A/表.tex",
    content:
      "\\begin{tikzpicture}\n" +
      '中文测试😀“"。”\n'.repeat(9000) +
      "\\end{tikzpicture}\n" +
      "😀".repeat(17000),
  };
  const parts = reviewParts([doc]);
  const fragments = parts.flat();
  assert.ok(parts.length > 10);
  assert.equal(fragments.map((f) => f.text).join(""), doc.content);
  assert.ok(parts.every((p) => partText(p).length <= 11500));
  let end = 0;
  for (const f of fragments) {
    assert(f.text.isWellFormed());
    assert.equal(end, f.start);
    assert.equal(f.firstLine, doc.content.slice(0, f.start).split("\n").length);
    end = f.end;
  }
  assert.equal(end, doc.content.length);
});
await check("DOC3", "不完整或不可定位的模型结果与有效空结果明确区分", () => {
  assert.equal(checkReview({ summary: "OK", items: [] }, []).items.length, 0);
  assert.throws(() => checkReview({}, []), status(502));
  const item = {
    id: "A",
    category: "issue",
    targetTexFile: "test.tex",
    issue: "test",
    originalLatex: "sample",
    proposedLatex: "proposal",
  };
  assert.throws(() => checkReview({ summary: "test", items: [item] }, []), status(422));
  for (const schema of [overview, direction, journalSummary, domainSummary])
    assert.throws(() => modelResult(schema, { unknown: "ok" }), status(502));
});
await check("TERM2", "按跨文件真实阅读顺序标记先使用后定义的缩写与确切行号", async () => {
  const root = dir("terms");
  write(root, "main.tex", simple("Valid Term (UVW).\n\\input{part} Middle Name (XYZ)."));
  write(root, "part.tex", "% XYZ\nUVW is defined.\nXYZ first use.\n");
  const result = await runNotationAndAcronymGuard({ paperDir: root, entry: "main.tex", texFiles: [] });
  const found = result.issues.find((i) => i.symbolOrTerm === "XYZ");
  assert.equal(found?.file, "part.tex");
  assert.equal(found?.line, 3);
  assert(!result.issues.some((i) => i.symbolOrTerm === "UVW"));
  assert.equal(result.acronymsDetected.find((x) => x.acronym === "XYZ").definedAt, "main.tex:L4");
});
await check("CONFIG1", "未知版本与错误字段的全局、期刊和论文设置保留原件并提示恢复", () => {
  const root = dir("config");
  const configs = path.join(dataRoot, "config");
  for (const [folder, name, wrong, readFn] of [
    [configs, "global-settings.json", { version: 42 }, loadGlobalSettings],
    [
      configs,
      "global-settings.json",
      { version: 1, defaultRevisionHighlight: { enabledInPdf: "0" } },
      loadGlobalSettings,
    ],
    [configs, "journals-catalog.json", { customJournals: [{ name: "bad" }] }, listJournalsCatalog],
    [configs, "paper-bindings.json", { bindings: "broken" }, loadPaperBindings],
    [
      root,
      ".paper-assistant/project-config.json",
      { version: 1, revisionHighlight: { color: "Unknown" } },
      () => loadPaperProjectConfig(root),
    ],
    [
      root,
      "corpora/index.json",
      { items: [{ id: "x", title: "a", authors: [] }] },
      () => loadCorpusIndex(root),
    ],
    [root, "corpora/profiles/domain-profile.json", { version: 2 }, () => loadDistilledProfiles(root)],
  ]) {
    const data = JSON.stringify(wrong);
    const file = write(folder, name, data);
    assert.throws(readFn, status(409));
    assert.equal(read(folder, name), data);
    fs.unlinkSync(file);
  }
});
await check("CONFIG2", "多标签页写配置时拒绝旧版本并保留上一版本备份", () => {
  const root = dir("config2");
  const current = loadPaperProjectConfig(root);
  const cfg = updatePaperProjectConfig(root, { domainTopic: "topic" }, undefined, current.updatedAt);
  assert.throws(
    () => updatePaperProjectConfig(root, { domainTopic: "stale" }, undefined, current.updatedAt),
    status(409),
  );
  updatePaperProjectConfig(root, { paperName: "new name" }, undefined, cfg.updatedAt);
  assert.equal(JSON.parse(read(root, ".paper-assistant/project-config.json.bak")).domainTopic, "topic");
  const global = loadGlobalSettings();
  updateGlobalSettings({ ifUpdatedAt: global.updatedAt, taskRoles: { chat: { agent: "auto" } } });
  assert.throws(
    () => updateGlobalSettings({ ifUpdatedAt: global.updatedAt, taskRoles: { chat: { agent: "old" } } }),
    status(409),
  );
});
await check("CONFIG3", "写绑定失败时同时还原设置、忽略规则及上次备份", () => {
  const root = dir("cfgGroup");
  const meta = { workspaceId: "atomic-config", paperName: "Fixture" };
  updatePaperProjectConfig(root, { domainTopic: "one" }, meta);
  updatePaperProjectConfig(root, { domainTopic: "two" }, meta);
  const registry = path.join(dataRoot, "config", "paper-bindings.json");
  const config = path.join(root, ".paper-assistant", "project-config.json");
  const ignore = write(root, ".gitignore", "# custom");
  const versions = () => [registry, config, config + ".bak", registry + ".bak", ignore].map(fileVersion);
  const before = versions();
  const rename = fs.renameSync;
  try {
    fs.renameSync = (src, dst) => {
      if (dst === registry) throw Error("failed to update binding");
      return rename(src, dst);
    };
    syncBuiltinESMExports();
    assert.throws(
      () => updatePaperProjectConfig(root, { domainTopic: "three" }, meta),
      /failed to update binding/,
    );
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(versions(), before);
  assert.equal(loadPaperProjectConfig(root).domainTopic, "two");
  assert.equal(loadPaperBindings()[0].domainTopic, "two");
});
await check("CORP1", "并发导入保留两批记录，删除时保留其他文件，同 DOI 拒绝且清理临时副本", async () => {
  const root = dir("merge");
  const insert = (name, n) =>
    addUploadedFilesToCorpus({
      paperDir: root,
      track: "domain",
      files: [
        {
          name: name + ".txt",
          base64: Buffer.from(name + " title\nName 2017\n10.1234/" + n).toString("base64"),
        },
      ],
    });
  const [[one], [two]] = await Promise.all([insert("Alpha", 1), insert("Beta", 2)]);
  assert.equal(loadCorpusIndex(root).length, 2);
  await assert.rejects(insert("Duplicated", 2), status(409));
  assert.equal(fs.readdirSync(path.join(root, "corpora/domain/uploaded")).length, 2);
  deleteCorpusItem(root, one.id);
  assert.equal(loadCorpusIndex(root).length, 1);
  assert.equal(loadCorpusIndex(root)[0].id, two.id);
  assert(fs.existsSync(path.join(root, two.localFileRel)));
  assert(!fs.existsSync(path.join(root, one.localFileRel)));
  await assert.rejects(
    addUploadedFilesToCorpus({
      paperDir: root,
      track: "domain",
      files: [{ name: "empty.pdf", base64: "QQ==" }],
    }),
    status(415),
  );
});
await check("TABX", "引号、逗号、科学记数、方向覆盖、并列、单位和精度均可追溯", () => {
  const paperDir = dir("tables");
  const table = (rawDataText, extra) => generateJournalBooktabsLatex({ paperDir, rawDataText, ...extra });
  const csv = table(
    'Method,Loss ↑,Acc,Unknown\n"one, test",1.2e-4,0.321,1\n"other ""quote""",3e-5,0.321,2\nmore,2e-4,0.3,4',
    { directions: { "Loss ↑": "min" } },
  );
  assert.equal(csv.sourceRows[1][0], "one, test");
  assert.equal(csv.sourceRows[2][0], 'other "quote"');
  assert.equal(csv.rowCount, 3);
  assert.equal(csv.colCount, 4);
  assert(csv.latexTable.includes("\\textbf{3e-5}"));
  assert.equal(csv.latexTable.match(/\\textbf\{0\.321\}/g)?.length, 2);
  assert(csv.latexTable.includes("\\underline{0.3}"));
  assert(csv.warnings.some((s) => s.includes("Unknown")));
  const j = table('[{"name":"a","Time":1.234567890123456789e-9},{"name":"b","Time":2}]');
  assert.equal(j.sourceRows[1][1], "1.234567890123456789e-9");
  assert(table("M,Time\na,1ms\nb,1s").warnings.length);
  assert(table("M,Loss\na,0.0001\nb,1", { decimals: 2 }).warnings.length);
  assert.throws(() => table("M,Loss\na,2,4\nb,1"), status(422));
});
await check("REVX", "自定义宏、损坏标记和不平衡括号停止清理，注释与逐字示例保留", () => {
  const root = dir("rev");
  const old = "% \\parev{comment}\n\\begin{verbatim}\n\\parev{example}\n\\end{verbatim}";
  const file = write(root, "main.tex", simple(old + "\n\\parev[R2]{keep {me}}"));
  const strip = planStrip(root, true);
  assert.equal(strip.totalSpans, 1);
  assert.equal(strip.edits[0].data, simple(old + "\nkeep {me}"));
  for (const invalid of [
    "\\newcommand{\\parev}[1]{#1}\n\\parev{word}",
    "\\parev{word",
    "% [PA-REV-HIGHLIGHT-START]\nKeep me\n% [PA-REV-HIGHLIGHT-END]\n\\parev{word}",
  ]) {
    write(root, "main.tex", simple(invalid));
    assert.throws(() => planStrip(root, true), status(422));
    assert.equal(fs.readFileSync(file, "utf8"), simple(invalid));
  }
  write(root, "main.tex", simple("\\parev{word}"));
  const changes = [];
  planPreamble(root, changes, { enabledInPdf: true });
  assert.equal(changes.length, 1);
});
const calls = new Map();
const server = http.createServer((req, res) => {
  const key = req.url;
  calls.set(key, (calls.get(key) || 0) + 1);
  if (key === "/wait") {
    res.write("headers but no end");
    return;
  }
  if (key === "/429") {
    res.writeHead(429, { "Retry-After": "60" });
    res.end();
    return;
  }
  if (key === "/retry" && calls.get(key) === 1) {
    res.writeHead(503, { "Retry-After": "0.02" });
    res.end();
    return;
  }
  if (key === "/big") {
    res.writeHead(200, { "Content-Length": String(14 * 1024 ** 2) });
    res.end("x");
    return;
  }
  if (key === "/broken.pdf") {
    res.end("no pdf ".repeat(400));
    return;
  }
  res.end("fixture");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const endpoint = "http://127.0.0.1:" + server.address().port;
try {
  await check("NET1", "本地文献服务合并同时请求、缓存短响应并尊重限流与重试", async () => {
    const uri = endpoint + "/batch";
    assert.deepEqual(await Promise.all([httpGetText(uri), httpGetText(uri)]), ["fixture", "fixture"]);
    assert.equal(await httpGetText(uri), "fixture");
    assert.equal(calls.get("/batch"), 1);
    await assert.rejects(httpGetText(endpoint + "/429", 1), status(429));
    assert.equal(await httpGetText(endpoint + "/retry", 3), "fixture");
    assert.equal(calls.get("/retry"), 2);
  });
  await check("NET2", "超时覆盖响应正文、超限内容拒收、取消与超时分开报告", async () => {
    await assert.rejects(httpGetText(endpoint + "/wait", 0.12), status(504));
    await assert.rejects(httpGetText(endpoint + "/big"), status(413));
    const controller = new AbortController();
    const p = httpGetText(endpoint + "/wait", 5, controller.signal);
    setTimeout(() => controller.abort(), 80);
    await assert.rejects(p, (e) => e.name === "AbortError");
  });
  await check("NET3", "损坏和中断的 PDF 不会发布或遗留临时文件", async () => {
    const root = dir("download");
    const file = path.join(root, "bad.pdf");
    assert.equal(await httpDownloadPdfFile(endpoint + "/broken.pdf", file, 2), false);
    await assert.rejects(httpDownloadPdfFile(endpoint + "/wait", file, 0.12), status(504));
    assert.deepEqual(fs.readdirSync(root), []);
  });
} finally {
  server.closeAllConnections();
  server.close();
}
const { runTool } = await import("./dist/lib/process.js");
const { setTimeout: delay } = await import("node:timers/promises");
await check("RUN2", "取消时等待父子进程结束，取消后没有迟到的写入", async () => {
  const cwd = dir("进程 取消");
  // The grandchild uses independent stdio. The parent closing alone must not satisfy this check.
  const grandchild =
    "require('fs').writeFileSync('ready',String(process.pid));setTimeout(()=>require('fs').writeFileSync('late','bad'),1400)";
  const parent =
    "require('child_process').spawn(process.execPath,['-e'," +
    JSON.stringify(grandchild) +
    "],{stdio:'ignore',windowsHide:true})";
  const c = new AbortController();
  const outcome = runTool(process.execPath, ["-e", parent], {
    cwd,
    signal: c.signal,
    maxBuffer: 1024,
    timeout: 10000,
  }).then(
    () => null,
    (error) => error,
  );
  for (let i = 0; i < 150 && !fs.existsSync(path.join(cwd, "ready")); i++) await delay(30);
  c.abort();
  const stopped = await outcome;
  assert.match(stopped?.message || "", /取消/);
  assert(fs.existsSync(path.join(cwd, "ready")));
  await delay(1500);
  assert(!fs.existsSync(path.join(cwd, "late")));
});
await check("RUN3", "工具超时、输出过量均终止，下一条命令可以正常执行", async () => {
  const options = { cwd: dir("run"), timeout: 5000, maxBuffer: 1024 };
  await assert.rejects(
    runTool(process.execPath, ["-e", "setTimeout(()=>{},3000)"], { ...options, timeout: 180 }),
    /超时/,
  );
  await assert.rejects(
    runTool(process.execPath, ["-e", "console.log('a'.repeat(4096));setTimeout(()=>{},3000)"], options),
    /输出超过/,
  );
  const ok = await runTool(process.execPath, ["-e", "console.log(123)"], options);
  assert.equal(ok.stdout.trim(), "123");
});
save("extended-results");
