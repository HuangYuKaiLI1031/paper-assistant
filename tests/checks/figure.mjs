import { dir, write, read, save, log, git } from "./common.mjs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
const real = await import("./dist/tools/illustratorBridge.js");
const { dataRoot, fileVersion, resolveUnder, publish, revertPublication } =
  await import("./dist/lib/files.js");
const { figureOperations, validateScript, planLineStyle } = await import("./dist/tools/figureOperations.js");
const paper = dir("illustrator");
const original = write(paper, "figures/a.ai", "original artwork");
const other = write(paper, "b.ai", "different");
let active = original,
  concurrent = 0,
  max = 0,
  fail = false,
  executions = 0,
  dirty = false,
  background = [],
  linkedFiles = [],
  reloadFails = false,
  closedCount = 0,
  previous = original;
const doc = () => ({
  hasDocument: true,
  fullPath: active,
  saved: true,
  widthPt: 720,
  heightPt: 510,
  layerNames: ["Figures"],
  artboardCount: 1,
});
// Run the actual overwrite scripts with a simulated Illustrator document collection.
function host(script) {
  function File(name) {
    this.fsName = path.normalize(name);
    this.exists = fs.existsSync(this.fsName);
  }
  function documentFor(file) {
    return {
      fullName: new File(file),
      saved: !dirty,
      close() {
        assert.equal(dirty, false);
        closedCount++;
        background = background.filter((p) => p !== file);
        if (active === file) active = other;
      },
      activate() {
        active = file;
      },
    };
  }
  const app = {
    documents: [...new Set([active, ...background])].map(documentFor),
    activeDocument: documentFor(active),
    open(file) {
      if (reloadFails) throw Error("reload failed");
      assert.ok(file.exists);
      active = file.fsName;
      return documentFor(active);
    },
  };
  return runInNewContext("(function(){\n" + script + "\n})()", {
    app,
    File,
    SaveOptions: { DONOTSAVECHANGES: 2 },
  });
}
globalThis.simulation = {
  ...real,
  async inspectIllustratorActiveDocument() {
    return doc();
  },
  async inspectIllustratorFileCopy(file, copy, regions, allowSaved) {
    assert.notEqual(file, copy);
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(copy));
    if (dirty && !allowSaved) return { unsaved: true };
    return { unsaved: false, doc: { ...doc(), fullPath: copy }, hitReports: regions };
  },
  async openFigureInIllustrator(file) {
    assert.notEqual(file, original);
    previous = active;
    active = file;
    return { doc: doc() };
  },
  async executeIllustratorExtendScript(script) {
    if (script.startsWith("// pa-overwrite-")) return host(script);
    assert.notEqual(active, original);
    if (script.includes("DONOTSAVECHANGES")) {
      active = previous;
      return;
    }
    executions++;
    if (fail) throw Error("interrupted");
  },
  describeFigureOutput: real.describeFigureOutput,
  async exportIllustratorFigureForLatex(dest) {
    assert.equal(dest.scratch, true);
    const stem = dest.subDir + "/" + dest.figureBaseName;
    const out = { aiRelPath: stem + ".ai", pdfRelPath: stem + ".pdf", pngRelPath: stem + ".png" };
    concurrent++;
    max = Math.max(max, concurrent);
    await delay(20);
    for (const file of Object.values(out)) write(dest.paperDir, file, "preview-" + file);
    concurrent--;
    active = path.join(dest.paperDir, out.pdfRelPath);
    return {
      ...out,
      linkedFiles,
      latexSnippet: "Test",
      previewPngPath: path.join(dest.paperDir, out.pngRelPath),
    };
  },
};
registerHooks({
  load(url, ctx, next) {
    if (url.endsWith("/tools/illustratorBridge.js?mock"))
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export const {serialIllustrator,boundIllustrator,inspectIllustratorActiveDocument,inspectIllustratorFileCopy,assertDocument,executeIllustratorExtendScript,openFigureInIllustrator,describeFigureOutput,exportIllustratorFigureForLatex}=globalThis.simulation;",
      };
    if (url.endsWith("/tools/illustratorWorkflow.js")) {
      const result = next(url, ctx);
      return {
        ...result,
        source: Buffer.from(result.source)
          .toString()
          .replace("./illustratorBridge.js", "./illustratorBridge.js?mock"),
      };
    }
    return next(url, ctx);
  },
});
const {
  pinFigure,
  inspectSavedFigure,
  planFigure,
  previewFigure,
  publishFigure,
  previewImage,
  discardFigure,
} = await import("./dist/tools/illustratorWorkflow.js");
const make = (jsxCode = 'var s="let x => y";') =>
  planFigure(
    "one",
    pinFigure(paper, doc(), original),
    { jsxCode, summary: "Fixture" },
    { paperDir: paper, figureBaseName: "a" },
  );
