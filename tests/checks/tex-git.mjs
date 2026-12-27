import { dir, write, read, git, simple, save, log } from "./common.mjs";
import path from "node:path";
import fs from "node:fs";
const {
  initPaperGitRepo,
  commitPaperVersion,
  restorePaperFromGitRevision,
  generateGitLatexDiffFile,
  getPaperGitOverview,
} = await import("./dist/ui/gitVersion.js");
const { compileLatex } = await import("./dist/tools/compileLatex.js");
const { runLatexDiff } = await import("./dist/tools/latexDiff.js");
const { extractPdfLayout, renderPdfPagePng } = await import("./dist/ui/pdfInteractive.js");
const { syncPreambleHighlightMacro } = await import("./dist/ui/revisionHighlight.js");
const { switchPaperToJournalTemplate } = await import("./dist/ui/templateManager.js");
const { loadPaperProjectConfig, updatePaperProjectConfig } = await import("./dist/ui/configManager.js");
const { addUploadedFilesToCorpus } = await import("./dist/ui/referenceCorpus.js");
const { generateJournalBooktabsLatex } = await import("./dist/ui/academicTools.js");
const { insertTableIntoManuscriptFile } = await import("./dist/ui/dataTraceability.js");
const { generateReproduciblePlot } = await import("./dist/ui/reproduciblePlots.js");
const { inspectCompiledPdfFigures, saveConfirmedFigureKind } =
  await import("./dist/ui/figureQualityCheck.js");
const { runSubmissionPreflight } = await import("./dist/ui/submissionPreflight.js");
const { planSubmissionBundle, buildAndVerifySubmissionBundle, rebuildPackageInCleanRoom } =
  await import("./dist/ui/submissionBundle.js");
const {
  importRevisionDecisionLetter,
  inspectRevisionTracker,
  bindAndSaveRevisionItem,
  resyncStaleRevisionLocations,
  exportSynchronizedRevisionTriplet,
} = await import("./dist/ui/revisionTracker.js");
const { inspectClaimEvidenceLedger, inspectCorpusSourcePages, saveClaimEvidenceBinding } =
  await import("./dist/ui/claimEvidence.js");
