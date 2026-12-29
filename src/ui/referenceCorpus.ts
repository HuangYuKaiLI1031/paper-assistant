import {
  modelResult,
  corpusIndex,
  direction,
  overview,
  searchTerms,
  domainSummary,
  journalSummary,
  currentJournalStudy,
  journalScope,
  type JournalStudy,
  readProfiles,
} from "./corpusContracts.js";
import {
  matchJournalWork,
  fitsJournalHeader,
  journalWindow,
  diverseJournalSample,
  type JournalMatch,
  type JournalArticleType,
} from "./journalMatching.js";
import {
  writingManuscriptSample,
  journalScopePrompt,
  validatedScope,
  usableWritingText,
  writingPassages,
  journalDigest,
  journalWritingPrompt,
} from "./journalWriting.js";
import { extractPdfLayout } from "./pdfInteractive.js";
import { extractJsonObjectFromLlm } from "../lib/jsonExtract.js";
import { randomUUID } from "node:crypto";
import {
  AppError,
  publish,
  fileVersion,
  resolveUnder,
  singleName,
  withFileLocks,
  writeJson,
  StagedUpload,
  type UploadFile,
  uploadData,
} from "../lib/files.js";
import { buildBibtexEntry, normalizeTitle, doiId } from "../lib/citations.js";
import { publishedPmcId, publishedPmcPdf } from "../tools/pmc.js";
import { arxivIdentifier, searchArxiv } from "../tools/searchArxiv.js";
export { buildBibtexEntry };
import { execFile } from "node:child_process";
import {
  statSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  createReadStream,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { httpDownloadPdfFile, httpGetText, validatePdf } from "../tools/httpClient.js";
import {
  ensurePaperGitIgnoreExcludesCorpora,
  getJournalById,
  loadPaperProjectConfig,
  TaskRoleModelSpec,
  updatePaperProjectConfig,
} from "./configManager.js";
import { executeTaskPromptWithRole } from "./orcaAgent.js";
import { MAX_DOMAIN_COLLECT_LIMIT } from "./contracts.js";
import {
  domainJournals,
  domainCandidateKey,
  matchesVenue,
  resolveJournalSource,
  type PublicationSource,
} from "./corpusVenues.js";

const execFileAsync = promisify(execFile);

export const MAX_CORPUS_COLLECT_LIMIT = 50;

export type CorpusTrack = "domain" | "journal";
export type CorpusSource = "uploaded" | "crawled";
export type FullTextStatus = "available" | "unavailable";

export interface PaperStructuredOverview {
  /** 15~30字核心一句话标签，展示在卡片封面 */
  tldr: string;
  /** 这篇论文针对什么痛点、做了什么（What it did） */
  whatItDid: string;
  /** 核心方法框架、关键模块与怎么做的（How it did it） */
  howItDidIt: string;
  /** 主要实验设计、数据集与关键结论（Key Results） */
  keyFindings: string;
  /** 值得本文借鉴的学术表达、结构或绘图风格要点 */
  writingTakeaways: string;
  /** 基于全文还是仅基于摘要生成 */
  basedOn: "fulltext" | "abstract";
  generatedAt: number;
}

export interface CorpusPaperItem {
  id: string;
  track: CorpusTrack;
  source: CorpusSource;
  journalId?: string;
  journalMatch?: JournalMatch;
  metadataSource?: "extracted" | "openalex" | "arxiv" | "confirmed";
  authorNames?: string[];
  title: string;
  authors: string;
  year: number;
  venue: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  oaPdfUrl?: string;
  pmcPublication?: { id: string; license: string };
  localFileRel?: string;
  fullTextStatus: FullTextStatus;
  unavailableReason?: string;
  abstract: string;
  textExcerpt: string;
  colorPaletteHex: string[];
  bibtex: string;
  citedByCount?: number;
  overview?: PaperStructuredOverview;
  addedAt: number;
}

export interface ExtractedPaperDirection {
  paperSummary: string;
  primaryPrompt: string;
  suggestedDirections: Array<{
    label: string;
    query: string;
    rationale: string;
  }>;
}

export interface DistilledDomainProfile {
  topic: string;
  paperCount: number;
  writingGuidance: string;
  phrasebank: Array<{ section: string; pattern: string; purpose: string }>;
  terminology: string[];
  figureStyleNotes: string;
  recommendedPaletteHex: string[];
  avoidCollisionNotes: string;
  collisionDetails: Array<{
    refTitle: string;
    overlapPoint: string;
    differentiationAdvice: string;
  }>;
  updatedAt: number;
}

export interface DistilledJournalProfile {
  journalId: string;
  journalName: string;
  paperCount: number;
  studyId?: string;
  yearsBack?: number;
  sampleIds?: string[];
  evidenceNotes?: string;
  fullTextCount?: number;
  broadField?: string;
  articleType?: JournalArticleType;
  stylePlaybook: string;
  sectionStructureNorms: string;
  figureAndTableNorms: string;
  samplePhrases: string[];
  recommendedPaletteHex: string[];
  updatedAt: number;
}

interface CorpusIndexData {
  version: number;
  items: CorpusPaperItem[];
  extractedDirection?: ExtractedPaperDirection;
  journalStudy?: JournalStudy;
  updatedAt: number;
}

export function getPaperCorporaRoot(paperDir: string): string {
  return resolveUnder(paperDir, "corpora", true);
}

function ensureCorporaDirs(paperDir: string): string {
  ensurePaperGitIgnoreExcludesCorpora(paperDir);
  const root = getPaperCorporaRoot(paperDir);
  for (const sub of [
    "domain/uploaded",
    "domain/crawled",
    "journal/uploaded",
    "journal/crawled",
    "profiles",
  ]) {
    mkdirSync(resolveUnder(root, sub), { recursive: true });
  }
  return root;
}

export function corpusFile(paperDir: string, rel: string) {
  if (!/^corpora\/(domain|journal)\/(uploaded|crawled)\/[^/\\]+$/.test(rel))
    throw new AppError(403, "资料文件不在参考库内");
  return resolveUnder(paperDir, rel, true);
}

function normalizeLegacyCorpusItem(raw: CorpusPaperItem, paperDir: string): CorpusPaperItem {
  const hasLocal = Boolean(raw.localFileRel && existsSync(corpusFile(paperDir, raw.localFileRel)));
  const fullTextStatus: FullTextStatus = hasLocal ? "available" : "unavailable";
  const unavailableReason =
    raw.localFileRel && !hasLocal
      ? "未找到原本保存的文件，请检查文件位置或重新补传。"
      : raw.unavailableReason || "当前没有可读取的本地全文。";
  return {
    ...raw,
    fullTextStatus,
    unavailableReason: hasLocal ? undefined : unavailableReason,
  };
}

function loadRawIndexObject(paperDir: string): CorpusIndexData {
  const root = getPaperCorporaRoot(paperDir);
  const idxPath = resolveUnder(root, "index.json");
  if (!existsSync(idxPath)) {
    return { version: 2, items: [], updatedAt: Date.now() };
  }
  try {
    const parsed = corpusIndex.parse(JSON.parse(readFileSync(idxPath, "utf8")));
    const items = parsed.items.map((it) => normalizeLegacyCorpusItem(it, paperDir));
    return {
      version: 2,
      items,
      extractedDirection: parsed.extractedDirection,
      journalStudy: parsed.journalStudy,
      updatedAt: parsed.updatedAt || Date.now(),
    };
  } catch {
    throw new AppError(409, "参考库索引不可读，请检查 index.json，已保留原件");
  }
}

// Count cards without testing the existence of every PDF on every editor refresh.
// No decision about a record, download or update is made from this cache.
const counts = new Map<string, { stamp: string; value: number }>();
export function countCorpusItems(paperDir: string) {
  const file = resolveUnder(getPaperCorporaRoot(paperDir), "index.json");
  if (!existsSync(file)) {
    counts.delete(file);
    return 0;
  }
  const st = statSync(file, { bigint: true });
  const stamp = [st.ino, st.size, st.ctimeNs, st.mtimeNs].join("/");
  const prior = counts.get(file);
  if (prior?.stamp === stamp) return prior.value;
  try {
    const value = corpusIndex.parse(JSON.parse(readFileSync(file, "utf8"))).items.length;
    if (counts.size >= 128) counts.clear();
    counts.set(file, { stamp, value });
    return value;
  } catch {
    throw new AppError(409, "参考库索引不可读，已保留原件，请检查 corpora/index.json 及其备份");
  }
}

export function loadCorpusIndex(paperDir: string): CorpusPaperItem[] {
  return loadRawIndexObject(paperDir).items;
}

export function loadCachedExtractedDirection(paperDir: string): ExtractedPaperDirection | undefined {
  return loadRawIndexObject(paperDir).extractedDirection;
}

function updateIndex(paperDir: string, update: (data: CorpusIndexData) => void) {
  const index = resolveUnder(ensureCorporaDirs(paperDir), "index.json");
  withFileLocks([index], () => {
    const latest = loadRawIndexObject(paperDir);
    update(latest);
    latest.updatedAt = Date.now();
    writeJson(index, corpusIndex.parse(latest));
  });
}

interface JournalCollection {
  study: JournalStudy;
  previousId?: string;
  configStamp: number;
}
function checkJournalBinding(paperDir: string, plan: JournalCollection) {
  const current = loadPaperProjectConfig(paperDir);
  if (current.targetJournalId !== plan.study.journalId || current.updatedAt !== plan.configStamp)
    throw new AppError(409, "目标期刊或论文设置已更改，请刷新后重新采集。");
}
function appendItems(
  paperDir: string,
  items: CorpusPaperItem[],
  plan?: JournalCollection,
  reused = new Map<string, { original: string; match: JournalMatch }>(),
) {
  if (!items.length && !plan) return;
  updateIndex(paperDir, (data) => {
    if (plan) {
      checkJournalBinding(paperDir, plan);
      if (data.journalStudy?.id !== plan.previousId)
        throw new AppError(409, "写作样本已由其他操作更新，请刷新查看。");
      for (const [id, record] of reused) {
        const item = data.items.find((it) => it.id === id);
        if (!item || JSON.stringify(item) !== record.original)
          throw new AppError(409, "样本已变更，请重新采集。");
        item.journalMatch = record.match;
        item.journalId = plan.study.journalId;
      }
      data.journalStudy = plan.study;
    }
    for (const item of items) {
      if (
        data.items.some(
          (other) =>
            other.track === item.track &&
            (other.id === item.id ||
              (item.doi && doiId(other.doi) === doiId(item.doi)) ||
              (item.arxivId && other.arxivId === item.arxivId)),
        )
      )
        throw new AppError(409, "论文刚刚被其他操作收录，请刷新");
      data.items.unshift(item);
    }
  });
}
function updateItem(paperDir: string, old: string, item: CorpusPaperItem) {
  updateIndex(paperDir, (data) => {
    const idx = data.items.findIndex((i) => i.id === item.id);
    if (idx < 0 || JSON.stringify(data.items[idx]) !== old)
      throw new AppError(409, "条目已删除或更新，请刷新后重试");
    data.items[idx] = item;
  });
}

export function loadCorpusOverview(paperDir: string, targetJournalId?: string) {
  const data = loadRawIndexObject(paperDir);
  return {
    items: data.items,
    extractedDirection: data.extractedDirection ?? null,
    journalStudy: currentJournalStudy(data, targetJournalId || ""),
    ...readProfiles(paperDir, targetJournalId || "custom", data),
  };
}

export function loadDistilledProfiles(paperDir: string) {
  return readProfiles(paperDir, loadPaperProjectConfig(paperDir).targetJournalId || "custom");
}
export function loadJournalStudy(paperDir: string) {
  return currentJournalStudy(
    loadRawIndexObject(paperDir),
    loadPaperProjectConfig(paperDir).targetJournalId || "",
  );
}

async function extractPdfTextSample(absPdfPath: string, maxPages = 14): Promise<string> {
  if (!existsSync(absPdfPath)) return "";
  try {
    // Prefer two-column-aware bbox layout reconstruction (de-columnizes, strips running headers/footers, dehyphenates)
    const layout = await extractPdfLayout(absPdfPath, "auto");
    if (layout.pages.length > 0) {
      const total = layout.pages.length;
      const picked =
        total <= maxPages
          ? layout.pages
          : [
              ...layout.pages.slice(0, Math.max(4, maxPages - 4)),
              ...layout.pages.slice(Math.max(maxPages - 4, total - 4)),
            ];
      const joined = picked
        .map((p) => p.fullText.trim())
        .filter(Boolean)
        .join("\n\n");
      if (joined.length >= 120) return joined;
    }
  } catch {
    // Fall back to plain pdftotext below
  }
  try {
    const { stdout } = await execFileAsync(
      "pdftotext",
      ["-f", "1", "-l", String(maxPages), "-enc", "UTF-8", absPdfPath, "-"],
      { timeout: 15_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    return stdout
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } catch {
    return "";
  }
}

function extractDominantColorsFromPngBuffer(pngBuf: Buffer): Map<string, number> {
  const counts = new Map<string, number>();
  try {
    if (pngBuf.length < 33 || pngBuf.readUInt32BE(0) !== 0x89504e47) return counts;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 2;
    const idatParts: Buffer[] = [];

    while (offset + 8 <= pngBuf.length) {
      const len = pngBuf.readUInt32BE(offset);
      const type = pngBuf.subarray(offset + 4, offset + 8).toString("ascii");
      const dataStart = offset + 8;
      if (dataStart + len > pngBuf.length) break;

      if (type === "IHDR") {
        width = pngBuf.readUInt32BE(dataStart);
        height = pngBuf.readUInt32BE(dataStart + 4);
        bitDepth = pngBuf[dataStart + 8];
        colorType = pngBuf[dataStart + 9];
      } else if (type === "IDAT") {
        idatParts.push(pngBuf.subarray(dataStart, dataStart + len));
      } else if (type === "IEND") {
        break;
      }
      offset = dataStart + len + 4;
    }

    if (!width || !height || bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
      return counts;
    }

    const bpp = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idatParts));
    const stride = 1 + width * bpp;
    let prevRow = new Uint8Array(width * bpp);

    for (let y = 0; y < height; y++) {
      const rowStart = y * stride;
      if (rowStart + stride > raw.length) break;
      const filter = raw[rowStart];
      const curRow = new Uint8Array(width * bpp);

      for (let i = 0; i < width * bpp; i++) {
        const xByte = raw[rowStart + 1 + i];
        const a = i >= bpp ? curRow[i - bpp] : 0;
        const b = prevRow[i];
        const c = i >= bpp ? prevRow[i - bpp] : 0;
        if (filter === 0) curRow[i] = xByte;
        else if (filter === 1) curRow[i] = (xByte + a) & 0xff;
        else if (filter === 2) curRow[i] = (xByte + b) & 0xff;
        else if (filter === 3) curRow[i] = (xByte + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          curRow[i] = (xByte + pr) & 0xff;
        }
      }
      prevRow = curRow;

      if (y % 3 !== 0) continue;
      for (let x = 0; x < width; x += 3) {
        const idx = x * bpp;
        const r = curRow[idx];
        const g = curRow[idx + 1];
        const b = curRow[idx + 2];
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const delta = maxC - minC;
        if (maxC < 45 || minC > 235 || delta < 32) continue;
        const sat = delta / (maxC || 1);
        if (sat < 0.22) continue;

        const qr = Math.min(255, Math.round(r / 24) * 24);
        const qg = Math.min(255, Math.round(g / 24) * 24);
        const qb = Math.min(255, Math.round(b / 24) * 24);
        const hex =
          "#" +
          [qr, qg, qb]
            .map((v) => v.toString(16).padStart(2, "0"))
            .join("")
            .toUpperCase();
        counts.set(hex, (counts.get(hex) || 0) + 1);
      }
    }
  } catch {}
  return counts;
}

async function sampleColorPaletteFromPdf(absPdfPath: string): Promise<string[]> {
  if (!existsSync(absPdfPath)) return [];
  const tmpPrefix = path.join(
    os.tmpdir(),
    `pa-pal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  );
  const createdPngs: string[] = [];
  try {
    await execFileAsync("pdftoppm", ["-png", "-r", "48", "-f", "1", "-l", "4", absPdfPath, tmpPrefix], {
      timeout: 12_000,
      windowsHide: true,
    });
    const dir = path.dirname(tmpPrefix);
    const base = path.basename(tmpPrefix);
    for (const f of readdirSync(dir)) {
      if (f.startsWith(base) && f.endsWith(".png")) {
        createdPngs.push(path.join(dir, f));
      }
    }

    const mergedCounts = new Map<string, number>();
    for (const png of createdPngs) {
      const cMap = extractDominantColorsFromPngBuffer(readFileSync(png));
      for (const [hex, cnt] of cMap.entries()) {
        mergedCounts.set(hex, (mergedCounts.get(hex) || 0) + cnt);
      }
    }

    const sorted = [...mergedCounts.entries()].sort((a, b) => b[1] - a[1]);
    const picked: string[] = [];
    const hexRgb = (h: string) => [
      parseInt(h.slice(1, 3), 16),
      parseInt(h.slice(3, 5), 16),
      parseInt(h.slice(5, 7), 16),
    ];

    for (const [hex] of sorted) {
      if (picked.length >= 5) break;
      const [r1, g1, b1] = hexRgb(hex);
      const tooClose = picked.some((p) => {
        const [r2, g2, b2] = hexRgb(p);
        return Math.hypot(r1 - r2, g1 - g2, b1 - b2) < 55;
      });
      if (!tooClose) picked.push(hex);
    }
    return picked;
  } catch {
    return [];
  } finally {
    for (const p of createdPngs) {
      try {
        unlinkSync(p);
      } catch {}
    }
  }
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | null {
  return extractJsonObjectFromLlm(raw);
}

/**
 * Extracts research directions & precision English academic search queries directly from the current paper's `.tex` files!
 */
export async function extractResearchDirectionsFromManuscript(params: {
  deferTopicSave?: boolean;
  paperDir: string;
  workspaceId?: string;
  manuscriptSample: string;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<ExtractedPaperDirection> {
  const cfg = loadPaperProjectConfig(params.paperDir);
  if (!params.manuscriptSample.trim()) {
    throw new Error("当前论文目录下暂无可读的 .tex 内容，请先打开或编写论文草稿。");
  }

  const prompt = [
    "你是学术文献检索专家。请勿调用任何工具，阅读下方作者正在撰写的 LaTeX 论文草稿，提炼该论文的研究方向与 4 组可直接用于 OpenAlex/arXiv 检索代表作的精准英文学术检索词，严格仅输出一个 ```json 代码块：",
    params.manuscriptSample.slice(0, 4500),
    '```json\n{"paperSummary":"一句话概括本文研究的核心任务与方法方向（35字内）","primaryPrompt":"用于综合检索本领域核心代表作的英文主检索词（4~8个英文实词）","suggestedDirections":[{"label":"方向1中文短名（如：核心任务基线）","query":"precise English academic keywords 1","rationale":"为什么需要检索这组文献"},{"label":"方向2中文短名（如：相近方法防撞车）","query":"precise English academic keywords 2","rationale":"用途说明"},{"label":"方向3中文短名（如：评估指标与数据集）","query":"precise English academic keywords 3","rationale":"用途说明"},{"label":"方向4中文短名","query":"precise English academic keywords 4","rationale":"用途说明"}]}\n```',
  ].join("\n\n");

  const turn = await executeTaskPromptWithRole({
    tier: "flash",
    taskRole: "corpus_analysis",
    inlineModelSpec: params.inlineModelSpec,
    prompt,
    workspaceId: params.workspaceId,
    paperDir: params.paperDir,
    timeoutMs: 55_000,
    signal: params.signal,
  });

  const result = modelResult(direction, parseJsonObjectLoose(turn.replyText));
  // Persist extracted direction into corpora/index.json & paper config
  params.signal?.throwIfAborted();
  if (cfg.updatedAt !== loadPaperProjectConfig(params.paperDir).updatedAt)
    throw new AppError(409, "论文配置已变更，未覆盖研究方向");
  updateIndex(params.paperDir, (data) => {
    data.extractedDirection = result;
  });
  if (result.primaryPrompt && !params.deferTopicSave) {
    updatePaperProjectConfig(
      params.paperDir,
      { domainTopic: result.primaryPrompt },
      undefined,
      cfg.updatedAt,
    );
  }
  return result;
}

/**
 * Translates / expands arbitrary Chinese or conversational user prompts (e.g., "找近三年做病理切片多示例学习且考虑不确定性的高引论文")
 * into 1~3 crisp English academic search queries for OpenAlex & arXiv!
 */
async function resolveUserPromptIntoSearchQueries(params: {
  rawInput: string;
  manuscriptFallback?: string;
  paperDir: string;
  workspaceId?: string;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<{ queries: string[]; minYearHint?: number }> {
  const raw = params.rawInput.trim();
  if (!raw && params.manuscriptFallback) {
    const ext = await extractResearchDirectionsFromManuscript({
      paperDir: params.paperDir,
      workspaceId: params.workspaceId,
      manuscriptSample: params.manuscriptFallback,
      deferTopicSave: true,
      inlineModelSpec: params.inlineModelSpec,
      signal: params.signal,
    });
    const qs = [ext.primaryPrompt, ...ext.suggestedDirections.slice(0, 2).map((d) => d.query)].filter(
      Boolean,
    );
    return { queries: [...new Set(qs)] };
  }

  if (!raw) return { queries: [] };
  if (arxivIdentifier(raw) || /^(?:ti|au|cat|abs):/i.test(raw)) return { queries: [raw] };

  // Check if raw input is already a short clean English keyword string (no Chinese, <= 7 words, no conversational verbs)
  const hasChinese = /[\u4e00-\u9fa5]/.test(raw);
  const wordCount = raw.split(/\s+/).length;
  const looksConversational =
    hasChinese ||
    wordCount > 8 ||
    /\b(find|search|papers?|about|recent|related|please|using|that)\b/i.test(raw);

  if (!looksConversational) {
    return { queries: [raw] };
  }

  // Keep malformed model output distinct from a search that returned no matches.
  {
    const prompt = [
      "你是学术搜索引擎查询规划器。勿调工具，将用户的任意自然语言检索意图转换为 1~3 条最适合 OpenAlex / arXiv 检索的**精炼英文学术关键词短语**（每条 3~7 个英文核心术语，不要布尔符号和废话），仅输出 ```json 代码块：",
      `用户输入：「${raw}」`,
      '```json\n{"queries":["english academic query 1","english academic query 2"],"yearsBack":null}\n```',
    ].join("\n");

    const turn = await executeTaskPromptWithRole({
      tier: "flash",
      taskRole: "corpus_analysis",
      inlineModelSpec: params.inlineModelSpec,
      prompt,
      workspaceId: params.workspaceId,
      paperDir: params.paperDir,
      timeoutMs: 35_000,
      signal: params.signal,
    });
    const parsed = modelResult(searchTerms, parseJsonObjectLoose(turn.replyText));
    return {
      queries: parsed.queries,
      minYearHint: parsed.yearsBack ? new Date().getFullYear() - parsed.yearsBack : undefined,
    };
  }
}

async function sampleAttachment(data: Buffer | StagedUpload, pdf: boolean): Promise<string> {
  const invalid = () => new AppError(415, "参考资料不是有效的 PDF 或 UTF-8 文档");
  if (!(data instanceof StagedUpload ? data.size : data.length)) throw invalid();
  const chunks = data instanceof StagedUpload ? createReadStream(data.path) : [data];
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let sample = "";
  try {
    for await (const chunk of chunks) {
      if (pdf) {
        if (!chunk.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw invalid();
        return "";
      }
      if (chunk.includes(0)) throw invalid();
      const text = decoder.decode(chunk, { stream: true });
      if (sample.length < 18000) sample += text.slice(0, 18000 - sample.length);
    }
    return (sample + decoder.decode()).slice(0, 18000);
  } catch (error) {
    if (error instanceof TypeError) throw invalid();
    throw error;
  }
}

/**
 * 1. Author Manual Upload into Domain Corpus or Journal Corpus (`<paperDir>/corpora/<track>/uploaded/`).
 */
export async function addUploadedFilesToCorpus(params: {
  paperDir: string;
  track: CorpusTrack;
  files: UploadFile[];
}): Promise<CorpusPaperItem[]> {
  loadCorpusIndex(params.paperDir);
  const samples: string[] = [];
  for (const f of params.files) {
    if (!/\.(?:pdf|tex|md|txt)$/i.test(singleName(f.name)))
      throw new AppError(415, "参考库只支持 PDF、TeX、Markdown 和纯文本");
    samples.push(await sampleAttachment(uploadData(f), /\.pdf$/i.test(f.name)));
  }
  const root = ensureCorporaDirs(params.paperDir);
  const added: CorpusPaperItem[] = [];
  const uploadJournal =
    params.track === "journal"
      ? loadPaperProjectConfig(params.paperDir).targetJournalId || "custom"
      : undefined;
  const created: string[] = [];
  try {
    for (const [index, f] of params.files.entries()) {
      const safeName = singleName(f.name).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_");
      if (!safeName) continue;
      const relInCorpora = `${params.track}/uploaded/${randomUUID()}_${safeName}`;
      const absDest = resolveUnder(root, relInCorpora);
      publish([{ file: absDest, before: null, data: uploadData(f) }], "上传参考资料");
      created.push(absDest);

      let extractedText = "";
      let palette: string[] = [];
      if (safeName.toLowerCase().endsWith(".pdf")) {
        await validatePdf(absDest);
        extractedText = await extractPdfTextSample(absDest, 9);
        palette = await sampleColorPaletteFromPdf(absDest);
      } else if (/\.(tex|md|txt)$/i.test(safeName)) {
        extractedText = samples[index];
      }

      const isTexUpload = /\.tex$/i.test(safeName);
      const texTitleMatch = isTexUpload
        ? extractedText.match(/\\title(?:\[[^\]]*\])?\s*\{([^}\n]{4,220})\}/i)?.[1]?.trim()
        : undefined;
      const texAuthorMatch = isTexUpload
        ? extractedText.match(/\\author(?:\[[^\]]*\])?\s*\{([^}\n]{2,220})\}/i)?.[1]?.trim()
        : undefined;
      const mastheadSkipRe =
        /^(?:arxiv:|doi:|issn\b|vol(?:ume)?\.?\s*\d|contents lists available|sciencedirect|open access\b|ieee transactions|nature communications|research article\b|review article\b|received\s+\d|accepted\s+\d|published\s+online|copyright\s*©|\\documentclass|\\usepackage)/i;
      const nonEmptyLines = extractedText
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 4 && !mastheadSkipRe.test(l));
      const guessedTitle = (texTitleMatch || nonEmptyLines[0] || safeName.replace(/\.[^.]+$/, "")).slice(
        0,
        160,
      );
      const absMatch = extractedText.match(
        /(?:\\begin\{abstract\}|abstract[\s:—-]*)([\s\S]{80,1600}?)(?:\\end\{abstract\}|\n\s*(?:1\.?\s+|I\.?\s+)?Introduction|\n\n\n)/i,
      );
      const guessedAbstract = absMatch
        ? absMatch[1].replace(/\s+/g, " ").trim()
        : extractedText.slice(0, 750).replace(/\s+/g, " ").trim();

      const yearMatch =
        extractedText.match(/\b((?:19[89]\d|20[0-3]\d))\b/) ?? extractedText.match(/\b((?:18|19|20)\d{2})\b/);
      const year = yearMatch ? Number(yearMatch[1]) : 0;
      const authors = (texAuthorMatch || nonEmptyLines[1] || "").slice(0, 300);
      const doi = extractedText.match(/\b10\.\d{4,9}\/[^\s{}<>"]+/i)?.[0].replace(/[.,;]+$/, "");
      const arxivId = extractedText.match(/arxiv[:\s]+(\d{4}\.\d{4,5})/i)?.[1];
      const newItem: CorpusPaperItem = {
        id: `corp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        track: params.track,
        source: "uploaded",
        journalId: params.track === "journal" ? uploadJournal : undefined,
        title: guessedTitle,
        authors,
        year,
        venue: "",
        doi,
        arxivId,
        metadataSource: "extracted",
        localFileRel: `corpora/${relInCorpora}`,
        fullTextStatus: "available",
        abstract: guessedAbstract,
        textExcerpt: extractedText.slice(0, 18_000),
        colorPaletteHex: palette,
        bibtex: buildBibtexEntry({ title: guessedTitle, authors, year, venue: "", doi, arxivId }),
        addedAt: Date.now(),
      };

      added.push(newItem);
    }

    appendItems(params.paperDir, added);
    return added;
  } catch (e) {
    for (const file of created) if (existsSync(file)) unlinkSync(file);
    throw e;
  }
}

/**
 * Allows the author to attach/supplement a downloaded full-text PDF directly onto an existing
 * `fullTextStatus === "unavailable"` corpus paper card!
 */
export async function attachFullTextPdfToCorpusItem(params: {
  paperDir: string;
  itemId: string;
  fileName: string;
  base64?: string;
  staged?: StagedUpload;
}): Promise<CorpusPaperItem> {
  const items = loadCorpusIndex(params.paperDir);
  const target = items.find((x) => x.id === params.itemId);
  if (!target) throw new AppError(404, "未找到对应的参考库文献条目");

  if (target.fullTextStatus === "available") throw new AppError(409, "该条目已保存全文，不能重复补传");
  if (!/\.pdf$/i.test(singleName(params.fileName))) throw new AppError(415, "请上传 PDF 文件");
  const data = uploadData(params);
  await sampleAttachment(data, true);
  const root = ensureCorporaDirs(params.paperDir);
  const safeName =
    path.basename(params.fileName).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_") || "paper.pdf";
  const relInCorpora = `${target.track}/uploaded/${randomUUID()}_${safeName}`;
  const absDest = resolveUnder(root, relInCorpora);
  publish([{ file: absDest, before: null, data }], "补充全文 PDF");
  try {
    await validatePdf(absDest);

    const extractedText = await extractPdfTextSample(absDest, 9);
    const palette = await sampleColorPaletteFromPdf(absDest);

    const old = JSON.stringify(target);
    target.localFileRel = `corpora/${relInCorpora}`;
    target.fullTextStatus = "available";
    delete target.pmcPublication;
    target.unavailableReason = undefined;
    if (extractedText) {
      target.textExcerpt = extractedText.slice(0, 11_000);
    }
    if (palette.length > 0) {
      target.colorPaletteHex = palette;
    }
    // Clear abstract-only overview so clicking will re-summarize with full text if desired
    if (target.overview && target.overview.basedOn === "abstract") {
      target.overview = undefined;
    }

    updateItem(params.paperDir, old, target);
    return target;
  } catch (e) {
    if (existsSync(absDest)) unlinkSync(absDest);
    throw e;
  }
}

function reconstructOpenAlexAbstract(inv?: Record<string, number[]> | null): string {
  if (!inv || typeof inv !== "object") return "";
  const words: string[] = [];
  for (const [word, positions] of Object.entries(inv)) {
    if (Array.isArray(positions)) {
      for (const pos of positions) {
        words[pos] = word;
      }
    }
  }
  return words.filter(Boolean).join(" ").trim();
}

/**
 * 2. Smart Academic Literature Retrieval & Collection:
 * - Supports free-form Chinese/English prompt OR auto-extracting direction from current manuscript!
 * - Explicitly distinguishes papers with downloaded full-text OA PDFs (`fullTextStatus: "available"`)
 *   vs closed-access/paywalled papers (`fullTextStatus: "unavailable"`) so the UI can list missing full-texts clearly!
 */
export async function crawlAcademicPapersIntoCorpus(params: {
  paperDir: string;
  workspaceId?: string;
  track: CorpusTrack;
  query?: string;
  autoFromManuscriptSample?: string;
  collection?: JournalCollection;
  journalId?: string;
  journalIds?: string[];
  yearsBack?: number;
  limit?: number;
  maxLimit?: number;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<{
  added: CorpusPaperItem[];
  fullTextCount: number;
  unavailableFullTextCount: number;
  skippedDuplicates: number;
  resolvedQueries: string[];
  sourceSummary: string;
  searchErrors: string[];
}> {
  const pCfg = loadPaperProjectConfig(params.paperDir);
  const plan = params.collection;
  if (plan) checkJournalBinding(params.paperDir, plan);
  const selected = params.journalId || pCfg.targetJournalId;
  const targetJournal = params.track === "journal" ? getJournalById(selected) : undefined;
  if (params.track === "journal" && !targetJournal) throw new AppError(400, "请先选择有效的目标期刊或会议");
  const journals = params.track === "domain" ? domainJournals(params.journalIds) : [];
  const maxLimit =
    params.track === "domain" ? (params.maxLimit ?? MAX_CORPUS_COLLECT_LIMIT) : MAX_CORPUS_COLLECT_LIMIT;
  if (!Number.isInteger(maxLimit) || maxLimit < 1 || maxLimit > MAX_DOMAIN_COLLECT_LIMIT)
    throw new AppError(400, "收录上限必须在 1 到 " + MAX_DOMAIN_COLLECT_LIMIT + " 篇之间。");
  const limit = Math.max(1, Math.min(maxLimit, Math.trunc(Number(params.limit) || 8)));
  const root = ensureCorporaDirs(params.paperDir);
  const existing = loadCorpusIndex(params.paperDir);
  const searchErrors: string[] = [];
  const currentYear = new Date().getFullYear();
  const defaultMinYear =
    params.track === "journal"
      ? currentYear - Math.max(1, params.yearsBack || 2)
      : currentYear - Math.max(1, params.yearsBack || 5);

  const queryPlan = plan
    ? { queries: plan.study.fieldTerms }
    : await resolveUserPromptIntoSearchQueries({
        rawInput: params.query || "",
        manuscriptFallback: params.track === "domain" ? params.autoFromManuscriptSample : undefined,
        paperDir: params.paperDir,
        workspaceId: params.workspaceId,
        inlineModelSpec: params.inlineModelSpec,
        signal: params.signal,
      });

  const minYear = queryPlan.minYearHint || defaultMinYear;
  const searchQueries =
    queryPlan.queries.length > 0
      ? queryPlan.queries
      : [params.track === "journal" ? "" : pCfg.domainTopic || "deep learning"];

  const candidates: Array<{
    journalMatch?: JournalMatch;
    journalId?: string;
    venueRank?: number;
    metadataSource: "arxiv" | "openalex";
    authorNames: string[];
    title: string;
    authors: string;
    year: number;
    venue: string;
    doi?: string;
    arxivId?: string;
    url?: string;
    oaPdfUrl?: string;
    pmcid?: string;
    isClosedAccess?: boolean;
    abstract: string;
    citedByCount?: number;
  }> = [];

  let sourceSummary = journals.length
    ? "OpenAlex (" + journals.map((j) => j.shortName).join(" / ") + ")"
    : "";
  const perQueryTake = Math.min(50, Math.ceil((limit + 6) / Math.max(1, searchQueries.length)));
  const pageSize = plan || limit > 50 ? 50 : Math.min(50, perQueryTake + 4);
  const sources = journals.length ? journals : [targetJournal];
  const seen = new Set(existing.filter((item) => item.track === "domain").map(domainCandidateKey));
  const initialCount = seen.size;
  const counts = new Map<string, number>();
  const requests = searchQueries.flatMap((qStr) => sources.map((venue) => ({ qStr, venue, page: 1 })));
  const sourceIds = new Map<string, string | undefined>();

  // Strategy A: OpenAlex Works API across expanded queries
  for (const [index, { qStr, venue, page }] of requests.entries()) {
    params.signal?.throwIfAborted();
    const available = params.track === "domain" ? seen.size - initialCount : candidates.length;
    const previous = requests[index - 1];
    const newRound = previous?.qStr !== qStr || previous.page !== page;
    if (!plan && newRound && available >= limit * (page > 1 || journals.length ? 1 : 2)) break;
    if (params.track === "domain" && (arxivIdentifier(qStr) || /^(?:ti|au|abs|cat):/i.test(qStr))) {
      if (journals.length)
        throw new AppError(400, "限定期刊时请用论文题名或关键词。检索 arXiv 编号请清空期刊范围。");
      sourceSummary = "arXiv (" + qStr + ")";
      continue;
    }
    try {
      const oaUrl = new URL("https://api.openalex.org/works");
      const filters: string[] = plan
        ? [`from_publication_date:${plan.study.from}`, `to_publication_date:${plan.study.to}`]
        : [`from_publication_date:${minYear}-01-01`];

      if (venue) {
        if (!venue.issn && venue.category === "journal" && !sourceIds.has(venue.id))
          sourceIds.set(venue.id, await resolveJournalSource(venue, params.signal));
        const sourceId = sourceIds.get(venue.id);
        if (venue.issn || sourceId) {
          filters.push(
            venue.issn
              ? `primary_location.source.issn:${venue.issn}`
              : `primary_location.source.id:${sourceId}`,
          );
          if (qStr) oaUrl.searchParams.set("search", qStr);
        } else {
          oaUrl.searchParams.set("search", `${venue.venueSearchQuery} ${qStr}`.trim());
        }
        oaUrl.searchParams.set("sort", qStr ? "relevance_score:desc" : "publication_date:desc");
        if (targetJournal)
          sourceSummary = plan
            ? `OpenAlex (${targetJournal.shortName} · ${plan.study.from} 至 ${plan.study.to})`
            : `OpenAlex (${targetJournal.shortName} · ${minYear}~${currentYear})`;
      } else {
        oaUrl.searchParams.set("search", qStr || "machine learning");
        oaUrl.searchParams.set("sort", "relevance_score:desc");
        sourceSummary = `OpenAlex + arXiv (${searchQueries.join(" / ")})`;
      }

      oaUrl.searchParams.set("filter", filters.join(","));
      oaUrl.searchParams.set("per-page", String(pageSize));
      if (page > 1) oaUrl.searchParams.set("page", String(page));

      const oaRaw = await httpGetText(oaUrl.toString(), 30, params.signal);
      {
        const oaJson = JSON.parse(oaRaw) as {
          results?: Array<Record<string, unknown>>;
          meta?: { count?: number };
        };
        if (!Array.isArray(oaJson?.results)) throw new AppError(502, "OpenAlex 返回格式异常");
        // Append continuation pages after each selected venue has had a turn.
        if (
          params.track === "domain" &&
          (limit > 50 || journals.length > 0) &&
          page <= Math.ceil(limit / pageSize) &&
          oaJson.results.length === pageSize &&
          (oaJson.meta?.count ?? Infinity) > pageSize * page
        )
          requests.push({ qStr, venue, page: page + 1 });
        for (const w of oaJson.results) {
          const title = String(w.title || "").trim();
          if (!title) continue;
          const authorships = Array.isArray(w.authorships)
            ? (w.authorships as Array<{ author?: { display_name?: string } }>)
            : [];
          const authorNames = authorships.map((a) => a.author?.display_name || "").filter(Boolean);
          const authors = authorNames.join(", ");
          const pubYear = Number(w.publication_year) || 0;
          const primaryLoc = (w.primary_location || {}) as {
            source?: PublicationSource;
            pdf_url?: string;
            landing_page_url?: string;
          };
          const oaObj = (w.open_access || {}) as { is_oa?: boolean; oa_url?: string };
          const bestOaLoc = (w.best_oa_location || {}) as { pdf_url?: string; landing_page_url?: string };
          const rawDoi = typeof w.doi === "string" ? w.doi.replace(/^https?:\/\/doi\.org\//i, "") : undefined;
          const venueName = primaryLoc.source?.display_name || "";
          if (venue && !matchesVenue(venue, primaryLoc.source, sourceIds.get(venue.id))) continue;
          const abstract = reconstructOpenAlexAbstract(
            w.abstract_inverted_index as Record<string, number[]> | null,
          );
          const journalMatch = plan
            ? matchJournalWork({ ...w, abstract }, plan.study, plan.study)
            : undefined;
          if (plan && !journalMatch) continue;
          const repositoryId = rawDoi && arxivIdentifier(rawDoi);
          if (venue && (repositoryId || w.type === "preprint" || w.is_retracted || w.is_paratext)) continue;
          // OA URLs can be HTML summaries; skip obvious HTML/DOI landing URLs so PDF download slots aren't wasted.
          const looksLikeDirectPdfUrl = (u?: string) =>
            Boolean(
              u &&
              !/^https?:\/\/(?:dx\.)?doi\.org\//i.test(u) &&
              !/\.(?:html?|php|aspx?)(?:\?|$)/i.test(u) &&
              !/\/\/(?:www\.)?ncbi\.nlm\.nih\.gov\/pmc\/articles\/PMC\d+\/?$/i.test(u),
            );
          const bestPdf = repositoryId
            ? "https://arxiv.org/pdf/" + repositoryId
            : [
                bestOaLoc.pdf_url,
                primaryLoc.pdf_url,
                looksLikeDirectPdfUrl(oaObj.oa_url) ? oaObj.oa_url : "",
              ].find((url) => url && !(venue && /\/\/(?:[\w-]+\.)*arxiv\.org\//i.test(url))) || "";

          let venueRank: number | undefined;
          if (params.track === "domain") {
            const key = domainCandidateKey({
              title,
              year: pubYear,
              authors,
              doi: rawDoi,
              arxivId: repositoryId,
            });
            if (venue && !seen.has(key)) {
              venueRank = counts.get(venue.id) ?? 0;
              counts.set(venue.id, venueRank + 1);
            }
            seen.add(key);
          }

          candidates.push({
            metadataSource: "openalex",
            journalId: venue?.id,
            venueRank,
            authorNames,
            title,
            authors,
            year: journalMatch ? Number(journalMatch.publicationDate.slice(0, 4)) : pubYear,
            journalMatch,
            venue: venueName,
            doi: rawDoi,
            arxivId: repositoryId || undefined,
            url: primaryLoc.landing_page_url || (rawDoi ? `https://doi.org/${rawDoi}` : ""),
            oaPdfUrl: bestPdf,
            pmcid: rawDoi ? publishedPmcId(w.locations) : undefined,
            isClosedAccess: oaObj.is_oa === false && !bestPdf,
            abstract,
            citedByCount: Number(w.cited_by_count) || 0,
          });
        }
      }
    } catch (err) {
      params.signal?.throwIfAborted();
      if (err instanceof AppError && err.status === 400) throw err;
      searchErrors.push((venue ? venue.shortName + " · " : "") + String(err));
    }
  }

  // A keyword hit on arXiv cannot establish membership in a particular journal.
  if (params.track === "domain" && !journals.length) {
    for (const qStr of searchQueries.slice(0, 2)) {
      try {
        const qRaw = (qStr || pCfg.domainTopic || "machine learning").trim();
        if (!qRaw) continue;
        const exactId = arxivIdentifier(qRaw);
        const hits = await searchArxiv(qRaw, Math.max(5, perQueryTake), params.signal);
        for (const hit of hits) {
          if (!hit.title || !hit.year || (!exactId && Number(hit.year) < minYear)) continue;
          candidates.push({
            metadataSource: "arxiv",
            authorNames: hit.authors,
            title: hit.title,
            authors: hit.authors.join(", "),
            year: Number(hit.year),
            venue: "arXiv",
            arxivId: hit.id,
            url: hit.url,
            oaPdfUrl: "https://arxiv.org/pdf/" + hit.id,
            isClosedAccess: false,
            abstract: hit.summary,
          });
        }
      } catch (err) {
        params.signal?.throwIfAborted();
        searchErrors.push(String(err));
      }
    }
  }
  if (!candidates.length && searchErrors.length)
    throw new AppError(502, "检索服务返回异常，请稍后重试", searchErrors);

  // Keep exact title hits together, including a separately identified preprint
  // when a publisher only provides the formal version's landing page.
  if (params.track === "domain") {
    const requested = new Set(searchQueries.map(normalizeTitle).filter(Boolean));
    const exact = (title: string) => Number(requested.has(normalizeTitle(title)));
    candidates.sort(
      (a, b) =>
        exact(b.title) - exact(a.title) ||
        (a.venueRank ?? Number.MAX_SAFE_INTEGER) - (b.venueRank ?? Number.MAX_SAFE_INTEGER),
    );
  }
  let skippedDuplicates = 0;
  let fullTextCount = 0;
  let unavailableFullTextCount = 0;
  const added: CorpusPaperItem[] = [];
  // Limit all PDF attempts, including fallback sources, in a batch.
  let pdfDownloadAttempts = 0;
  const MAX_PDF_DOWNLOADS_PER_BATCH = 12;

  const downloads: string[] = [];
  try {
    const pool = plan
      ? diverseJournalSample(
          // At equal topic relevance and diversity prefer published full-text
          // fallbacks, then direct PDFs. Abstract-only records remain eligible.
          candidates.sort(
            (a, b) =>
              Number(!!b.pmcid) - Number(!!a.pmcid) ||
              Number(!!b.oaPdfUrl) - Number(!!a.oaPdfUrl) ||
              Number(!!b.abstract) - Number(!!a.abstract),
          ),
          candidates.length,
        )
      : candidates;
    const reused = new Map<string, { original: string; match: JournalMatch }>();
    for (const cand of pool) {
      params.signal?.throwIfAborted();
      if ((plan ? plan.study.sampleIds.length : added.length) >= limit) break;
      const dup = existing.find(
        (e) =>
          e.track === params.track &&
          (cand.doi && e.doi
            ? doiId(cand.doi) === doiId(e.doi)
            : cand.arxivId && e.arxivId
              ? cand.arxivId === e.arxivId
              : normalizeTitle(cand.title) === normalizeTitle(e.title) &&
                e.year === cand.year &&
                e.authors === cand.authors),
      );
      if (dup) {
        // A fresh OpenAlex match can reuse an earlier card, including one
        // collected manually. Never substitute an unrelated upload by title alone.
        if (
          plan &&
          cand.journalMatch &&
          usableWritingText(dup) &&
          (dup.fullTextStatus !== "available" ||
            fitsJournalHeader(dup.textExcerpt, plan.study.articleType)) &&
          normalizeTitle(dup.title) === normalizeTitle(cand.title) &&
          (dup.metadataSource === "openalex" ||
            Boolean(cand.doi && dup.doi && doiId(cand.doi) === doiId(dup.doi)))
        ) {
          plan.study.sampleIds.push(dup.id);
          reused.set(dup.id, { original: JSON.stringify(dup), match: cand.journalMatch });
        }
        skippedDuplicates++;
        continue;
      }

      let localFileRel: string | undefined;
      let extractedText = "";
      let palette: string[] = [];
      let fullTextStatus: FullTextStatus = "unavailable";
      let unavailableReason: string | undefined;

      let pmcPublication: CorpusPaperItem["pmcPublication"];
      if ((cand.oaPdfUrl || cand.pmcid) && pdfDownloadAttempts < MAX_PDF_DOWNLOADS_PER_BATCH) {
        const slug = cand.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .slice(0, 36);
        const relInCorpora =
          params.track + "/crawled/" + cand.year + "_" + slug + "_" + randomUUID() + ".pdf";
        const absPdf = resolveUnder(root, relInCorpora);
        const download = async (url: string, seconds: number) => {
          pdfDownloadAttempts++;
          try {
            return await httpDownloadPdfFile(url, absPdf, seconds, params.signal);
          } catch (e) {
            params.signal?.throwIfAborted();
            unavailableReason = e instanceof AppError ? e.message : "下载失败，请检查网络和本地文件权限";
            searchErrors.push(unavailableReason);
            return false;
          }
        };
        let downloaded = cand.oaPdfUrl ? await download(cand.oaPdfUrl, 30) : false;
        if (!downloaded && cand.pmcid && cand.doi && pdfDownloadAttempts < MAX_PDF_DOWNLOADS_PER_BATCH) {
          const pmc = await publishedPmcPdf(cand.pmcid, cand.doi, params.signal).catch((error) => {
            params.signal?.throwIfAborted();
            searchErrors.push(error instanceof AppError ? error.message : "PMC 版本信息不可用");
            return undefined;
          });
          if (pmc && (await download(pmc.url, 90))) {
            downloaded = true;
            cand.oaPdfUrl = pmc.url;
            pmcPublication = { id: pmc.id, license: pmc.license };
            unavailableReason = undefined;
          }
        }
        if (downloaded) {
          downloads.push(absPdf);
          localFileRel = `corpora/${relInCorpora}`;
          fullTextStatus = "available";
          extractedText = await extractPdfTextSample(absPdf, 7);
          palette = await sampleColorPaletteFromPdf(absPdf);
        } else {
          unavailableReason ??= "下载结果不是可用的 PDF，可检查原文链接后补传。";
        }
      } else if (!cand.oaPdfUrl && !cand.pmcid) {
        unavailableReason = cand.isClosedAccess
          ? "检索服务未提供公开全文链接。可获取文献后补传。"
          : "未检索到公开直链全文 PDF，可访问 DOI 下载后在此卡片一键补传";
      } else {
        unavailableReason = "单批大数量检索已跳过超额全文下载以节省等待时间，可在卡片内补传或单独下载全文";
      }

      if (
        plan &&
        ((!extractedText.trim() && !cand.abstract.trim()) ||
          !fitsJournalHeader(extractedText, plan.study.articleType))
      ) {
        if (localFileRel) {
          const unused = corpusFile(params.paperDir, localFileRel);
          if (existsSync(unused)) unlinkSync(unused);
        }
        continue;
      }
      if (fullTextStatus === "available") fullTextCount++;
      else unavailableFullTextCount++;

      const item: CorpusPaperItem = {
        id: `corp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        track: params.track,
        source: "crawled",
        journalId: cand.journalId,
        journalMatch: cand.journalMatch,
        metadataSource: cand.metadataSource,
        title: cand.title,
        authors: cand.authors,
        authorNames: cand.authorNames,
        year: cand.year,
        venue: cand.venue,
        doi: cand.doi,
        arxivId: cand.arxivId,
        url: cand.url || (cand.doi ? `https://doi.org/${cand.doi}` : ""),
        oaPdfUrl: cand.oaPdfUrl,
        pmcPublication,
        localFileRel,
        fullTextStatus,
        unavailableReason,
        abstract: cand.abstract,
        textExcerpt: extractedText ? extractedText.slice(0, 10_000) : cand.abstract,
        colorPaletteHex: palette,
        bibtex: buildBibtexEntry({
          title: cand.title,
          authors: cand.authors,
          authorNames: cand.authorNames,
          year: cand.year,
          venue: cand.venue,
          doi: cand.doi,
          arxivId: cand.arxivId,
        }),
        citedByCount: cand.citedByCount,
        addedAt: Date.now(),
      };

      existing.unshift(item);
      added.push(item);
      plan?.study.sampleIds.push(item.id);
    }

    params.signal?.throwIfAborted();
    if (plan && !plan.study.sampleIds.length)
      throw new AppError(
        422,
        `近 ${plan.study.yearsBack} 年没有找到本刊同类型、同大方向且有可读文本的样本。请调整年份、文章类型或研究大方向。`,
        searchErrors,
      );
    appendItems(params.paperDir, added, plan, reused);
  } catch (e) {
    for (const file of downloads) if (existsSync(file)) unlinkSync(file);
    throw e;
  }
  return {
    added,
    fullTextCount,
    unavailableFullTextCount,
    skippedDuplicates,
    resolvedQueries: searchQueries.filter(Boolean),
    sourceSummary,
    searchErrors,
  };
}

