import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { journalWindow } from "../../dist/ui/journalMatching.js";
import { writingContext } from "../../dist/ui/orcaAgent.js";

// Both the manuscript and the working directory are synthetic. Keep the
// real online sample titles, downloads and model output out of the report.
export async function run({ api, paper, pass }) {
  assert.match(path.basename(path.dirname(paper)), /^pa-live-/);
  const journalId = "nature-comms";
  const domainTopic = "narrow topic sentinel: alpine beetle trap colours";
  const file = path.join(paper, "study-sample.tex");
  const original = await api("corpora/overview");
  fs.writeFileSync(
    file,
    String.raw`\documentclass{article}
\title{Alpine beetle richness across meadow edges}
\begin{document}
\begin{abstract}
We measured how habitat fragmentation affects beetle communities in alpine meadows. We surveyed beetle species in matched meadow plots with different degrees of forest cover. Species richness was higher near intact habitat edges. These field observations provide evidence for local effects of landscape structure on biodiversity.
\end{abstract}
\end{document}`,
    { flag: "wx" },
  );
  await api("config/paper", {
    mainTexFile: "study-sample.tex",
    targetJournalId: journalId,
    domainTopic,
    injectJournalStyle: true,
    injectDomainCorpus: false,
  });
  const yearsBack = 4;
  const response = await api("corpora/journal-study", { journalId, limit: 3, yearsBack });
  const { journalStudy: study, journalProfile: profile } = response;
  assert.equal(study.articleType, "research");
  assert.equal(study.journalId, journalId);
  assert.ok(study.fieldTerms.every((term) => !/alpine|beetle|meadow|trap|sentinel/i.test(term)));
  assert.ok(study.sampleIds.length >= 2);
  const samples = response.items.filter((item) => study.sampleIds.includes(item.id));
  const { from, to } = journalWindow(new Date(), yearsBack);
  assert.equal(study.yearsBack, yearsBack);
  assert.deepEqual([study.from, study.to], [from, to]);
  assert.ok(
    samples.every(
      (i) =>
        i.track === "journal" &&
        i.journalId === journalId &&
        i.journalMatch.articleType === "research" &&
        i.journalMatch.publicationDate >= from &&
        i.journalMatch.publicationDate <= to &&
        /Nature Communications/i.test(i.venue),
    ),
  );
  for (const sample of samples)
    assert.doesNotMatch(
      sample.textExcerpt,
      /^\s*(?:Comment(?:ary)?|Review|Editorial|Correction|Perspective)\s*[\r\n]/i,
    );
  const topics = new Set(samples.map((i) => i.journalMatch.topic).filter(Boolean));
  pass("JOURNAL-SCOPE", {
    field: study.broadField,
    articleType: study.articleType,
    from,
    to,
    samples: samples.length,
    topics: topics.size,
  });
  assert.ok(!response.analysisError, response.analysisError);
  assert.ok(profile?.stylePlaybook && profile.sectionStructureNorms && profile.samplePhrases.length);
  assert.ok(profile.sampleIds.every((id) => study.sampleIds.includes(id)));
  const saved = await api("corpora/overview");
  assert.deepEqual(saved.journalProfile.sampleIds, profile.sampleIds);
  assert.equal(saved.paperConfig.domainTopic, domainTopic);
  assert.equal(saved.paperConfig.journalYearsBack, yearsBack);
  assert.deepEqual(saved.extractedDirection, original.extractedDirection);
  const guide = writingContext(paper, false, "Methods");
  assert.equal(guide.guideCount, profile.paperCount);
  assert.ok(guide.styleGuide.length < 350);
  pass("JOURNAL-WRITING", {
    used: profile.paperCount,
    withBody: profile.fullTextCount,
    templates: profile.samplePhrases.length,
  });
  const review = await api("ai/full-review", {
    journalId,
    scopeMode: "main",
    entryTex: "study-sample.tex",
    requirement:
      "根据本次目标期刊与写作样本，只审阅合成摘要。请在总评中写出目标期刊英文全名，并指出可借鉴的一种写作手法，勿照搬原句。",
  });
  assert.equal(review.reviewJournal.id, journalId);
  assert.equal(review.reviewJournal.guideCount, profile.paperCount);
  assert.match(review.summary, /Nature Communications/i);
  assert.equal(review.complete, true);
  pass("JOURNAL-REVIEW", { target: review.reviewJournal.name, mentionsTarget: true });
  const selectedText = "Species richness was higher near intact habitat edges.";
  const polished = await api("ai/suggest", {
    selectedText,
    activeTex: "study-sample.tex",
    userInstruction: "参照目标期刊的写作指南改进这句结果表达，请勿推断因果，勿添加数据。",
  });
  assert.ok(polished.options.length && polished.originalLatex.includes(selectedText));
  assert.equal(polished.targetTexFile, "study-sample.tex");
  assert.equal(polished.guideCount, profile.paperCount);
  pass("JOURNAL-POLISH", { choices: polished.options.length });
  await api("config/paper", { targetJournalId: "ieee-tip" });
  const switched = await api("corpora/overview");
  assert.equal(switched.journalStudy, null);
  assert.equal(switched.journalProfile, null);
  assert.equal(writingContext(paper, false, "Methods").guideCount, 0);
  pass("JOURNAL-BINDING", { domainUntouched: true, noCrossVenueGuidance: true });
  const sources = ["ieee-tmi", "ieee-tip"];
  const within = await api("corpora/crawl", {
    track: "domain",
    journalIds: sources,
    query: "image segmentation",
    limit: 2,
    maxLimit: 90,
  });
  const selected = within.added.map((item) => item.journalId);
  assert.deepEqual(new Set(selected), new Set(sources));
  assert.equal(selected.length, 2);
  assert.ok(
    within.added.every(
      (item) =>
        item.track === "domain" &&
        item.metadataSource === "openalex" &&
        /IEEE Transactions on (?:Medical Imaging|Image Processing)/i.test(item.venue),
    ),
  );
  const latest = (await api("corpora/overview")).paperConfig;
  assert.deepEqual(latest.domainJournalIds, sources);
  assert.equal(latest.domainMaxLimit, 90);
  assert.equal(latest.domainCollectLimit, 2);
  assert.equal(latest.journalYearsBack, yearsBack);
  assert.equal(latest.targetJournalId, "ieee-tip");
  pass("DOMAIN-VENUES", { sources: selected, limit: latest.domainCollectLimit, max: latest.domainMaxLimit });
}
