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
save("tex-results");
