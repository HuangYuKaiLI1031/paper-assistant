import { dir, write, read, log, save } from "./common.mjs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";

registerHooks({
  load(url, context, next) {
    if (url.endsWith("/tools/httpClient.js"))
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export function httpGetText(url){return globalThis.search(url)} export async function httpDownloadPdfFile(){return false} export async function validatePdf(){throw Error('unexpected upload')}",
      };
    if (url.endsWith("/ui/orcaAgent.js"))
      return {
        format: "module",
        shortCircuit: true,
        source: "export function executeTaskPromptWithRole(params){return globalThis.turn(params)}",
      };
    return next(url, context);
  },
});
const {
  runJournalStudy,
  loadDistilledProfiles,
  loadJournalStudy,
  loadCorpusIndex,
  deleteCorpusItem,
  distillCorpusTrackProfile,
  addUploadedFilesToCorpus,
} = await import("./dist/ui/referenceCorpus.js");
const { journalWindow } = await import("./dist/ui/journalMatching.js");
const { loadPaperProjectConfig, updatePaperProjectConfig } = await import("./dist/ui/configManager.js");
const { journalDigest } = await import("./dist/ui/journalWriting.js");
const paperDir = dir("writing"),
  journalId = "nature-comms",
  domainTopic = "microscopic-spicule-niche";
const { from, to } = journalWindow();
const base = { paperDir, journalId, limit: 3 };
const scope = {
  broadField: "医学影像",
  articleType: "research",
  fieldTerms: ["medical imaging", "radiology"],
};
const summary = {
  stylePlaybook: "#1 交代空白再给出定量结果",
  sectionStructureNorms: "只能判断摘要",
  figureAndTableNorms: "无图注",
  samplePhrases: ["[gap] remains unclear"],
};
function work(title, topic, extra = {}) {
  return {
    title,
    doi: "10.1234/" + title.toLowerCase().replaceAll(" ", "-"),
    type: "article",
    publication_date: to,
    publication_year: Number(to.slice(0, 4)),
    primary_location: { source: { display_name: "Nature Communications", issn: ["2041-1723"] } },
    primary_topic: {
      display_name: topic,
      subfield: { display_name: "Radiology" },
      field: { display_name: "Medicine" },
    },
    abstract_inverted_index: { We: [0], observed: [1], heterogeneity: [2], across: [3], hospitals: [4] },
    ...extra,
  };
}
const pool = [
  work("Lung lesions", "Chest imaging"),
  work("Airways in children", "Chest imaging"),
  work("Brain networks", "Neuroimaging", { publication_date: from }),
  work("Vascular flow", "Angiography"),
  work("Under review", "Neuroimaging", { type: "review" }),
  work("Earlier cohort", "History", { publication_date: "2002-01-02" }),
  work("Wrong venue", "Other", { primary_location: { source: { issn: ["0000-0000"] } } }),
  work("Birds and habitats", "Wildlife", { primary_topic: null }),
  work("Only a title", "Chest imaging", { abstract_inverted_index: null }),
];
let searches = [],
  prompts = [],
  fail = false,
  results = pool,
  swap = false;
globalThis.search = async (url) => {
  searches.push(new URL(url));
  if (swap) {
    updatePaperProjectConfig(paperDir, { targetJournalId: "ieee-tip" });
    swap = false;
  }
  return JSON.stringify({ results });
};
globalThis.turn = async ({ prompt, tier }) => {
  prompts.push(prompt);
  return {
    replyText: JSON.stringify(tier === "flash" ? scope : fail ? {} : summary),
    agent: "mock",
    modelLabel: "mock",
  };
};
const check = async (id, title, fn) =>
  test(title, async () => {
    await fn();
    log(id, { title, pass: true });
  });
