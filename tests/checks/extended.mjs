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
  getJournalById,
  upsertCustomJournal,
  evaluateVenueSubmissionRules,
  loadPaperBindings,
} = await import("./dist/ui/configManager.js");
const { writingContext } = await import("./dist/ui/writingContext.js");
const { inspectEnvironmentCapabilities, populateStarterFilesInDir } = await import("./dist/ui/envCheck.js");
const { buildReverseOutline, saveReverseOutlineNote } = await import("./dist/ui/reverseOutline.js");
const { inspectDatasetWithDictionary, saveDatasetDictionary } = await import("./dist/ui/dataDictionary.js");
const {
  insertTableIntoManuscriptFile,
  upsertTrackedFigureBinding,
  scanDataImpactAcrossPaper,
  planTrackedTableRefresh,
  applyTrackedTableRefresh,
  undoTrackedTableRefresh,
} = await import("./dist/ui/dataTraceability.js");
const { generateReproduciblePlot, redrawSavedPlot, listSavedReproduciblePlots, undoReproduciblePlotWrite } =
  await import("./dist/ui/reproduciblePlots.js");
const { resolveFigureContextInPaper, resolveSelectedFigureContextForModel } =
  await import("./dist/ui/figureContext.js");
const { runSubmissionPreflight, savePreflightRuleException, restorePreflightExceptionsFromBackup } =
  await import("./dist/ui/submissionPreflight.js");
const { planSubmissionBundle, auditPdfAnonymitySurfaces, saveBundleConfig, restoreBundleConfigFromBackup } =
  await import("./dist/ui/submissionBundle.js");
const { inspectSubmissionMaterials, saveSubmissionMaterialsState, restoreSubmissionMaterialsFromBackup } =
  await import("./dist/ui/submissionMaterials.js");
const {
  importRevisionDecisionLetter,
  inspectRevisionTracker,
  bindAndSaveRevisionItem,
  resyncStaleRevisionLocations,
  exportSynchronizedRevisionTriplet,
  restoreRevisionTrackerFromBackup,
} = await import("./dist/ui/revisionTracker.js");
const { loadCorpusIndex, loadDistilledProfiles, addUploadedFilesToCorpus, deleteCorpusItem } =
  await import("./dist/ui/referenceCorpus.js");
