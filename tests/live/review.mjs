import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
export async function run({ api, paper, pass }) {
  const chapter = path.join(paper, "chapter.tex");
  fs.writeFileSync(
    path.join(paper, "main.tex"),
    "\\documentclass{article}\n\\begin{document}\nThe study enrolled 47 participants.\n\\input{chapter}\n\\end{document}\n",
  );
  const filler = Array.from(
    { length: 160 },
    (_, i) =>
      "Observation " +
      (i + 1) +
      ": The reference signal was recorded at the same time on each day of the experiment.\n",
  ).join("");
  fs.writeFileSync(chapter, filler + "The analysis includes 49 participants.\nThe results is consistent.\n");
  const scope = {
    scopeMode: "main",
    entryTex: "main.tex",
    modelSpec: { agent: "codex", model: "auto", effort: "low" },
  };
  const { taskId } = await api("ai/full-review", {
    async: true,
    ...scope,
    reviewMode: "auto",
    requirement:
      "请在总评中明确列出入组和分析两个样本数（阿拉伯数字），只提出一条修改建议，改正 results 所在完整句的主谓一致错误。",
  });
  let res;
  for (let i = 0; i < 420; i++) {
    const { task } = await api("tasks/detail?id=" + encodeURIComponent(taskId));
    if (task.status === "completed") {
      res = task.result;
      break;
    }
    if (["failed", "cancelled"].includes(task.status)) throw Error(task.error || task.status);
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert.ok(res);
  assert.equal(res.reviewContext.mode, "file");
  assert.ok(
    res.complete &&
      res.sessionId &&
      res.coverage.length >= 3 &&
      res.summary.includes("47") &&
      res.summary.includes("49"),
  );
  assert.equal(res.items[0]?.targetTexFile, "chapter.tex");
  assert.match(res.items[0].proposedLatex, /results are/);
  assert.ok(!fs.readdirSync(path.join(paper, ".paper-assistant")).some((f) => /^review-.*\.txt$/.test(f)));
  pass("REVIEW-FILE", { files: 2, ranges: res.coverage.length, checked: true });
  const follow = (question) => api("ai/review-followup", { ...scope, sessionId: res.sessionId, question });
  const again = await follow("当前稿件分析人数是多少？用阿拉伯数字回答。");
  assert.equal(again.reviewContext.mode, "reuse");
  assert.equal(again.reviewContext.sentChars, 0);
  assert.ok(again.sessionId === res.sessionId && again.answer.includes("49"));
  pass("REVIEW-REUSE", { sentChars: 0 });
  fs.writeFileSync(chapter, filler + "The analysis includes 46 participants.\nThe results is consistent.\n");
  const delta = await follow("更新后分析人数是多少？用阿拉伯数字回答。");
  assert.equal(delta.reviewContext.mode, "delta");
  assert.ok(delta.sessionId === res.sessionId && delta.answer.includes("46"));
  pass("REVIEW-DELTA", { sentChars: delta.reviewContext.sentChars });
}
