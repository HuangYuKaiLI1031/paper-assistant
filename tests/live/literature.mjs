import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const bibFile = "verify.bib";
const article = String.raw`@article{lecun2015,
 title={Deep learning}, author={LeCun, Yann and Bengio, Yoshua and Hinton, Geoffrey},
 year={2015}, journal={Nature}, doi={10.1038/nature14539}
}
`;
const preprint = String.raw`@misc{resnet,
 title={Deep Residual Learning for Image Recognition},
 author={He, Kaiming and Zhang, Xiangyu and Ren, Shaoqing and Sun, Jian},
 year={2015}, eprint={1512.03385}, archivePrefix={arXiv}
}
`;

async function checkPdf({ paper, raw, pass }, item, id, expectedTitle) {
  assert.equal(item.fullTextStatus, "available");
  assert.ok(item.localFileRel.startsWith("corpora/") && !item.localFileRel.includes(".."));
  const file = path.join(paper, item.localFileRel);
  const served = await raw("corpora/pdf?path=" + encodeURIComponent(item.localFileRel));
  assert.equal(served.status, 200);
  const bytes = Buffer.from(await served.arrayBuffer());
  assert.ok(bytes.equals(fs.readFileSync(file)));
  const read = (cmd, ...args) =>
    execFileSync(cmd, args, { windowsHide: true, timeout: 20000, encoding: "utf8" });
  const pages = Number(read("pdfinfo", file).match(/^Pages:\s+(\d+)/m)?.[1]);
  const text = read("pdftotext", "-f", "1", "-l", "1", file, "-").replace(/\s+/g, " ").toLowerCase();
  assert.ok(pages > 1 && text.includes(expectedTitle.toLowerCase()));
  assert.ok(item.textExcerpt.length > item.abstract.length && item.colorPaletteHex.length > 0);
  pass(id, {
    pages,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    textCharacters: item.textExcerpt.length,
    colors: item.colorPaletteHex.length,
    host: new URL(item.oaPdfUrl).hostname,
    pmc: item.pmcPublication?.id,
  });
}