const {
  inspectClaimEvidenceLedger,
  inspectCorpusSourcePages,
  saveClaimEvidenceBinding,
  recordPublicationNotice,
  restoreClaimEvidenceFromBackup,
} = await import("./dist/ui/claimEvidence.js");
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
await check(
  "TERM-SNAPSHOT-B05",
  "术语表与全文检查共用未保存快照，六个 RSM 样例区分图注/强调/引文后未定义、同名异义与疑似括号假定义，返回检查文件与行号位置",
  async () => {
    const rsmDir = dir("rsm-b05");
    const cases = [
      ["undefined", "RSM improves RSM."],
      ["in-caption", "\\caption{RSM improves RSM.}"],
      ["in-emphasis", "\\emph{RSM} improves \\emph{RSM}."],
      ["after-cite", "\\cite{one} uses RSM and RSM."],
      ["different-meanings", "Random Sampling Method (RSM) and Robust Score Model (RSM)."],
      ["false-definition", "We compared scores (RSM) for two baselines. RSM was measured."],
    ];
    for (const [cid, line] of cases) {
      write(rsmDir, "main.tex", "\\documentclass{article}\n\\begin{document}\n" + line + "\n\\end{document}");
      const out = await runNotationAndAcronymGuard({
        paperDir: rsmDir,
        entry: "main.tex",
        texFiles: ["main.tex"],
      });
      assert.equal(out.filesChecked?.[0]?.file, "main.tex");
      assert.equal(out.issues.length, 1, `Expected 1 issue for ${cid}, got ${JSON.stringify(out.issues)}`);
      const iss = out.issues[0];
      assert.equal(iss.file, "main.tex");
      assert.equal(iss.line, 3);
      if (cid === "different-meanings") {
        assert.match(iss.message, /同名异义/);
        assert.match(iss.message, /Random Sampling Method/);
        assert.match(iss.message, /Robust Score Model/);
      } else if (cid === "false-definition") {
        assert.match(iss.message, /疑似括号假定义/);
        assert.equal(out.acronymsDetected.find((x) => x.acronym === "RSM")?.definedAt, undefined);
      } else {
        assert.match(iss.message, /未见全称定义/);
        if (cid === "in-caption") assert.match(iss.message, /图表注/);
      }
    }

    // Unsaved buffer snapshot must override stale clean disk file & share glossary + symbol scope
    write(
      rsmDir,
      "main.tex",
      "\\documentclass{article}\n\\begin{document}\nClean sentence.\n\\end{document}",
    );
    const unsavedTex = [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\section{Method}",
      "Let $\\theta$ and $\\mathcal{L}$ denote weights.",
      "RSM improves RSM.",
      "\\end{document}",
    ].join("\n");
    const snapOut = await runNotationAndAcronymGuard({
      paperDir: rsmDir,
      entry: "main.tex",
      texFiles: ["main.tex"],
      unsavedBuffers: { "main.tex": unsavedTex },
    });
    assert.equal(snapOut.filesChecked?.[0]?.unsaved, true);
    assert.equal(snapOut.issues.length, 1);
    assert.equal(snapOut.issues[0].line, 5);
    assert.ok(
      snapOut.mathSymbolsDetected?.some((m) => m.symbol === "\\theta" && m.sections.includes("Method")),
    );
  },
);
await check(
  "VENUE-RULES-A08",
  "按阶段与稿型核对官方投稿规则，撤下无依据硬上限，自定义空值不补 250 词",
  () => {
    const tmiReg11 = evaluateVenueSubmissionRules({
      journal: "ieee-tmi",
      stage: "initial",
      articleType: "regular",
      totalPages: 11,
    });
    assert.equal(tmiReg11.overLimit, true);
    assert.equal(tmiReg11.pageRule.limit, 10);
    assert.equal(tmiReg11.pageRule.status, "over_limit");

    const tmiChal11 = evaluateVenueSubmissionRules({
      journal: "ieee-tmi",
      stage: "initial",
      articleType: "challenge",
      totalPages: 11,
    });
    assert.equal(tmiChal11.overLimit, false);
    assert.equal(tmiChal11.pageRule.limit, 14);
    assert.equal(tmiChal11.pageRule.status, "within_limit");

    const tmiResub12 = evaluateVenueSubmissionRules({
      journal: "ieee-tmi",
      stage: "initial",
      articleType: "resubmission",
      totalPages: 12,
    });
    assert.equal(tmiResub12.overLimit, false);
    assert.equal(tmiResub12.pageRule.status, "exempt");

    const iclrInit10 = evaluateVenueSubmissionRules({
      journal: "iclr",
      stage: "initial",
      mainTextPages: 10,
    });
    assert.equal(iclrInit10.overLimit, true);
    assert.equal(iclrInit10.pageRule.limit, 9);
    assert.equal(iclrInit10.edition, "2027");

    const iclrDisc10 = evaluateVenueSubmissionRules({
      journal: "iclr",
      stage: "discussion",
      mainTextPages: 10,
    });
    assert.equal(iclrDisc10.overLimit, false);
    assert.equal(iclrDisc10.pageRule.limit, 10);
    assert.equal(iclrDisc10.pageRule.status, "within_limit");

    const tpami = getJournalById("ieee-tpami");
    assert.equal(tpami?.maxPages, undefined);
    assert.equal(tpami?.abstractMaxWords, undefined);
    const tpamiEval = evaluateVenueSubmissionRules({ journal: "ieee-tpami", totalPages: 16 });
    assert.equal(tpamiEval.overLimit, false);
    assert.equal(tpamiEval.pageRule.status, "unverified");

    const pr30 = evaluateVenueSubmissionRules({
      journal: "elsevier-pr",
      articleType: "regular",
      totalPages: 30,
    });
    assert.equal(pr30.overLimit, false);
    assert.equal(pr30.pageRule.limit, 35);

    const ncomms16 = evaluateVenueSubmissionRules({
      journal: "nature-comms",
      stage: "initial",
      totalPages: 16,
    });
    assert.equal(ncomms16.overLimit, false);
    assert.equal(getJournalById("nature-comms")?.shortName, "Nature Comms");

    const acm8plus2 = evaluateVenueSubmissionRules({
      journal: "acm-mm",
      mainTextPages: 8,
      referencePages: 2,
    });
    assert.equal(acm8plus2.overLimit, false);
    const acm9plus1 = evaluateVenueSubmissionRules({
      journal: "acm-mm",
      mainTextPages: 9,
      referencePages: 1,
    });
    assert.equal(acm9plus1.overLimit, true);

    const pDir = dir("venue-guidance");
    updatePaperProjectConfig(pDir, {
      targetJournalId: "ieee-tmi",
      submissionStage: "initial",
      submissionArticleType: "regular",
    });
    const gTmi = writingContext(pDir, true).styleGuide;
    assert.match(gTmi, /目标期刊 .*含参考文献 ≤10 页/);
    assert.doesNotMatch(gTmi, /12 页/);

    updatePaperProjectConfig(pDir, {
      targetJournalId: "iclr",
      submissionStage: "initial",
    });
    const gIclrInit = writingContext(pDir, true).styleGuide;
    assert.match(gIclrInit, /目标会议 .*2027 届.*正文 ≤9 页/);
    updatePaperProjectConfig(pDir, { submissionStage: "discussion" });
    const gIclrDisc = writingContext(pDir, true).styleGuide;
    assert.match(gIclrDisc, /正文 ≤10 页/);

    const catalogPath = path.join(dataRoot, "config", "journals-catalog.json");
    const prevCatalog = fs.existsSync(catalogPath) ? fs.readFileSync(catalogPath) : null;
    try {
      const custom = upsertCustomJournal({ name: "Unverified Custom Journal" });
      assert.equal(custom.maxPages, undefined);
      assert.equal(custom.abstractMaxWords, undefined);
      const customEval = evaluateVenueSubmissionRules({ journal: custom, totalPages: 20 });
      assert.equal(customEval.overLimit, false);
      assert.equal(customEval.abstractRule.limit, undefined);
    } finally {
      if (prevCatalog) fs.writeFileSync(catalogPath, prevCatalog);
      else if (fs.existsSync(catalogPath)) fs.unlinkSync(catalogPath);
    }
  },
);
await check(
  "ENV-STARTER-B01",
  "环境自检区分五大能力域与缺少 Poppler/Orca 的影响和修复说明，可离线创建中英示例论文",
  async () => {
    const emptyPaper = dir("starter-empty");
    const noPopplerNoOrca = await inspectEnvironmentCapabilities({
      paperDir: emptyPaper,
      which: (bin) => ["xelatex", "pdflatex", "latexmk", "git"].includes(bin),
      checkOrca: async () => [],
    });
    assert.equal(noPopplerNoOrca.capabilities.length, 5);
    assert.equal(noPopplerNoOrca.canEditAndCompileOffline, true);
    assert.equal(noPopplerNoOrca.orcaReady, false);
    assert.equal(noPopplerNoOrca.popplerReady, false);
    const texCap = noPopplerNoOrca.capabilities.find((c) => c.id === "tex_pdf");
    assert.equal(texCap?.status, "degraded");
    assert.ok(texCap?.affectedFeatures.some((f) => f.includes("选句")));
    assert.match(texCap?.remediation || "", /Poppler/i);
    const aiCap = noPopplerNoOrca.capabilities.find((c) => c.id === "ai");
    assert.equal(aiCap?.status, "optional_missing");
    assert.match(aiCap?.unaffectedNote || "", /编译/);

    const enDir = dir("starter-en");
    const enRes = populateStarterFilesInDir({ lang: "en", paperDir: enDir });
    assert.equal(enRes.recommendedEngine, "pdflatex");
    assert.ok(fs.existsSync(path.join(enDir, "main.tex")));
    assert.ok(fs.existsSync(path.join(enDir, "sections/method.tex")));
    assert.ok(fs.existsSync(path.join(enDir, "refs.bib")));
    assert.ok(fs.existsSync(path.join(enDir, "data/ablation.csv")));
    assert.throws(() => populateStarterFilesInDir({ lang: "en", paperDir: enDir }), status(409));

    const zhDir = dir("starter-zh");
    const zhRes = populateStarterFilesInDir({ lang: "zh", paperDir: zhDir });
    assert.equal(zhRes.recommendedEngine, "xelatex");
    assert.match(read(zhDir, "main.tex"), /\\usepackage\[UTF8,fontset=fandol\]\{ctex\}/);
    assert.ok(fs.existsSync(path.join(zhDir, "data/results.csv")));
  },
);
await check(
  "OUTLINE-B03",
  "本地解析反向提纲区分空缺/主张/证据/局限，摘要结论可回溯段落与图表，删除支撑结果出现待复核项且不写回原稿，兼容非标准结构",
  () => {
    const pDir = dir("outline-b03");
    const mainSrc = [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\begin{abstract}",
      "Clinical ultrasound segmentation remains challenging under domain shift.",
      "Our adaptive encoder achieves an AUC of 0.942 and improves Dice by 3.1\\%.",
      "\\end{abstract}",
      "\\section{Introduction}",
      "However, existing models lack robustness across scanners and leave an open research gap.",
      "",
      "In this paper, we propose an adaptive encoder with uncertainty calibration as our main contribution.",
      "\\input{sections/results}",
      "\\end{document}",
      "",
    ].join("\n");
    const resSrc = [
      "\\section{Experiments}",
      "\\begin{table}[t]\\caption{Main comparison.}\\label{tab:main}\\begin{tabular}{lc}Ours & 0.942\\end{tabular}\\end{table}",
      "\\begin{figure}[t]\\caption{ROC curves.}\\label{fig:roc}\\end{figure}",
      "As shown in Table~\\ref{tab:main} and Fig.~\\ref{fig:roc}, our adaptive encoder achieves an AUC of 0.942 and improves Dice by 3.1\\% over baselines.",
      "",
      "\\subsection{Limitations}",
      "A limitation of our study is that evaluation is restricted to 2D frames and future work will extend to 3D volumes.",
      "",
    ].join("\n");
    write(pDir, "main.tex", mainSrc);
    write(pDir, "sections/results.tex", resSrc);

    const r1 = buildReverseOutline({ paperDir: pDir });
    assert.equal(r1.needsReviewItems.length, 0);
    assert.ok(r1.roleCounts.gap >= 1);
    assert.ok(r1.roleCounts.claim >= 1);
    assert.ok(r1.roleCounts.evidence >= 1);
    assert.ok(r1.roleCounts.limitation >= 1);

    // Abstract result conclusion traces back to exact paragraph AND table/figure
    const resClaim = r1.abstractClaims.find((c) => c.text.includes("0.942"));
    assert.ok(resClaim);
    assert.equal(resClaim.status, "supported");
    assert.ok(resClaim.matchedParagraphs.some((p) => p.file === "sections/results.tex"));
    const artLabels = resClaim.matchedArtifacts.map((a) => a.label);
    assert.ok(artLabels.includes("tab:main") && artLabels.includes("fig:roc"));

    // Author confirms paragraph gist -> stored locally, zero writeback to .tex files
    const evPara = r1.paragraphs.find((p) => p.role === "evidence");
    assert.ok(evPara);
    saveReverseOutlineNote({
      paperDir: pDir,
      paragraphId: evPara.id,
      gist: "主实验表明自适应编码器 AUC 达 0.942（高 3.1%）",
      role: "evidence",
      confirmed: true,
      confirmedHash: evPara.contentHash,
    });
    assert.equal(read(pDir, "main.tex"), mainSrc);
    assert.equal(read(pDir, "sections/results.tex"), resSrc);

    const rConfirmed = buildReverseOutline({ paperDir: pDir });
    const reloadedPara = rConfirmed.paragraphs.find((p) => p.id === evPara.id);
    assert.equal(reloadedPara?.confirmed, true);
    assert.match(reloadedPara?.gist || "", /0\.942/);

    // Deliberately delete supporting result via unsaved buffer -> surfaces needs_review items!
    const strippedResults = [
      "\\section{Experiments}",
      "\\subsection{Limitations}",
      "A limitation of our study is that evaluation is restricted to 2D frames.",
      "",
    ].join("\n");
    const rDeleted = buildReverseOutline({
      paperDir: pDir,
      unsavedBuffers: { "sections/results.tex": strippedResults },
    });
    const brokenClaim = rDeleted.abstractClaims.find((c) => c.text.includes("0.942"));
    assert.equal(brokenClaim?.status, "needs_review");
    assert.ok(rDeleted.needsReviewItems.length >= 1);
    assert.equal(read(pDir, "sections/results.tex"), resSrc);

    // Non-standard structure (no \documentclass, no \section, no abstract)
    const freeDir = dir("outline-nonstandard");
    write(
      freeDir,
      "note.tex",
      "However, prior notes rarely examine small cohorts.\n\nWe propose a lightweight calibration rule for clinical notes.\n",
    );
    const rFree = buildReverseOutline({ paperDir: freeDir });
    assert.equal(rFree.nonStandardStructure, true);
    assert.equal(rFree.paragraphs.length, 2);
  },
);
await check(
  "DATA-DICT-B06",
  "数据字典支持类型/单位/方向/精度/缺失码/分组配对与误差定义，二次导入复用并提示列变化，源文件零写入，导出可追源行列，缺失/重复/无法转换分开列出",
  () => {
    const pDir = dir("data-dict-b06");
    const csvV1 = [
      "Subject ID,Group,AUC,Time,p-value",
      "S01,Control,0.881 ± 0.012,12 ms,0.004",
      "S01,Control,-1,ERR_BAD,0.012",
      "S02,Treated,--,15 ms,0.001",
      "",
    ].join("\n");
    write(pDir, "data/cohort.csv", csvV1);

    const first = inspectDatasetWithDictionary({
      paperDir: pDir,
      fileRelPath: "data/cohort.csv",
      scope: "paper",
    });
    assert.equal(first.columnChanges.reusedDictionary, false);
    assert.equal(first.columns.find((c) => c.name === "Subject ID")?.role, "pair_id");
    assert.equal(first.columns.find((c) => c.name === "Group")?.role, "group");
    assert.equal(first.columns.find((c) => c.name === "AUC")?.fieldType, "uncertainty");
    assert.equal(first.columns.find((c) => c.name === "Time")?.unit, "ms");
    assert.equal(first.columns.find((c) => c.name === "p-value")?.fieldType, "pvalue");

    // Save custom dictionary (-1 as missing code on AUC, SE uncertainty, precision 2) -> zero writes to source CSV
    const customCols = first.columns.map((c) =>
      c.name === "AUC"
        ? {
            ...c,
            uncertaintyKind: "se",
            precision: 2,
            missingCodes: ["", "--", "-1"],
            confirmed: true,
          }
        : { ...c, confirmed: true },
    );
    saveDatasetDictionary({
      paperDir: pDir,
      datasetKey: first.datasetKey,
      columns: customCols,
    });
    assert.equal(read(pDir, "data/cohort.csv"), csvV1);

    // Re-inspect V1 -> missing, duplicate, unconvertible, and pairing gaps separated cleanly
    const reV1 = inspectDatasetWithDictionary({
      paperDir: pDir,
      fileRelPath: "data/cohort.csv",
      scope: "paper",
    });
    assert.equal(reV1.columnChanges.reusedDictionary, true);
    assert.equal(reV1.diagnostics.missingCells.length, 2); // -1 and --
    assert.equal(reV1.diagnostics.duplicateRecords.length, 1); // S01 + Control duplicated on rows 2 & 3
    assert.deepEqual(reV1.diagnostics.duplicateRecords[0].sourceRows, [2, 3]);
    assert.equal(reV1.diagnostics.unconvertibleCells.length, 1); // ERR_BAD on row 3, col 4
    assert.equal(reV1.diagnostics.unconvertibleCells[0].sourceRow, 3);
    assert.equal(reV1.diagnostics.unconvertibleCells[0].sourceCol, 4);
    assert.equal(reV1.diagnostics.pairingGaps.length, 2);

    // Second import with column drift (added HD95↓, removed p-value, reordered Time before AUC)
    const csvV2 = [
      "Subject ID,Group,Time,AUC,HD95↓",
      "S01,Control,12 ms,0.881 ± 0.012,4.2",
      "S02,Treated,15 ms,0.924 ± 0.010,3.1",
      "",
    ].join("\n");
    write(pDir, "data/cohort.csv", csvV2);
    const second = inspectDatasetWithDictionary({
      paperDir: pDir,
      fileRelPath: "data/cohort.csv",
      scope: "paper",
    });
    assert.equal(second.columnChanges.reusedDictionary, true);
    assert.deepEqual(second.columnChanges.addedColumns, ["HD95↓"]);
    assert.deepEqual(second.columnChanges.removedColumns, ["p-value"]);
    assert.equal(second.columnChanges.reordered, true);
    const reusedAuc = second.columns.find((c) => c.name === "AUC");
    assert.equal(reusedAuc?.uncertaintyKind, "se");
    assert.equal(reusedAuc?.precision, 2);

    // Exported booktabs table reuses saved dictionary precision & traces cells back to sourceRow/sourceCol
    const exported = generateJournalBooktabsLatex({
      paperDir: pDir,
      rawDataText: csvV2,
      datasetKey: second.datasetKey,
    });
    assert.match(exported.latexTable, /0\.92 \$\\pm\$ 0\.010/);
    const tracedCell = exported.cellTrace.find((t) => t.outRow === 2 && t.column === "AUC");
    assert.equal(tracedCell?.sourceRow, 3);
    assert.equal(tracedCell?.sourceCol, 4);
    assert.equal(read(pDir, "data/cohort.csv"), csvV2);
  },
);
await check(
  "TABLE-REFRESH-B07",
  "可刷新三线表唯一标签与宏包去重、单行数据更新精确追踪表图正文、手工修改保留合并与备份恢复",
  async () => {
    const pDir = dir("table-refresh-b07");
    const mainCsvV1 = ["Method,AUC,Time", "Baseline,0.92,10", "Ours,0.81,12", ""].join("\n");
    const ablCsv = ["Variant,Dice", "NoAttn,0.75", "Full,0.84", ""].join("\n");
    write(pDir, "data/main.csv", mainCsvV1);
    write(pDir, "data/ablation.csv", ablCsv);
    write(
      pDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "As shown in Table~\\ref{tab:comparison} and Fig.~\\ref{fig:auc}, Ours achieves 0.81 AUC.",
        "Runtime in Fig.~\\ref{fig:time} remains 12 ms, and ablation in Table~\\ref{tab:comparison-2} confirms Full reaches 0.84.",
        "\\end{document}",
        "",
      ].join("\n"),
    );

    const mainVer1 = versionOf(Buffer.from(mainCsvV1));
    const ablVer1 = versionOf(Buffer.from(ablCsv));
    const gen1 = generateJournalBooktabsLatex({
      paperDir: pDir,
      rawDataText: mainCsvV1,
      datasetKey: "paper:data/main.csv",
      label: "tab:comparison",
    });
    const ins1 = insertTableIntoManuscriptFile({
      paperDir: pDir,
      targetTexFile: "main.tex",
      tableLatex: gen1.latexTable,
      registerBinding: {
        source: {
          scope: "paper",
          fileRelPath: "data/main.csv",
          sourceVersion: mainVer1,
          datasetKey: "paper:data/main.csv",
        },
        params: {},
        sourceRows: gen1.sourceRows,
        bestSummary: gen1.bestSummary,
      },
    });
    assert.equal(ins1.finalLabel, "tab:comparison");

    const gen2 = generateJournalBooktabsLatex({
      paperDir: pDir,
      rawDataText: ablCsv,
      datasetKey: "paper:data/ablation.csv",
      label: "tab:comparison",
    });
    const ins2 = insertTableIntoManuscriptFile({
      paperDir: pDir,
      targetTexFile: "main.tex",
      tableLatex: gen2.latexTable,
      registerBinding: {
        source: {
          scope: "paper",
          fileRelPath: "data/ablation.csv",
          sourceVersion: ablVer1,
          datasetKey: "paper:data/ablation.csv",
        },
        params: {},
        sourceRows: gen2.sourceRows,
        bestSummary: gen2.bestSummary,
      },
    });
    assert.equal(ins2.finalLabel, "tab:comparison-2");

    const texAfterTwo = read(pDir, "main.tex");
    assert.equal(texAfterTwo.match(/\\usepackage\{booktabs\}/g)?.length, 1);

    // Register 3 figures: 2 on data/main.csv (one plotting AUC, one plotting Time) and 1 on data/ablation.csv
    upsertTrackedFigureBinding(pDir, {
      label: "fig:auc",
      figureRelPath: "figures/auc.svg",
      source: {
        scope: "paper",
        fileRelPath: "data/main.csv",
        sourceVersion: mainVer1,
        datasetKey: "paper:data/main.csv",
      },
      plotType: "interval",
      plottedColumns: ["Method", "AUC"],
      sourceRows: gen1.sourceRows,
      outputVersion: "figver1",
    });
    upsertTrackedFigureBinding(pDir, {
      label: "fig:time",
      figureRelPath: "figures/time.svg",
      source: {
        scope: "paper",
        fileRelPath: "data/main.csv",
        sourceVersion: mainVer1,
        datasetKey: "paper:data/main.csv",
      },
      plotType: "interval",
      plottedColumns: ["Method", "Time"],
      sourceRows: gen1.sourceRows,
      outputVersion: "figver2",
    });
    upsertTrackedFigureBinding(pDir, {
      label: "fig:ablation",
      figureRelPath: "figures/ablation.svg",
      source: {
        scope: "paper",
        fileRelPath: "data/ablation.csv",
        sourceVersion: ablVer1,
        datasetKey: "paper:data/ablation.csv",
      },
      plotType: "interval",
      plottedColumns: ["Variant", "Dice"],
      sourceRows: gen2.sourceRows,
      outputVersion: "figver3",
    });

    // Author manually customizes Table 1 caption, alignment {lrr}, and method decoration Ours$^{\dagger}$
    const customizedTex = texAfterTwo
      .replace(
        /\\caption\{Quantitative comparison\.[^}]*\}/,
        "\\caption{Hand-crafted comparison on Dataset X.}",
      )
      .replace("\\begin{tabular}{lcc}", "\\begin{tabular}{lrr}")
      .replace("Ours & \\underline{0.81}", "Ours$^{\\dagger}$ & \\underline{0.81}");
    write(pDir, "main.tex", customizedTex);

    // Update ONLY 1 cell in data/main.csv: Ours AUC 0.81 -> 0.96 (Time stays 12!)
    const mainCsvV2 = ["Method,AUC,Time", "Baseline,0.92,10", "Ours,0.96,12", ""].join("\n");
    write(pDir, "data/main.csv", mainCsvV2);

    const impact = scanDataImpactAcrossPaper({ paperDir: pDir });
    assert.deepEqual(
      impact.affectedTables.map((t) => t.label),
      ["tab:comparison"],
    );
    assert.deepEqual(
      impact.unaffectedTables.map((t) => t.label),
      ["tab:comparison-2"],
    );
    assert.deepEqual(
      impact.affectedFigures.map((f) => f.label),
      ["fig:auc"],
    );
    assert.deepEqual(impact.unaffectedFigures.map((f) => f.label).sort(), ["fig:ablation", "fig:time"]);
    assert.equal(impact.affectedSentences.length, 1);
    assert.match(impact.affectedSentences[0].sentence, /Ours achieves 0\.81 AUC/);

    // Plan refresh & verify manual difference detection
    const bindingId = ins1.binding.id;
    const plan = planTrackedTableRefresh({ paperDir: pDir, bindingId });
    assert.equal(plan.hasManualEdits, true);
    assert(plan.manualDifferences.some((d) => d.includes("caption")));
    assert(plan.manualDifferences.some((d) => d.includes("lrr")));
    assert(plan.manualDifferences.some((d) => d.includes("首列")));

    // Cancel / keep_manual writes nothing
    const cancelled = applyTrackedTableRefresh({
      paperDir: pDir,
      bindingId,
      strategy: "keep_manual",
    });
    assert.equal(cancelled.cancelled, true);
    assert.equal(read(pDir, "main.tex"), customizedTex);

    // Version conflict returns 409
    assert.throws(
      () =>
        applyTrackedTableRefresh({
          paperDir: pDir,
          bindingId,
          strategy: "preserve_manual",
          expectedFileVersion: "0".repeat(64),
        }),
      status(409),
    );

    // Preserve manual edits while refreshing numeric cells & bold/underline winner ranking
    const merged = applyTrackedTableRefresh({
      paperDir: pDir,
      bindingId,
      strategy: "preserve_manual",
      expectedFileVersion: plan.targetFileVersion,
      expectedSourceVersion: plan.sourceVersion,
    });
    assert.equal(merged.applied, true);
    const mergedTex = read(pDir, "main.tex");
    assert.match(mergedTex, /\\caption\{Hand-crafted comparison on Dataset X\.\}/);
    assert.match(mergedTex, /\\begin\{tabular\}\{lrr\}/);
    assert.match(mergedTex, /Ours\$\^\{\\dagger\}\$ & \\textbf\{0\.96\} & \\underline\{12\}/);
    assert.match(mergedTex, /Baseline & \\underline\{0\.92\} & \\textbf\{10\}/);

    // Undo restores previous hand-edited manuscript AND stale binding state
    await undoTrackedTableRefresh({
      paperDir: pDir,
      backupId: merged.backupId,
      bindingId,
    });
    assert.equal(read(pDir, "main.tex"), customizedTex);
    assert.equal(scanDataImpactAcrossPaper({ paperDir: pDir }).affectedTables.length, 1);

    // Overwrite regenerated strategy cleanly replaces table and clears table staleness
    const overwritten = applyTrackedTableRefresh({
      paperDir: pDir,
      bindingId,
      strategy: "overwrite_regenerated",
    });
    assert.equal(overwritten.applied, true);
    assert.equal(scanDataImpactAcrossPaper({ paperDir: pDir }).affectedTables.length, 0);
  },
);
await check(
  "PLOT-REPRO-B08",
  "无 Illustrator 本地生成散点/配对点线/折线/区间图，汇总数禁止虚构散点，配对缺项有提示，图表共享同版数据并支持参数重绘与备份恢复",
  async () => {
    const pDir = dir("plot-repro-b08");
    const summaryCsv = ["Method,AUC,Latency", "Baseline,0.88 ± 0.02,14", "Ours,0.95 ± 0.01,11", ""].join(
      "\n",
    );
    const meanHeaderCsv = ["Method,Mean_AUC,SD", "Baseline,0.88,0.02", "Ours,0.95,0.01", ""].join("\n");
    write(pDir, "data/summary.csv", summaryCsv);
    write(pDir, "data/mean_only.csv", meanHeaderCsv);
    write(
      pDir,
      "main.tex",
      simple("Results in Table~\\ref{tab:comparison} and Fig.~\\ref{fig:auc_interval}."),
    );

    // 1. Summary-only guard: refuses scatter and paired_dot_line without writing any files
    assert.throws(
      () =>
        generateReproduciblePlot({
          paperDir: pDir,
          fileRelPath: "data/summary.csv",
          plotType: "scatter",
          xCol: "Latency",
          yCol: "AUC",
        }),
      status(422),
    );
    assert.throws(
      () =>
        generateReproduciblePlot({
          paperDir: pDir,
          fileRelPath: "data/mean_only.csv",
          plotType: "scatter",
          xCol: "Mean_AUC",
          yCol: "SD",
        }),
      status(422),
    );
    assert.throws(
      () =>
        generateReproduciblePlot({
          paperDir: pDir,
          fileRelPath: "data/summary.csv",
          plotType: "paired_dot_line",
        }),
      status(422),
    );
    assert(!fs.existsSync(path.join(pDir, "figures")));

    // 2. Insert table from data/summary.csv, then preview & export interval plot from same dataset version
    const sumVer1 = versionOf(Buffer.from(summaryCsv));
    const tbl = generateJournalBooktabsLatex({
      paperDir: pDir,
      rawDataText: summaryCsv,
      datasetKey: "paper:data/summary.csv",
      label: "tab:comparison",
    });
    insertTableIntoManuscriptFile({
      paperDir: pDir,
      targetTexFile: "main.tex",
      tableLatex: tbl.latexTable,
      registerBinding: {
        source: {
          scope: "paper",
          fileRelPath: "data/summary.csv",
          sourceVersion: sumVer1,
          datasetKey: "paper:data/summary.csv",
        },
        params: {},
        sourceRows: tbl.sourceRows,
        bestSummary: tbl.bestSummary,
      },
    });

    // Preview mode writes zero files
    const prev = generateReproduciblePlot({
      paperDir: pDir,
      fileRelPath: "data/summary.csv",
      plotType: "interval",
      figureBaseName: "auc_interval",
      xCol: "Method",
      yCol: "AUC",
      label: "fig:auc_interval",
      previewOnly: true,
    });
    assert.equal(prev.previewOnly, true);
    assert(!fs.existsSync(path.join(pDir, prev.svgRelPath)));

    // Full export saves SVG, vector PDF, editable .plot.json, and standalone .plot.mjs bound to exact same version as table
    const intervalPlot = generateReproduciblePlot({
      paperDir: pDir,
      fileRelPath: "data/summary.csv",
      plotType: "interval",
      figureBaseName: "auc_interval",
      xCol: "Method",
      yCol: "AUC",
      label: "fig:auc_interval",
    });
    assert.equal(intervalPlot.sourceVersion, sumVer1);
    assert.equal(intervalPlot.sameVersionVerified, true);
    assert.deepEqual(intervalPlot.sameSourceVersionTables, ["tab:comparison"]);
    assert(fs.existsSync(path.join(pDir, "figures/auc_interval.svg")));
    assert(fs.existsSync(path.join(pDir, "figures/auc_interval.pdf")));
    assert(fs.existsSync(path.join(pDir, "figures/auc_interval.plot.json")));
    assert(fs.existsSync(path.join(pDir, "figures/auc_interval.plot.mjs")));
    assert.match(read(pDir, "figures/auc_interval.pdf"), /^%PDF-1\.4[\s\S]*%%EOF\s*$/);

    // Duplicate filename without allowOverwrite throws 409
    assert.throws(
      () =>
        generateReproduciblePlot({
          paperDir: pDir,
          fileRelPath: "data/summary.csv",
          plotType: "interval",
          figureBaseName: "auc_interval",
          xCol: "Method",
          yCol: "AUC",
        }),
      status(409),
    );

    // 3. Paired dot-line plot with missing pair measurement warns explicitly & renders hollow unpaired dot
    const pairedCsv = [
      "SubjectID,Condition,Score",
      "S01,Control,72.4",
      "S01,Treated,85.1",
      "S02,Control,68.0",
      "S02,Treated,79.3",
      "S03,Control,74.2",
      "S03,Treated,NA",
      "",
    ].join("\n");
    write(pDir, "data/paired.csv", pairedCsv);
    const pairedOut = generateReproduciblePlot({
      paperDir: pDir,
      fileRelPath: "data/paired.csv",
      plotType: "paired_dot_line",
      figureBaseName: "paired_cohort",
      pairCol: "SubjectID",
      groupCol: "Condition",
      yCol: "Score",
    });
    assert.equal(pairedOut.pairingDiagnostics?.completePairs, 2);
    assert.equal(pairedOut.pairingDiagnostics?.unpairedCount, 1);
    assert.equal(pairedOut.pairingDiagnostics?.incompletePairs[0]?.pairId, "S03");
    assert(pairedOut.warnings.some((w) => w.includes("S03") && w.includes("配对缺项")));
    assert.equal(pairedOut.svgContent.match(/<polyline\b/g)?.length, 2);
    assert.match(pairedOut.svgContent, /fill="#ffffff"/);

    // 4. Raw sample scatter & line plots succeed on replicate/series observations
    const rawSamplesCsv = [
      "Epoch,Cohort,Loss,ValAUC",
      "1,Fold1,0.62,0.78",
      "2,Fold1,0.44,0.85",
      "3,Fold1,0.31,0.91",
      "1,Fold2,0.59,0.79",
      "2,Fold2,0.41,0.87",
      "3,Fold2,0.29,0.93",
      "",
    ].join("\n");
    write(pDir, "data/samples.csv", rawSamplesCsv);
    const scatterOut = generateReproduciblePlot({
      paperDir: pDir,
      fileRelPath: "data/samples.csv",
      plotType: "scatter",
      figureBaseName: "loss_vs_auc",
      xCol: "Loss",
      yCol: "ValAUC",
      groupCol: "Cohort",
    });
    assert.equal(scatterOut.plottedCount, 6);
    const lineOut = generateReproduciblePlot({
      paperDir: pDir,
      fileRelPath: "data/samples.csv",
      plotType: "line",
      figureBaseName: "epoch_curve",
      xCol: "Epoch",
      yCol: "ValAUC",
      groupCol: "Cohort",
    });
    assert.equal(lineOut.svgContent.match(/<polyline\b/g)?.length, 2);

    // 5. Update data/summary.csv -> plot detected stale -> redraw without Illustrator updates PDF/SVG & supports backup undo
    const oldSvg = read(pDir, "figures/auc_interval.svg");
    const summaryCsvV2 = ["Method,AUC,Latency", "Baseline,0.88 ± 0.02,14", "Ours,0.99 ± 0.01,11", ""].join(
      "\n",
    );
    write(pDir, "data/summary.csv", summaryCsvV2);
    const savedBefore = listSavedReproduciblePlots(pDir);
    assert.equal(savedBefore.find((p) => p.figureBaseName === "auc_interval")?.isStale, true);

    const redrawn = redrawSavedPlot({
      paperDir: pDir,
      bindingId: intervalPlot.binding.id,
      overrideSpec: { caption: "Updated AUC interval plot." },
    });
    assert.notEqual(read(pDir, "figures/auc_interval.svg"), oldSvg);
    assert.equal(redrawn.sourceVersion, versionOf(Buffer.from(summaryCsvV2)));
    assert.equal(
      listSavedReproduciblePlots(pDir).find((p) => p.figureBaseName === "auc_interval")?.isStale,
      false,
    );

    // Undo restores previous SVG/PDF/spec byte-for-byte
    await undoReproduciblePlotWrite(pDir, redrawn.backupId);
    assert.equal(read(pDir, "figures/auc_interval.svg"), oldSvg);
  },
);
await check(
  "FIG-SUBPANEL-B09",
  "总图与子图 1b/2b 逐一绑定，区分嵌套环境、共用总图注、多文件与跨栏，保留总图/子图两类引用，歧义显示候选且未经选择不送错误图注",
  () => {
    const pDir = dir("fig-subpanel-b09");
    write(pDir, "small.png", "png1");
    write(pDir, "large.png", "png2");
    write(
      pDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\usepackage{graphicx,subcaption}",
        "\\begin{document}",
        "See Figure~\\ref{fig:both}.",
        "Compare panel~\\ref{fig:large}.",
        "\\begin{figure}[h]\\centering",
        "\\begin{subfigure}{30mm}\\centering",
        "\\includegraphics[width=25mm]{small.png}\\caption{First panel.}\\label{fig:small}",
        "\\end{subfigure}\\hfill",
        "\\begin{subfigure}{105mm}\\centering",
        "\\includegraphics[width=100mm]{large.png}\\caption{Second panel.}\\label{fig:large}",
        "\\end{subfigure}",
        "\\caption{Both panels.}\\label{fig:both}",
        "\\end{figure}",
        "\\input{sections/results}",
        "\\end{document}",
        "",
      ].join("\n"),
    );

    write(pDir, "figures/p1.pdf", "%PDF-1.4");
    write(pDir, "figures/p2.pdf", "%PDF-1.4");
    write(pDir, "figures/sfa.pdf", "%PDF-1.4");
    write(pDir, "figures/sfb.pdf", "%PDF-1.4");
    write(pDir, "figures/amb1.pdf", "%PDF-1.4");
    write(pDir, "figures/amb2.pdf", "%PDF-1.4");
    write(
      pDir,
      "sections/results.tex",
      [
        "\\section{Results}",
        "Cross-column overview is in Fig.~\\ref{fig:shared}.\nSibling is in Fig.~\\ref{fig:shared}a.\nBoundary detail is in Fig.~\\ref{fig:shared}b.",
        "\\begin{figure*}[t]\\centering",
        "\\includegraphics[width=0.48\\textwidth]{figures/p1.pdf}",
        "\\includegraphics[width=0.48\\textwidth]{figures/p2.pdf}",
        "\\caption{Ablation views. (a) Baseline leakage. (b) Proposed boundary.}\\label{fig:shared}",
        "\\end{figure*}",
        "See subfloat~\\subref{fig:sfb} in Fig.~\\ref{fig:sf_parent}.",
        "\\begin{figure}[t]\\centering",
        "\\subfloat[Subfloat alpha.\\label{fig:sfa}]{\\includegraphics[width=40mm]{figures/sfa.pdf}}",
        "\\subfloat[Subfloat beta.\\label{fig:sfb}]{\\includegraphics[width=40mm]{figures/sfb.pdf}}",
        "\\caption{Subfloat parent.}\\label{fig:sf_parent}",
        "\\end{figure}",
        "\\begin{figure}[t]\\centering",
        "\\includegraphics[width=40mm]{figures/amb1.pdf}",
        "\\includegraphics[width=40mm]{figures/amb2.pdf}",
        "\\caption{Loose caption one.}\\label{fig:amb1}",
        "\\caption{Loose caption two.}\\label{fig:amb2}",
        "\\end{figure}",
        "",
      ].join("\n"),
    );

    const allFiles = [
      "main.tex",
      "sections/results.tex",
      "small.png",
      "large.png",
      "figures/p1.pdf",
      "figures/p2.pdf",
      "figures/sfa.pdf",
      "figures/sfb.pdf",
      "figures/amb1.pdf",
      "figures/amb2.pdf",
    ];

    const largeCtx = resolveFigureContextInPaper(pDir, "large.png", allFiles);
    assert.equal(largeCtx.ambiguousBinding, false);
    assert.equal(largeCtx.occurrences[0].panelId, "1b");
    assert.equal(largeCtx.occurrences[0].caption, "Second panel.");
    assert.equal(largeCtx.occurrences[0].label, "fig:large");
    assert.equal(largeCtx.occurrences[0].parentCaption, "Both panels.");
    assert.equal(largeCtx.occurrences[0].parentLabel, "fig:both");
    assert.equal(largeCtx.subMentions.length, 1);
    assert.match(largeCtx.subMentions[0].sentence, /Compare panel~\\ref\{fig:large\}/);
    assert.equal(largeCtx.parentMentions.length, 1);
    assert.match(largeCtx.parentMentions[0].sentence, /See Figure~\\ref\{fig:both\}/);
    assert.equal(largeCtx.proseMentions.length, 2);

    const p2Ctx = resolveFigureContextInPaper(pDir, "figures/p2.pdf", allFiles);
    assert.equal(p2Ctx.ambiguousBinding, false);
    assert.equal(p2Ctx.occurrences[0].panelId, "2b");
    assert.equal(p2Ctx.occurrences[0].isCrossColumn, true);
    assert.equal(p2Ctx.occurrences[0].sharedParentCaption, true);
    assert.equal(p2Ctx.occurrences[0].caption, "(b) Proposed boundary.");
    assert.equal(
      p2Ctx.occurrences[0].parentCaption,
      "Ablation views. (a) Baseline leakage. (b) Proposed boundary.",
    );
    assert.equal(p2Ctx.subMentions.length, 1);
    assert.match(p2Ctx.subMentions[0].sentence, /Fig\.~\\ref\{fig:shared\}b/);
    assert.equal(p2Ctx.parentMentions.length, 1);
    assert.match(p2Ctx.parentMentions[0].sentence, /Fig\.~\\ref\{fig:shared\}\./);

    const sfbCtx = resolveFigureContextInPaper(pDir, "figures/sfb.pdf", allFiles);
    assert.equal(sfbCtx.occurrences[0].panelId, "3b");
    assert.equal(sfbCtx.occurrences[0].caption, "Subfloat beta.");
    assert.equal(sfbCtx.occurrences[0].label, "fig:sfb");
    assert.equal(sfbCtx.occurrences[0].parentCaption, "Subfloat parent.");
    assert.equal(sfbCtx.subMentions.length, 1);
    assert.equal(sfbCtx.parentMentions.length, 1);

    const amb2Ctx = resolveFigureContextInPaper(pDir, "figures/amb2.pdf", allFiles);
    assert.equal(amb2Ctx.ambiguousBinding, true);
    assert.equal(amb2Ctx.occurrences[0].caption, "");
    assert.equal(amb2Ctx.candidateBindings.length, 2);
    assert.throws(() => resolveSelectedFigureContextForModel(amb2Ctx), status(422));
    const confirmed = resolveSelectedFigureContextForModel(amb2Ctx, amb2Ctx.candidateBindings[1].id);
    assert.match(confirmed.purposeSummary, /Loose caption two\./);
    assert(!confirmed.purposeSummary.includes("Loose caption one."));
    const omitted = resolveSelectedFigureContextForModel(amb2Ctx, "omit");
    assert(!omitted.purposeSummary.includes("Loose caption"));
  },
);
await check(
  "FIG-SERIES-LOCK-B10",
  "系列锁色在全局换色时保持被锁定系列的曲线、柱形与图例原色一致且不与其他系列撞色，缺少分析工具时成稿检查明确标记未检查",
  async () => {
    const { runInNewContext } = await import("node:vm");
    const { ACADEMIC_COLOR_PALETTES } = await import("./dist/tools/illustratorBridge.js");
    const { inspectCompiledPdfFigures } = await import("./dist/ui/figureQualityCheck.js");
    const bridgeCode = fs.readFileSync(new URL("./dist/tools/illustratorBridge.js", import.meta.url), "utf8");
    const from = bridgeCode.indexOf("export async function harmonizeIllustratorAcademicStyle(");
    const to = bridgeCode.indexOf("export async function exportIllustratorFigureForLatex(", from);
    const harmonizeCode =
      bridgeCode.slice(from, to).replace(/^export /, "") + "\nharmonizeIllustratorAcademicStyle";

    const makePaths = () => [
      {
        name: "Ours curve",
        strokeColor: "#0066BB",
        filled: false,
        stroked: true,
        closed: false,
        width: 32,
        height: 18,
      },
      {
        name: "Baseline curve",
        strokeColor: "#DD7700",
        filled: false,
        stroked: true,
        closed: false,
        width: 32,
        height: 18,
      },
      {
        name: "Ours bar",
        fillColor: "#0066BB",
        strokeColor: "#0066BB",
        filled: true,
        stroked: true,
        closed: true,
        width: 32,
        height: 18,
      },
      {
        name: "Ours legend",
        fillColor: "#0066BB",
        strokeColor: "#0066BB",
        filled: true,
        stroked: true,
        closed: true,
        width: 32,
        height: 18,
      },
    ];

    const paths = makePaths();
    const fn = runInNewContext(harmonizeCode, {
      ACADEMIC_COLOR_PALETTES,
      executeIllustratorExtendScript: async (jsx) =>
        runInNewContext("(function(){" + jsx + "\n})()", {
          PA: { doc: () => ({ textFrames: [], pathItems: paths }), findFont: () => null, hex: (v) => v },
        }),
      inspectIllustratorActiveDocument: async () => ({}),
      exportActiveArtboardPreviewPng: async () => ({ pngPath: "synthetic" }),
    });
    const out = await fn({ paletteId: "okabe-ito", lockedSeriesNames: ["Ours"] });
    // Locked series "Ours" curve, bar, and legend keep exact original #0066BB
    assert.equal(paths[0].strokeColor, "#0066BB");
    assert.equal(paths[2].fillColor, "#0066BB");
    assert.equal(paths[3].fillColor, "#0066BB");
    assert.equal(out.lockedShapeCount, 3);
    // Unlocked "Baseline" recolors to Okabe-Ito without colliding with #0066BB
    assert.notEqual(paths[1].strokeColor, "#DD7700");
    assert.notEqual(paths[1].strokeColor, "#0066BB");
    assert.equal(out.recoloredShapeCount, 1);

    // Missing Poppler tools -> explicitly marks unchecked (never pass!)
    const pDir = dir("fig-unchecked-b10");
    write(pDir, "main.tex", simple("Text."));
    write(pDir, "main.pdf", "%PDF-1.4\n%%EOF\n");
    const uncheckedRep = await inspectCompiledPdfFigures({
      paperDir: pDir,
      which: () => false,
    });
    assert.equal(uncheckedRep.overallStatus, "unchecked");
    assert.equal(uncheckedRep.rasterCheckStatus, "unchecked");
    assert.equal(uncheckedRep.fontCheckStatus, "unchecked");
    assert.deepEqual(uncheckedRep.missingTools.sort(), ["pdffonts", "pdfimages"]);
  },
);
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
await check(
  "PREFLIGHT-B12",
  "TMI/CVPR/Nature Comms/MedIA 可解释投稿前检查逐条输出版本、依据、测量、定位与例外，区分硬性/建议/未知并支持冲突与备份恢复",
  async () => {
    const root = dir("preflight-b12");
    // 1. IEEE TMI: regular vs challenge vs resubmission + keywords + IEEEtran check + exception backup/conflict
    write(
      root,
      "main.tex",
      [
        "\\documentclass[journal]{IEEEtran}",
        "\\begin{document}",
        "\\title{Synthetic Imaging Paper}",
        "\\begin{abstract}",
        "We evaluate a synthetic reconstruction method across three cohorts.",
        "\\end{abstract}",
        "\\section{Introduction}",
        "Clinical motivation and problem statement.",
        "\\section{Methods}",
        "Detailed optimization formulation.",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    const tmiRep1 = await runSubmissionPreflight({
      paperDir: root,
      journalId: "ieee-tmi",
      stage: "initial",
      articleType: "regular",
    });
    assert.equal(tmiRep1.allPassed, false);
    assert.equal(tmiRep1.overallVerdict, "blocked");
    const kwRule = tmiRep1.hardRequirements.find((r) => r.ruleId === "ieee-tmi.keywords.required");
    assert.equal(kwRule?.status, "fail");
    assert(kwRule?.checkedVersion.entryTexVersion);
    assert.equal(kwRule?.basis.sourceUrl, "https://ieeetmi.org/authors-instructions/");
    assert.equal(kwRule?.basis.verifiedOn, "2026-12-27");
    assert.equal(kwRule?.location?.file, "main.tex");
    const tmiChal = await runSubmissionPreflight({
      paperDir: root,
      journalId: "ieee-tmi",
      stage: "initial",
      articleType: "challenge",
    });
    assert.equal(
      tmiChal.hardRequirements.find((r) => r.category === "length" && r.measurement.unit === "页")
        ?.measurement.numericLimit,
      14,
    );

    // Exception save, optimistic version check (409), and .bak recovery
    const exc1 = savePreflightRuleException({
      paperDir: root,
      ruleId: "ieee-tmi.keywords.required",
      reason: "主编确认短通讯免关键词",
    });
    assert.throws(
      () =>
        savePreflightRuleException({
          paperDir: root,
          ruleId: "ieee-tmi.keywords.required",
          reason: "过期写入",
          ifUpdatedAt: 0,
        }),
      status(409),
    );
    savePreflightRuleException({
      paperDir: root,
      ruleId: "ieee-tmi.keywords.required",
      clear: true,
      ifUpdatedAt: exc1.updatedAt,
    });
    const restored = restorePreflightExceptionsFromBackup(root);
    assert.equal(restored.exceptions["ieee-tmi.keywords.required"]?.reason, "主编确认短通讯免关键词");

    // Cancellation support
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      runSubmissionPreflight({ paperDir: root, journalId: "ieee-tmi", signal: ac.signal }),
      status(499),
    );

    // 2. CVPR 2027: unloaded cvpr.sty cannot pass even with exception; detects non-anonymous author, ack, URL, missing LLM disclosure
    const cvprDir = dir("preflight-cvpr");
    write(
      cvprDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\author{Alice Realname}",
        "\\begin{document}",
        "\\begin{abstract}Short abstract.\\end{abstract}",
        "\\section{Introduction}Code at https://github.com/alicereal/secret-net.",
        "\\section*{Acknowledgments}Supported by Grant 12345.",
        "\\end{document}",
      ].join("\n"),
    );
    const cvprBlocked = await runSubmissionPreflight({
      paperDir: cvprDir,
      journalId: "cvpr",
      stage: "initial",
    });
    assert.equal(cvprBlocked.allPassed, false);
    assert.equal(cvprBlocked.overallVerdict, "blocked");
    assert.equal(
      cvprBlocked.hardRequirements.find((r) => r.ruleId === "cvpr.template.class_and_style")?.status,
      "needs_review",
    );
    assert.equal(
      cvprBlocked.hardRequirements.find((r) => r.ruleId === "cvpr.double_blind.source_scan")?.status,
      "fail",
    );
    assert.equal(
      cvprBlocked.hardRequirements.find((r) => r.ruleId === "cvpr.2027.llm_disclosure")?.status,
      "fail",
    );

    // 3. Nature Communications: separates hard (no abstract citation), advisory (flexible initial pages, ~5000w excl Methods, availability on initial) vs required availability on revision
    const ncDir = dir("preflight-nc");
    write(
      ncDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\begin{abstract}An abstract citing prior work \\cite{smith2024}.\\end{abstract}",
        "\\section{Introduction}Main text words here.",
        "\\section{Methods}" + " methodword".repeat(120),
        "\\end{document}",
      ].join("\n"),
    );
    const ncInit = await runSubmissionPreflight({
      paperDir: ncDir,
      journalId: "nature-comms",
      stage: "initial",
    });
    assert.equal(
      ncInit.hardRequirements.find((r) => r.ruleId === "nature-comms.abstract.no_citations")?.status,
      "fail",
    );
    assert(ncInit.advisories.some((r) => r.ruleId === "nature-comms.initial.flexible"));
    assert(ncInit.textMetrics.methodsWords >= 120);
    assert(ncInit.textMetrics.mainBodyWordsExclMethodsAndRefs < 20);
    assert(ncInit.advisories.some((r) => r.ruleId === "nature-comms.availability.data_and_code"));
    const ncRev = await runSubmissionPreflight({
      paperDir: ncDir,
      journalId: "nature-comms",
      stage: "revision",
    });
    assert.equal(
      ncRev.hardRequirements.find((r) => r.ruleId === "nature-comms.availability.data_and_code")?.status,
      "fail",
    );

    // 4. MedIA: separates unknown page limit from hard 85-char highlights & significance/GA files
    const mediaDir = dir("preflight-media");
    write(
      mediaDir,
      "main.tex",
      [
        "\\documentclass[preprint,12pt]{elsarticle}",
        "\\begin{document}",
        "\\begin{abstract}Concise medical imaging abstract.\\end{abstract}",
        "\\section{Introduction}Body.",
        "\\end{document}",
      ].join("\n"),
    );
    write(
      mediaDir,
      "highlights.txt",
      [
        "- Fast 3D segmentation across multi-center MRI cohorts.",
        "- This second highlight bullet intentionally exceeds eighty-five characters including spaces to trigger validation.",
        "- Calibrated uncertainty estimates for clinical triage.",
      ].join("\n"),
    );
    const mediaFail = await runSubmissionPreflight({
      paperDir: mediaDir,
      journalId: "elsevier-media",
      stage: "initial",
    });
    assert(mediaFail.unknownRules.some((r) => r.ruleId === "elsevier-media.pages.unverified"));
    const hlFail = mediaFail.hardRequirements.find(
      (r) => r.ruleId === "elsevier-media.highlights.file_and_length",
    );
    assert.equal(hlFail?.status, "fail");
    assert.equal(hlFail?.location?.file, "highlights.txt");
    assert.equal(hlFail?.location?.line, 2);

    write(
      mediaDir,
      "highlights.txt",
      [
        "- Fast 3D segmentation across multi-center MRI cohorts.",
        "- Outperforms six baselines on external validation sets.",
        "- Calibrated uncertainty estimates for clinical triage.",
      ].join("\n"),
    );
    write(mediaDir, "significance.md", "# Statement of Significance\nAddresses clinical need.\n");
    write(mediaDir, "graphical_abstract.png", "stub");
    const mediaFixed = await runSubmissionPreflight({
      paperDir: mediaDir,
      journalId: "elsevier-media",
      stage: "initial",
    });
    assert.equal(
      mediaFixed.hardRequirements.find((r) => r.ruleId === "elsevier-media.highlights.file_and_length")
        ?.status,
      "pass",
    );
    assert.equal(
      mediaFixed.hardRequirements.find((r) => r.ruleId === "elsevier-media.companion.significance_and_ga")
        ?.status,
      "pass",
    );
  },
);
await check(
  "BUNDLE-ANON-B13",
  "交付包清单检测缺图/缺样式/缺所需 bbl、五面匿名与假名泄漏，并严格隔离备份、私有笔记与参考库全文",
  async () => {
    const root = dir("bundle-b13");
    write(root, ".paper-assistant/project-config.json", '{"version":1,"targetJournalId":"cvpr"}\n');
    write(root, "corpora/domain/uploaded/ref_fulltext.pdf", "%PDF-1.4 corpus secret");
    write(root, "tmp/backups/old-tx/main.tex", "old backup");
    write(root, "notes.md", "Private mentor meeting notes - never ship");
    write(root, "private_ideas.txt", "Next paper confidential idea");
    write(root, "paper_diff.tex", "diff artifact");
    write(root, "refs.bib", "@article{k1,\n  title={Ref},\n  author={Someone},\n  year={2025}\n}\n");
    write(root, "supp_guide.md", "Code hosted by dr_cipher_99 at https://github.com/shadowfox_dev/net\n");
    write(
      root,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\usepackage[review]{cvpr}",
        "\\usepackage{nonexistent_custom_pkg_b13}",
        "\\usepackage{graphicx}",
        "\\begin{document}",
        "% Internal note by ShadowFoxLab",
        "\\section{Method}",
        "\\includegraphics{figs/missing_arch}",
        "See \\cite{k1}.",
        "\\bibliographystyle{ieeenat_fullname}",
        "\\bibliography{refs}",
        "\\end{document}",
        "",
      ].join("\n"),
    );

    // Config rejects forbidden private/corpus/backup supplementary files, supports 409 conflict & .bak recovery
    assert.throws(
      () =>
        saveBundleConfig({
          paperDir: root,
          supplementaryFiles: ["corpora/domain/uploaded/ref_fulltext.pdf"],
        }),
      status(422),
    );
    assert.throws(() => saveBundleConfig({ paperDir: root, supplementaryFiles: ["notes.md"] }), status(422));
    const cfg1 = saveBundleConfig({
      paperDir: root,
      watchTerms: ["ShadowFoxLab", "dr_cipher_99"],
      anonymousMode: true,
      requireBbl: true,
    });
    assert.throws(
      () => saveBundleConfig({ paperDir: root, watchTerms: ["stale"], ifUpdatedAt: 0 }),
      status(409),
    );
    saveBundleConfig({
      paperDir: root,
      watchTerms: ["ChangedTerm"],
      ifUpdatedAt: cfg1.config.updatedAt,
    });
    const restoredCfg = restoreBundleConfigFromBackup(root);
    assert.deepEqual(restoredCfg.config.watchTerms, ["ShadowFoxLab", "dr_cipher_99"]);

    const plan1 = await planSubmissionBundle({
      paperDir: root,
      journalId: "cvpr",
      stage: "initial",
      supplementaryFiles: ["supp_guide.md"],
    });
    assert.equal(plan1.readyToBuild, false);
    assert.equal(plan1.missingFigures.length, 1);
    assert.equal(plan1.missingFigures[0].ref, "figs/missing_arch");
    assert(plan1.missingStyles.some((s) => s.name === "cvpr.sty"));
    assert(plan1.missingStyles.some((s) => s.name === "ieeenat_fullname.bst"));
    assert(plan1.missingStyles.some((s) => s.name === "nonexistent_custom_pkg_b13.sty"));
    assert.equal(plan1.bblStatus.status, "missing");
    assert.equal(plan1.bblStatus.expectedFile, "main.bbl");

    // Outbound exclusions include backup, reference_corpus, internal_config, diff_artifact, private notes
    const reasons = new Set(plan1.excludedItems.map((e) => e.reason));
    assert(reasons.has("reference_corpus"));
    assert(reasons.has("backup"));
    assert(reasons.has("internal_config"));
    assert(reasons.has("diff_artifact"));
    assert(reasons.has("private_or_unreferenced_file"));
    assert(
      !plan1.includedFiles.some((f) => /corpora|backups|notes\.md|private_ideas|paper_diff/.test(f.relPath)),
    );

    // Pseudonym & GitHub handle in supplementary file caught; comment in main.tex stripped so not leaked in source_bundle
    assert(
      plan1.anonymityAudit.findings.some(
        (f) => f.surface === "attachments" && f.matchedTerm === "dr_cipher_99",
      ),
    );
    assert(
      plan1.anonymityAudit.findings.some(
        (f) => f.surface === "attachments" && f.matchedTerm.includes("shadowfox_dev"),
      ),
    );

    // Raw PDF dictionary inspection catches metadata pseudonym, link handle, sticky-note /T author, and embedded file
    const syntheticPdf = write(
      root,
      "synthetic.pdf",
      [
        "%PDF-1.4",
        "1 0 obj << /Author (ShadowFoxAlias) /Keywords (dr_cipher_99) >> endobj",
        "2 0 obj << /Subtype /Link /A << /S /URI /URI (https://github.com/cipher_handle/secret) >> >> endobj",
        "3 0 obj << /Subtype /Text /T (PseudonymReviewer42) /Contents (note) >> endobj",
        "4 0 obj << /Type /Filespec /F (ShadowFoxLab_raw.csv) >> endobj",
        "%%EOF",
      ].join("\n"),
    );
    const pdfAudit = await auditPdfAnonymitySurfaces({
      pdfAbsPath: syntheticPdf,
      pdfLabel: "synthetic.pdf",
      watchTerms: ["ShadowFoxLab", "dr_cipher_99"],
    });
    const surfaces = new Set(pdfAudit.findings.map((f) => f.surface));
    assert(surfaces.has("pdf_metadata"));
    assert(surfaces.has("pdf_links"));
    assert(surfaces.has("attachments"));
  },
);
await check(
  "MATERIALS-AI-B14",
  "投稿材料清单精准定位缺失独立文件，禁止凭日志自动填报“所有作者同意”或“未使用 AI”，支持补登记外部工具、作者确认、差异预演与备份恢复",
  () => {
    const root = dir("materials-b14");
    write(root, "main.tex", simple("\\title{Multi-Center MRI Segmentation}\nMain manuscript content."));

    // 1. Even with zero local AI logs, neither allAuthorsApproved nor no_ai_used is pre-filled; MedIA missing standalone files located
    const initRep = inspectSubmissionMaterials({
      paperDir: root,
      workspaceId: "ws-clean-zero-logs",
      journalId: "elsevier-media",
      stage: "initial",
    });
    assert.equal(initRep.allRequiredReady, false);
    assert.equal(initRep.state.allAuthorsApproved.status, "unconfirmed");
    assert.equal(initRep.state.aiDeclaration.choice, "unselected");
    assert.equal(initRep.state.aiDeclaration.confirmedByAuthor, false);

    const missingIds = initRep.missingRequiredFiles.map((m) => m.itemId);
    assert(missingIds.includes("cover_letter"));
    assert(missingIds.includes("highlights"));
    assert(missingIds.includes("significance_statement"));
    assert(missingIds.includes("graphical_abstract"));
    for (const m of initRep.missingRequiredFiles) {
      assert.equal(m.expectedSearchDir, "./");
      assert(m.expectedFilePattern.length > 3);
    }

    // 2. Rejects autoFillFromSystemLogs, signer-less confirmations, and unselected AI confirmations
    assert.throws(
      () => saveSubmissionMaterialsState({ paperDir: root, autoFillFromSystemLogs: true }),
      status(422),
    );
    assert.throws(
      () =>
        saveSubmissionMaterialsState({
          paperDir: root,
          confirmAllAuthorsApproved: { confirmed: true, confirmedByName: "" },
        }),
      status(422),
    );
    assert.throws(
      () =>
        saveSubmissionMaterialsState({
          paperDir: root,
          updateAiDeclaration: { choice: "unselected", confirmedByAuthor: true, confirmedByName: "Dr. Lin" },
        }),
      status(422),
    );

    // 3. PreviewOnly produces diff without writing to disk
    const preview = saveSubmissionMaterialsState({
      paperDir: root,
      previewOnly: true,
      competingInterestsText: "The authors declare no competing interests.",
    });
    assert.equal(preview.previewOnly, true);
    assert(preview.changedFields.includes("competingInterestsText"));
    assert.equal(fs.existsSync(path.join(root, ".paper-assistant/submission-materials.json")), false);

    // 4. Register external AI tool -> blocks claiming "no_ai_used" -> requires "used_ai_disclosed" + author confirmation
    const saved1 = saveSubmissionMaterialsState({
      paperDir: root,
      authors: [
        {
          name: "Dr. Lin",
          affiliation: "Dept. of Radiology",
          isCorresponding: true,
          creditRoles: ["Conceptualization", "Writing - original draft"],
        },
        {
          name: "Dr. Patel",
          affiliation: "Dept. of CS",
          creditRoles: ["Methodology", "Validation"],
        },
      ],
      competingInterestsText: "The authors declare no competing interests.",
      addExternalAiTool: {
        toolName: "Claude Web",
        modelOrVersion: "3.7 Sonnet",
        usagePurpose: "grammar_polish",
        sectionsAffected: "Abstract, Introduction",
        humanVerificationNote: "Verified all numbers and citations unchanged.",
      },
      confirmAllAuthorsApproved: {
        confirmed: true,
        confirmedByName: "Dr. Lin",
        note: "Email confirmations archived.",
      },
    });
    assert.equal(saved1.state.externalAiTools.length, 1);

    // Claiming no_ai_used while external tool is registered must fail (422)
    assert.throws(
      () =>
        saveSubmissionMaterialsState({
          paperDir: root,
          updateAiDeclaration: {
            choice: "no_ai_used",
            confirmedByAuthor: true,
            confirmedByName: "Dr. Lin",
          },
        }),
      status(422),
    );

    const saved2 = saveSubmissionMaterialsState({
      paperDir: root,
      ifUpdatedAt: saved1.state.updatedAt,
      updateAiDeclaration: {
        choice: "used_ai_disclosed",
        confirmedByAuthor: true,
        confirmedByName: "Dr. Lin",
      },
    });
    assert.equal(saved2.state.aiDeclaration.confirmedByAuthor, true);

    // Stale ifUpdatedAt rejected (409)
    assert.throws(
      () =>
        saveSubmissionMaterialsState({
          paperDir: root,
          ifUpdatedAt: saved1.state.updatedAt,
          fundingStatementText: "stale",
        }),
      status(409),
    );

    // Adding another external AI tool invalidates prior confirmation until re-confirmed by author
    const saved3 = saveSubmissionMaterialsState({
      paperDir: root,
      ifUpdatedAt: saved2.state.updatedAt,
      addExternalAiTool: {
        toolName: "Grammarly",
        usagePurpose: "grammar_polish",
      },
    });
    assert.equal(saved3.state.aiDeclaration.confirmedByAuthor, false);

    // Restore .bak recovers saved2 confirmed state, then supply standalone files -> allRequiredReady === true
    const restored = restoreSubmissionMaterialsFromBackup(root);
    assert.equal(restored.state.aiDeclaration.confirmedByAuthor, true);
    assert.equal(restored.state.externalAiTools.length, 1);

    write(root, "cover_letter.md", "Dear Editor,\nWe submit our manuscript.\n");
    write(
      root,
      "highlights.txt",
      "- Multi-center MRI validation.\n- Calibrated uncertainty estimation.\n- Open evaluation protocol.\n",
    );
    write(root, "significance.md", "Addresses clinical workflow bottleneck.\n");
    write(root, "graphical_abstract.pdf", "%PDF-1.4 stub");

    const finalRep = inspectSubmissionMaterials({
      paperDir: root,
      workspaceId: "ws-clean-zero-logs",
      journalId: "elsevier-media",
      stage: "initial",
    });
    assert.equal(finalRep.missingRequiredFiles.length, 0);
    assert.equal(finalRep.pendingHumanConfirmations.length, 0);
    assert.equal(finalRep.allRequiredReady, true);
    assert(finalRep.suggestedAiDisclosureDraft.includes("Claude Web"));
  },
);
await check(
  "REVISION-SYNC-B15",
  "返修意见保留决定信原文并拆分子问题，双问题只答一半拒绝结束，支持无改动附理由，重排后旧位置失效，清稿/标记稿/回复信从同一快照同步导出",
  async () => {
    const root = dir("revision-b15");
    const baseLines = [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\section{Results}",
      "\\parev[R2.1a]{Error bars denote 95\\% confidence intervals across n=24 subjects.}",
      "External cohort validation on Dataset-B achieved an AUC of 0.93.",
      "\\end{document}",
      "",
    ];
    write(root, "main.tex", baseLines.join("\n"));

    const rawLetter = [
      "Dear Authors,",
      "Reviewer #1:",
      "1. Why did you not evaluate legacy 2D U-Net from 2015?",
      "Reviewer #2:",
      "1. 请说明误差棒含义，并补充外部验证。",
    ].join("\n");

    const imp = importRevisionDecisionLetter({
      paperDir: root,
      round: 1,
      decisionType: "major_revision",
      rawDecisionLetter: rawLetter,
    });
    assert.equal(imp.roundRecord.rawDecisionLetter, rawLetter);
    assert.equal(imp.roundRecord.comments.length, 2);
    const r1 = imp.roundRecord.comments[0];
    const r2 = imp.roundRecord.comments[1];
    assert.equal(r2.commentId, "R2.1");
    assert.equal(r2.subQuestions.length, 2);
    assert.equal(r2.subQuestions[0].subId, "R2.1a");
    assert.equal(r2.subQuestions[1].subId, "R2.1b");

    // 1. No-change-with-reason requires non-empty reason
    await assert.rejects(
      bindAndSaveRevisionItem({
        paperDir: root,
        commentId: r1.commentId,
        subId: "R1.1a",
        resolutionMode: "no_change_with_reason",
        authorReply: "We respectfully keep the 3D benchmark scope.",
        noChangeReason: "",
        status: "resolved",
      }),
      status(422),
    );
    await bindAndSaveRevisionItem({
      paperDir: root,
      commentId: r1.commentId,
      subId: "R1.1a",
      resolutionMode: "no_change_with_reason",
      authorReply: "We respectfully keep the 3D volumetric benchmark scope.",
      noChangeReason:
        "2D slice-only models omit inter-slice volumetric topology and were compared in prior survey.",
      status: "resolved",
      closeParentComment: true,
    });

    // 2. Answering ONLY HALF of dual-question R2.1 (R2.1a resolved, R2.1b still open) CANNOT close R2.1 or export triplet!
    await bindAndSaveRevisionItem({
      paperDir: root,
      commentId: "R2.1",
      subId: "R2.1a",
      assignee: "Alice",
      resolutionMode: "manuscript_change",
      changeSummary: "Clarified 95% CI and sample size n=24.",
      authorReply: "We clarified that error bars represent 95% CIs across n=24 subjects.",
      bindEvidence: {
        texFile: "main.tex",
        anchorSnippet: "\\parev[R2.1a]{Error bars denote 95\\% confidence intervals across n=24 subjects.}",
        sectionOrLabel: "Sec. Results",
      },
      status: "resolved",
    });

    await assert.rejects(
      bindAndSaveRevisionItem({
        paperDir: root,
        commentId: "R2.1",
        closeParentComment: true,
      }),
      status(422),
    );
    await assert.rejects(exportSynchronizedRevisionTriplet({ paperDir: root }), status(422));

    const halfInsp = await inspectRevisionTracker({ paperDir: root });
    assert.equal(
      halfInsp.currentRound?.comments.find((c) => c.commentId === "R2.1")?.effectiveStatus,
      "partial",
    );

    // 3. Complete R2.1b -> now R2.1 can close!
    const afterFull = await bindAndSaveRevisionItem({
      paperDir: root,
      commentId: "R2.1",
      subId: "R2.1b",
      assignee: "Bob",
      resolutionMode: "manuscript_change",
      changeSummary: "Added external cohort Dataset-B evaluation.",
      authorReply: "We added external validation on Dataset-B achieving 0.93 AUC.",
      bindEvidence: {
        texFile: "main.tex",
        anchorSnippet: "External cohort validation on Dataset-B achieved an AUC of 0.93.",
        sectionOrLabel: "Sec. Results",
      },
      status: "resolved",
      closeParentComment: true,
    });
    assert.equal(afterFull.inspection.currentRound?.summary.readyForTripletExport, true);

    // Stale ifUpdatedAt rejected (409)
    await assert.rejects(
      bindAndSaveRevisionItem({
        paperDir: root,
        ifUpdatedAt: 1,
        commentId: "R2.1",
        subId: "R2.1b",
        assignee: "Stale",
      }),
      status(409),
    );

    // 4. Reflow manuscript by inserting 3 lines above Results -> old line numbers immediately become stale and block export!
    write(
      root,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\section{Introduction}",
        "Added introductory context line 1.",
        "Added introductory context line 2.",
        ...baseLines.slice(2),
      ].join("\n"),
    );

    const reflowInsp = await inspectRevisionTracker({ paperDir: root });
    assert.equal(reflowInsp.currentRound?.summary.staleSubQuestions, 2);
    assert.equal(reflowInsp.currentRound?.summary.readyForTripletExport, false);
    await assert.rejects(exportSynchronizedRevisionTriplet({ paperDir: root }), status(422));

    // Resync updates line numbers cleanly (L4 -> L7, L5 -> L8)
    const resynced = await resyncStaleRevisionLocations({ paperDir: root });
    assert.equal(resynced.resyncedCount, 2);
    assert.equal(resynced.inspection.currentRound?.summary.readyForTripletExport, true);

    // 5. Synchronized 3-artifact export from the exact same frozen snapshot
    const triplet = await exportSynchronizedRevisionTriplet({ paperDir: root });
    assert.equal(triplet.deliverable, true);
    assert.equal(triplet.clean.sourceSnapshotHash, triplet.sourceSnapshotHash);
    assert.equal(triplet.marked.sourceSnapshotHash, triplet.sourceSnapshotHash);
    assert.equal(triplet.responseLetter.sourceSnapshotHash, triplet.sourceSnapshotHash);

    const cleanTex = fs.readFileSync(triplet.clean.entryTexAbs, "utf8");
    const markedTex = fs.readFileSync(triplet.marked.entryTexAbs, "utf8");
    const respMd = fs.readFileSync(triplet.responseLetter.markdownAbs, "utf8");
    assert(!cleanTex.includes("\\parev"));
    assert(cleanTex.includes("Error bars denote 95\\% confidence intervals across n=24 subjects."));
    assert(markedTex.includes("\\parev[R2.1a]"));
    assert(markedTex.includes("\\parev[R2.1b]"));
    assert(respMd.includes(triplet.sourceSnapshotHash));
    assert(respMd.includes("main.tex:L7"));
    assert(respMd.includes("main.tex:L8"));
    assert(respMd.includes("2D slice-only models omit inter-slice volumetric topology"));
    assert.equal(imp.roundRecord.rawDecisionLetter, rawLetter);

    // Backup restore check
    const bakRestored = restoreRevisionTrackerFromBackup(root);
    assert(bakRestored.store.rounds.length === 1);
  },
);
await check(
  "EVIDENCE-B11",
  "一句话对应一处参考库原文页/表/段落，区分摘要/节选/指定原文，可打开原页，DOI更新与PDF替换触发复核，接入撤稿/更正/关注声明，无证据绝不标为已证实，并验证单盲期刊默认无需匿名包",
  async () => {
    const root = dir("evidence-b11");
    const claimSentence =
      "Prior multi-center MRI studies reported 0.91 Dice on adult cohorts \\cite{smith2025}.";
    write(
      root,
      "main.tex",
      [
        "\\documentclass[journal]{IEEEtran}",
        "\\author{Alice Realname}",
        "\\begin{document}",
        "\\section{Introduction}",
        claimSentence,
        "\\end{document}",
        "",
      ].join("\n"),
    );

    // Bonus verification: single-blind IEEE TMI does NOT default to anonymousMode or fail on real \author
    const tmiPlan = await planSubmissionBundle({ paperDir: root, journalId: "ieee-tmi", stage: "initial" });
    assert.equal(tmiPlan.anonymityPolicy.reviewModel, "single_blind");
    assert.equal(tmiPlan.anonymityPolicy.required, false);
    assert.equal(tmiPlan.anonymousMode, false);
    assert.equal(tmiPlan.anonymityAudit.findings.length, 0);

    // 1. No evidence bound -> unlinked cited sentence & empty claim MUST NEVER be marked substantiated
    const initLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(initLedger.unlinkedCitedSentences.length, 1);
    assert.equal(initLedger.summary.substantiatedCount, 0);

    const bareClaim = saveClaimEvidenceBinding({
      paperDir: root,
      texFile: "main.tex",
      claimSnippet: claimSentence,
    });
    const bareLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(bareLedger.claims[0].verdict, "unsupported_no_evidence");
    assert.equal(bareLedger.claims[0].canMarkClaimSubstantiated, false);

    // 2. Corpus item with abstract only (no full-text PDF) rejects verified_source_location, accepts abstract_only (still NOT substantiated!)
    const corpusIndexPath = path.join(root, "corpora", "index.json");
    fs.mkdirSync(path.join(root, "corpora", "domain", "uploaded"), { recursive: true });
    const absOnlyId = "corp-abs-only";
    const fullPdfId = "corp-full-pdf";
    const pdfRel = "corpora/domain/uploaded/smith2025.pdf";
    const pdfAbs = path.join(root, pdfRel);
    fs.writeFileSync(pdfAbs, "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n");

    const writeCorpusIndex = (doiVal) =>
      fs.writeFileSync(
        corpusIndexPath,
        JSON.stringify(
          {
            version: 2,
            updatedAt: Date.now(),
            items: [
              {
                id: absOnlyId,
                track: "domain",
                source: "crawled",
                title: "Abstract Only Study",
                authors: "Lee, A.",
                year: 2024,
                venue: "IEEE TMI",
                doi: "10.1000/abs.1",
                fullTextStatus: "unavailable",
                abstract: "Abstract reports preliminary Dice of 0.89.",
                textExcerpt: "",
                colorPaletteHex: [],
                bibtex: "@article{lee2024,title={Abstract Only Study},author={Lee},year={2024}}",
                addedAt: Date.now(),
              },
              {
                id: fullPdfId,
                track: "domain",
                source: "uploaded",
                title: "Multi-Center Adult MRI Segmentation",
                authors: "Smith, J.",
                year: 2025,
                venue: "MedIA",
                doi: doiVal,
                localFileRel: pdfRel,
                fullTextStatus: "available",
                abstract: "Adult 3T MRI benchmark.",
                textExcerpt: "Table 2 shows 0.91 Dice across 4 adult hospitals.",
                colorPaletteHex: [],
                bibtex:
                  "@article{smith2025,title={Multi-Center Adult MRI Segmentation},author={Smith},year={2025}}",
                addedAt: Date.now(),
              },
            ],
          },
          null,
          2,
        ),
      );
    writeCorpusIndex("10.1000/smith.v1");

    assert.throws(
      () =>
        saveClaimEvidenceBinding({
          paperDir: root,
          claimId: bareClaim.claimId,
          texFile: "main.tex",
          claimSnippet: claimSentence,
          addEvidence: {
            corpusItemId: absOnlyId,
            evidenceLevel: "verified_source_location",
            targetKind: "page",
            pageNumber: 2,
            quotedPassage: "0.89 Dice",
            supportDirection: "supports",
          },
        }),
      status(422),
    );

    const absBound = saveClaimEvidenceBinding({
      paperDir: root,
      ifUpdatedAt: bareClaim.updatedAt,
      claimId: bareClaim.claimId,
      texFile: "main.tex",
      claimSnippet: claimSentence,
      addEvidence: {
        corpusItemId: absOnlyId,
        evidenceLevel: "abstract_only",
        targetKind: "paragraph",
        quotedPassage: "Abstract reports preliminary Dice of 0.89.",
        supportDirection: "supports",
        applicabilityCondition: "仅摘要概述，未核对正文方法与样本量",
      },
    });
    const absLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(absLedger.claims[0].verdict, "abstract_or_excerpt_only");
    assert.equal(absLedger.claims[0].canMarkClaimSubstantiated, false);

    // 3. Bind verified_source_location to full PDF page 2 -> substantiated & author can open exact page!
    const pagesReport = await inspectCorpusSourcePages({ paperDir: root, corpusItemId: fullPdfId });
    assert.equal(pagesReport.hasLocalPdf, true);
    assert(pagesReport.pages[0].openPageUrl.includes("/api/corpora/pdf?path="));

    const srcBound = saveClaimEvidenceBinding({
      paperDir: root,
      ifUpdatedAt: absBound.updatedAt,
      claimId: bareClaim.claimId,
      texFile: "main.tex",
      claimSnippet: claimSentence,
      addEvidence: {
        corpusItemId: fullPdfId,
        evidenceLevel: "verified_source_location",
        targetKind: "table",
        pageNumber: 2,
        tableOrSectionRef: "Table 2",
        quotedPassage: "Table 2 reports 0.91 Dice across n=410 adult 3T MRI scans.",
        supportDirection: "supports",
        applicabilityCondition: "仅适用于 3T 成年脑部 MRI，未含儿科队列",
      },
    });
    const okLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(okLedger.claims[0].verdict, "verified_source_supported");
    assert.equal(okLedger.claims[0].canMarkClaimSubstantiated, true);
    const fullEv = okLedger.claims[0].evidences.find((e) => e.corpusItemId === fullPdfId);
    assert.equal(fullEv?.canOpenOriginalPage, true);
    assert(fullEv?.openPageUrl?.endsWith("#page=2"));

    // 4. Updating DOI in corpus triggers needs_re_review immediately!
    writeCorpusIndex("10.1000/smith.v2-updated");
    const doiChangedLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(doiChangedLedger.claims[0].verdict, "needs_re_review");
    assert.equal(doiChangedLedger.claims[0].canMarkClaimSubstantiated, false);
    assert(doiChangedLedger.claims[0].reReviewReasons.some((r) => r.includes("DOI 已更新")));

    // 5. Replacing PDF bytes ALSO triggers needs_re_review; confirmReReview refreshes snapshot
    writeCorpusIndex("10.1000/smith.v1");
    fs.writeFileSync(
      pdfAbs,
      "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n% replaced pdf\n%%EOF\n",
    );
    const pdfChangedLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(pdfChangedLedger.claims[0].verdict, "needs_re_review");
    assert(pdfChangedLedger.claims[0].reReviewReasons.some((r) => r.includes("PDF 文件已替换")));

    const reconfirmed = saveClaimEvidenceBinding({
      paperDir: root,
      ifUpdatedAt: srcBound.updatedAt,
      claimId: bareClaim.claimId,
      texFile: "main.tex",
      claimSnippet: claimSentence,
      confirmReReviewEvidenceId: fullEv.evidenceId,
    });
    assert.equal(
      inspectClaimEvidenceLedger({ paperDir: root }).claims[0].verdict,
      "verified_source_supported",
    );

    // Stale ifUpdatedAt rejected (409) & .bak backup restore works
    assert.throws(
      () =>
        saveClaimEvidenceBinding({
          paperDir: root,
          ifUpdatedAt: 1,
          claimId: bareClaim.claimId,
          texFile: "main.tex",
          claimSnippet: claimSentence,
        }),
      status(409),
    );
    const bakRestored = restoreClaimEvidenceFromBackup(root);
    assert.equal(bakRestored.store.claims.length, 1);

    // 6. Correction notice -> needs_re_review; Expression of Concern / Retraction -> publication_alert_blocked!
    recordPublicationNotice(root, {
      doi: "10.1000/smith.v1",
      title: "Multi-Center Adult MRI Segmentation",
      kind: "corrected",
      source: "Crossref (correction/erratum)",
      detail: "Table 2 corrected cohort size.",
    });
    assert.equal(inspectClaimEvidenceLedger({ paperDir: root }).claims[0].verdict, "needs_re_review");

    recordPublicationNotice(root, {
      doi: "10.1000/smith.v1",
      title: "Multi-Center Adult MRI Segmentation",
      kind: "expression_of_concern",
      source: "Crossref (expression of concern)",
      detail: "Editorial Expression of Concern issued.",
    });
    const blockedLedger = inspectClaimEvidenceLedger({ paperDir: root });
    assert.equal(blockedLedger.claims[0].verdict, "publication_alert_blocked");
    assert.equal(blockedLedger.claims[0].canMarkClaimSubstantiated, false);
    assert(blockedLedger.claims[0].publicationAlerts.some((a) => a.kind === "expression_of_concern"));
    assert(reconfirmed.updatedAt > 0);
  },
);
save("extended-results");