/**
 * 3. Per-Paper Card Structured Overview Generator ("这篇论文做了什么、怎么做的、关键结果、写作借鉴")!
 * Permanently cached on `item.overview` in `corpora/index.json` so clicking the card again opens in 0ms!
 */
export async function generateCorpusItemOverview(params: {
  paperDir: string;
  workspaceId?: string;
  itemId: string;
  forceRefresh?: boolean;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<CorpusPaperItem> {
  const items = loadCorpusIndex(params.paperDir);
  const target = items.find((x) => x.id === params.itemId);
  if (!target) {
    throw new Error("未找到该参考论文条目");
  }

  if (target.overview && !params.forceRefresh) {
    return target;
  }

  const excerpt = target.textExcerpt?.trim();
  const abstract = target.abstract?.trim();
  const hasFullText = Boolean(
    target.fullTextStatus === "available" && excerpt && (!abstract || excerpt.length > abstract.length),
  );
  if (!hasFullText && !abstract) throw new AppError(422, "记录中没有可用正文或摘要，请先补充材料");
  const sourceMaterial = hasFullText
    ? `【论文正文节选】\n${excerpt!.slice(0, 8500)}`
    : `【论文摘要】\n${abstract!.slice(0, 8500)}`;
  const prompt = [
    "你是顶会科研论文精读助手。请勿调用任何工具，基于下方提供的论文内容，用**精炼、专业、一目了然的中文**为作者生成这篇参考论文的卡片概览（重点讲清楚：它针对什么问题**做了什么**、方法上**具体怎么做的**、主要效果与可借鉴之处），严格仅输出一个 ```json 代码块：",
    `标题：《${target.title}》 (${target.venue}, ${target.year})\n作者：${target.authors}`,
    sourceMaterial,
    '```json\n{"tldr":"18~28字核心一句话概括（用于展示在论文小卡片封面上）","whatItDid":"2~3句话讲清楚：针对什么临床/技术痛点，这篇论文提出了什么、做了什么任务","howItDidIt":"3~4句话拆解核心方法怎么做的：整体架构流程、关键模块设计、损失函数或训练机制","keyFindings":"1~2句话总结在什么数据集/场景上取得了什么核心结果或亮点","writingTakeaways":"1~2句话提炼这篇论文在叙事结构、学术表达或图表设计上值得借鉴的地方"}\n```',
  ].join("\n\n");

  const turn = await executeTaskPromptWithRole({
    tier: "flash",
    taskRole: "corpus_analysis",
    inlineModelSpec: params.inlineModelSpec,
    prompt,
    workspaceId: params.workspaceId,
    paperDir: params.paperDir,
    timeoutMs: 65_000,
    signal: params.signal,
  });

  const old = JSON.stringify(target);
  params.signal?.throwIfAborted();
  target.overview = {
    ...modelResult(overview, parseJsonObjectLoose(turn.replyText)),
    basedOn: hasFullText ? "fulltext" : "abstract",
    generatedAt: Date.now(),
  };

  updateItem(params.paperDir, old, target);
  return target;
}

export function deleteCorpusItem(paperDir: string, itemId: string): boolean {
  const existing = loadCorpusIndex(paperDir);
  const target = existing.find((x) => x.id === itemId);
  if (!target) return false;
  const idx = resolveUnder(getPaperCorporaRoot(paperDir), "index.json");
  const version = fileVersion(idx);
  const data = loadRawIndexObject(paperDir);
  const removed = data.items.find((x) => x.id === itemId);
  if (!removed) return false;
  data.items = data.items.filter((x) => x.id !== itemId);
  data.updatedAt = Date.now();
  const edits: import("../lib/files.js").Edit[] = [
    { file: idx, before: version, data: JSON.stringify(data, null, 2) + "\n" },
  ];
  if (
    removed.localFileRel &&
    !data.items.some((x) => x.id !== itemId && x.localFileRel === removed.localFileRel)
  ) {
    const file = corpusFile(paperDir, removed.localFileRel);
    if (existsSync(file)) edits.push({ file, before: fileVersion(file), data: null });
  }
  publish(edits, "删除参考库条目", { paperDir });
  return true;
}

/**
 * Infer a broad field separately from domain search and retain the verified cohort for retry.
 */
export async function runJournalStudy(params: {
  paperDir: string;
  workspaceId?: string;
  mainTex?: string;
  journalId?: string;
  articleType?: JournalArticleType;
  broadField?: string;
  yearsBack?: number;
  limit?: number;
  retry?: boolean;
  studyId?: string;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}) {
  const { paperDir, workspaceId, inlineModelSpec, signal } = params;
  const config = loadPaperProjectConfig(paperDir);
  const journal = getJournalById(config.targetJournalId);
  if (!journal) throw new AppError(400, "请先绑定目标期刊或会议。");
  if (params.journalId && params.journalId !== journal.id)
    throw new AppError(409, "目标期刊已改变，请刷新后重试。");
  const initial = loadRawIndexObject(paperDir);
  let study = currentJournalStudy(initial, journal.id);
  let collected: { added: CorpusPaperItem[]; skippedDuplicates: number; searchErrors: string[] } = {
    added: [],
    skippedDuplicates: 0,
    searchErrors: [],
  };
  if (params.retry && params.studyId && params.studyId !== study?.id)
    throw new AppError(409, "写作样本已更新，请刷新后重试。");
  if (!params.retry) {
    const yearsBack = params.yearsBack ?? config.journalYearsBack;
    if (!Number.isInteger(yearsBack) || yearsBack < 1 || yearsBack > 100)
      throw new AppError(400, "发表年数请填写 1 到 100 的整数。");
    const field = params.broadField?.trim();
    const manuscript = field && params.articleType ? "" : writingManuscriptSample(paperDir, params.mainTex);
    const turn = await executeTaskPromptWithRole({
      tier: "flash",
      taskRole: "corpus_analysis",
      inlineModelSpec,
      workspaceId,
      paperDir,
      signal,
      timeoutMs: 60_000,
      prompt: journalScopePrompt(manuscript, field, params.articleType),
    });
    signal?.throwIfAborted();
    const scope = validatedScope(
      modelResult(journalScope, parseJsonObjectLoose(turn.replyText)),
      field,
      params.articleType,
    );
    study = {
      ...scope,
      ...journalWindow(new Date(), yearsBack),
      yearsBack,
      id: randomUUID(),
      journalId: journal.id,
      sampleIds: [],
      updatedAt: Date.now(),
    };
    collected = await crawlAcademicPapersIntoCorpus({
      paperDir,
      workspaceId,
      track: "journal",
      journalId: journal.id,
      limit: params.limit,
      signal,
      collection: { study, previousId: initial.journalStudy?.id, configStamp: config.updatedAt },
    });
  }
  if (!study) throw new AppError(409, "当前没有有效写作样本，请重新自动采集。");
  const result = {
    added: collected.added,
    skippedDuplicates: collected.skippedDuplicates,
    searchErrors: collected.searchErrors,
    journalStudy: study,
  };
  try {
    const analysis = await distillCorpusTrackProfile({
      paperDir,
      workspaceId,
      track: "journal",
      studyId: study.id,
      inlineModelSpec,
      signal,
    });
    return { ...result, ...analysis };
  } catch (err) {
    signal?.throwIfAborted();
    if ((err instanceof AppError && err.status === 409) || loadJournalStudy(paperDir)?.id !== study.id)
      throw err;
    // The verified collection is already on disk. A model error must not
    // force another literature search or a second download on retry.
    return {
      ...result,
      journalProfile: null,
      analysisError:
        err instanceof AppError ? err.message : "样本已保存，写作分析失败。请检查模型设置后重新分析。",
    };
  }
}

export async function distillCorpusTrackProfile(params: {
  studyId?: string;
  paperDir: string;
  workspaceId?: string;
  track: CorpusTrack;
  currentManuscriptSample?: string;
  inlineModelSpec?: Partial<TaskRoleModelSpec>;
  signal?: AbortSignal;
}): Promise<{
  track: CorpusTrack;
  domainProfile?: DistilledDomainProfile;
  journalProfile?: DistilledJournalProfile;
  agent: string;
  modelLabel: string;
}> {
  const root = ensureCorporaDirs(params.paperDir);
  const data = loadRawIndexObject(params.paperDir);
  const pCfg = loadPaperProjectConfig(params.paperDir);
  const boundJournal = getJournalById(pCfg.targetJournalId);
  const journalId = boundJournal?.id || "custom";
  const study = params.track === "journal" ? currentJournalStudy(data, journalId) : null;
  if (params.studyId && params.studyId !== study?.id)
    throw new AppError(409, "写作样本已更新，请重新进入期刊库。");
  const allItems = data.items.filter((x) => x.track === params.track);
  if (allItems.length === 0) {
    throw new Error(
      params.track === "domain"
        ? "领域参考库目前为空，请先本地导入或智能检索收录至少 1 篇领域代表论文。"
        : "期刊参考库目前为空，请先导入或采集目标期刊的论文。",
    );
  }

  const byId = new Map(allItems.map((it) => [it.id, it]));
  const sampled =
    params.track === "domain"
      ? allItems.slice(0, 8)
      : (study
          ? study.sampleIds.map((id) => byId.get(id)!).filter(Boolean)
          : allItems.filter(
              (it) =>
                !it.journalMatch &&
                (it.journalId === journalId || (!it.journalId && it.source === "uploaded" && !boundJournal)),
            )
        )
          .filter(usableWritingText)
          .slice(0, 8);
  if (!sampled.length) throw new AppError(422, "本刊没有可用的写作样本。请自动采集或补充可读的摘要和正文。");

  const aggregatedColors: string[] = [];
  for (const it of params.track === "journal" ? sampled : allItems) {
    for (const c of it.colorPaletteHex || []) {
      if (!aggregatedColors.includes(c) && aggregatedColors.length < 8) {
        aggregatedColors.push(c);
      }
    }
  }

  readProfiles(params.paperDir, journalId, data);
  const dst = resolveUnder(root, "profiles/" + params.track + "-profile.json");
  const before = fileVersion(dst);
  function saveProfile(profile: DistilledDomainProfile | DistilledJournalProfile) {
    params.signal?.throwIfAborted();
    withFileLocks([dst, resolveUnder(root, "index.json")], () => {
      const latestIndex = loadRawIndexObject(params.paperDir);
      const latest = latestIndex.items.filter((x) => x.track === params.track);
      if (
        (params.track === "journal" &&
          JSON.stringify(study) !== JSON.stringify(currentJournalStudy(latestIndex, journalId))) ||
        JSON.stringify(allItems) !== JSON.stringify(latest) ||
        fileVersion(dst) !== before ||
        loadPaperProjectConfig(params.paperDir).updatedAt !== pCfg.updatedAt
      )
        throw new AppError(409, "参考库、论文配置或分析记录已经更新，请重新分析");
      writeJson(dst, { version: 1, ...profile });
    });
  }
  // State how many samples actually fit in the prompt.
  if (params.track === "domain") {
    const papersDigest = sampled
      .map((it, idx) =>
        [
          `[${idx + 1}] 《${it.title}》 (${it.venue}, ${it.year}) [${
            it.fullTextStatus === "available" ? "已获全文" : "仅摘要"
          }]`,
          `摘要: ${(it.abstract || "").slice(0, 390)}`,
          it.textExcerpt && it.textExcerpt !== it.abstract
            ? `正文与图注采样: ${writingPassages(it.textExcerpt, it.abstract || "").slice(0, 960)}`
            : "",
          it.colorPaletteHex?.length ? `采样插图主色: ${it.colorPaletteHex.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      )
      .join("\n\n");
    const prompt = [
      "你是顶会学术写作与创新点定位专家。请勿调用任何工具，阅读下方【作者领域参考库】中的代表性论文，并结合【作者当前在写论文草稿】提炼结构化领域写作画像与防撞车分析，严格仅输出一个 ```json 代码块：",
      `### 领域参考库论文（共 ${allItems.length} 篇，本轮抽取 ${sampled.length} 篇）\n${papersDigest}`,
      params.currentManuscriptSample
        ? `### 作者当前在写论文草稿摘录（用于防撞车与差异化定位）\n${params.currentManuscriptSample.slice(0, 3200)}`
        : "",
      '```json\n{"writingGuidance":"200字内提炼该领域顶会论文的叙事逻辑、动机切入方式与论证习惯","phrasebank":[{"section":"Introduction","pattern":"地道英文学术句式模板","purpose":"适用场景"},{"section":"Method","pattern":"地道句式模板","purpose":"适用场景"},{"section":"Experiments","pattern":"地道句式模板","purpose":"适用场景"}],"terminology":["标准英文术语1","标准术语2"],"figureStyleNotes":"提炼该领域架构图/实验图的视觉排版风格与配色特点","avoidCollisionNotes":"150字内总结当前草稿如何与参考库已有方法拉开差异、避免撞车或表述雷同","collisionDetails":[{"refTitle":"最相近的参考论文标题","overlapPoint":"潜在相似/撞车点","differentiationAdvice":"建议在Intro/Method中如何突出本质差异"}]}\n```',
    ]
      .filter(Boolean)
      .join("\n\n");

    const turn = await executeTaskPromptWithRole({
      tier: "balanced",
      taskRole: "corpus_analysis",
      inlineModelSpec: params.inlineModelSpec,
      prompt,
      workspaceId: params.workspaceId,
      paperDir: params.paperDir,
      timeoutMs: 110_000,
      signal: params.signal,
    });

    const profile: DistilledDomainProfile = {
      ...modelResult(domainSummary, parseJsonObjectLoose(turn.replyText)),
      topic: pCfg.domainTopic || "当前研究领域",
      paperCount: sampled.length,
      recommendedPaletteHex: aggregatedColors.slice(0, 6),
      updatedAt: Date.now(),
    };
    saveProfile(profile);
    return {
      track: "domain",
      domainProfile: profile,
      agent: turn.agent,
      modelLabel: turn.modelLabel,
    };
  } else {
    const journalLabel = boundJournal ? boundJournal.name : "手动导入";
    const texts: string[] = [];
    for (const item of sampled) {
      params.signal?.throwIfAborted();
      const pdf =
        item.fullTextStatus === "available" && item.localFileRel?.toLowerCase().endsWith(".pdf")
          ? corpusFile(params.paperDir, item.localFileRel)
          : "";
      texts.push((pdf && (await extractPdfTextSample(pdf, 16))) || item.textExcerpt);
    }
    const { digest, fullTextCount } = journalDigest(sampled, texts);
    const prompt = journalWritingPrompt(journalLabel, study, digest);

    const turn = await executeTaskPromptWithRole({
      tier: "balanced",
      taskRole: "corpus_analysis",
      inlineModelSpec: params.inlineModelSpec,
      prompt,
      workspaceId: params.workspaceId,
      paperDir: params.paperDir,
      timeoutMs: 110_000,
      signal: params.signal,
    });

    const profile: DistilledJournalProfile = {
      ...modelResult(journalSummary, parseJsonObjectLoose(turn.replyText)),
      journalId,
      studyId: study?.id,
      yearsBack: study?.yearsBack,
      sampleIds: sampled.map((it) => it.id),
      broadField: study?.broadField,
      articleType: study?.articleType,
      fullTextCount,
      evidenceNotes:
        (study ? "" : "手动样本，未统一核对期刊、发表时间和文章类型。") +
        `本次分析 ${sampled.length} 篇，${fullTextCount} 篇含正文节选，${sampled.length - fullTextCount} 篇仅有摘要。` +
        (fullTextCount
          ? "以下为样本写法，不能代替期刊投稿要求。"
          : "仅能判断摘要写法，无法判断正文与图表规范。"),
      journalName: journalLabel,
      paperCount: sampled.length,
      recommendedPaletteHex: aggregatedColors.slice(0, 6),
      updatedAt: Date.now(),
    };
    saveProfile(profile);
    return {
      track: "journal",
      journalProfile: profile,
      agent: turn.agent,
      modelLabel: turn.modelLabel,
    };
  }
}
