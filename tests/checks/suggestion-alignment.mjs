import { log, save, simple } from "./common.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { selectSource } from "./dist/ui/suggestionSource.js";
import { buildSuggestionPrompt } from "./dist/ui/suggestionPrompt.js";
import {
  locateSuggestion,
  findSuggestionChoices,
  resolveSuggestionSource,
  preservesSuggestionAnchors,
  analyzeFactChanges,
} from "./dist/ui/suggestionAlignment.js";

const check = (id, title, fn) =>
  test(title, () => {
    fn();
    log(id, { title, pass: true });
  });

const pdf =
  "For text-image alignment, each of 42,537 training images, covering 12 landscape concepts, is paired with a text that concatenates two complementary descriptions (Fig. 1c).";
const tex = pdf.replace("Fig. 1c", "Fig.~\\ref{fig:fig1}c");
const file = "sections/data.tex";
const candidate = { file, snippet: "Earlier findings. " + tex + " Next steps.", version: "v1", anchor: tex };
const expected = { targetTexFile: file, originalLatex: tex, version: "v1" };

await check("SA1", "PDF 句子在跨行、连字符和 Fig. 编号变化后仍保留精确的 LaTeX 原句", () => {
  for (const variant of [
    tex,
    tex.replace("Fig.~", "Fig. ").replace("42,537", "42{,}537"),
    tex.replace("training images", "training\r\n  images").replace("12 ", "12~"),
    tex.replace("text-image", "text--image").replace("concepts", "\\textbf{concepts}"),
    tex.replace("text-image", "text - image"),
  ]) {
    const source = simple("Related evidence. " + variant + " Contrast with another population.");
    const result = locateSuggestion(source, pdf.replace("complementary", "comple- mentary"));
    assert.equal(result?.originalLatex, variant);
    assert.equal(source.slice(result.start, result.end), variant);
  }
  assert.equal(locateSuggestion(tex, pdf.replace("12", "13")), undefined);
  assert.equal(locateSuggestion(tex, pdf.replace("42,537", "42,535")), undefined);
});

await check("SA2", "相邻多句选区保留原始换行，不跨空行、批注或章节", () => {
  const selected = pdf + " These findings were consistent. We replicate the effect.";
  const original = tex + "\nThese findings were consistent.\nWe replicate the effect.";
  const source = simple("One earlier sentence. " + original + " Later results.");
  assert.equal(locateSuggestion(source, selected)?.originalLatex, original);
  assert.equal(locateSuggestion(source, "paired with a text")?.originalLatex, tex);
  for (const gap of ["\n\n", "% hidden text\n", "\\section{Notes}\n"]) {
    assert.equal(locateSuggestion(original.replace("\n", gap), selected), undefined);
  }
  assert.equal(locateSuggestion("% " + tex + "\nSome other text.", pdf), undefined);
  assert.equal(locateSuggestion(tex + "\n" + simple("Some other text.") + tex, pdf), undefined);
  assert.equal(locateSuggestion(simple("\\begin{verbatim}\n" + tex + "\n\\end{verbatim}"), pdf), undefined);
  assert.equal(locateSuggestion(tex, "1"), undefined);
});

await check("SA3", "锚点和兼容回复均从真实候选取回原文，不接受冲突文件、原句或标签", () => {
  const resolve = (reply) => resolveSuggestionSource([candidate], pdf, reply);
  assert.deepEqual(resolve({ sourceId: "S1" }), expected);
  assert.deepEqual(resolve({ targetTexFile: file, originalLatex: pdf }), expected);
  assert.deepEqual(
    resolveSuggestionSource([{ ...candidate, anchor: undefined }], pdf, {
      targetTexFile: ".\\sections\\data.tex",
      originalLatex: pdf,
    }),
    expected,
  );
  for (const reply of [
    {},
    { sourceId: "S2" },
    { sourceId: "S1", targetTexFile: "other.tex" },
    { sourceId: "S1", originalLatex: pdf.replace("12", "89") },
    { originalLatex: tex.replace("fig:fig1", "fig:fig-1") },
    { originalLatex: tex + "\\label{other}" },
    { originalLatex: "Earlier findings." },
  ])
    assert.throws(() => resolve(reply), { status: 422 });
  assert.throws(
    () =>
      resolveSuggestionSource([{ ...candidate, anchor: undefined }], pdf, {
        originalLatex: "Earlier findings.",
      }),
    { status: 422 },
  );
});

await check("SA4", "多处同形句只能手选，最多列出五条来自源文件的候选", () => {
  const source = Array.from({ length: 7 }, (_, i) => tex.replace("fig:fig1", "fig:f" + i)).join("\n");
  assert.equal(locateSuggestion(source, pdf), "ambiguous");
  const choices = findSuggestionChoices(source, pdf);
  assert.equal(choices.length, 5);
  assert.equal(new Set(choices.map((a) => a.originalLatex)).size, 5);
  for (const c of choices) assert.equal(source.slice(c.start, c.end), c.originalLatex);
  assert.throws(
    () =>
      resolveSuggestionSource([{ ...candidate, anchor: undefined, snippet: source }], pdf, {
        originalLatex: pdf,
      }),
    { status: 422 },
  );
});