const { pdfSentences } = await import("./dist/ui/pdfReadingOrder.js");
const { makeSourceReader, locatePdfSource } = await import("./dist/ui/suggestionSource.js");
const { compareAcceptedVsProof } = await import("./dist/ui/proofAndArchive.js");
const { execFileSync } = await import("node:child_process");
const comp = async (texFile, engine = "pdflatex", useLatexmk = true) => {
  const r = await compileLatex({ texFile, engine, useLatexmk });
  return {
    ok: r.success,
    pdf: !!r.pdfPath,
    warningCount: r.warnings.length,
    errors: r.errors.slice(0, 2).map((e) => e.slice(0, 200)),
  };
};
const plain = dir("plain");
const tex = write(plain, "main.tex", simple("Audit Paper. Some text here."));
const good = await comp(tex);
log("compile_pdf", good);
if (good.ok) {
  const pdf = path.join(plain, "main.pdf");
  const layout = await extractPdfLayout(pdf);
  const png = await renderPdfPagePng(pdf, 1);
  log("preview", {
    pages: layout.pageCount,
    words: layout.pages[0]?.words?.length,
    firstText: layout.pages[0]?.fullText,
    pngSize: fs.statSync(png).size,
  });
  write(plain, "main.tex", simple("Bad revision \\NotDefinedXyz"));
  log("compile_failure", await comp(tex));
}
log("compile_xelatex", await comp(write(plain, "xe.tex", simple("Clean XeLaTeX.")), "xelatex"));
const cjkDir = dir("cjk-missing");
const cjkMixed = "We measured latency. 本文比较两种方法。结果见下文。";
const cjkPlainRes = await compileLatex({
  texFile: write(cjkDir, "plain.tex", simple(cjkMixed)),
  engine: "xelatex",
  useLatexmk: true,
});
const cjkControlRes = await compileLatex({
  texFile: write(
    cjkDir,
    "ctex.tex",
    [
      "\\documentclass[11pt]{article}",
      "\\usepackage{amsmath,graphicx,geometry}",
      "\\usepackage[UTF8,fontset=fandol]{ctex}",
      "\\begin{document}",
      cjkMixed,
      "\\end{document}",
      "",
    ].join("\n"),
  ),
  engine: "xelatex",
  useLatexmk: true,
});
log("cjk_missing", {
  plainSuccess: cjkPlainRes.success,
  plainDeliverable: cjkPlainRes.deliverable,
  plainMissingCount: cjkPlainRes.missingCharacters?.count ?? 0,
  plainWarnings: cjkPlainRes.warnings,
  plainHasSuggestion: Boolean(cjkPlainRes.missingCharacters?.suggestion?.includes("ctex")),
  controlSuccess: cjkControlRes.success,
  controlDeliverable: cjkControlRes.deliverable,
  controlMissingCount: cjkControlRes.missingCharacters?.count ?? 0,
  controlWarnings: cjkControlRes.warnings,
});
const multi = dir("highlight");
const main = write(multi, "main.tex", simple("\\input{intro}"));
write(multi, "intro.tex", "Hello. \\input{chunk}\n");
write(multi, "chunk.tex", "Text here.\n");
let before = await comp(main);
write(multi, "chunk.tex", "\\parev[R1]{New text here.}\n");
const sync = syncPreambleHighlightMacro(multi, {
  enabledInPdf: true,
  color: "RoyalBlue",
});
log("nested_parev", { before, sync, after: await comp(main) });
const migration = dir("migration");
const raw = [
  "\\documentclass{article}",
  "\\title{Testing}",
  "\\author{First Person}",
  "\\author{Second Person}",
  "\\newcommand{\\auditword}{%",
  "  CompleteMacro}",
  "\\begin{document}",
  "\\maketitle",
  "\\auditword",
  "\\end{document}",
  "",
].join("\n");
const from = write(migration, "main.tex", raw);
before = await comp(from);
const to = await switchPaperToJournalTemplate({
  paperDir: migration,
  workspaceId: "mig",
  paperName: "mig",
  entryTex: "main.tex",
  targetJournalId: "ieee-tmi",
  mode: "inplace",
  autoCompile: true,
  engine: "pdflatex",
});
log("migration", {
  before,
  switched: to.ok,
  backupHash: to.gitBackupHash || null,
  compiled: to.compileSuccess,
  errors: to.compileErrors?.map((e) => e.slice(0, 180)).slice(0, 2),
  afterConfig: loadPaperProjectConfig(migration).activeTemplateId,
  author2: read(migration, "main.tex").includes("Second Person"),
  completeMacro: read(migration, "main.tex").includes("CompleteMacro"),
  originalPreserved: read(migration, "main.tex") === raw,
});
const repo = dir("repo");
write(repo, "main.tex", simple("First version"));
write(repo, "figure.svg", "<svg>First</svg>");
updatePaperProjectConfig(repo, { mainTexFile: "main.tex" });
await addUploadedFilesToCorpus({
  paperDir: repo,
  track: "domain",
  files: [
    {
      name: "my-notes.txt",
      base64: Buffer.from("Dummy imported file\nFixture Authors").toString("base64"),
    },
  ],
});
let initial = await initPaperGitRepo(repo);
const tree = git(repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
log("initial_git_scope", {
  files: tree,
  initialCommit: !!initial.initialCommitHash,
});
const baseline = git(repo, "rev-parse", "HEAD");
write(repo, "main.tex", simple("Second version"));
write(repo, "figure.svg", "<svg>Second</svg>");
write(repo, "new-section.tex", "New file.\n");
const second = await commitPaperVersion({
  paperDir: repo,
  message: "Second",
  tag: "my-tag",
});
const diff = await generateGitLatexDiffFile({
  paperDir: repo,
  entryTex: "main.tex",
  baseRev: baseline,
  targetRev: second.hash,
});
log("gitdiff_plain", {
  success: diff.success,
  hasDiff: diff.success && read(repo, "paper_diff.tex").includes("DIFadd"),
  errors: diff.success ? undefined : diff.message.slice(0, 240),
});
const restored = await restorePaperFromGitRevision({
  paperDir: repo,
  revision: baseline,
});
log("git_restore", {
  restored: restored.restoredFiles,
  extraFileRemains: fs.existsSync(path.join(repo, "new-section.tex")),
  restoredFigure: read(repo, "figure.svg"),
  main: read(repo, "main.tex").includes("First"),
  staged: git(repo, "diff", "--cached", "--name-only").split("\n"),
});
const cn = dir("cn-repo");
git(cn, "init", "-q");
git(cn, "config", "core.quotePath", "true");
write(cn, "主稿.tex", simple("First"));
git(cn, "add", ".");
git(cn, "commit", "-q", "-m", "one");
write(cn, "主稿.tex", simple("Second"));
let overview = await getPaperGitOverview(cn);
const chndiff = await generateGitLatexDiffFile({
  paperDir: cn,
  entryTex: "主稿.tex",
  targetRev: "WORKTREE",
});
log("gitdiff_zh", {
  dirty: overview.dirtyFiles,
  success: chndiff.success,
  error: chndiff.success ? undefined : chndiff.message.slice(0, 200),
});
const d = dir("diff-collision");
const old = write(d, "v1.tex", simple("One")),
  newer = write(d, "v2.tex", simple("Two"));
const collision = await runLatexDiff({
  oldTexFile: old,
  newTexFile: newer,
  outputTexFile: newer,
});
log("diff_collision", {
  ok: collision.success,
  v2Protected: read(d, "v2.tex") === simple("Two"),
});
// The parent repo case also checks that a staged sibling is left as it was.
async function gitScopeCase(name, parent, earlyInit, explicitIgnore) {
  const root = dir("scope-" + name);
  const paper = parent ? path.join(root, "paper") : root;
  write(paper, "main.tex", simple("Initial"));
  if (parent) {
    git(root, "init", "-q");
    write(root, "sibling.md", "baseline");
    git(root, "add", "--", "paper", "sibling.md");
    git(root, "commit", "-q", "-m", "baseline");
    write(root, "sibling.md", "staged");
    git(root, "add", "--", "sibling.md");
    write(root, "sibling.md", "working tree");
  }
  if (explicitIgnore) write(paper, ".gitignore", "corpora/\n.paper-assistant/\n");
  if (earlyInit) await initPaperGitRepo(paper);
  updatePaperProjectConfig(paper, { mainTexFile: "main.tex" });
  await addUploadedFilesToCorpus({
    paperDir: paper,
    track: "domain",
    files: [
      {
        name: "my-notes.txt",
        base64: Buffer.from("Public synthetic test text").toString("base64"),
      },
    ],
  });
  write(paper, "main.tex", simple("Updated"));
  if (!parent && !earlyInit) await initPaperGitRepo(paper);
  else await commitPaperVersion({ paperDir: paper, message: "snapshot" });
  const files = git(root, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
  return {
    ignoreFile: fs.existsSync(path.join(paper, ".gitignore")),
    corpusTracked: files.some((f) => f.startsWith("corpora/") || f.startsWith("paper/corpora/")),
    configTracked: files.some((f) => f.includes(".paper-assistant/")),
    paperRecorded: git(root, "show", "HEAD:" + (parent ? "paper/" : "") + "main.tex").includes("Updated"),
    ...(parent
      ? {
          siblingUnchanged:
            git(root, "show", "HEAD:sibling.md") === "baseline" &&
            git(root, "show", ":sibling.md") === "staged" &&
            read(root, "sibling.md") === "working tree",
        }
      : {}),
  };
}
const scopeCases = {};
for (const params of [
  ["importThenInit", false, false, false],
  ["initThenImport", false, true, false],
  ["ignoreThenImportThenInit", false, false, true],
  ["parentRepo", true, false, false],
  ["parentWithIgnore", true, false, true],
]) {
  scopeCases[params[0]] = await gitScopeCase(...params);
}
log("scope_matrix", scopeCases);

// B07: Brand-new plain article with two inserted tables (including 6-col resizebox) -> unique labels, non-duplicated packages, compiles cleanly
const tblArticleDir = dir("two-tables-article");
const bareArticlePath = write(
  tblArticleDir,
  "main.tex",
  [
    "\\documentclass{article}",
    "\\begin{document}",
    "Quantitative results below.",
    "\\end{document}",
    "",
  ].join("\n"),
);
const smallTbl = generateJournalBooktabsLatex({
  paperDir: tblArticleDir,
  rawDataText: "Method,AUC,F1\nBaseline,0.88,0.84\nOurs,0.94,0.91\n",
  label: "tab:comparison",
});
const wideTbl = generateJournalBooktabsLatex({
  paperDir: tblArticleDir,
  rawDataText: "Method,M1,M2,M3,M4,M5\nBaseline,0.81,0.82,0.83,0.84,0.85\nOurs,0.91,0.92,0.93,0.94,0.95\n",
  label: "tab:comparison",
});
const tIns1 = insertTableIntoManuscriptFile({
  paperDir: tblArticleDir,
  targetTexFile: "main.tex",
  tableLatex: smallTbl.latexTable,
});
const tIns2 = insertTableIntoManuscriptFile({
  paperDir: tblArticleDir,
  targetTexFile: "main.tex",
  tableLatex: wideTbl.latexTable,
});
const finalTblTex = read(tblArticleDir, "main.tex");
const tblCompile = await comp(bareArticlePath);
log("two_tables_b07", {
  compiled: tblCompile.ok,
  errors: tblCompile.errors,
  label1: tIns1.finalLabel,
  label2: tIns2.finalLabel,
  booktabsCount: finalTblTex.match(/\bbooktabs\b/g)?.length ?? 0,
  graphicxCount: finalTblTex.match(/\bgraphicx\b/g)?.length ?? 0,
});

// B08: Pure-Node vector PDF plot compiles directly in pdflatex without Adobe Illustrator or Inkscape
const plotTexDir = dir("plot-compile-b08");
write(
  plotTexDir,
  "data/curve.csv",
  "Epoch,Group,AUC\n1,Baseline,0.74\n2,Baseline,0.81\n1,Ours,0.80\n2,Ours,0.92\n",
);
const genPlot = generateReproduciblePlot({
  paperDir: plotTexDir,
  fileRelPath: "data/curve.csv",
  plotType: "line",
  figureBaseName: "auc_curve",
  xCol: "Epoch",
  yCol: "AUC",
  groupCol: "Group",
});
const plotTexPath = write(plotTexDir, "main.tex", simple("Plot test. See Fig.~\\ref{fig:auc_curve}."));
insertTableIntoManuscriptFile({
  paperDir: plotTexDir,
  targetTexFile: "main.tex",
  tableLatex: genPlot.latexSnippet,
});
const plotCompile = await comp(plotTexPath, "xelatex");
log("plot_compile_b08", {
  compiled: plotCompile.ok,
  errors: plotCompile.errors,
  pdfExists: fs.existsSync(path.join(plotTexDir, genPlot.pdfRelPath)),
});

// B10: 400px fixture placed at 25mm (406 ppi, 1a) and 100mm (102 ppi, 1b) -> page & panel located, human kind confirmation gates rule, rescaling recomputes PPI
const ppiDir = dir("fig-ppi-b10");
const fixturePng = execFileSync("kpsewhich", ["example-image-a.png"], {
  encoding: "utf8",
  windowsHide: true,
}).trim();
fs.copyFileSync(fixturePng, path.join(ppiDir, "small.png"));
fs.copyFileSync(fixturePng, path.join(ppiDir, "large.png"));
const makePanelsTex = (largeWidthMm) =>
  [
    "\\documentclass[11pt]{article}",
    "\\usepackage{graphicx,subcaption,geometry}",
    "\\geometry{margin=1in}",
    "\\begin{document}",
    "See Figure~\\ref{fig:both} and panel~\\ref{fig:large}.",
    "\\begin{figure}[h]\\centering",
    "\\begin{subfigure}{30mm}\\centering",
    "\\includegraphics[width=25mm]{small.png}\\caption{First panel.}\\label{fig:small}",
    "\\end{subfigure}\\hfill",
    "\\begin{subfigure}{105mm}\\centering",
    `\\includegraphics[width=${largeWidthMm}mm]{large.png}\\caption{Second panel.}\\label{fig:large}`,
    "\\end{subfigure}",
    "\\caption{Both panels.}\\label{fig:both}",
    "\\end{figure}",
    "\\end{document}",
    "",
  ].join("\n");
const ppiTexPath = write(ppiDir, "main.tex", makePanelsTex(100));
await comp(ppiTexPath, "xelatex");
const repUnconfirmed = await inspectCompiledPdfFigures({ paperDir: ppiDir });
saveConfirmedFigureKind({ paperDir: ppiDir, figureKey: "small.png", figureKind: "photo" });
saveConfirmedFigureKind({ paperDir: ppiDir, figureKey: "large.png", figureKind: "photo" });
const repPhoto = await inspectCompiledPdfFigures({ paperDir: ppiDir });
saveConfirmedFigureKind({ paperDir: ppiDir, figureKey: "small.png", figureKind: "line_art" });
const repLineArt = await inspectCompiledPdfFigures({ paperDir: ppiDir });
saveConfirmedFigureKind({ paperDir: ppiDir, figureKey: "small.png", figureKind: "photo" });
write(ppiDir, "main.tex", makePanelsTex(30));
await comp(ppiTexPath, "xelatex");
const repRescaled = await inspectCompiledPdfFigures({ paperDir: ppiDir });
log("fig_check_b10", {
  unconfirmedStatus: repUnconfirmed.overallStatus,
  placementsInitial: repUnconfirmed.rasterPlacements.map((r) => ({
    page: r.page,
    panelId: r.panelId,
    path: r.matchedFigurePath,
    ppi: r.effectivePpi,
    status: r.status,
  })),
  photoStatuses: repPhoto.rasterPlacements.map((r) => r.status),
  lineArtSmallStatus: repLineArt.rasterPlacements[0]?.status,
  rescaledLargePpi: repRescaled.rasterPlacements[1]?.effectivePpi,
  rescaledOverall: repRescaled.overallStatus,
  fontsEmbedded: repRescaled.fontsSummary.embeddedAll && repRescaled.fontsSummary.totalFonts > 0,
});

// B12: Compiled PDF page boundary & template loading guard (cannot show allPassed when template unloaded or main/references boundary unclear)
const pfDir = dir("preflight-pdf-b12");
write(
  pfDir,
  "cvpr.sty",
  "\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{cvpr}[2026/12/27 CVPR 2027 Test Stub]\n\\DeclareOption{review}{}\n\\ProcessOptions\\relax\n",
);
const makeCvprTex = ({ loadSty, refMode }) =>
  [
    "\\documentclass[10pt]{article}",
    ...(loadSty ? ["\\usepackage[review]{cvpr}"] : []),
    "\\title{Anonymous Vision Paper}",
    "\\author{Anonymous CVPR Submission}",
    "\\begin{document}",
    "\\maketitle",
    "\\begin{abstract}Anonymous abstract within word budget.\\end{abstract}",
    "\\section{Introduction}",
    "Main text body on page one.",
    "\\section*{LLM Usage Statement}",
    "The authors used a language model solely for grammar polishing of author-drafted text.",
    "\\newpage",
    refMode === "clean"
      ? "\\begin{thebibliography}{9}\n\\bibitem{r1} Prior Work, 2025.\n\\end{thebibliography}"
      : "\\section*{Unlabeled Notes}\nNo standard bibliography heading here.",
    "\\end{document}",
    "",
  ].join("\n");

const pfTex = write(pfDir, "main.tex", makeCvprTex({ loadSty: true, refMode: "unclear" }));
await comp(pfTex);
const pfUnclear = await runSubmissionPreflight({ paperDir: pfDir, journalId: "cvpr", stage: "initial" });

write(pfDir, "main.tex", makeCvprTex({ loadSty: false, refMode: "clean" }));
await comp(pfTex);
const pfNoTemplate = await runSubmissionPreflight({ paperDir: pfDir, journalId: "cvpr", stage: "initial" });

write(pfDir, "main.tex", makeCvprTex({ loadSty: true, refMode: "clean" }));
await comp(pfTex);
const pfClean = await runSubmissionPreflight({ paperDir: pfDir, journalId: "cvpr", stage: "initial" });

log("preflight_pdf_b12", {
  unclearAllPassed: pfUnclear.allPassed,
  unclearBoundary: pfUnclear.pageMetrics.boundaryConfidence,
  noTemplateAllPassed: pfNoTemplate.allPassed,
  noTemplateVerdict: pfNoTemplate.overallVerdict,
  cleanAllPassed: pfClean.allPassed,
  cleanVerdict: pfClean.overallVerdict,
  cleanBoundary: pfClean.pageMetrics.boundaryConfidence,
  cleanMainPages: pfClean.pageMetrics.mainTextPages,
  cleanRefPages: pfClean.pageMetrics.referencePages,
});

// B13: Frozen build manifest, PDF body pseudonym detection, private/corpus/backup exclusion, and clean-room rebuild AFTER removing original directory
const b13OrigDir = dir("bundle-orig-b13");
const b13OutDir = dir("bundle-external-out-b13");
write(b13OrigDir, "corpora/domain/secret_ref.pdf", "%PDF-1.4 do not ship");
write(b13OrigDir, "tmp/backups/tx1/main.tex", "backup tex");
write(b13OrigDir, "notes.md", "Private research diary");
write(b13OrigDir, "private_memo.txt", "Confidential memo");
write(
  b13OrigDir,
  "cvpr.sty",
  "\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{cvpr}[2026/12/27 CVPR Stub]\n\\DeclareOption{review}{}\n\\ProcessOptions\\relax\n",
);
write(b13OrigDir, "data/pts.csv", "Step,Group,Score\n1,A,0.82\n2,A,0.91\n");
generateReproduciblePlot({
  paperDir: b13OrigDir,
  fileRelPath: "data/pts.csv",
  plotType: "line",
  figureBaseName: "b13_curve",
  xCol: "Step",
  yCol: "Score",
  groupCol: "Group",
});
write(
  b13OrigDir,
  "refs.bib",
  "@article{anon2025,\n  title={Prior Study},\n  author={Doe, Jane},\n  year={2025}\n}\n",
);
write(
  b13OrigDir,
  "main.bbl",
  "\\begin{thebibliography}{1}\n\\bibitem{anon2025} J. Doe, Prior Study, 2025.\n\\end{thebibliography}\n",
);
write(
  b13OrigDir,
  "sections/method.tex",
  "% Private comment with pseudonym NebulaFoxLab\nOur method converges reliably as shown in Fig.~\\ref{fig:b13_curve}.\n",
);

const makeB13Main = (bodyExtra) =>
  [
    "\\documentclass[10pt]{article}",
    "\\usepackage[review]{cvpr}",
    "\\usepackage{graphicx}",
    "\\title{Clean Room Anonymous Submission}",
    "\\author{Anonymous Submission}",
    "\\begin{document}",
    "\\maketitle",
    "% Internal secret comment: NebulaFoxLab grant 999",
    "\\section{Introduction}",
    bodyExtra,
    "\\input{sections/method}",
    "\\begin{figure}[h]\\centering\\includegraphics[width=0.6\\linewidth]{figures/b13_curve.pdf}\\caption{Curve.}\\label{fig:b13_curve}\\end{figure}",
    "Prior work \\cite{anon2025}.",
    "\\bibliographystyle{plain}",
    "\\bibliography{refs}",
    "\\end{document}",
    "",
  ].join("\n");

const b13MainPath = write(b13OrigDir, "main.tex", makeB13Main("Developed at NebulaFoxLab cluster."));
await comp(b13MainPath, "xelatex");
const b13LeakPlan = await planSubmissionBundle({
  paperDir: b13OrigDir,
  journalId: "cvpr",
  stage: "initial",
  watchTerms: ["NebulaFoxLab"],
});
const bodyLeakCaught = b13LeakPlan.anonymityAudit.findings.some(
  (f) => f.surface === "pdf_body" && f.matchedTerm === "NebulaFoxLab",
);

// Replace visible body leak while keeping private % NebulaFoxLab comments in source files
write(b13OrigDir, "main.tex", makeB13Main("Developed on a standard compute cluster."));
await comp(b13MainPath, "xelatex");

const builtBundle = await buildAndVerifySubmissionBundle({
  paperDir: b13OrigDir,
  journalId: "cvpr",
  stage: "initial",
  watchTerms: ["NebulaFoxLab"],
  engine: "xelatex",
  externalOutputDir: b13OutDir,
});

const pkgFiles = [];
function listPkg(rel = "") {
  for (const e of fs.readdirSync(path.join(builtBundle.packageDirAbs, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) listPkg(child);
    else pkgFiles.push(child);
  }
}
listPkg();
const packagedMainText = fs.readFileSync(path.join(builtBundle.packageDirAbs, "main.tex"), "utf8");

// LITERALLY DELETE the original paperDir, then rebuild package/ in a brand-new clean-room directory!
fs.rmSync(b13OrigDir, { recursive: true, force: true });
const origRemoved = !fs.existsSync(b13OrigDir);
const postRemovalRebuild = await rebuildPackageInCleanRoom({
  packageDir: builtBundle.packageDirAbs,
  entryTex: "main.tex",
  engine: "xelatex",
  requireOriginalDirAbsent: b13OrigDir,
});

log("bundle_cleanroom_b13", {
  bodyLeakCaught,
  bundleDeliverable: builtBundle.deliverable,
  manifestExists: fs.existsSync(builtBundle.manifestPathAbs),
  noPrivateShipped: !pkgFiles.some((f) => /corpora|backups|notes\.md|private_memo|\.paper-assistant/.test(f)),
  commentStripped: !packagedMainText.includes("NebulaFoxLab"),
  hasBblInPkg: pkgFiles.includes("main.bbl"),
  hasFigInPkg: pkgFiles.includes("figures/b13_curve.pdf"),
  origRemoved,
  rebuiltAfterOrigRemoved:
    postRemovalRebuild.result.cleanRoomBuilt &&
    postRemovalRebuild.result.deliverable &&
    postRemovalRebuild.result.rebuiltPdfBytes > 1000,
});

// B15: Real PDF page-reflow invalidates bound page number, resync updates page 1 -> page 2, and compiles synchronized Clean PDF + Marked PDF + Response Letter PDF from one snapshot
const b15Dir = dir("revision-pdf-b15");
const makeB15Tex = (insertPageBreak) =>
  [
    "\\documentclass[11pt]{article}",
    "\\begin{document}",
    "\\section{Introduction}",
    "Opening paragraph on page one.",
    ...(insertPageBreak ? ["\\newpage"] : []),
    "\\section{Validation}",
    "\\parev[R1.1a]{Prospective multi-site validation reached 0.94 sensitivity across three hospitals.}",
    "\\end{document}",
    "",
  ].join("\n");
const b15TexPath = write(b15Dir, "main.tex", makeB15Tex(false));
syncPreambleHighlightMacro(b15Dir, { enabledInPdf: true });
await comp(b15TexPath, "xelatex");

importRevisionDecisionLetter({
  paperDir: b15Dir,
  round: 1,
  rawDecisionLetter: "Reviewer #1:\n1. Please add prospective multi-site validation metrics.",
});
await bindAndSaveRevisionItem({
  paperDir: b15Dir,
  commentId: "R1.1",
  subId: "R1.1a",
  resolutionMode: "manuscript_change",
  authorReply: "We added prospective multi-site sensitivity results.",
  bindEvidence: {
    texFile: "main.tex",
    anchorSnippet:
      "\\parev[R1.1a]{Prospective multi-site validation reached 0.94 sensitivity across three hospitals.}",
  },
  status: "resolved",
  closeParentComment: true,
});
const beforeReflow = await inspectRevisionTracker({ paperDir: b15Dir });
const initialPdfPage =
  beforeReflow.currentRound?.comments[0]?.subQuestions[0]?.evidenceLocations[0]?.boundPdfPage;

// Reflow evidence from Page 1 to Page 2
write(b15Dir, "main.tex", makeB15Tex(true));
syncPreambleHighlightMacro(b15Dir, { enabledInPdf: true });
await comp(b15TexPath, "xelatex");
const afterReflow = await inspectRevisionTracker({ paperDir: b15Dir });
const staleAfterPageShift =
  afterReflow.currentRound?.comments[0]?.subQuestions[0]?.effectiveStatus === "stale_location";

await resyncStaleRevisionLocations({ paperDir: b15Dir });
const compiledTriplet = await exportSynchronizedRevisionTriplet({
  paperDir: b15Dir,
  compilePdf: true,
  engine: "xelatex",
});
const respMdText = fs.readFileSync(compiledTriplet.responseLetter.markdownAbs, "utf8");

log("revision_triplet_b15", {
  initialPdfPage,
  staleAfterPageShift,
  sameSnapshotHash:
    compiledTriplet.clean.sourceSnapshotHash === compiledTriplet.sourceSnapshotHash &&
    compiledTriplet.marked.sourceSnapshotHash === compiledTriplet.sourceSnapshotHash &&
    compiledTriplet.responseLetter.sourceSnapshotHash === compiledTriplet.sourceSnapshotHash,
  allThreePdfsCompiled:
    Boolean(compiledTriplet.clean.pdfAbs && fs.existsSync(compiledTriplet.clean.pdfAbs)) &&
    Boolean(compiledTriplet.marked.pdfAbs && fs.existsSync(compiledTriplet.marked.pdfAbs)) &&
    Boolean(compiledTriplet.responseLetter.pdfAbs && fs.existsSync(compiledTriplet.responseLetter.pdfAbs)),
  responseCitesPage2: respMdText.includes("Page 2,"),
});

// B11: Real 2-page compiled reference PDF in corpus -> extract page 2 text & Table 2, bind claim to page 2, replace PDF -> triggers needs_re_review
const b11Dir = dir("evidence-pdf-b11");
const refBuildDir = dir("evidence-ref-src");
const makeRefTex = (diceVal) =>
  [
    "\\documentclass[11pt]{article}",
    "\\begin{document}",
    "\\section{Introduction}",
    "Multi-center MRI segmentation benchmark overview.",
    "\\newpage",
    "\\section{Experimental Results}",
    `Table 2 summarizes the adult 3T MRI cohort achieving ${diceVal} Dice across 410 scans.`,
    "\\end{document}",
    "",
  ].join("\n");
const refTex1 = write(refBuildDir, "ref_v1.tex", makeRefTex("0.91"));
await comp(refTex1, "xelatex");
const refPdfRel = "corpora/domain/uploaded/smith_ref.pdf";
fs.mkdirSync(path.join(b11Dir, "corpora", "domain", "uploaded"), { recursive: true });
fs.copyFileSync(path.join(refBuildDir, "ref_v1.pdf"), path.join(b11Dir, refPdfRel));
fs.writeFileSync(
  path.join(b11Dir, "corpora", "index.json"),
  JSON.stringify(
    {
      version: 2,
      updatedAt: Date.now(),
      items: [
        {
          id: "ref-real-pdf",
          track: "domain",
          source: "uploaded",
          title: "Multi-Center Adult MRI Benchmark",
          authors: "Smith, J.",
          year: 2025,
          venue: "MedIA",
          doi: "10.1000/real-ref-1",
          localFileRel: refPdfRel,
          fullTextStatus: "available",
          abstract: "Adult MRI benchmark.",
          textExcerpt: "",
          colorPaletteHex: [],
          bibtex: "@article{smith2025,title={Multi-Center Adult MRI Benchmark},author={Smith},year={2025}}",
          addedAt: Date.now(),
        },
      ],
    },
    null,
    2,
  ),
);
const b11Claim = "Adult 3T MRI benchmark reached 0.91 Dice across 410 scans \\cite{smith2025}.";
write(b11Dir, "main.tex", simple(b11Claim));
const b11Pages = await inspectCorpusSourcePages({ paperDir: b11Dir, corpusItemId: "ref-real-pdf" });
saveClaimEvidenceBinding({
  paperDir: b11Dir,
  texFile: "main.tex",
  claimSnippet: b11Claim,
  addEvidence: {
    corpusItemId: "ref-real-pdf",
    evidenceLevel: "verified_source_location",
    targetKind: "table",
    pageNumber: 2,
    tableOrSectionRef: "Table 2",
    quotedPassage: "Table 2 summarizes the adult 3T MRI cohort achieving 0.91 Dice across 410 scans.",
    supportDirection: "supports",
    applicabilityCondition: "仅限成人 3T MRI 队列",
  },
});
const b11BeforeReplace = inspectClaimEvidenceLedger({ paperDir: b11Dir });
const refTex2 = write(refBuildDir, "ref_v2.tex", makeRefTex("0.88"));
await comp(refTex2, "xelatex");
fs.copyFileSync(path.join(refBuildDir, "ref_v2.pdf"), path.join(b11Dir, refPdfRel));
const b11AfterReplace = inspectClaimEvidenceLedger({ paperDir: b11Dir });
log("evidence_pdf_b11", {
  pageCount: b11Pages.pageCount,
  page2HasTable2:
    b11Pages.pages[1]?.detectedTablesOrFigures?.includes("Table 2") &&
    b11Pages.pages[1]?.previewText?.includes("0.91 Dice"),
  openPage2UrlOk: b11Pages.pages[1]?.openPageUrl?.endsWith("#page=2") === true,
  supportedBeforeReplace:
    b11BeforeReplace.claims[0]?.verdict === "verified_source_supported" &&
    b11BeforeReplace.claims[0]?.canMarkClaimSubstantiated === true,
  reReviewAfterReplace:
    b11AfterReplace.claims[0]?.verdict === "needs_re_review" &&
    b11AfterReplace.claims[0]?.canMarkClaimSubstantiated === false,
});

// B16: Real compiled sparse two-column LaTeX PDF (only 2 short sentences in right column) reads left column first & locates section heading + body
const b16ColDir = dir("sparse-col-b16");
const b16Tex = write(
  b16ColDir,
  "main.tex",
  [
    "\\documentclass[10pt,twocolumn]{article}",
    "\\usepackage{amsmath,geometry}",
    "\\geometry{margin=1in}",
    "\\begin{document}",
    "\\section{Results}\\label{sec:test}",
    "We use 25 samples. We report an F1 score of $0.80$. See Section~\\ref{sec:test} for details.",
    "",
    "This is an independent sentence. We ran the test twice.\\newpage",
    "A second column begins. The method remains unchanged.",
    "\\end{document}",
    "",
  ].join("\n"),
);
await comp(b16Tex, "pdflatex");
const b16Layout = await extractPdfLayout(path.join(b16ColDir, "main.pdf"), "auto");
const b16Sents = pdfSentences(b16Layout.pages).map((s) => s.text);
const b16Docs = makeSourceReader(b16ColDir).suggestionDocs();
const headingHit = locatePdfSource(b16Docs, b16Sents.find((s) => /Results/i.test(s)) || "1 Results");
const idxLeft = b16Sents.findIndex((s) => s.includes("25 samples"));
const idxRight = b16Sents.findIndex((s) => s.includes("A second column begins"));
log("sparse_col_b16", {
  layoutKind: b16Layout.pages[0]?.layoutMeta?.layoutKind,
  leftBeforeRight: idxLeft >= 0 && idxRight > idxLeft,
  headingLocated: headingHit.choices.length === 1 && headingHit.choices[0].matchKind === "heading",
  allBodyMatched: b16Sents
    .filter((s) => !/^1\s+Results$/i.test(s))
    .every((s) => locatePdfSource(b16Docs, s).choices.length === 1),
});

// C08: Real compiled Accepted PDF vs Publisher Proof PDF with planted dropped minus sign, legend swap & author order swap
const c08Dir = dir("proof-pdf-c08");
const accPdfTex = write(
  c08Dir,
  "accepted.tex",
  simple(
    [
      "Authors: Alice Chen, Bob Wu, Carol Li.",
      "",
      "The mean bias was -0.12 mm across sites.",
      "",
      "Figure 1 legend: solid blue: Ours; dashed red: Baseline.",
    ].join("\n"),
  ),
);
const prfPdfTex = write(
  c08Dir,
  "proof.tex",
  simple(
    [
      "Authors: Bob Wu, Alice Chen, Carol Li.",
      "",
      "The mean bias was 0.12 mm across sites.",
      "",
      "Figure 1 legend: solid blue: Baseline; dashed red: Ours.",
    ].join("\n"),
  ),
);
await comp(accPdfTex, "pdflatex");
await comp(prfPdfTex, "pdflatex");
const pdfProofRep = await compareAcceptedVsProof({
  paperDir: c08Dir,
  accepted: { fileRelPath: "accepted.pdf" },
  proof: { fileRelPath: "proof.pdf" },
});
log("proof_pdf_c08", {
  droppedMinusCaught: pdfProofRep.summary.droppedMinusSignCount >= 1,
  legendSwapCaught: pdfProofRep.summary.legendSwapCount >= 2,
  authorOrderCaught: pdfProofRep.summary.authorOrderCount === 1,
  noAutoReply: pdfProofRep.autoReplyToPublisher === false,
});

save("tex-results");
