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
save("pdf-reading-order-results");