await check("SA5", "图号、子图后缀、引文、数学、标签、数值和百分号不得被替换文本改动", () => {
  const original = tex + " Accuracy was 97.3\\% in $n=4$ cases~\\cite[Fig. 2]{Paper-A}.\\label{old}";
  assert.ok(preservesSuggestionAnchors(original, original.replace("Accuracy was", "Accuracy reached")));
  for (const [a, b] of [
    ["42,537", "42,573"],
    ["12", "13"],
    ["\\ref{fig:fig1}c", "1c"],
    ["fig1}c", "fig1}d"],
    ["fig1}c", "fig1}"],
    ["\\%", ""],
    ["\\%", "%"],
    ["$n=4$", "$k=4$"],
    ["Paper-A", "Paper-B"],
    ["old", "new"],
  ])
    assert.equal(preservesSuggestionAnchors(original, original.replace(a, b)), false, a);
  for (const panel of ["(c)", "[c]", "\\textbf{c}", "~c"]) {
    const before = "\\ref{fig:sample}" + panel;
    assert.equal(preservesSuggestionAnchors(before, before.replace("c", "d")), false);
  }
  for (const extra of ["%", "$", "\\(", "\\%", "&", "{"])
    assert.equal(preservesSuggestionAnchors(original, original + extra), false);
});

await check("SA6", "中文、印刷连字、数字引用与单位不截断，不匹配不同的实验数据", () => {
  const cn = "准确率为98.5\\%，见图~\\ref{fig:panel}。";
  assert.equal(locateSuggestion("前一句。" + cn + "下一句。", "准确率为98.5%，见图 3。")?.originalLatex, cn);
  const source = "The coefficient rose by 2.31 mg~\\cite{key}.";
  const rendered = "The coeﬃcient rose by 2.31 mg [17].";
  assert.equal(locateSuggestion(source, rendered)?.originalLatex, source);
  assert.equal(locateSuggestion(source, rendered.replace("2.31", "2.32")), undefined);
});

await check("SA7", "摘要首句、修订标记和下一句分别定位，保留外层命令与其余句子", () => {
  const first = "Pilot observations.";
  const next = "We measured a marked increase in abundance.";
  const rest = "Field surveys found a mean of 2.31 species. Our findings were stable.";
  for (const gap of [" ", "", "\r\n"]) {
    const marked = "\\chong{" + first + "}";
    const source = simple(
      "Author details.\n\\abstract{" + marked + gap + next + " " + rest + "}\n\\keywords{species}",
    );
    const docs = [{ file, version: "v1", content: source }];
    const lead = selectSource(docs, first);
    assert.equal(lead.anchor, first);
    assert.equal(lead.section, "abstract");
    assert.equal(lead.before, "");
    assert.equal(lead.after, next + " " + rest);
    assert.equal(
      source.replace(lead.anchor, "Revised."),
      source.replace("\\chong{" + first + "}", "\\chong{Revised.}"),
    );
    assert.equal(selectSource(docs, next).anchor, next);
    assert.equal(selectSource(docs, first + " " + next).anchor, marked + gap + next);
    assert.equal(findSuggestionChoices(source, first)[0]?.originalLatex, first);
    assert.ok(findSuggestionChoices(source, next).every((c) => !c.originalLatex.includes("\\abstract")));
    assert.equal(selectSource(docs, next, { file, version: "v1", originalLatex: next }).anchor, next);
    assert.throws(() => selectSource(docs, next, { file, version: "v1", originalLatex: next + " " + rest }), {
      status: 409,
    });
    assert.throws(() => selectSource(docs, next, { file, version: "v0", originalLatex: next }), {
      status: 409,
    });
    const prompt = buildSuggestionPrompt({ source: lead, selectedText: first, styleGuide: "" });
    assert.ok(
      prompt.includes("\nS1 " + first + "\n") &&
        !prompt.includes("Author details") &&
        !prompt.includes("\\keywords"),
    );
  }
  const early = "Coexisting species.";
  const hyphenated = "Co-existing species.";
  for (const order of [early + " " + hyphenated, hyphenated + " " + early]) {
    assert.equal(locateSuggestion(order, early)?.originalLatex, early);
    assert.equal(locateSuggestion(order, hyphenated)?.originalLatex, hyphenated);
  }
});

