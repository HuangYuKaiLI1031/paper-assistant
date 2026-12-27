import { log, save } from "./common.mjs";
import assert from "node:assert/strict";
import { parsePdfPages, pdfSentences } from "./dist/ui/pdfReadingOrder.js";

function check(id, title, fn) {
  fn();
  log(id, { title, pass: true });
}
const page = (...blocks) => `<page width="600" height="800"><flow>${blocks.join("")}</flow></page>`;
const block = (...lines) => `<block>${lines.join("")}</block>`;
const line = (...words) => `<line>${words.join("")}</line>`;
const word = (x, y, t, w = 20, h = 10) =>
  `<word xMin="${x}" yMin="${y}" xMax="${x + w}" yMax="${y + h}">${t}</word>`;
const row = (y, s, left = 50) => line(...s.split(" ").map((t, i) => word(left + i * 30, y, t)));
const sentences = (xml) => pdfSentences(parsePdfPages(xml)).map((s) => s.text);

check("PDF-ORDER1", "紧邻双栏按整栏顺序选择，分隔标题保持原位", () => {
  const pair = (y, n) => line(word(50, y, "Left" + n + ".", 245), word(305, y, "Right" + n + ".", 245));
  const xml = page(
    block(
      line(word(60, 40, "Overview.", 480)),
      pair(100, 1),
      pair(114, 2),
      line(word(80, 200, "Section.", 400)),
      pair(250, 3),
      pair(264, 4),
    ),
  );
  const layout = parsePdfPages(xml);
  assert.deepEqual(
    pdfSentences(layout).map((s) => s.text),
    [
      "Overview.",
      "Left1.",
      "Left2.",
      "Right1.",
      "Right2.",
      "Section.",
      "Left3.",
      "Left4.",
      "Right3.",
      "Right4.",
    ],
  );
  assert.deepEqual(
    layout[0].words.map((w) => w.line),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.equal(layout[0].words[3].x, 305);
  assert.notEqual(layout[0].words[2].paragraph, layout[0].words[3].paragraph);
});

check("PDF-ORDER2", "双栏不同块按列重排，句子可跨栏续读", () => {
  const xml = page(
    block(line(word(325, 100, "continues.", 180)), line(word(325, 112, "Fourth.", 210))),
    block(line(word(70, 100, "First.", 175)), line(word(70, 112, "This", 210))),
  );
  assert.deepEqual(sentences(xml), ["First.", "This continues.", "Fourth."]);
});

check("PDF-ORDER3", "跨页句子忽略页眉、页脚和修订人标签，按原坐标保留自由选择文字", () => {
  const top = row(18, "Paper header");
  const xml =
    page(block(top, row(670, "[chong]: Our experi-"), row(750, "1", 300))) +
    page(block(top, row(88, "ment succeeded. Another sentence."), row(750, "2", 300)));
  const pages = parsePdfPages(xml);
  assert.equal(pages[0].words.filter((w) => w.marginal).length, 4);
  assert.equal(pages[0].words.find((w) => w.t === "experi-").join, "dehyphenate");
  assert.deepEqual(pdfSentences(pages), [
    { page: 1, sentence: 1, text: "Our experiment succeeded." },
    { page: 2, sentence: 2, text: "Another sentence." },
  ]);
  assert.ok(pages.every((p) => p.words.some((w) => w.marginal && w.t === String(p.page))));
});

check("PDF-ORDER4", "保留图号、英文缩写、小数、引文、连字和独立段落", () => {
  const xml = page(
    block(
      row(80, "Abstract"),
      row(94, "Dr. Miller et al. found a signiﬁcant eﬀect"),
      row(108, "in Fig. 1c, e.g., 3.14 mm [2]."),
      row(122, "An independent observation was recorded.", 62),
      row(136, "See Eq. (2) for details."),
    ),
  );
  const pages = parsePdfPages(xml);
  assert.deepEqual(
    pdfSentences(pages).map((s) => s.text),
    [
      "Abstract",
      "Dr. Miller et al. found a significant effect in Fig. 1c, e.g., 3.14 mm [2].",
      "An independent observation was recorded.",
      "See Eq. (2) for details.",
    ],
  );
  assert.deepEqual([...new Set(pages[0].words.map((w) => w.paragraph))], [1, 2, 3]);
  assert.deepEqual(sentences(page(block(row(90, "Background"), row(102, "Samples were frozen.")))), [
    "Background",
    "Samples were frozen.",
  ]);
});

check("PDF-ORDER5", "中文多句分离，同一文本框按字符划分坐标，空白页阻断跨页合并", () => {
  const xml =
    page(block(line(word(35, 88, "测得3.14毫米。另见下文！", 126)), row(102, "Incomplete"))) +
    page() +
    page(block(row(100, "continuation.")));
  const pages = parsePdfPages(xml);
  assert.deepEqual(
    pdfSentences(pages).map((s) => s.text),
    ["测得3.14毫米。", "另见下文！", "Incomplete", "continuation."],
  );
  assert.equal(pages.length, 3);
  assert.equal(pages[1].words.length, 0);
  const glyphs = pages[0].words.filter((w) => w.line === 1);
  assert.equal(glyphs[0].x, 35);
  assert.ok(Math.abs(glyphs.at(-1).x + glyphs.at(-1).w - 161) < 0.02);
  assert.ok(glyphs.every((w, i) => !i || w.x > glyphs[i - 1].x));
});

check("PDF-ORDER6", "行尾保留稿中已有连字符的术语，XML 字符实体仅解码一次", () => {
  const xml = page(
    block(
      row(110, "Well-known results. A well-"),
      row(122, "known test &amp; a &lt; b."),
      row(134, "&#x1F9EA; &amp;lt;."),
    ),
  );
  assert.deepEqual(sentences(xml), ["Well-known results.", "A well-known test & a < b.", "🧪 &lt;."]);
});

check("PDF-ORDER7", "中英文边界保留标点和公式，模型标签句末与作者姓名缩写可区分", () => {
  const xml = page(
    block(
      row(100, "A. Wang compared method A. The p-value was 0.05."),
      row(114, "We set x=3.14. This was sufficient."),
      row(126, "「结论。」 下一句。"),
    ),
  );
  const pages = parsePdfPages(xml);
  assert.deepEqual(
    pdfSentences(pages).map((s) => s.text),
    [
      "A. Wang compared method A.",
      "The p-value was 0.05.",
      "We set x=3.14.",
      "This was sufficient.",
      "「结论。」",
      "下一句。",
    ],
  );
  assert.ok(pages[0].fullText.includes("「结论。」下一句。"));
});

check(
  "PDF-ORDER-SPARSE-B16",
  "稀疏双栏按左栏优先重排并输出版面置信度，支持跨页先验、跨栏图注、中文及手动切换单双栏",
  () => {
    // Exact E15 scenario: left column has short section title + prose; right column starts at same top y with only 2 short lines (one < 0.1*width)
    const sparseXml = page(
      block(
        line(word(72, 72, "1", 8), word(86, 72, "Results", 36)),
        line(
          word(72, 96, "We", 16),
          word(92, 96, "use", 18),
          word(114, 96, "25", 12),
          word(130, 96, "samples.", 48),
          word(182, 96, "We", 16),
          word(202, 96, "report", 34),
          word(240, 96, "F1=0.80.", 48),
        ),
        line(
          word(72, 110, "See", 18),
          word(94, 110, "Section", 38),
          word(136, 110, "1", 8),
          word(148, 110, "for", 16),
          word(168, 110, "details.", 44),
        ),
        line(
          word(72, 126, "This", 22),
          word(98, 126, "is", 10),
          word(112, 126, "an", 14),
          word(130, 126, "independent", 64),
          word(198, 126, "sentence.", 54),
        ),
        line(word(72, 140, "twice.", 30)),
      ),
      block(
        line(
          word(318, 72, "A", 8),
          word(330, 72, "second", 36),
          word(370, 72, "column", 38),
          word(412, 72, "begins.", 38),
          word(454, 72, "The", 20),
          word(478, 72, "method", 40),
        ),
        line(word(318, 86, "remains", 42), word(364, 86, "unchanged.", 54)),
      ),
    );
    const autoPages = parsePdfPages(sparseXml);
    assert.equal(autoPages[0].layoutMeta?.layoutKind, "sparse_two_column");
    assert.equal(autoPages[0].layoutMeta?.confidence, "medium");
    const autoSents = pdfSentences(autoPages).map((s) => s.text);
    const idxSamples = autoSents.findIndex((s) => s.includes("25 samples"));
    const idxSecond = autoSents.findIndex((s) => s.includes("second column begins"));
    assert.ok(
      idxSamples >= 0 && idxSecond > idxSamples,
      "Left column prose must precede sparse right column",
    );

    // Manual single-column override switches back to pure top-to-bottom y order
    const singlePages = parsePdfPages(sparseXml, { columnMode: "single" });
    assert.equal(singlePages[0].layoutMeta?.layoutKind, "single_column");
    const singleSents = pdfSentences(singlePages).map((s) => s.text);
    assert.ok(
      singleSents.findIndex((s) => s.includes("second column")) <
        singleSents.findIndex((s) => s.includes("25 samples")),
    );

    // Multi-page document prior: page 1 strong two-column helps page 2 with only 1 tiny word in right column + spanning figure* caption
    const twoPageXml =
      page(
        block(
          line(word(60, 80, "LeftA.", 200), word(320, 80, "RightA.", 200)),
          line(word(60, 96, "LeftB.", 200), word(320, 96, "RightB.", 200)),
          line(word(60, 112, "LeftC.", 200), word(320, 112, "RightC.", 200)),
        ),
      ) +
      page(
        block(
          line(word(60, 60, "Figure 1: Full-width spanning caption across both columns.", 480)),
          line(word(60, 140, "中文左栏第一句。左栏继续描述实验。", 210)),
          line(word(60, 156, "中文左栏第二句结束。", 190)),
          line(word(320, 140, "右栏收尾。", 56)),
        ),
      );
    const multiPages = parsePdfPages(twoPageXml);
    const p2Sents = pdfSentences([multiPages[1]]).map((s) => s.text);
    const idxCap = p2Sents.findIndex((s) => s.includes("spanning caption"));
    const idxZhLeft = p2Sents.findIndex((s) => s.includes("中文左栏第二句"));
    const idxZhRight = p2Sents.findIndex((s) => s.includes("右栏收尾"));
    assert.ok(
      idxCap >= 0 && idxZhLeft > idxCap && idxZhRight > idxZhLeft,
      "Spanning caption -> left -> sparse right",
    );
  },
);
save("pdf-reading-order-results");
