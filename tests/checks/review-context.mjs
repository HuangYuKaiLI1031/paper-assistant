import fs from "node:fs";
import path from "node:path";
import { reviewFile, verifyReviewedFiles } from "./dist/ui/reviewFile.js";
import { reviewParts } from "./dist/ui/reviewDocuments.js";
import { versionOf } from "./dist/lib/files.js";
import { dir, log, save, write } from "./common.mjs";
import assert from "node:assert/strict";
import { reviewEdits, prepareReviewUpdate, startReview, forgetReview } from "./dist/ui/reviewContext.js";

function check(id, title, run) {
  run();
  log(id, { title, pass: true });
}
const doc = (content) => ({ file: "main.tex", content });
function apply(before, after) {
  const changes = reviewEdits(before, after);
  let result = before;
  for (const c of changes.slice().reverse()) {
    result = result.slice(0, c.start) + c.text + result.slice(c.end);
  }
  assert.equal(result, after);
  return changes.map((e) => e.text).join("");
}

check("RD1", "一行多句只补发实际更改的句子，摘要修订宏、未改邻句及行尾不重发", () => {
  const before = "\\abstract{\\chong{Stable title.} Old sentence. Stable tail.}";
  const after = before.replace("Old sentence.", "A different sentence.");
  assert.equal(apply(before, after).trim(), "A different sentence.");
  const update = prepareReviewUpdate([doc(after)], [doc(before)]);
  assert.equal(update.usage.mode, "delta");
  assert.ok(update.blocks[0].includes("A different sentence.") && !update.blocks[0].includes("Stable"));
  assert.equal(apply("Stable. Removed.", "Stable."), "");
  assert.equal(apply("Stable.", "Stable.\nNew.").trim(), "New.");
  assert.equal(apply("不变。旧句。不变。", "不变。新句。不变。"), "新句。");
});

check("RD2", "增删、重复、换序、Unicode、换行和多点修改都能逐字符恢复当前版本", () => {
  let seed = 103;
  const random = (max) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max;
  const units = [
    "重复。",
    "A. ",
    "\\ref{fig:x}c. ",
    "\\item More!\n",
    "\\emph{X}",
    "∆⚛🧪",
    "B.\n",
    "\n",
    "\n\n",
    " ",
  ];
  const sample = () => Array.from({ length: random(40) }, () => units[random(units.length)]).join("");
  for (let i = 0; i < 500; i++) apply(sample(), sample());
  const one = doc("Begin.\n\n" + "Sentence. ".repeat(2400) + "End.");
  const two = doc(one.content.replace("Begin.", "Added.").replace("End.", "New conclusion."));
  assert.ok(!apply(one.content, two.content).includes("Sentence"));
  const full = prepareReviewUpdate([one]);
  assert.ok(full.blocks.length > 1);
  const same = prepareReviewUpdate([one], [one]);
  assert.equal(same.usage.sentChars, 0);
  assert.equal(same.blocks.length, 1);
  assert.ok(!same.blocks[0].includes("Sentence."));
});

check("RD3", "仅复用已确认的同一稿件和会话，失败、外部变更、重置及强制重发均回退全文", () => {
  const docs = [doc("Current draft.")];
  const start = (reply = "reply", scope = "workspace", force = false) =>
    startReview("sid", scope, reply, force);
  const prime = () => start().commit("reply", docs);
  prime();
  assert.deepEqual(start().prior, docs);
  assert.equal(start().prior, undefined);
  prime();
  assert.equal(start("external").prior, undefined);
  prime();
  assert.equal(start("reply", "other").prior, undefined);
  prime();
  assert.equal(start("reply", "workspace", true).prior, undefined);
  prime();
  forgetReview("sid");
  assert.equal(start().prior, undefined);
});

check("RD4", "重复总评、条目和指南不重复附带，改写方案和换刊要求能单独更新", () => {
  const first = startReview("sid", "workspace", "");
  const item = {
    id: "1",
    targetTexFile: "main.tex",
    issue: "Issue",
    originalLatex: "A.",
    proposedLatex: "B.",
  };
  first.reviewed("summary", [item]);
  first.guidance("guide");
  first.commit("reply", [doc("A.")]);
  const next = startReview("sid", "workspace", "reply");
  assert.equal(next.summary("summary"), "");
  assert.equal(next.digest("#1 [main.tex] Issue | A. -> B."), "");
  assert.equal(next.guidance("guide").includes("guide"), false);
  assert.equal(next.knownItem("1", "main.tex", "A.", "B.").sameProposal, true);
  assert.equal(next.knownItem("1", "main.tex", "A.", "C.").sameProposal, false);
  assert.equal(next.knownItem("1", "main.tex", "Changed.", "B."), undefined);
  assert.equal(next.guidance("new guide"), "new guide");
  assert.equal(next.summary("new summary"), "new summary");
});
check("RD-FILE", "分节回执必须完整有序，原稿或快照变更均不可沿用", () => {
  const root = dir("snapshot");
  const content = "Sample sentence.\n".repeat(60);
  write(root, "main.tex", content);
  write(root, "discard.tex", "not included");
  const docs = [{ ...doc(content), version: versionOf(content) }];
  const parts = reviewParts(docs, 400);
  const file = reviewFile(root, parts);
  const folder = path.join(root, ".paper-assistant");
  const location = path.join(folder, fs.readdirSync(folder)[0]);
  const snapshot = fs.readFileSync(location, "utf8");
  const receipts = [...snapshot.matchAll(/=== RECEIPT ([0-9a-f]+) ===/g)].map((m) => m[1]);
  assert.ok(!snapshot.includes("not included") && receipts.length === parts.length && receipts.length > 1);
  assert.ok(!receipts.some((id) => file.instructions.includes(id)));
  assert.ok(file.verified({ receipts }));
  assert.ok(!file.verified({ receipts: receipts.slice(1) }));
  assert.ok(!file.verified({ receipts: [...receipts].reverse() }));
  fs.appendFileSync(location, "new content");
  assert.ok(!file.verified({ receipts }));
  file.remove();
  assert.ok(!fs.existsSync(location));
  verifyReviewedFiles(root, docs);
  write(root, "main.tex", "Changed.");
  assert.throws(() => verifyReviewedFiles(root, docs), /源稿已更改/);
});
save("review-context-results");