await check("SA8", "摘要环境、嵌套外层标记和跨行句子按真实边界替换，缩写与小数保留", () => {
  const one = "The \\emph{coefficient} in Fig. 2 rose\r\nby 1.25 units.";
  const two = "Dr. Lee confirmed these observations.";
  const last = "These findings require replication.";
  const body = one + " " + two + " " + last;
  for (const abstract of [
    "\\abstract{" + body + "}",
    "\\begin{abstract}\r\n" + body + "\r\n\\end{abstract}",
    "\\abstract{\\parev{\\textbf{" + body + "}}}",
  ]) {
    for (const source of [
      simple(abstract + "\n\\section{Methods}\nOther data."),
      abstract + "\n" + simple("Other data."),
    ]) {
      const docs = [{ file, version: "v1", content: source }];
      const anchor = selectSource(docs, "The coefficient in Fig. 2 rose by 1.25 units.");
      assert.equal(anchor.anchor, one);
      assert.equal(anchor.section, "abstract");
      assert.equal(selectSource(docs, two).anchor, two);
      assert.equal(selectSource(docs, last).anchor, last);
      assert.equal(selectSource(docs, two + " " + last).anchor, two + " " + last);
      assert.notEqual(selectSource(docs, "Other data.").section, "abstract");
    }
  }
  assert.equal(
    locateSuggestion("\\abstract{\\chong{最初的结果。}实验已完成。结论仍需验证。}", "实验已完成。")
      ?.originalLatex,
    "实验已完成。",
  );
});

await check("SA9", "不接受把邻句写回，但允许拆句和普通短语复用", () => {
  const current = "We compared the predicted and observed changes in abundance.";
  const context = {
    before: "The sample remained unchanged.",
    after: "Seasonal effects were also observed. Implications remain unclear.",
  };
  const revised = "We predicted changes in abundance. We compared them with field observations.";
  assert.equal(preservesSuggestionAnchors(current, revised, context), true);
  assert.equal(preservesSuggestionAnchors(current, context.before + " " + revised, context), false);
  assert.equal(
    preservesSuggestionAnchors(current, revised + " Seasonal effects were also observed.", context),
    false,
  );
  assert.equal(preservesSuggestionAnchors(current, revised, { before: "We", after: "in abundance." }), true);
});

await check(
  "SA10",
  "统一科研事实校验拦截数值/引文归属交换、单位、负号、不等式、否定与破损结构，且对正常语序改写零误报",
  () => {
    for (const [orig, safe] of [
      ["We use 20 samples.", "We examine 20 samples."],
      [
        "Method A achieved 91.2\\% accuracy, whereas Method B achieved 83.4\\%.",
        "Whereas Method B reached 83.4\\%, Method A attained 91.2\\% accuracy.",
      ],
      [
        "A \\cite{one} uses attention, whereas B \\cite{two} relies on hashing.",
        "While B \\cite{two} relies on hashing, A \\cite{one} uses attention.",
      ],
      ["B and A scored 83 and 91, respectively.", "A and B scored 91 and 83, respectively."],
      [
        "Not only Method A, but also Method B improved stability.",
        "Both Method A and Method B improved stability.",
      ],
    ]) {
      const res = analyzeFactChanges(orig, safe);
      assert.equal(
        res.ok,
        true,
        `Expected safe rewrite to pass: ${orig} -> ${safe} (${res.reasons.join(",")})`,
      );
    }

    for (const [id, orig, risky] of [
      ["number", "We use 20 samples.", "We use 30 samples."],
      ["ascii-minus", "The change was -5.", "The change was 5."],
      ["unicode-minus", "The change was −5.", "The change was 5."],
      ["swap", "A scored 91 and B scored 83.", "A scored 83 and B scored 91."],
      [
        "swap-respectively",
        "A and B scored 91 and 83, respectively.",
        "A and B scored 83 and 91, respectively.",
      ],
      ["unit", "Latency was 10 ms.", "Latency was 10 s."],
      ["inequality-math", "We observe $p<0.05$.", "We observe $p>0.05$."],
      ["negation", "The effect was not significant.", "The effect was significant."],
      ["citations", "A \\cite{one} and B \\cite{two}.", "A \\cite{two} and B \\cite{one}."],
      ["panel", "See Fig.~\\ref{fig:test}a.", "See Fig.~\\ref{fig:test}b."],
      ["comma", "The count is 1,500.", "The count is 1.500."],
      ["direction", "Method A was higher than Method B.", "Method A was lower than Method B."],
    ]) {
      const res = analyzeFactChanges(orig, risky);
      assert.equal(res.ok, false, `Expected sensitive edit ${id} to be caught`);
      assert.equal(res.structuralError, null);
      assert.equal(
        preservesSuggestionAnchors(orig, risky),
        false,
        `Expected suggestion filter to block ${id}`,
      );
    }

    const broken = analyzeFactChanges("We record outcomes.", "We record {outcomes.");
    assert.equal(broken.ok, false);
    assert.ok(broken.structuralError);
    assert.equal(preservesSuggestionAnchors("We record outcomes.", "We record {outcomes."), false);
  },
);

save("suggestion-alignment-results");