write(
  paperDir,
  "main.tex",
  "% " +
    "long preamble".repeat(800) +
    "\n" +
    String.raw`\documentclass{article}
\title{Synthetic focus on a narrow lesion}
\begin{document}
\input{abstract}
\end{document}`,
);
write(
  paperDir,
  "abstract.tex",
  String.raw`\begin{abstract}Specific lesion marker and results from repeated scans.\end{abstract}`,
);
updatePaperProjectConfig(paperDir, { targetJournalId: journalId, domainTopic });
await addUploadedFilesToCorpus({
  paperDir,
  track: "journal",
  files: [
    { name: "legacy.txt", base64: Buffer.from("Not a verified paper\n2005\nBackground").toString("base64") },
  ],
});
await check("JS1", "写作样本按主稿判断宽方向，独立于小领域且排除手动、过期、错刊及异类论文", async () => {
  const r = await runJournalStudy(base);
  assert.equal(r.journalProfile.paperCount, 3);
  assert.deepEqual(r.journalProfile.sampleIds, r.journalStudy.sampleIds);
  assert.equal(r.journalProfile.fullTextCount, 0);
  assert.equal(new Set(r.added.map((i) => i.journalMatch.topic)).size, 3);
  assert.match(prompts[0], /Synthetic focus/);
  assert.match(prompts[0], /Specific lesion marker/);
  assert.match(prompts[1], /仅有摘要/);
  assert.match(prompts[1], /论证/);
  assert.ok(!prompts.some((p) => p.includes(domainTopic)));
  assert.doesNotMatch(
    prompts[1],
    /Not a verified|Only a title|Wrong venue|Earlier cohort|Birds and|Under review/,
  );
  assert.deepEqual(
    searches.map((u) => u.searchParams.get("search")),
    scope.fieldTerms,
  );
  for (const u of searches) {
    assert.equal(u.hostname, "api.openalex.org");
    const filters = u.searchParams.get("filter");
    for (const key of [
      "from_publication_date:" + from,
      "to_publication_date:" + to,
      "primary_location.source.issn:2041-1723",
    ])
      assert.ok(filters.includes(key));
    assert.doesNotMatch(u.href, /lesion|niche|marker/);
  }
  assert.equal(loadPaperProjectConfig(paperDir).domainTopic, domainTopic);
  assert.equal(loadDistilledProfiles(paperDir).journalProfile.stylePlaybook, summary.stylePlaybook);
  summary.stylePlaybook = ["先陈述共识", "再交代空白"];
});
await check("JS2", "重复采集复用旧卡片，分析失败保留批次，重试无检索且不会分析过期批次", async () => {
  const old = loadJournalStudy(paperDir);
  fail = true;
  const result = await runJournalStudy(base);
  assert.equal(result.added.length, 0);
  assert.equal(result.skippedDuplicates, 3);
  assert.ok(result.analysisError);
  assert.equal(loadDistilledProfiles(paperDir).journalProfile, null);
  assert.equal(loadCorpusIndex(paperDir).length, 4);
  const before = searches.length;
  fail = false;
  await assert.rejects(runJournalStudy({ ...base, retry: true, studyId: old.id }), { status: 409 });
  const again = await runJournalStudy({ ...base, retry: true, studyId: result.journalStudy.id });
  assert.equal(searches.length, before);
  assert.deepEqual(again.journalProfile.sampleIds, old.sampleIds);
  assert.equal(again.journalProfile.stylePlaybook, "先陈述共识\n再交代空白");
});
await check("JS3", "检索无有效命中时保留已有结果，删除依据条目和切换期刊后失效", async () => {
  results = [work("Retracted", "Old", { is_retracted: true })];
  await assert.rejects(runJournalStudy(base), { status: 422 });
  const jp = loadDistilledProfiles(paperDir).journalProfile;
  assert.equal(jp.paperCount, 3);
  // Simulate a later PDF upload exposing a misclassified commentary.
  const index = JSON.parse(read(paperDir, "corpora/index.json"));
  const mislabeled = index.items.find((i) => i.id === jp.sampleIds[0]);
  const localFileRel = "corpora/journal/uploaded/misclassified.txt";
  const textExcerpt = "Comment\nDOI: 10.1234/sample";
  write(paperDir, localFileRel, textExcerpt);
  Object.assign(mislabeled, { fullTextStatus: "available", textExcerpt, localFileRel });
  write(paperDir, "corpora/index.json", JSON.stringify(index));
  assert.equal(loadDistilledProfiles(paperDir).journalProfile, null);
  assert.equal(loadJournalStudy(paperDir).sampleIds.length, 2);
  results = pool;
  const refreshed = await runJournalStudy(base);
  assert.equal(refreshed.journalProfile.paperCount, 3);
  assert.ok(!refreshed.journalProfile.sampleIds.includes(mislabeled.id));
  assert.equal(refreshed.added.length, 1);
  deleteCorpusItem(paperDir, refreshed.journalProfile.sampleIds[0]);
  assert.equal(loadDistilledProfiles(paperDir).journalProfile, null);
  assert.equal(loadJournalStudy(paperDir).sampleIds.length, 2);
  results = pool;
  swap = true;
  const previous = read(paperDir, "corpora/index.json");
  await assert.rejects(runJournalStudy(base), { status: 409 });
  assert.equal(read(paperDir, "corpora/index.json"), previous);
  assert.equal(loadJournalStudy(paperDir), null);
  assert.equal(loadDistilledProfiles(paperDir).journalProfile, null);
  await assert.rejects(runJournalStudy(base), { status: 409 });
  await assert.rejects(distillCorpusTrackProfile({ paperDir, track: "journal" }), { status: 422 });
});
await check("JS4", "允许明确指定文章类型和大方向，无需提交主稿，按正文证据提取篇章与图注", async () => {
  const other = dir("override");
  updatePaperProjectConfig(other, { targetJournalId: journalId });
  const inputs = { paperDir: other, articleType: "review", broadField: "医学影像学" };
  const res = await runJournalStudy(inputs);
  assert.equal(res.added.length, 1);
  assert.equal(res.journalStudy.articleType, "review");
  assert.equal(res.journalStudy.broadField, inputs.broadField);
  assert.doesNotMatch(prompts.at(-2), /稿件节选/);
  const raw = "Header ".repeat(200) + "\n1 Introduction\nMotivation\nResults\nFinding\nFig. 2 Observations";
  const sample = journalDigest([{ ...res.added[0], fullTextStatus: "available" }], [raw]);
  assert.equal(sample.fullTextCount, 1);
  const abstract = "This long abstract ends with seven distinctive words on the fish community.";
  const withoutHeading = journalDigest(
    [{ ...res.added[0], abstract, fullTextStatus: "available" }],
    [
      abstract.replace("fish", "ﬁsh") +
        "\n\nOpening rationale. " +
        "body ".repeat(150) +
        "\nResults from a sentence\n" +
        "body ".repeat(150) +
        "\nResults\nEvidence\nDiscussion\nCaveat\nMethods\nSampling",
    ],
  );
  for (const word of ["摘要后正文 Opening rationale", "Evidence", "Caveat", "Sampling"])
    assert.ok(withoutHeading.digest.includes(word));
  assert.ok(!withoutHeading.digest.includes("Results from a sentence"));
  for (const word of ["Motivation", "Finding", "Observations"]) assert.ok(sample.digest.includes(word));
});
await check("JS5", "自定义滚动年数用于检索、复核、指南与重新分析，兼容早期两年批次", async () => {
  const other = dir("years");
  updatePaperProjectConfig(other, { targetJournalId: journalId, journalYearsBack: 5 });
  const firstDate = (years) => journalWindow(new Date(), years).from;
  const args = { paperDir: other, broadField: scope.broadField, articleType: scope.articleType };
  results = [
    work("Older", "Older cohort", { publication_date: firstDate(6) }),
    work("Valid long", "Earlier cohort", { publication_date: firstDate(4) }),
    work("New", "Current cohort"),
  ];
  const wide = await runJournalStudy(args);
  assert.deepEqual(
    wide.added.map((p) => p.title),
    ["Valid long", "New"],
  );
  assert.equal(wide.journalStudy.from, firstDate(5));
  assert.ok(
    searches
      .at(-1)
      .searchParams.get("filter")
      .includes("from_publication_date:" + firstDate(5)),
  );
  assert.equal(loadDistilledProfiles(other).journalProfile.yearsBack, 5);
  const before = searches.length;
  const reused = await runJournalStudy({ ...args, retry: true, yearsBack: 1, studyId: wide.journalStudy.id });
  assert.equal(searches.length, before);
  assert.equal(reused.journalProfile.paperCount, 2);
  const limited = await runJournalStudy({ ...args, yearsBack: 1 });
  assert.equal(limited.journalStudy.from, firstDate(1));
  assert.equal(limited.journalProfile.paperCount, 1);
  assert.equal(limited.journalProfile.yearsBack, 1);
  assert.equal(loadCorpusIndex(other).length, 2);
  const index = JSON.parse(read(other, "corpora/index.json"));
  delete index.journalStudy.yearsBack;
  index.journalStudy.from = firstDate(2);
  write(other, "corpora/index.json", JSON.stringify(index));
  assert.equal(loadJournalStudy(other).yearsBack, 2);
  for (const yearsBack of [0, -2, 3.5, 101])
    await assert.rejects(runJournalStudy({ ...args, yearsBack }), { status: 400 });
});
save("journal-study-results");
