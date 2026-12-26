import { log, save } from "./common.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
const { diagnosticLocation } = await import("./dist/ui/browser/client.js");
const {
  parseExistingManuscriptStructure: parse,
  omitPackage,
  setBibStyle,
} = await import("./dist/ui/manuscript.js");
const { buildJournalLatexDocument: build } = await import("./dist/ui/templateManager.js");
const { BUILTIN_JOURNALS } = await import("./dist/ui/configManager.js");
const { parseBibEntries, normalizeTitle, doiId } = await import("./dist/lib/citations.js");
const { reviewParts, partText } = await import("./dist/ui/reviewDocuments.js");

function unit(id, title, action) {
  test(id + " " + title, () => {
    action();
    log(id, { pass: true, title });
  });
}
after(() => save("unit-results"));

unit("UNIT1", "定位报错时区分子目录、中文、Windows 绝对路径和大小写敏感的文件名", () => {
  const files = ["chap.tex", "稿件/chap.tex", "稿件/图 表.tex", "main.tex"];
  const at = (err, root = "/work") => diagnosticLocation(err, "稿件/main.tex", files, root);
  assert.deepEqual(at("./chap.tex:7: error"), { file: "稿件/chap.tex", line: 7 });
  assert.deepEqual(at("../chap.tex:17: text"), { file: "chap.tex", line: 17 });
  assert.deepEqual(at("c:\\project\\稿件\\图 表.TEX:2: message", "C:/Project"), {
    file: "稿件/图 表.tex",
    line: 2,
  });
  assert.equal(at("/work/稿件/CHAP.tex:7: message"), undefined);
  for (const err of [
    "/work-old/chap.tex:7: wrong",
    "../../main.tex:5: error",
    "x.tex:0: bad",
    "missing.tex:1: error",
    "! Unknown",
  ])
    assert.equal(at(err), undefined);
});
const front = String.raw`\documentclass{elsarticle}
\newcommand{\concept}[1]{%
  \emph{#1}}
\begin{document}
\begin{frontmatter}
\title{A \concept{Title}}
\author{First Example}\ead{first@example.invalid}
\author{Second Example}\ead{last@example.invalid}
\address{Lab}
\begin{abstract}Abstract text\end{abstract}
\begin{keyword}First \sep Second\end{keyword}
\end{frontmatter}
\section{Start}
Keep this body.
\end{document}
% End note`;
unit("UNIT2", "按作者关联邮箱，保持嵌套标题、多行宏、关键词与文尾注释", () => {
  const doc = parse(front.replaceAll("\n", "\r\n"));
  assert.equal(doc.title, "A \\concept{Title}");
  assert.deepEqual(doc.authorEmails, [["first@example.invalid"], ["last@example.invalid"]]);
  assert.equal(doc.keywords, "First, Second");
  assert(doc.preservedUserMacros.join("\n").includes("\\emph{#1}"));
  assert(doc.after.includes("% End note"));
  const output = build({ ...doc, journal: BUILTIN_JOURNALS.find((j) => j.texClass === "elsarticle") });
  for (const [index, name] of doc.authors.entries())
    assert(output.includes("\\author{" + name + "}\n\\ead{" + doc.emails[index] + "}"));
});
unit("UNIT3", "多单位、未知前置命令和重复标题有歧义时拒绝自动转换", () => {
  for (const extra of ["\\address{Other Lab}", "\\otherMetadata{note}", "\\title{Other}"]) {
    assert.throws(() => parse(front.replace("\\address{Lab}", extra + "\n\\address{Lab}")), { status: 422 });
  }
  assert.throws(() => parse(front.replace("\\end{document}", "")), { status: 422 });
});
unit("UNIT4", "只更新生效的 BibTeX 样式，保留注释、逐字示例和 biblatex 命令", () => {
  const samples = "% \\bibliographystyle{disabled}\n\\verb|\\bibliographystyle{example}|\n";
  const body = samples + "\\bibliography{refs}";
  const next = setBibStyle(body, "plain");
  assert.equal(next, samples + "\\bibliographystyle{plain}\n\\bibliography{refs}");
  assert.equal(setBibStyle(next, "plain"), next);
  assert.equal(setBibStyle(samples + "\\printbibliography", "plain"), samples + "\\printbibliography");
  assert.throws(() => setBibStyle(next + "\n\\bibliographystyle{other}", "plain"), { status: 422 });
});
unit("UNIT5", "移除冲突宏包时保留同一行其他宏包的可选参数与注释", () => {
  const text = "\\usepackage[a]{mathtools,amssymb,amsmath} % annotation\n% \\usepackage{amssymb}";
  const out = omitPackage(text, "amssymb");
  assert.equal(out, text.replace(",amssymb,", ","));
});
unit("UNIT6", "中文和重音题名、DOI 转义、带逗号的嵌套 BibTeX 字段可区分并解析", () => {
  assert.equal(normalizeTitle("中文 Étude"), normalizeTitle("中文 {\\'E}tude"));
  assert.notEqual(normalizeTitle("中文研究"), normalizeTitle("中文实验"));
  assert.equal(doiId("https://doi.org/10.1234/A\\_B"), "10.1234/a_b");
  const [paper, invalid] = parseBibEntries(
    '@article(a, title={A {B, C}},author="Li, X",year=2024)\n@misc{b,title={X},title={Y}}',
  );
  assert.equal(paper.title, "A {B, C}");
  assert.equal(paper.author, "Li, X");
  assert(invalid.invalid);
});
unit("UNIT7", "多行中文、非 BMP 字符和无换行长段的审阅分块可无损拼回", () => {
  const content = "A".repeat(183) + "🧪".repeat(251) + "\n中文段落。\n".repeat(426) + "Z".repeat(2500);
  for (const size of [256, 287, 512, 1200, 11500]) {
    const batches = reviewParts([{ file: "试验.tex", content }], size);
    assert(batches.every((batch) => partText(batch).length <= size));
    assert.equal(
      batches
        .flat()
        .map((f) => f.text)
        .join(""),
      content,
    );
    for (const f of batches.flat()) {
      assert(f.text.isWellFormed());
      assert.equal(content.slice(f.start, f.end), f.text);
      assert.equal(f.firstLine, content.slice(0, f.start).split("\n").length);
    }
  }
});
