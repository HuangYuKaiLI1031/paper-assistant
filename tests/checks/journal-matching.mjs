import assert from "node:assert/strict";
import { test } from "node:test";
import { log, save } from "./common.mjs";
import {
  journalWindow,
  matchJournalWork,
  diverseJournalSample,
  fitsJournalHeader,
} from "./dist/ui/journalMatching.js";

async function check(id, title, fn) {
  await test(title, () => {
    fn();
    log(id, { title, pass: true });
  });
}

const window = journalWindow(new Date(2026, 11, 26, 23, 59));
const scope = {
  articleType: "research",
  broadField: "医学影像",
  fieldTerms: ["Medical imaging", "radiology", "diagnostic imaging"],
};
const topic = (name, subfield, field = "Medicine") => ({
  display_name: name,
  subfield: { display_name: subfield },
  field: { display_name: field },
});
const work = {
  title: "Quantifying myocardial perfusion",
  type: "article",
  publication_date: "2025-07-02",
  primary_topic: topic("Cardiac MRI", "Radiology, Nuclear Medicine and Imaging"),
};
const match = (extra, articleType = "research") =>
  matchJournalWork({ ...work, ...extra }, { ...scope, articleType }, window);

await check("JM1", "近两年使用本地滚动日期，保留两个端点，排除日期不完整、过期和未发表记录", () => {
  assert.deepEqual(window, { from: "2024-12-26", to: "2026-12-26" });
  assert.deepEqual(journalWindow(new Date(2024, 1, 29)), { from: "2022-02-28", to: "2024-02-29" });
  assert.equal(journalWindow(new Date(2024, 1, 29), 4).from, "2020-02-29");
  assert.equal(journalWindow(new Date(2024, 1, 29), 1).from, "2023-02-28");
  for (const date of [window.from, window.to])
    assert.equal(match({ publication_date: date }).publicationDate, date);
  for (const date of ["2024-12-25", "2026-12-27", "2025-02-29", "2025-13-22", "2026", undefined])
    assert.equal(match({ publication_date: date, publication_year: 2026 }), undefined);
});

await check("JM2", "综合刊跨子方向匹配主题和次级学科，不要求相同病灶、数据或任务", () => {
  const other = topic("Human motivation", "Psychology", "Psychology");
  const lung = topic("Therapeutic ultrasound", "Medical Imaging", "Engineering");
  assert.equal(match({}).matchedTerm, "radiology");
  assert.equal(match({ primary_topic: other }), undefined);
  const cross = match({ title: "Advances in lung assessment", primary_topic: other, topics: [other, lung] });
  assert.equal(cross.topic, "Therapeutic ultrasound");
  assert.equal(cross.field, "Engineering");
  assert.equal(cross.matchedTerm, "Medical imaging");
  assert.equal(
    match({ primary_topic: other, keywords: [{ display_name: "diagnostic-imaging" }] }).matchedTerm,
    "diagnostic imaging",
  );
  assert.equal(
    match({ primary_topic: null, abstract: "我们评估了医学影像的重复性。" }).matchedTerm,
    "医学影像",
  );
  assert.equal(
    matchJournalWork(
      { ...work, title: "Neural networks in diagnostic imaging" },
      { ...scope, broadField: "Neural network", fieldTerms: [] },
      window,
    )?.matchedTerm,
    "Neural network",
  );
  assert.equal(
    matchJournalWork(
      { ...work, title: "Brain evaluation" },
      { ...scope, broadField: "AI", fieldTerms: [] },
      window,
    ),
    undefined,
  );
});