async function check(id, title, fn) {
  await test(title, async () => {
    await fn();
    log(id, { title, pass: true });
  });
}
await check("FIG3", "执行需要显式确认，且限定工作区和目标文档", async () => {
  const plan = make();
  await assert.rejects(previewFigure("one", plan.planId, false));
  await assert.rejects(previewFigure("two", plan.planId, true));
  active = other;
  await assert.rejects(previewFigure("one", plan.planId, true));
  active = original;
  assert.equal(executions, 0);
  assert.throws(() => pinFigure(paper, { ...doc(), saved: false }));
  assert.throws(() => real.assertDocument(doc(), other));
});
await check("FIG4", "并发绘图串行执行，预览不影响原件，确认只允许一次", async () => {
  const plans = [make(), make()];
  const [a, b] = await Promise.all(plans.map((p) => previewFigure("one", p.planId, true)));
  assert.equal(max, 1);
  assert.equal(active, original);
  assert.throws(() => previewImage("two", a.previewId));
  assert.ok(fs.existsSync(previewImage("one", a.previewId)));
  assert.equal(fs.existsSync(path.join(paper, a.aiRelPath)), false);
  await assert.rejects(publishFigure("one", a.previewId, false));
  const out = await publishFigure("one", a.previewId, true);
  assert.equal(out.aiRelPath, "figures/a-2.ai");
  assert.equal(read(paper, out.aiRelPath), "preview-render/proof.ai");
  await assert.rejects(publishFigure("one", a.previewId, true));
  await assert.rejects(publishFigure("one", b.previewId, true));
  assert.equal(read(paper, "figures/a.ai"), "original artwork");
});
await check("FIG5", "脚本中断会关闭副本且不重试，变更原件后不发布", async () => {
  fail = true;
  const before = executions;
  await assert.rejects(previewFigure("one", make().planId, true), /interrupted/);
  assert.equal(active, original);
  assert.equal(executions, before + 1);
  fail = false;
  const a = await previewFigure("one", make().planId, true);
  write(paper, "figures/a.ai", "external change");
  await assert.rejects(publishFigure("one", a.previewId, true));
  assert.equal(read(paper, "figures/a.ai"), "external change");
  assert.equal(fs.existsSync(path.join(paper, a.pdfRelPath)), false);
  const b = make();
  discardFigure("one", b.planId);
  await assert.rejects(previewFigure("one", b.planId, true));
});
await check("FIG7", "中文目标文件名与宿主暂存路径分离，保留显式图注", async () => {
  const format = { subDir: "figures", figureBaseName: "验证_图稿" };
  const tempPreview = path.join(paper, "render", "proof.png");
  const output = real.describeFigureOutput(format, tempPreview);
  assert.equal(output.aiRelPath, "figures/验证_图稿.ai");
  assert.ok(output.latexSnippet.includes("{figures/验证_图稿.pdf}"));
  assert.ok(output.latexSnippet.includes("\\caption{Figure overview.}"));
  assert.equal(output.previewPngPath, tempPreview);
  assert.ok(
    real
      .describeFigureOutput({ ...format, caption: "用户图注" }, tempPreview)
      .latexSnippet.includes("\\caption{用户图注}"),
  );
});
await check("FIG6", "结构化绘图保留标签，拒绝不支持的动作和 ES6 语法", async () => {
  const title = 'A "label" let x => y';
  const plan = figureOperations({ summary: "add", operations: [{ type: "text", x: 12, y: 8, text: title }] });
  assert.ok(plan.jsxCode.includes(JSON.stringify(title)));
  assert.throws(() => figureOperations({ summary: "no", operations: [{ type: "unknown" }] }));
  assert.throws(() => validateScript("var f = () => 3;"));
});