export async function run(ctx) {
  const { call, api, paper, pass } = ctx;
  const title = "Attention Is All You Need";
  const [byTitle] = await call("search_arxiv", { query: title, maxResults: 3 });
  const [byId] = await call("search_arxiv", { query: "https://arxiv.org/abs/1706.03762v1", maxResults: 1 });
  assert.equal(byTitle.id, "1706.03762");
  assert.equal(byId.id, byTitle.id);
  assert.equal(byId.title, title);
  assert.equal(byId.authors.length, 8);
  assert.equal(byId.year, "2017");
  assert.ok(byId.bibtex.includes("1706.03762"));
  pass("ARXIV-ID-TITLE", { arxivId: byId.id, authors: byId.authors.length });
  const names = await call("search_arxiv", { query: 'au:"Yann LeCun"', maxResults: 3 });
  assert.ok(names.some((item) => item.authors.some((name) => /lecun/i.test(name))));
  pass("ARXIV-AUTHOR", { hits: names.length });
  const bad = article.replace("lecun2015", "incorrect").replace("year={2015}", "year={1999}");
  fs.writeFileSync(path.join(paper, bibFile), article + bad + preprint, { flag: "wx" });
  const verify = () => api("tools/bib-verify", { bibFile });
  // MCP and the workbench have different processes and separate arXiv rate limiters.
  await delay(3100);
  const before = await verify();
  const outage = before.items.find((i) => i.status === "service_error");
  if (outage) throw Error("Bibliography service unavailable for " + outage.key + " " + outage.note);
  assert.deepEqual(
    before.items.map((i) => i.status),
    ["verified", "mismatch", "preprint_upgradable"],
  );
  const [good, wrong, upgrade] = before.items;
  assert.equal(good.matchedDoi, "10.1038/nature14539");
  assert.match(wrong.note, /年份/);
  assert.equal(upgrade.matchedDoi, "10.1109/cvpr.2016.90");
  assert.equal(upgrade.matchedYear, 2016);
  pass("OPENALEX-VERIFY", { doi: good.matchedDoi, detectedWrongYear: true, formalDoi: upgrade.matchedDoi });
  const data = { bibFile, citeKey: upgrade.key, newBibtex: upgrade.suggestedBibtex, version: before.version };
  const updated = await api("tools/bib-upgrade-entry", data);
  await api("tools/bib-upgrade-entry", data, 409);
  const after = await verify();
  assert.equal(after.version, updated.version);
  assert.ok(
    after.items.some(
      (i) => i.key === "resnet" && i.status === "verified" && i.matchedDoi === upgrade.matchedDoi,
    ),
  );
  assert.ok(fs.readFileSync(path.join(paper, bibFile), "utf8").startsWith(article + bad));
  pass("BIB-UPGRADE", { preservedKey: true, staleHttpStatus: 409 });
  const request = { track: "domain", query: "1512.03385", limit: 1 };
  const domain = await api("corpora/crawl", request);
  assert.equal(domain.added.length, 1);
  const item = domain.added[0];
  assert.equal(item.arxivId, "1512.03385");
  await checkPdf(ctx, item, "ARXIV-FULLTEXT", "Deep Residual Learning for Image Recognition");
  const again = await api("corpora/crawl", request);
  assert.ok(again.skippedDuplicates === 1 && !again.added.length);
  const append = () => api("tools/bib-add-from-corpus", { corpusItemId: item.id, bibFile: "import.bib" });
  const first = await append(),
    second = await append();
  assert.ok(!first.alreadyExisted && second.alreadyExisted && first.citeKey === second.citeKey);
  const from = await api("tools/bib-verify", { bibFile: "import.bib" });
  assert.equal(from.items[0].matchedDoi, upgrade.matchedDoi);
  pass("CORPUS-DUPLICATES", { skipped: again.skippedDuplicates, bibRows: from.total });
  const journalTitle = "Perspectives in machine learning for wildlife conservation";
  const journal = await api("corpora/crawl", {
    track: "journal",
    journalId: "nature-comms",
    query: journalTitle,
    limit: 1,
    yearsBack: 12,
  });
  const paperRecord = journal.added[0];
  assert.equal(paperRecord?.doi, "10.1038/s41467-022-27980-y");
  assert.match(paperRecord.venue, /Nature Communications/i);
  pass("OPENALEX-JOURNAL", {
    doi: paperRecord.doi,
    year: paperRecord.year,
    providerResponses: journal.searchErrors.map(
      (e) => e.match(/^[a-z0-9.-]+ 返回 HTTP \d+/i)?.[0] || "Source unavailable",
    ),
  });
  await checkPdf(ctx, paperRecord, "JOURNAL-FULLTEXT", journalTitle);
  await api("tools/bib-add-from-corpus", { corpusItemId: paperRecord.id, bibFile: "journal.bib" });
  const result = await api("tools/bib-verify", { bibFile: "journal.bib" });
  assert.equal(result.verifiedCount, 1);
  const overview = await api("corpora/overview");
  assert.equal(overview.items.filter((a) => a.fullTextStatus === "available").length, 2);
  pass("JOURNAL-BIB", { verifiedCount: result.verifiedCount, available: 2 });
  if (ctx.browserEnv) {
    const win = process.platform === "win32";
    const script = fileURLToPath(new URL("./browser.py", import.meta.url));
    const stdout = execFileSync(
      win ? "py" : "python3",
      [...(win ? ["-3.13"] : []), "-X", "utf8", script, ctx.base, paper],
      {
        env: ctx.browserEnv,
        windowsHide: true,
        encoding: "utf8",
        timeout: 155000,
      },
    );
    pass("CHROME-LITERATURE", JSON.parse(stdout));
  }
  return { arxivId: item.arxivId, citeKey: first.citeKey };
}
