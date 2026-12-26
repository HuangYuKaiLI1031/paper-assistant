import { dir, write, read, simple, save, log } from "./common.mjs";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const fake = path.join(os.homedir(), ".agents", "skills");
const file = write(fake, "paper-review/SKILL.md", "local customization");
execFileSync(process.execPath, ["scripts/install.mjs"], {
  stdio: "pipe",
  windowsHide: true,
});
const kept = fs.readFileSync(file, "utf8") === "local customization";
execFileSync(process.execPath, ["scripts/install.mjs", "--overwrite", "--dry-run"], {
  stdio: "pipe",
  windowsHide: true,
});
const dryRun = fs.readFileSync(file, "utf8") === "local customization";
execFileSync(process.execPath, ["scripts/install.mjs", "--overwrite"], { stdio: "pipe", windowsHide: true });
const base = path.join(os.homedir(), ".paper-assistant", "backups");
const backups = fs.readdirSync(base).filter((f) => f.startsWith("skills-"));
const backedUp = backups.some(
  (d) => read(path.join(base, d), "paper-review/SKILL.md") === "local customization",
);
log("skills", {
  installed: fs.readdirSync(fake),
  customizationsKept: kept,
  dryRun,
  backedUp,
  replaced: fs.readFileSync(file, "utf8") !== "local customization",
  rulesCopied: fs.existsSync(path.join(os.homedir(), ".agents", "AGENTS.md")),
});
const { runLatexDiff } = await import("./dist/tools/latexDiff.js");
const { compileLatex } = await import("./dist/tools/compileLatex.js");
const { initPaperGitRepo, generateGitLatexDiffFile, commitPaperVersion } =
  await import("./dist/ui/gitVersion.js");
const r = dir("multi");
const file1 = write(r, "main.tex", simple("Intro.\n\\input{sections/sec}"));
write(r, "sections/sec.tex", "Baseline sentence.");
const baseline = await initPaperGitRepo(r);
write(r, "sections/sec.tex", "Updated sentence.");
const newer = await commitPaperVersion({
  paperDir: r,
  message: "Modify subfile",
});
const diff = await generateGitLatexDiffFile({
  paperDir: r,
  entryTex: "main.tex",
  baseRev: baseline.initialCommitHash,
  targetRev: newer.hash,
});
const contents = diff.success ? read(r, "paper_diff.tex") : "";
const actual_changes = contents.split("\\begin{document}").at(-1);
log("subfile_diff", {
  success: diff.success,
  containsBefore: actual_changes.includes("Baseline"),
  containsAfter: actual_changes.includes("Updated"),
  body: actual_changes.slice(0, 500),
});
const after = await compileLatex({
  texFile: path.join(r, "paper_diff.tex"),
  engine: "pdflatex",
});
log("subfile_compile", { ok: after.success, errors: after.errors.slice(0, 2) });
const out = dir("warnings");
const probe = write(out, "main.tex", simple("Review \\cite{missingFixture} and \\ref{missingLabel} here."));
for (let i = 1; i <= 2; i++) {
  const r = await compileLatex({ texFile: probe, engine: "pdflatex" });
  log("warn" + i, { ok: r.success, warnings: r.warnings });
}
const many = dir("multiple_inputs");
write(many, "main.tex", simple(Array.from({ length: 18 }, (_, i) => "\\input{s" + i + "}").join("\n")));
for (let i = 0; i < 18; i++) write(many, "s" + i + ".tex", "A test section. ");
const pre = await initPaperGitRepo(many);
write(many, "s10.tex", "Brief sample.");
const post = await commitPaperVersion({ paperDir: many, message: "Change" });
const t = performance.now();
const res = await generateGitLatexDiffFile({
  paperDir: many,
  entryTex: "main.tex",
  baseRev: pre.initialCommitHash,
  targetRev: post.hash,
});
log("git_tree_19", {
  success: res.success,
  ms: Math.round(performance.now() - t),
});
save("more-results");