await check("JM3", "排除撤稿、勘误、社论和书评，保留有关误差校正的原始研究", () => {
  for (const extra of [
    { is_retracted: true },
    { is_paratext: true },
    { type: "editorial" },
    { abstract: "In this commentary, we discuss new findings from an earlier study." },
    { abstract: "In a recent article, Smith et al. use a dataset to identify new patterns." },
    { type: "letter", type_crossref: "journal-article" },
    { title: "Publisher Correction: Quantifying cardiac perfusion" },
    { title: "Author's correction to a previous article" },
    { title: "Erratum: incorrectly specified dose" },
    { title: "Book review: MRI in lung disease" },
  ])
    assert.equal(match(extra), undefined);
  assert.ok(match({ title: "Correction of motion artifacts improves scan reliability" }));
  assert.equal(fitsJournalHeader("Comment\r\nhttps://doi.org/10.1000/a", "research"), false);
  assert.equal(fitsJournalHeader("Journal of Imaging\nOPEN ACCESS Review Article", "research"), false);
  assert.equal(fitsJournalHeader("Review Article\nTitle", "review"), true);
  assert.equal(fitsJournalHeader("Case report\nTitle", "methods"), false);
  assert.equal(fitsJournalHeader("Article\nTitle\nReview\nComment", "research"), true);
});

await check("JM4", "同类型匹配区分综述、问卷研究、方法和病例报告", () => {
  const fixtures = [
    ["review", { type: "review" }],
    ["review", { title: "A systematic review of case reports" }],
    ["review", { title: "Segmentation methods: A survey" }],
    ["review", { abstract: "This paper surveys current approaches." }],
    ["review", { abstract: "We provide a comprehensive survey of related models." }],
    ["review", { title: "Medical imaging: meta-analysis of two trials" }],
    ["research", { title: "A cross-sectional survey of participants at ten hospitals" }],
    ["research", { abstract: "A previous review noted concerns. We used an established algorithm." }],
    ["research", { title: "A retrospective chart review of patients" }],
    ["methods", { title: "A new method for cardiac imaging" }],
    ["methods", { abstract: "Here we propose a fast synthesis algorithm." }],
    ["methods", { abstract: "We develop time-dependent graphs, a computational modelling framework." }],
    ["case-report", { title: "Gastric lesions: a case report" }],
    ["case-report", { abstract: "We report a case of a rare complication." }],
  ];
  for (const [type, extra] of fixtures) {
    assert.equal(match(extra, type)?.articleType, type, JSON.stringify(extra));
    assert.equal(match(extra, type === "research" ? "review" : "research"), undefined);
  }
});

await check("JM5", "先跨子学科再跨主题抽样，按 DOI 和题名合并重复命中，保留同级候选顺序", () => {
  const paper = (title, doi, subfield, topic) => ({
    title,
    doi,
    journalMatch: { ...match({}), subfield, topic },
  });
  const inputs = [
    paper("One", "10.1000/A", "Imaging", "Oncology"),
    paper("Two", "10.1000/B", "Imaging", "Oncology"),
    paper("One.", "", "Other", "New"),
    paper("Second hit", "https://doi.org/10.1000/a", "Other", "New"),
    paper("Three", "10.1000/C", "Imaging", "Neurology"),
    paper("Four", "10.1000/D", "Biomedical engineering", "Reconstruction"),
  ];
  assert.deepEqual(diverseJournalSample(inputs, 3), [inputs[0], inputs[5], inputs[4]]);
  assert.deepEqual(diverseJournalSample(inputs, 20), [inputs[0], inputs[5], inputs[4], inputs[1]]);
  const incidental = paper("Incidental", "", "Physics", "Networks");
  incidental.journalMatch = match({
    primary_topic: topic("Networks", "Physics", "Physics"),
    abstract: "Applications include radiology.",
  });
  assert.equal(incidental.journalMatch.evidence, "abstract");
  assert.deepEqual(diverseJournalSample([incidental, ...inputs], 3), [inputs[0], inputs[5], inputs[4]]);
  assert.equal(inputs[0].title, "One");
  assert.deepEqual(diverseJournalSample(inputs, 0), []);
  const sparse = ["Radiology A", "Radiology B", "Diagnostic imaging C"].map((title) => ({
    title,
    journalMatch: match({ primary_topic: null, title }),
  }));
  assert.deepEqual(diverseJournalSample(sparse, 2), [sparse[0], sparse[2]]);
});
save("journal-matching-results");