const shaft = (pathItemIndex) => ({
  pathItemIndex,
  xPt: 20,
  yPt: 30,
  wPt: 40,
  hPt: 8,
  arrowhead: true,
  stroked: true,
  filled: false,
  points: 2,
  closed: false,
});
const hits = [1, 2].map((index) => ({
  index,
  hitPaths: [
    shaft(index * 2),
    { ...shaft(index * 2 + 1), stroked: false, filled: true, closed: true, points: 3, arrowhead: false },
    { ...shaft(9), closed: true, filled: true, arrowhead: false, points: 4 },
  ],
}));
await check("FIG8", "两处圈选只改原有连线和同组箭头，不重画、不碰相邻边框", async () => {
  const result = planLineStyle("#1和#2颜色改成紫色，线型改成虚线", [{}, {}], hits);
  assert.match(result.summary, /2 条连线.*#800080.*虚线.*2 个箭头/);
  const lines = result.jsxCode.split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^PA\.stylePath\(2,/);
  assert.match(lines[1], /^PA\.stylePath\(4,/);
  for (const l of lines) assert.ok(l.endsWith('{"strokeHex":"#800080","dashed":true});'));
  const solo = planLineStyle("把 #2 设为 #47a0BA 实线", [], hits);
  assert.match(solo.jsxCode, /^PA\.stylePath\(4,.*#47A0BA.*"dashed":false/);
  assert.ok(!solo.jsxCode.includes("\n"));
  const duplicate = planLineStyle("虚线", [], [hits[0], { ...hits[0], index: 2 }]);
  assert.equal(duplicate.jsxCode.split("\n").length, 1);
  assert.ok(!duplicate.jsxCode.includes("strokeHex"));
  assert.throws(() => planLineStyle("#3改为虚线", [], hits), /不存在/);
  assert.throws(() => planLineStyle("改为虚线", [], [{ index: 1, hitPaths: [] }]), /没有命中/);
  assert.throws(() => planLineStyle("紫色虚线", [], [{ index: 1, hitPaths: [shaft(1), shaft(2)] }]), /多条/);
  assert.equal(planLineStyle("不要改成紫色虚线", [], hits), undefined);
  assert.equal(planLineStyle("紫色虚线", [{ note: "蓝色实线" }], hits), undefined);
});
await check("FIG9", "模型描边指令必须命中可用路径，校验颜色、属性、重复索引和执行次序", async () => {
  const stroke = { type: "stylePath", index: 2, strokeHex: "#123456" };
  const parse = (...operations) => figureOperations({ summary: "test", operations }, hits);
  for (const op of [
    { index: 8 },
    { index: 3 },
    { index: -1 },
    { strokeHex: "blue" },
    { dashed: 1 },
    { strokeHex: undefined },
    { jsxCode: "anything" },
  ])
    assert.throws(() => parse({ ...stroke, ...op }));
  assert.throws(() => parse(stroke, stroke));
  assert.throws(() => figureOperations({ summary: "test", operations: [stroke] }));
  assert.match(
    parse({ type: "box", x: 17, y: 20, w: 40, h: 6, label: "Test" }, stroke).jsxCode,
    /^PA\.stylePath.*\nPA\.box/,
  );
});
await check("FIG10", "未保存的原件需明确选择磁盘版本，允许在其他画板活动时只另存副本", async () => {
  active = other;
  dirty = true;
  let version;
  await assert.rejects(inspectSavedFigure(paper, original, []), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.details.code, "FIGURE_UNSAVED");
    version = e.details.sourceVersion;
    return true;
  });
  assert.ok(version);
  await assert.rejects(inspectSavedFigure(paper, original, [], version, "0".repeat(64)), /已变化/);
  const { target } = await inspectSavedFigure(paper, original, [], version, version);
  const plan = planFigure("disk", target, { summary: "fixture" }, { paperDir: paper });
  assert.equal(plan.fromSavedFile, true);
  assert.equal(plan.source, original);
  const preview = await previewFigure("disk", plan.planId, true);
  assert.equal(preview.overwritePaths, undefined);
  await assert.rejects(publishFigure("disk", preview.previewId, true, undefined, true), /只能另存/);
  assert.equal(active, other);
  const result = await publishFigure("disk", preview.previewId, true);
  assert.equal(result.aiRelPath, "figures/a-revised.ai");
  assert.equal(active, other);
  assert.equal(read(paper, "figures/a.ai"), "external change");
  dirty = false;
  active = original;
});
await check("FIG11", "圈选后替换磁盘源文件会阻止预览和发布，纯位图和越界路径不进入 Illustrator", async () => {
  const file = write(paper, "other.ai", "snapshot");
  const source = await inspectSavedFigure(paper, file, []);
  const plan = () => planFigure("snapshot", source.target, { summary: "fixture" }, { paperDir: paper });
  const first = await previewFigure("snapshot", plan().planId, true);
  const next = plan();
  write(paper, "other.ai", "updated");
  await assert.rejects(previewFigure("snapshot", next.planId, true), /已变化/);
  await assert.rejects(publishFigure("snapshot", first.previewId, true), /已变化/);
  await assert.rejects(inspectSavedFigure(paper, file, [], source.target.version), /已变化/);
  assert.ok(!fs.existsSync(path.join(paper, first.aiRelPath)));
  await assert.rejects(inspectSavedFigure(paper, path.join(paper, "a.png"), []), /同名/);
  await assert.rejects(inspectSavedFigure(paper, path.resolve(paper, "../other.ai"), []), /工作区/);
  assert.throws(() => pinFigure(paper, { hasDocument: false }), /没有打开/);
  assert.throws(() => pinFigure(paper, { hasDocument: true }), /文件路径/);
  assert.throws(() => pinFigure(paper, { ...doc(), saved: false }), /未保存/);
});
const diskPlan = (target, extra = {}) =>
  planFigure("disk", target, { summary: "fixture", ...extra }, { paperDir: paper });
async function proof(file) {
  const { target } = await inspectSavedFigure(paper, file, []);
  return previewFigure("disk", diskPlan(target).planId, true);
}
const replace = (preview, mode = true) => publishFigure("disk", preview.previewId, true, undefined, mode);
await check("FIG12", "直接覆盖根目录中文图稿并生成缺失的 PDF、PNG，不保留备份或临时文件", async () => {
  const source = write(paper, "手绘 图.ai", "source");
  active = source;
  const { target } = await inspectSavedFigure(paper, source, []);
  const plan = diskPlan(target);
  const paths = ["手绘 图.ai", "手绘 图.pdf", "手绘 图.png"];
  assert.deepEqual(plan.overwritePaths, paths);
  plan.overwritePaths[0] = "b.ai";
  const preview = await previewFigure("disk", plan.planId, true);
  assert.deepEqual(preview.overwritePaths, paths);
  const scratch = previewImage("disk", preview.previewId);
  preview.overwritePaths[2] = "b.ai";
  await assert.rejects(
    publishFigure("disk", preview.previewId, true, async () => {}, true),
    /只能另存/,
  );
  const outcome = await replace(preview);
  assert.equal(outcome.overwritten, true);
  assert.equal(outcome.backupDir, undefined);
  assert.equal(outcome.refreshWarning, undefined);
  assert.equal(outcome.doc.fullPath, source);
  assert.equal(active, source);
  assert.equal(closedCount, 1);
  assert.ok(outcome.latexSnippet.includes("{手绘 图.pdf}"));
  for (const file of paths) assert.equal(read(paper, file), "preview-render/proof" + path.extname(file));
  assert.equal(read(paper, "b.ai"), "different");
  assert.equal(fs.existsSync(scratch), false);
  for (const root of [path.join(paper, "tmp"), path.join(dataRoot, "backups")])
    assert.equal(fs.existsSync(root), false);
  await assert.rejects(replace(preview), /已过期/);
});
await check("FIG13", "备份覆盖保留子目录及文件名，重开图稿后恢复其他活动文档", async () => {
  const paths = ["我的图/分组 B.AI", "我的图/分组 B.PDF", "我的图/分组 B.png"];
  const originals = paths.map((file) => write(paper, file, "before-" + file));
  active = other;
  background = [originals[0], write(paper, "别处/分组 B.PDF", "unrelated")];
  const preview = await proof(originals[0]);
  assert.deepEqual(preview.overwritePaths, paths);
  const outcome = await replace(preview, "backup");
  assert.equal(active, other);
  assert.equal(closedCount, 2);
  background = [];
  assert.equal(outcome.pdfRelPath, paths[1]);
  assert.ok(outcome.latexSnippet.includes("{" + paths[1] + "}"));
  const backups = path.join(paper, "tmp", "backups");
  assert.equal(path.dirname(outcome.backupDir), backups);
  assert.equal(read(backups, ".gitignore"), "*\n");
  const manifest = JSON.parse(read(outcome.backupDir, "manifest.json"));
  assert.deepEqual(
    manifest.files.map((entry) => entry.stored),
    paths.map((p) => "files/" + p),
  );
  for (const file of paths) {
    assert.equal(read(outcome.backupDir, "files/" + file), "before-" + file);
    assert.equal(read(paper, file), "preview-render/proof" + path.extname(file).toLowerCase());
  }
  assert.equal(fs.existsSync(path.join(dataRoot, "backups")), false);
  assert.throws(() => resolveUnder(paper, "TMP/Backups/file"), /论文备份/);
  const parent = path.dirname(paper);
  assert.throws(() => resolveUnder(parent, path.relative(parent, outcome.backupDir)), /论文备份/);
  assert.equal(resolveUnder(parent, path.relative(parent, outcome.backupDir), true), outcome.backupDir);
  assert.equal(resolveUnder(paper, "tmp/backups", true), backups);
});
await check("FIG14", "检查后同名文件有变化或新建时拒绝覆盖，保留可另存的预览", async () => {
  const file = write(paper, "guard.ai", "original");
  write(paper, "guard.pdf", "old");
  for (const name of ["guard.pdf", "guard.png", "guard.tex"]) {
    const { target } = await inspectSavedFigure(paper, file, []);
    write(paper, name, "external");
    const preview = await previewFigure("disk", diskPlan(target).planId, true);
    await assert.rejects(replace(preview), /同名文件已变化/);
    assert.equal(read(paper, "guard.ai"), "original");
    assert.equal(read(paper, name), "external");
    assert.ok(fs.existsSync(previewImage("disk", preview.previewId)));
    discardFigure("disk", preview.previewId);
  }
  for (const source of [
    file,
    write(paper, "a.svg", "svg"),
    write(paper, "a.eps", "eps"),
    write(paper, "a.pdf", "pdf"),
  ]) {
    const preview = await proof(source);
    assert.equal(preview.overwritePaths, undefined);
    await assert.rejects(replace(preview, "backup"), /只能另存/);
    discardFigure("disk", preview.previewId);
  }
  const { target } = await inspectSavedFigure(paper, original, []);
  const advanced = diskPlan(target, { advanced: true });
  assert.equal(advanced.overwritePaths, undefined);
  discardFigure("disk", advanced.planId);
});
await check("FIG15", "阻止覆盖刚编辑的原图或正在打开的同名导出文件，重开失败时报告写入状态", async () => {
  const source = write(paper, "busy.ai", "ai");
  const pdf = write(paper, "busy.pdf", "pdf");
  active = source;
  const preview = await proof(source);
  const before = closedCount;
  dirty = true;
  await assert.rejects(replace(preview), /未保存/);
  dirty = false;
  background = [pdf];
  await assert.rejects(replace(preview), /PDF 或 PNG/);
  background = [];
  assert.equal(closedCount, before);
  assert.equal(read(paper, "busy.ai"), "ai");
  assert.equal(read(paper, "busy.pdf"), "pdf");
  reloadFails = true;
  const outcome = await replace(preview);
  reloadFails = false;
  assert.match(outcome.refreshWarning, /手动重新打开/);
  assert.equal(read(paper, "busy.ai"), "preview-render/proof.ai");
  assert.equal(closedCount, before + 1);
  await assert.rejects(replace(preview), /已过期/);
});
await check("FIG16", "直接覆盖中途出错时撤回部分写入并重新打开原图，不遗留备份", async () => {
  const source = write(paper, "rollback/x.ai", "before");
  const pdf = write(paper, "rollback/x.pdf", "old");
  active = source;
  const preview = await proof(source);
  const backups = path.join(paper, "tmp", "backups");
  const before = fs.readdirSync(backups);
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === pdf) throw Error("forced failure");
      return rename(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(replace(preview), /forced failure/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(active, source);
  assert.equal(read(paper, "rollback/x.ai"), "before");
  assert.equal(read(paper, "rollback/x.pdf"), "old");
  assert.deepEqual(fs.readdirSync(path.dirname(source)).sort(), ["x.ai", "x.pdf"]);
  assert.deepEqual(fs.readdirSync(backups), before);
  assert.equal(fs.existsSync(path.join(dataRoot, "backups")), false);
});
await check("FIG17", "论文备份和全局配置按相同事务编号隔离，支持一起撤回", () => {
  const paper = dir("backup-project");
  git(paper, "init", "-q");
  const rules = "# existing rules\n!*\n";
  write(paper, "tmp/backups/.gitignore", rules);
  const file = write(paper, "chapters/main.tex", "before");
  const secret = write(dataRoot, "config/bindings.json", "private");
  const edits = [file, secret].map((file) => ({ file, before: fileVersion(file), data: "next" }));
  assert.throws(() => publish(edits, "invalid", { paperDir: paper }), /相对路径/);
  const backup = publish(edits, "combined", { paperDir: paper, privateFiles: [secret] });
  const privateBackup = path.join(dataRoot, "backups", path.basename(backup));
  assert.equal(JSON.parse(read(backup, "manifest.json")).files.length, 1);
  assert.ok(!read(backup, "manifest.json").includes("bindings.json"));
  assert.equal(JSON.parse(read(privateBackup, "manifest.json")).files[0].file, secret);
  assert.equal(read(backup, "files/chapters/main.tex"), "before");
  assert.equal(read(privateBackup, "1"), "private");
  assert.equal(read(paper, "tmp/backups/.gitignore"), rules);
  assert.equal(read(backup, ".gitignore"), "*\n");
  assert.equal(fs.existsSync(path.join(paper, ".gitignore")), false);
  assert.ok(!git(paper, "status", "--porcelain", "--untracked-files=all").includes(path.basename(backup)));
  revertPublication(edits, backup);
  assert.equal(read(paper, "chapters/main.tex"), "before");
  assert.equal(read(dataRoot, "config/bindings.json"), "private");
});
await check("FIG18", "备份目录被文件或目录链接占用时安全中止，保留原件", () => {
  for (const name of ["tmp", "tmp/backups", "redirected"]) {
    const root = dir("blocked-" + name);
    const source = write(root, "p.tex", "before");
    if (name === "redirected") {
      try {
        fs.symlinkSync(paper, path.join(root, "tmp"), process.platform === "win32" ? "junction" : "dir");
      } catch (error) {
        // exFAT has no directory links. The file-conflict cases above still apply.
        if (!["EISDIR", "ENOTSUP", "EOPNOTSUPP"].includes(error.code)) throw error;
        console.log("FIG18 directory-link fixture unavailable on this filesystem", error.code);
        continue;
      }
    } else write(root, name, "user");
    assert.throws(
      () =>
        publish([{ file: source, before: fileVersion(source), data: "after" }], "blocked", {
          paperDir: root,
        }),
      /文件|链接/,
    );
    assert.equal(read(root, "p.tex"), "before");
  }
});
await check("FIG19", "手绘图依赖同名图片时只可另存，发布前丢失外部链接则停止", async () => {
  const source = write(paper, "linked.ai", "master");
  linkedFiles = [write(paper, "linked.png", "placed")];
  const preview = await proof(source);
  assert.equal(preview.overwritePaths, undefined);
  assert.equal(preview.linkedFiles, undefined);
  await assert.rejects(replace(preview), /只能另存/);
  const copy = await publishFigure("disk", preview.previewId, true);
  assert.equal(copy.overwritten, false);
  assert.equal(copy.linkedFiles, undefined);
  assert.equal(read(paper, "linked.png"), "placed");
  linkedFiles = [write(paper, "external.png", "placed")];
  const ready = await proof(source);
  assert.deepEqual(ready.overwritePaths, ["linked.ai", "linked.pdf", "linked.png"]);
  fs.unlinkSync(linkedFiles[0]);
  await assert.rejects(replace(ready), /链接文件已失效/);
  discardFigure("disk", ready.previewId);
  assert.equal(read(paper, "linked.ai"), "master");
  linkedFiles = [];
});
await check(
  "FIG20",
  "默认仅统一字体保色，显式换色时保持双曲线异色、柱与图例同色、色标不变并计入描边",
  async () => {
    const bridgeCode = fs.readFileSync("./dist/tools/illustratorBridge.js", "utf8");
    const from = bridgeCode.indexOf("export async function harmonizeIllustratorAcademicStyle(");
    const to = bridgeCode.indexOf("export async function exportIllustratorFigureForLatex(", from);
    assert.ok(from > 0 && to > from);
    const harmonizeCode =
      bridgeCode.slice(from, to).replace(/^export /, "") + "\nharmonizeIllustratorAcademicStyle";
    const makeItems = () => [
      {
        name: "Series A",
        strokeColor: "#0066BB",
        filled: false,
        stroked: true,
        closed: false,
        width: 32,
        height: 18,
      },
      {
        name: "Series B",
        strokeColor: "#DD7700",
        filled: false,
        stroked: true,
        closed: false,
        width: 32,
        height: 18,
      },
      {
        name: "Series A bar",
        fillColor: "#0066BB",
        strokeColor: "#0066BB",
        filled: true,
        stroked: true,
        closed: true,
        width: 32,
        height: 18,
      },
      {
        name: "Series A legend",
        fillColor: "#0066BB",
        strokeColor: "#0066BB",
        filled: true,
        stroked: true,
        closed: true,
        width: 32,
        height: 18,
      },
      {
        name: "Heatmap colorbar",
        fillColor: { typename: "GradientColor" },
        filled: true,
        stroked: false,
        closed: true,
        width: 16,
        height: 80,
      },
    ];
    const runHarmonize = async (params) => {
      const paths = makeItems();
      const fn = runInNewContext(
        harmonizeCode,
        {
          ACADEMIC_COLOR_PALETTES: real.ACADEMIC_COLOR_PALETTES,
          executeIllustratorExtendScript: async (jsx) =>
            runInNewContext("(function(){" + jsx + "\n})()", {
              PA: { doc: () => ({ textFrames: [], pathItems: paths }), findFont: () => null, hex: (v) => v },
            }),
          inspectIllustratorActiveDocument: async () => ({}),
          exportActiveArtboardPreviewPng: async () => ({ pngPath: "synthetic" }),
        },
        { timeout: 2000 },
      );
      const out = await fn(params);
      return { paths, out };
    };
    const def = await runHarmonize({});
    assert.equal(def.out.recoloredShapeCount, 0);
    assert.equal(def.paths[0].strokeColor, "#0066BB");
    assert.equal(def.paths[1].strokeColor, "#DD7700");
    assert.equal(def.paths[2].fillColor, def.paths[3].fillColor);
    assert.equal(def.paths[4].fillColor.typename, "GradientColor");

    for (const paletteId of ["okabe-ito", "ieee-classic", "nature-slate"]) {
      const res = await runHarmonize({ paletteId });
      assert.notEqual(res.paths[0].strokeColor, res.paths[1].strokeColor);
      assert.equal(res.paths[2].fillColor, res.paths[3].fillColor);
      assert.equal(res.paths[4].fillColor.typename, "GradientColor");
      assert.equal(res.out.recoloredShapeCount, 4);
      assert.equal(res.out.preservedShapeCount, 1);
    }
  },
);
save("figure-results");
