import { dir, log, save } from "./common.mjs";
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
          "export function httpGetText(url){return globalThis.search(url)} export async function httpDownloadPdfFile(url){return globalThis.download(url)} export async function validatePdf(){throw Error('unexpected upload')}",
      };
    return next(url, context);
  },
});
const { crawlAcademicPapersIntoCorpus: crawl, loadCorpusIndex } =
  await import("./dist/ui/referenceCorpus.js");
const { upsertCustomJournal } = await import("./dist/ui/configManager.js");
const urls = [];
const downloads = [];
const check = (id, title, fn) =>
  test(title, async () => {
    urls.length = downloads.length = 0;
    await fn();
    log(id, { title, pass: true });
  });
const nature = { issn: ["2041-1723"], display_name: "Nature Communications" };
const tip = { issn_l: "10577149", display_name: "IEEE Transactions on Image Processing" };
const sample = (key, source = nature, extra = {}) => ({
  title: "Domain work " + key,
  type: "article",
  doi: "https://doi.org/10.1000/" + key,
  publication_year: new Date().getFullYear(),
  primary_location: { source },
  ...extra,
});
const base = {
  track: "domain",
  query: "segmentation",
  journalIds: ["nature-comms", "ieee-tip"],
};
let respond;
globalThis.search = async (raw) => {
  const url = new URL(raw);
  urls.push(url);
  if (url.hostname === "export.arxiv.org") return "<feed></feed>";
  return JSON.stringify({ results: respond(url.searchParams) });
};
globalThis.download = (url) => {
  downloads.push(url);
  return false;
};
const isTip = (params) => params.get("filter").includes("primary_location.source.issn:1057-7149");

await check("DV1", "按 ISSN 检索多刊，剔除错刊、预印本与撤稿，重复收录时仍跨刊取样", async () => {
  const paperDir = dir("selected");
  respond = (params) =>
    isTip(params)
      ? [sample("b", tip), sample("b", tip), sample("d", tip)]
      : [
          sample("wrong", { ...nature, issn: ["0000-9999"] }),
          sample("preprint", nature, { type: "preprint" }),
          sample("repository", { ...nature, type: "repository" }),
          sample("arxiv", nature, { doi: "10.48550/arXiv.2103.00123" }),
          sample("retracted", nature, { is_retracted: true }),
          sample("a", nature, { best_oa_location: { pdf_url: "https://arxiv.org/pdf/2103.00123" } }),
          sample("c"),
          sample("e"),
        ];
  const opts = { ...base, paperDir, limit: 2 };
  const first = await crawl(opts);
  assert.deepEqual(
    first.added.map((i) => i.journalId),
    base.journalIds,
  );
  assert.deepEqual(
    first.added.map((i) => i.doi),
    ["10.1000/a", "10.1000/b"],
  );
  assert.ok(
    urls.some((url) => url.searchParams.get("filter").includes("primary_location.source.issn:2041-1723")),
  );
  assert.ok(urls.some((url) => isTip(url.searchParams)));
  assert.doesNotMatch(first.sourceSummary, /arxiv/i);
  const second = await crawl(opts);
  assert.deepEqual(
    second.added.map((i) => i.doi),
    ["10.1000/c", "10.1000/d"],
  );
  assert.equal(loadCorpusIndex(paperDir).length, 4);
  assert.equal(downloads.length, 0);
  assert.ok(urls.every((u) => u.hostname === "api.openalex.org"));
});

