import assert from "node:assert/strict";
import { dir, log, save, simple, write } from "./common.mjs";
import { locatePdfSentences } from "./dist/ui/suggestionAlignment.js";
import { makeSourceReader, locatePdfSource, selectSource } from "./dist/ui/suggestionSource.js";
import { getPdfCacheKey } from "./dist/ui/pdfInteractive.js";
import { assetsRoute } from "./dist/ui/routes/assets.js";
import { Readable } from "node:stream";

const check = async (id, title, run) => {
  await run();
  log(id, { title, pass: true });
};
const phrase = "Acoustic features were consistent.";
const shown = "Our sample included 42,537 images (Fig. 1c).";
const raw = String.raw`Our sample included 42,537 images (Fig.~\ref{fig:first}c).`;
const tmp = dir("source-navigation");
const main = simple("\\abstract{\\chong{" + phrase + "} " + raw + "}\n" + phrase);
write(tmp, "main.tex", main.replace(/\n/g, "\r\n"));
write(tmp, "chapter.tex", "Another chapter.");
write(tmp, "tmp/backups/saved/main.tex", main);
const documents = makeSourceReader(tmp).suggestionDocs();
const rows = [phrase, shown, phrase, "We evaluate results [12].", "准确率为98.5%，见图 3。"].map(
  (text, i) => ({ sentence: i + 1, page: i < 2 ? 1 : 2, text }),
);

await check("PS1", "PDF 跳源稿按当前版本返回真实句子偏移，排除备份，保留子图标号", () => {
  const result = locatePdfSource(documents, shown);
  assert.equal(result.ambiguous, false);
  assert.equal(result.choices.length, 1);
  const choice = result.choices[0];
  assert.equal(choice.file, "main.tex");
  assert.equal(choice.originalLatex, raw);
  assert.equal(choice.start, main.indexOf(raw));
  assert.equal(choice.line, 3);
  assert.equal(main.slice(choice.start, choice.start + raw.length), raw);
  assert.equal(locatePdfSource(documents, shown.replace("1c", "1d")).choices.length, 0);
});

await check("PS2", "导航可区分同文件的重复原句，但不能将重复原句作为自动写入目标", () => {
  const result = locatePdfSource(documents, phrase);
  assert.equal(result.ambiguous, true);
  assert.deepEqual(
    result.choices.map((c) => c.start),
    [main.indexOf(phrase), main.lastIndexOf(phrase)],
  );
  assert.throws(() => selectSource(documents, phrase), { status: 422 });
  const more = locatePdfSource([...documents, { file: "other.tex", content: raw, version: "v1" }], shown, [
    "other.tex",
  ]);
  assert.equal(more.ambiguous, true);
  assert.deepEqual(
    more.choices.map((c) => c.file),
    ["other.tex", "main.tex"],
  );
});

await check("PS3", "编辑器光标及短选区按整句对齐 PDF，识别图号、引文、中文、脏草稿和歧义", () => {
  const from = main.indexOf("images");
  assert.deepEqual(locatePdfSentences(main, from, from, rows), [rows[1]]);
  assert.deepEqual(locatePdfSentences(main, from, from + 6, rows), [rows[1]]);
  assert.deepEqual(locatePdfSentences("We evaluate results~\\cite{key}.", 4, 4, rows), [rows[3]]);
  assert.deepEqual(locatePdfSentences("准确率为98.5\\%，见图~\\ref{fig:sample}。", 1, 1, rows), [rows[4]]);
  assert.deepEqual(locatePdfSentences(phrase, 0, 0, rows), [rows[0], rows[2]]);
  const natural = [{ text: "Co-existing species." }, { text: "Coexisting species." }];
  assert.deepEqual(locatePdfSentences(natural[1].text, 0, 0, natural), [natural[1]]);
  assert.deepEqual(locatePdfSentences(natural[0].text, 0, 0, natural), [natural[0]]);
  const adjacent = "\\chong{First.}" + raw;
  const cursor = adjacent.indexOf(raw);
  assert.deepEqual(locatePdfSentences(adjacent, cursor, cursor, rows), [rows[1]]);
  assert.deepEqual(locatePdfSentences(raw.replace("42,537", "42,538"), 4, 4, rows), []);
  assert.deepEqual(locatePdfSentences("% ignored\nUncompiled draft.", 3, 3, rows), []);
});

await check("PS4", "PDF 跳转接口拒绝版本过期、越界路径、无效光标和过大选区", async () => {
  const file = write(tmp, "main.pdf", "placeholder");
  const input = { pdfFile: "main.pdf", cacheKey: getPdfCacheKey(file) };
  const post = async (endpoint, params) => {
    const url = new URL("http://localhost/api/pdf/" + endpoint);
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ ...input, ...params }))]), {
      url: url.pathname,
      method: "POST",
      headers: {},
    });
    let result;
    const res = {
      writeHead() {},
      end(s) {
        result = JSON.parse(s);
      },
    };
    await assetsRoute({ url, req, res, active: { paperDir: tmp } });
    return result;
  };
  assert.equal((await post("source", { selectedText: shown })).choices[0].originalLatex, raw);
  await assert.rejects(post("source", { selectedText: shown, pdfFile: "../outside.pdf" }));
  await assert.rejects(post("locate", { excerpt: raw, start: 0, end: raw.length + 1 }), { status: 400 });
  await assert.rejects(post("source", { selectedText: "a".repeat(4097) }), { status: 400 });
  write(tmp, "main.pdf", "a different PDF version");
  await assert.rejects(post("source", { selectedText: shown }), { status: 409 });
  await assert.rejects(post("locate", { excerpt: raw, start: 1, end: 1 }), { status: 409 });
});
save("pdf-source-results");
