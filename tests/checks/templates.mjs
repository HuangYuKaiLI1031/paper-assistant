import { dir, write, read, save, log } from "./common.mjs";
import path from "node:path";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
const { BUILTIN_JOURNALS, loadPaperProjectConfig } = await import("./dist/ui/configManager.js");
const { compileLatex } = await import("./dist/tools/compileLatex.js");
const { saveUploadedTemplateFiles, switchPaperToJournalTemplate } =
  await import("./dist/ui/templateManager.js");

const raw = String.raw`\documentclass[preprint]{elsarticle}
\usepackage{amsmath,amssymb}
\newcommand{\fixtureMacro}{%
  MacroRetained%
}
\begin{document}
\begin{frontmatter}
\title{AuditTitle}
\author{Alice Example}
\author{Bob Example}
\address{AuditCampus}
\begin{abstract}
AuditAbstract. This is a local formatting test.
\end{abstract}
\begin{keyword}
AuditKeywords \sep Data
\end{keyword}
\end{frontmatter}
\section{Introduction}
% Example syntax: \bibliographystyle{fixture_example}
AuditBody \fixtureMacro{} with a synthetic citation \cite{fixture}.
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
`;
const bib = String.raw`@article{fixture,
  title = {AuditReference},
  author = {Example, Carlo},
  journal = {Synthetic Journal},
  volume = {12},
  number = {3},
  pages = {11--18},
  year = {2021}
}
`;
function setup(name) {
  const folder = dir(name);
  write(folder, "main.tex", raw);
  write(folder, "refs.bib", bib);
  return folder;
}
function cleanLog(line) {
  return line.replace(/[A-Za-z]:[\\/][^\r\n]*[\\/]/g, "<local>/").slice(0, 180);
}
function locate(name) {
  return spawnSync("kpsewhich", [name], { windowsHide: true, encoding: "utf8" }).status === 0;
}
function fields(text) {
  return Object.fromEntries(
    [
      "AuditTitle",
      "Alice Example",
      "Bob Example",
      "AuditCampus",
      "AuditAbstract",
      "AuditKeywords",
      "AuditBody",
      "AuditReference",
    ].map((marker) => [
      marker,
      text.replace(/\s+/g, "").toLowerCase().includes(marker.replace(/\s+/g, "").toLowerCase()),
    ]),
  );
}
function pdf(folder, file) {
  if (!fs.existsSync(path.join(folder, file))) return null;
  const v = spawnSync("pdftotext", ["-layout", file, "-"], {
    windowsHide: true,
    encoding: "utf8",
    cwd: folder,
  });
  return v.status === 0 ? fields(v.stdout) : null;
}
const source = setup("control");
const control = await compileLatex({
  texFile: path.join(source, "main.tex"),
  engine: "pdflatex",
  useLatexmk: true,
});
log("control", {
  compiled: control.success,
  errors: control.errors.slice(0, 2).map(cleanLog),
  pdfText: pdf(source, "main.pdf"),
});
for (const j of BUILTIN_JOURNALS) {
  const folder = setup(j.id);
  const originalName = "main_" + j.id + ".tex";
  const collision = "Keep existing candidate";
  write(folder, originalName, collision);
  const request = {
    paperDir: folder,
    paperName: "sample",
    workspaceId: "sample-" + j.id,
    entryTex: "main.tex",
    targetJournalId: j.id,
    mode: "newfile",
    autoCompile: true,
    engine: "pdflatex",
  };
  const initial = await switchPaperToJournalTemplate(request);
  const countryPrompt =
    !!initial.needsCountry &&
    !initial.ok &&
    !loadPaperProjectConfig(folder).activeTemplateId &&
    read(folder, originalName) === collision;
  const standard = countryPrompt
    ? await switchPaperToJournalTemplate({ ...request, affiliationCountry: "Fixture Country" })
    : initial;
  const safelyDeclined =
    !standard.ok &&
    !!standard.missingStyle &&
    !loadPaperProjectConfig(folder).activeTemplateId &&
    !fs.existsSync(path.join(folder, standard.outputTexFile));
  const r = safelyDeclined
    ? await switchPaperToJournalTemplate({ ...request, allowDraftStyle: true })
    : standard;
  const output = r.outputTexFile;
  const contents = r.ok ? read(folder, output) : "";
  const tags = fields(contents);
  delete tags.AuditReference;
  const logName = output.replace(/\.tex$/, ".blg");
  const note = fs.existsSync(path.join(folder, logName))
    ? read(folder, logName)
        .split(/\r?\n/)
        .filter((l) => /couldn't open style file|I found no \\bibstyle|error message/i.test(l))
        .slice(0, 3)
    : [];
  const rec = {
    texClass: j.texClass,
    bibStyle: j.bibStyle,
    classFound: locate(j.texClass + ".cls"),
    styleFound: locate(j.bibStyle + ".bst"),
    sourceUnchanged: read(folder, "main.tex") === raw,
    priorCandidateKept: read(folder, originalName) === collision,
    standardCompiled: standard.ok && standard.compileSuccess,
    safelyDeclined,
    countryPrompt,
    draftOnly: !!r.draft,
    missing: standard.missingStyle,
    activeAfter: loadPaperProjectConfig(folder).activeTemplateId,
    switched: r.ok,
    compiled: r.compileSuccess,
    sourceTags: tags,
    hasCite: contents.includes("\\cite{fixture}"),
    hasBib: contents.includes("\\bibliography{refs}"),
    hasPlaceholder: contents.includes("Research Institute"),
    preservedMacro:
      contents.includes("\\newcommand{\\fixtureMacro}") &&
      contents.includes("MacroRetained") &&
      contents.includes("\\bibliographystyle{fixture_example}"),
    pdfText: pdf(folder, output.replace(/\.tex$/, ".pdf")),
    bibLog: note,
    errors: r.compileErrors?.slice(0, 2).map((e) => cleanLog(e.replaceAll(folder, "<sample>"))),
  };
  if (j.id === "cvpr" && fs.existsSync("test-input.bst")) {
    const supplied = fs.readFileSync("test-input.bst");
    const styleName = "ieeenat_fullname.bst";
    saveUploadedTemplateFiles(j.id, [{ name: styleName, base64: supplied.toString("base64") }]);
    const fresh = setup("cvpr-uploaded");
    const params = { ...request, paperDir: fresh };
    const preview = await switchPaperToJournalTemplate({ ...params, preview: true });
    const target = await switchPaperToJournalTemplate({ ...params, planVersion: preview.planVersion });
    const paper = target.ok ? read(fresh, target.outputTexFile) : "";
    const markers = fields(paper);
    delete markers.AuditReference;
    rec.imported = {
      preview: preview.ok && preview.copiedAuxFiles?.includes(styleName),
      compiled: target.ok && target.compileSuccess && !target.draft,
      styleRetained:
        paper.includes("\\bibliographystyle{ieeenat_fullname}") &&
        fs.readFileSync(path.join(fresh, styleName)).equals(supplied),
      originalKept: read(fresh, "main.tex") === raw && !loadPaperProjectConfig(fresh).activeTemplateId,
      sourceTags: markers,
      pdfText: target.ok ? pdf(fresh, target.compiledPdf) : null,
      error: target.error,
    };
  }
  log(j.id, rec);
}
save("templates-results");
