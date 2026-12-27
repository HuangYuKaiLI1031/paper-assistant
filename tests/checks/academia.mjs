import { dir, write, read, simple, save, log } from "./common.mjs";
import { registerHooks } from "node:module";
import fs from "node:fs";
import path from "node:path";
registerHooks({
  load(url, context, next) {
    if (url.endsWith("/tools/httpClient.js"))
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export function httpGetText(url){return globalThis.mock(url)} export async function httpDownloadPdfFile(){return false} export async function validatePdf() {throw Error(\'unexpected upload\')}",
      };
    return next(url, context);
  },
});
const {
  parseBibEntries,
  upgradeBibEntryInFile,
  verifyPaperBibFile,
  appendCorpusPaperToBib,
  generateJournalBooktabsLatex,
} = await import("./dist/ui/academicTools.js");
const { addUploadedFilesToCorpus, loadCorpusIndex } = await import("./dist/ui/referenceCorpus.js");
const { searchArxiv } = await import("./dist/tools/searchArxiv.js");
const paperDir = dir("corpus");
const items = await addUploadedFilesToCorpus({
  paperDir,
  track: "domain",
  files: [
    "Fantastic Testing Example One\nTest Writer\n2015\n",
    "Fantastic Testing Example Two\nOther Writer\n2014\n",
  ].map((t, i) => ({
    name: "fixture" + i + ".txt",
    base64: Buffer.from(t).toString("base64"),
  })),
});
log(
  "uploaded",
  items.map((it) => ({
    source: it.title,
    authors: it.authors,
    year: it.year,
    bib: it.bibtex,
  })),
);
let blocked = false;
try {
  appendCorpusPaperToBib({ paperDir, corpusItemId: items[0].id });
} catch (e) {
  blocked = e.status === 422;
}
log("metadata_guard", { blocked, untouched: !fs.existsSync(path.join(paperDir, "references.bib")) });
log(
  "added_to_bib",
  items.map((it) => appendCorpusPaperToBib({ paperDir, corpusItemId: it.id, confirmed: true })),
);
log("bib_count", parseBibEntries(read(paperDir, "references.bib")).length);
const bib =
  "@article{test_one,\n  title={Identical test results},\n  author={Different Person},\n  year={2025},\n  doi={10.0000/synthetic-a}\n}\n";
const zh = "@article{test_zh,\n  title={同一标题测试},\n  year={2025},\n  doi={10.0000/synthetic-b}\n}\n";
const missed =
  '@article{untitled, author={X}, year={2025}}\n@book(parenthesized, title="Fixture",year=2025)\n';
write(paperDir, "test.bib", bib + zh + missed);
globalThis.mock = async (url) =>
  JSON.stringify({
    results: [
      {
        title: decodeURIComponent(url).includes("同一") ? "同一标题测试" : "Identical test results",
        authorships: [{ author: { display_name: "Some Other Author" } }],
        publication_year: 2025,
        primary_location: { source: { display_name: "Synthetic Fixture" } },
        doi: "https://doi.org/10.0000/synthetic-b",
      },
    ],
  });
const titles = await verifyPaperBibFile(paperDir, "test.bib");
log("bib_matching", {
  totalGiven: 4,
  totalParsed: titles.total,
  verification: titles.items.map((t) => ({
    key: t.key,
    status: t.status,
    score: t.similarityScore,
    matchedDoi: t.matchedDoi,
  })),
});
globalThis.mock = async () => {
  throw new Error("Offline fixture");
};
const offline = await verifyPaperBibFile(paperDir, "test.bib");
log("offline_bib", offline.items[0].note);
log("offline_counts", { serviceErrorCount: offline.serviceErrorCount, unparsedCount: offline.unparsedCount });
{
  const preprint =
    '@misc{keepMe,\r\n title={精度与效率的比较},\r\n author={王小明 and J{\\"o}rg Beispiel},\r\n year={2023},\r\n archivePrefix={arXiv}, eprint={2301.12345},\r\n volume={30}, pages={45--49}, note={custom {A, B}}\r\n}\r\n';
  const doiRecord =
    "@article{roundTrip, title={精度与效率的比较}, author={王小明 and Beispiel, Jörg}, year={2025}, doi={10.0000/fixture}}";
  write(paperDir, "upgrade.bib", preprint + doiRecord);
  globalThis.mock = async (url) =>
    url.includes("arxiv.org")
      ? "<feed><entry><id>https://arxiv.org/abs/2301.12345v1</id><title>精度与效率的比较</title><published>2023-01-30</published><author><name>王小明</name></author><author><name>Jörg Beispiel</name></author></entry></feed>"
      : JSON.stringify({
          results: [
            {
              title: "精度与效率的比较",
              authorships: [
                { author: { display_name: "王小明" } },
                { author: { display_name: "Jörg Beispiel" } },
              ],
              publication_year: 2025,
              doi: "10.0000/fixture",
              primary_location: { source: { display_name: "Test Journal" } },
            },
          ],
        });
  const result = await verifyPaperBibFile(paperDir, "upgrade.bib");
  const first = result.items[0];
  const payload = {
    paperDir,
    bibRelPath: "upgrade.bib",
    citeKey: "keepMe",
    newBibtex: first.suggestedBibtex,
    version: result.version,
  };
  if (first.suggestedBibtex) upgradeBibEntryInFile(payload);
  const upgraded = read(paperDir, "upgrade.bib");
  const [record] = parseBibEntries(upgraded);
  let stale = false;
  try {
    upgradeBibEntryInFile(payload);
  } catch (e) {
    stale = e.status === 409;
  }
  const after = await verifyPaperBibFile(paperDir, "upgrade.bib");
  log("upgrade", {
    verified: result.items[1].status === "verified",
    partial: titles.items[1].status === "unverified",
    formal: first.status === "preprint_upgradable" && record.doi === "10.0000/fixture",
    key: record.key === "keepMe" && upgraded.endsWith(doiRecord),
    fields:
      record.fields.pages === "45--49" &&
      record.fields.volume === "30" &&
      record.fields.note === "custom {A, B}" &&
      !/(?<!\r)\n/.test(upgraded),
    unchanged: stale && read(paperDir, "upgrade.bib") === upgraded,
    resolved: after.items[0].status === "verified",
  });
}
globalThis.mock = async () =>
  "<feed><entry><id>https://arxiv.org/abs/fixture</id><title>Fixture A &amp; B: 30% alpha_beta</title><author><name>Test Fixture</name></author><summary>fixture</summary></entry></feed>";
const arxiv = (await searchArxiv("fixture"))[0];
log("arxiv_fixture", {
  year: arxiv.year,
  published: arxiv.published,
  bibtex: arxiv.bibtex,
});
for (const [name, raw] of Object.entries({
  quoted: 'Method,Score\n"Alpha, Beta",89\nGamma,90',
  down: "Method,Cost ↓\nA,1\nB,2",
  precision: '[{"Method":"A","p":0.00001234},{"Method":"B","p":0.00003678}]',
  scientific: "Method,Accuracy\nA,9e-6\nB,1e-2",
  normal: "Method,MAE\nA,0.1\nB,0.2",
})) {
  const out = generateJournalBooktabsLatex({ paperDir, rawDataText: raw });
  log("table_" + name, {
    cols: out.colCount,
    rows: out.latexTable.split("\n").filter((l) => l.includes(" & ")),
  });
}
const { crawlAcademicPapersIntoCorpus } = await import("./dist/ui/referenceCorpus.js");
const { resolveFigureContextInPaper } = await import("./dist/ui/figureContext.js");
const { runNotationAndAcronymGuard } = await import("./dist/ui/academicTools.js");
const reg = dir("concurrent-index");
let release, started;
const block = new Promise((r) => (release = r)),
  sent = new Promise((r) => (started = r));
globalThis.mock = async (url) => {
  if (!url.startsWith("https://api.openalex.org/")) return "<feed></feed>";
  started();
  await block;
  return JSON.stringify({
    results: [
      {
        title: "Title Test Race",
        authorships: Array.from({ length: 8 }, (_, i) => ({
          author: { display_name: "Fixture" + i },
        })),
        publication_year: 2024,
        primary_location: { source: { display_name: "Fixture Venue" } },
      },
    ],
  });
};
const crawling = crawlAcademicPapersIntoCorpus({
  paperDir: reg,
  track: "domain",
  limit: 1,
  query: "text fixture",
});
await Promise.race([
  sent,
  new Promise((_, reject) => {
    const t = setTimeout(() => reject(Error("OpenAlex mock did not start")), 5000);
    t.unref();
  }),
]);
const concurrent = await addUploadedFilesToCorpus({
  paperDir: reg,
  track: "domain",
  files: [
    {
      name: "notes.txt",
      base64: Buffer.from("This is my local note").toString("base64"),
    },
  ],
});
release();
const result = await crawling;
const idx = loadCorpusIndex(reg);
log("concurrent_index", {
  crawlRecords: result.added.length,
  uploaded: concurrent.length,
  finalIndex: idx.map((i) => i.source),
  fileExists: fs.existsSync(path.join(reg, concurrent[0].localFileRel)),
  actualAuthors: 8,
  logged: result.added[0]?.authors,
});
const figs = dir("figrefs");
write(
  figs,
  "main.tex",
  simple(
    ["a", "b"]
      .map(
        (k) =>
          "\\begin{figure}\n\\includegraphics{" +
          k +
          "/chart.pdf}\n\\caption{" +
          k +
          "}\n\\label{fig:" +
          k +
          "}\n\\end{figure}",
      )
      .join("\n"),
  ),
);
const fc = resolveFigureContextInPaper(figs, "a/chart.pdf", ["a/chart.pdf", "b/chart.pdf", "main.tex"]);
log("figrefs", {
  target: "a/chart.pdf",
  found: fc.occurrences.map((x) => x.label),
});
write(figs, "acronym.tex", simple("First XYZ. Another XYZ.\nLater Example (XYZ) is defined."));
const guard = await runNotationAndAcronymGuard({
  paperDir: figs,
  texFiles: ["acronym.tex"],
});
log("acronym", { uses: guard.acronymsDetected, issues: guard.issues });

// Service shapes and failures observed during the opt-in live checks, replayed offline.
const { publishedPmcId, publishedPmcPdf } = await import("./dist/tools/pmc.js");
const { arxivIdentifier } = await import("./dist/tools/searchArxiv.js");
const terms = [];
globalThis.mock = async (url) => {
  const term = new URL(url).searchParams.get("search_query");
  terms.push(term);
  return "<feed><entry><id>https://arxiv.org/abs/2101.01234v1</id><title>Exact Synthetic Title Here</title><published>2021-05-05</published><author><name>First Writer</name></author><author><name>Second Writer</name></author></entry></feed>";
};
await searchArxiv("Exact Synthetic Title Here");
await searchArxiv('au:"First Writer"');
await searchArxiv("Some Other General Keywords");
log("arxiv_queries", {
  terms: [...terms],
  identifier:
    arxivIdentifier("https://arxiv.org/pdf/2101.01234v1.pdf") === "2101.01234v1" &&
    arxivIdentifier("10.48550/arXiv.2101.01234") === "2101.01234",
});
const archiveFeed = globalThis.mock;
const formal = {
  title: "Exact Synthetic Title Here",
  doi: "10.0000/formal",
  publication_year: 2022,
  primary_location: { source: { display_name: "Fixture Venue" } },
  authorships: [
    { author: { display_name: "First M. Writer" }, raw_author_name: "First Writer" },
    { author: { display_name: "Second Writer" } },
  ],
};
const repo = {
  ...formal,
  doi: "10.48550/arXiv.2101.01234",
  publication_year: 2021,
  primary_location: { source: { display_name: "arXiv" } },
};
globalThis.mock = async (url) =>
  url.includes("arxiv.org")
    ? archiveFeed(url)
    : JSON.stringify({ results: url.includes("filter=doi:10.48550") ? [repo] : [formal] });
const base =
  "@article{byline, title={Exact Synthetic Title Here}, author={First Writer and Second Writer}, year={2022}, doi={10.0000/formal}}\n";
const repository =
  "@misc{repo, title={Exact Synthetic Title Here}, author={First Writer and Second Writer}, year={2021}, eprint={2101.01234}, doi={10.48550/arXiv.2101.01234}}\n";
write(
  paperDir,
  "author-names.bib",
  base +
    base
      .replace("byline", "reversed")
      .replace("First Writer and Second Writer", "Second Writer and First Writer") +
    repository +
    repository.replace("repo,", "wrong,").replace("eprint={2101.01234}", "eprint={2101.01235}"),
);
const names = (await verifyPaperBibFile(paperDir, "author-names.bib")).items;
log("openalex_names", {
  byline: names[0].status,
  reversed: names[1].status,
  published:
    names[2].status === "preprint_upgradable" &&
    names[2].matchedDoi === formal.doi &&
    names[2].matchedYear === 2022,
  wrong: names[3].status,
});
const pmcid = "PMC1234",
  uri = "https://pmc.ncbi.nlm.nih.gov/articles/PMC1234/";
const valid = {
  pmcid,
  doi: formal.doi,
  version: 2,
  is_manuscript: false,
  is_pmc_openaccess: true,
  is_retracted: false,
  pdf_url: "s3://pmc-oa-opendata/PMC1234.2/PMC1234.2.pdf?md5=example",
};
let extra = {};
globalThis.mock = async (url) =>
  url.includes("list-type")
    ? "<ListBucketResult><Prefix>PMC1234.1/</Prefix><Prefix>PMC1234.2/</Prefix></ListBucketResult>"
    : JSON.stringify({ ...valid, ...extra });
const publication = await publishedPmcPdf(pmcid, formal.doi);
let denied = 0;
for (extra of [
  { is_manuscript: true },
  { is_retracted: true },
  { is_pmc_openaccess: false },
  { doi: "10.0000/other" },
  { version: 1 },
  { pdf_url: "https://example.invalid/untrusted" },
]) {
  if (!(await publishedPmcPdf(pmcid, formal.doi))) denied++;
}
const loc = { is_oa: true, version: "publishedVersion", landing_page_url: uri };
log("pmc_versions", {
  denied,
  latest: publication?.id,
  source: publishedPmcId([loc]) === pmcid && !publishedPmcId([{ ...loc, version: "submittedVersion" }]),
});
let arxivRequests = 0;
globalThis.mock = async (url) => {
  if (url.includes("arxiv.org")) {
    arxivRequests++;
    return archiveFeed(url);
  }
  return JSON.stringify({ results: [formal] });
};
const params = {
  paperDir: dir("venue-check"),
  track: "journal",
  journalId: "nature-comms",
  query: "vision",
  limit: 1,
};
const filtered = await crawlAcademicPapersIntoCorpus(params);
globalThis.mock = async () => {
  throw Error("service unavailable");
};
const errorCode = await crawlAcademicPapersIntoCorpus(params).then(
  () => 0,
  (e) => e.status,
);
const missing = await crawlAcademicPapersIntoCorpus({ ...params, journalId: "missing" }).then(
  () => 0,
  (e) => e.status,
);
log("journal_scope", { arxivRequests, filtered: filtered.added.length, errorCode, missing });
{
  const uncertaintyMix = generateJournalBooktabsLatex({
    paperDir,
    rawDataText: "Method,Time\nA,2 ± 0.10 ms\nB,1 ± 0.02 s",
  });
  const idKeep = generateJournalBooktabsLatex({
    paperDir,
    rawDataText: "Method,Sample ID,AUC\nM,0012,0.919\nN,0013,0.905",
    decimals: 2,
  });
  const mdMissing = generateJournalBooktabsLatex({
    paperDir,
    rawDataText: "|Method|AUC|\n|---|---|\n|A|0.7|\n|-|-|\n|B|0.8|",
  });
  const roundingTie = generateJournalBooktabsLatex({
    paperDir,
    rawDataText: "Method,AUC\nA,0.901\nB,0.904",
    decimals: 2,
  });
  let dupJsonCode = 0;
  let dupJsonMsg = "";
  try {
    generateJournalBooktabsLatex({
      paperDir,
      rawDataText: '[{"Method":"A","AUC":0.92,"AUC":0.87},{"Method":"B","AUC":0.90}]',
    });
  } catch (e) {
    dupJsonCode = e.status;
    dupJsonMsg = e.message;
  }
  log("table_guards_a03", {
    uncertaintyUnranked:
      !uncertaintyMix.latexTable.includes("\\textbf{1") && uncertaintyMix.warnings.length > 0,
    idPreserved: idKeep.latexTable.includes("M & 0012 & \\textbf{0.92}"),
    mdRowsKept: mdMissing.rowCount === 3,
    tieWarned:
      roundingTie.warnings.some((w) => w.includes("并列")) &&
      !roundingTie.latexTable.includes("\\underline{0.90}"),
    dupJsonCaught: dupJsonCode === 422 && dupJsonMsg.includes("AUC"),
  });
}
{
  const a07Dir = dir("bib-retract-a07");
  const sampleBib =
    "@article{ret1, title={Retracted sample study}, author={Alice Test}, year={2025}, journal={Journal Alpha}, doi={10.0000/ret-1}}\n" +
    "@article{ven1, title={Venue conflict study}, author={Bob Test}, year={2025}, journal={Journal Alpha}, doi={10.0000/ven-1}}\n" +
    "@misc{pre1, title={Preprint to retracted formal}, author={Carol Test}, year={2024}, eprint={2401.99999}, archivePrefix={arXiv}}\n";
  write(a07Dir, "a07.bib", sampleBib);
  globalThis.mock = async (url) => {
    if (url.includes("arxiv.org")) {
      return "<feed><entry><id>https://arxiv.org/abs/2401.99999v1</id><title>Preprint to retracted formal</title><published>2024-01-10</published><author><name>Carol Test</name></author><summary>draft</summary></entry></feed>";
    }
    if (url.includes("10.0000%2Fret-1") || url.includes("Retracted")) {
      return JSON.stringify({
        results: [
          {
            title: "Retracted sample study",
            doi: "https://doi.org/10.0000/ret-1",
            publication_year: 2025,
            is_retracted: true,
            primary_location: { source: { display_name: "Journal Alpha" } },
            authorships: [{ author: { display_name: "Alice Test" } }],
          },
        ],
      });
    }
    if (url.includes("10.0000%2Fven-1") || url.includes("Venue")) {
      return JSON.stringify({
        results: [
          {
            title: "Venue conflict study",
            doi: "https://doi.org/10.0000/ven-1",
            publication_year: 2025,
            is_retracted: false,
            primary_location: { source: { display_name: "Journal Beta" } },
            authorships: [{ author: { display_name: "Bob Test" } }],
          },
        ],
      });
    }
    return JSON.stringify({
      results: [
        {
          title: "Preprint to retracted formal",
          doi: "https://doi.org/10.0000/ret-formal",
          publication_year: 2025,
          is_retracted: true,
          primary_location: { source: { display_name: "Journal Gamma" } },
          authorships: [{ author: { display_name: "Carol Test" } }],
        },
      ],
    });
  };
  const onlineRes = await verifyPaperBibFile(a07Dir, "a07.bib");
  globalThis.mock = async () => {
    throw new Error("Network offline");
  };
  const offlineRes = await verifyPaperBibFile(a07Dir, "a07.bib");
  log("bib_status_a07", {
    retractedCaught:
      onlineRes.items[0].status === "retracted" &&
      onlineRes.items[0].retracted === true &&
      onlineRes.items[0].retractionSource?.includes("OpenAlex") &&
      onlineRes.items[0].bibliographicStatus === "matched",
    venueConflictSeparated:
      onlineRes.items[1].status === "venue_conflict" && onlineRes.venueConflictCount === 1,
    retractedUpgradeBlocked: onlineRes.items[2].status === "retracted" && !onlineRes.items[2].suggestedBibtex,
    offlinePreservesRetraction:
      offlineRes.items[0].status === "retracted" &&
      offlineRes.items[0].retracted === true &&
      offlineRes.items[1].status === "service_error" &&
      offlineRes.items[1].publicationStatus === "unknown",
  });
}
save("academic-results");