await check("DV2", "自定义期刊核对完整刊名，会议允许年份前缀且排除同名研讨会", async () => {
  const custom = upsertCustomJournal({ name: "Clinical Imaging Letters" });
  const label = "2025 IEEE/CVF Conference on Computer Vision and Pattern Recognition";
  respond = () => [
    sample("unrelated", { display_name: "Clinical Imaging Letters and Reviews" }),
    sample("exact", { display_name: "Clinical Imaging Letters" }),
    sample("workshop", { display_name: label + " Workshops" }),
    sample("conference", { display_name: label + " (CVPR)" }),
  ];
  const result = await crawl({ ...base, paperDir: dir("custom"), journalIds: [custom.id, "cvpr"] });
  assert.deepEqual(
    result.added.map((i) => i.doi),
    ["10.1000/exact", "10.1000/conference"],
  );
  assert.ok(urls.some((u) => u.searchParams.get("search").includes(custom.name)));
  const source = { id: "https://openalex.org/S12345", display_name: custom.name, type: "journal" };
  const opts = { ...base, paperDir: dir("resolved"), journalIds: [custom.id] };
  respond = (params) =>
    params.has("select")
      ? [{ ...source, id: "S999", display_name: custom.name + " and Reviews" }, source]
      : [sample("resolved", source), sample("same-title", { ...source, id: "S999" })];
  const resolved = await crawl(opts);
  assert.deepEqual(
    resolved.added.map((i) => i.doi),
    ["10.1000/resolved"],
  );
  assert.equal(urls.at(-1).searchParams.get("search"), base.query);
  assert.ok(urls.at(-1).searchParams.get("filter").includes("primary_location.source.id:S12345"));
  respond = () => [source, { ...source, id: "S999" }];
  await assert.rejects(crawl(opts), { status: 400 });
});

const pages = (params) => {
  const size = Number(params.get("per-page"));
  const page = Number(params.get("page") || "1");
  return Array.from({ length: size }, (_, i) => sample("record-" + ((page - 1) * size + i)));
};
await check("DV3", "领域收录默认上限为 50，允许下调及分页收录至 200 篇", async () => {
  respond = pages;
  const opts = { ...base, journalIds: ["nature-comms"], limit: 200 };
  assert.equal((await crawl({ ...opts, paperDir: dir("small"), maxLimit: 3 })).added.length, 3);
  assert.equal((await crawl({ ...opts, paperDir: dir("default") })).added.length, 50);
  urls.length = 0;
  const result = await crawl({ ...opts, paperDir: dir("expanded"), maxLimit: 200 });
  assert.equal(new Set(result.added.map((i) => i.doi)).size, 200);
  assert.deepEqual(
    urls.map((u) => Number(u.searchParams.get("page") || 1)),
    [1, 2, 3, 4],
  );
});

await check("DV4", "无效来源、超限配置及限定期刊的 arXiv 编号都在联网前被拒绝", async () => {
  const opts = { ...base, paperDir: dir("invalid") };
  for (const invalid of [
    { journalIds: ["nature-comms", "gone"] },
    { journalIds: Array(21).fill("ieee-tip") },
    { maxLimit: 0 },
    { maxLimit: 201 },
    { maxLimit: 1.5 },
    { query: "arXiv:2103.00123" },
  ])
    await assert.rejects(crawl({ ...opts, ...invalid }), { status: 400 });
  assert.equal(urls.length, 0);
});

await check("DV5", "取消期刊限制后保留 arXiv 检索和 OpenAlex 分页", async () => {
  respond = pages;
  const result = await crawl({
    ...base,
    paperDir: dir("unrestricted"),
    journalIds: [],
    maxLimit: 100,
    limit: 70,
  });
  assert.equal(result.added.length, 70);
  assert.ok(result.added.every((i) => !i.journalId));
  assert.ok(urls.every((u) => !u.href.includes("primary_location")));
  assert.ok(urls.some((u) => u.hostname === "export.arxiv.org"));
});

await check("DV6", "部分来源失败时保留其余期刊命中，无命中不放宽范围，取消后停止查询", async () => {
  const opts = { ...base, paperDir: dir("network") };
  respond = (params) => {
    if (isTip(params)) throw new Error("source unavailable");
    return [sample("ok")];
  };
  const result = await crawl(opts);
  assert.equal(result.searchErrors.length, 1);
  assert.equal(result.added.length, 1);
  respond = () => [];
  assert.equal((await crawl(opts)).added.length, 0);
  const controller = new AbortController();
  const before = urls.length;
  respond = () => {
    controller.abort();
    return [sample("cancelled")];
  };
  await assert.rejects(crawl({ ...opts, signal: controller.signal }), { name: "AbortError" });
  assert.equal(urls.length, before + 1);
  assert.equal(loadCorpusIndex(opts.paperDir).length, 1);
  assert.ok(urls.every((u) => u.hostname === "api.openalex.org"));
});
save("domain-venues-results");
