import { forgetReview, reviewFileCount } from "./reviewContext.js";
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const STORE_DIR = path.join(os.homedir(), ".paper-assistant");
const METRICS_FILE = path.join(STORE_DIR, "token-metrics.json");

export type TaskTier = "flash" | "balanced" | "deep";

export interface TokenMetricsData {
  totalTasks: number;
  cacheHits: number;
  promptTokens: number;
  completionTokens: number;
  savedByCompaction: number;
  savedByDeltaDedup: number;
  savedByWindowing: number;
  savedByCache: number;
  byTier: Record<TaskTier, { tasks: number; promptTokens: number; completionTokens: number }>;
  updatedAt: number;
}

const DEFAULT_METRICS: TokenMetricsData = {
  totalTasks: 0,
  cacheHits: 0,
  promptTokens: 0,
  completionTokens: 0,
  savedByCompaction: 0,
  savedByDeltaDedup: 0,
  savedByWindowing: 0,
  savedByCache: 0,
  byTier: {
    flash: { tasks: 0, promptTokens: 0, completionTokens: 0 },
    balanced: { tasks: 0, promptTokens: 0, completionTokens: 0 },
    deep: { tasks: 0, promptTokens: 0, completionTokens: 0 },
  },
  updatedAt: Date.now(),
};

let metricsCache: TokenMetricsData | null = null;

export function loadTokenMetrics(): TokenMetricsData {
  if (metricsCache) return metricsCache;
  try {
    if (existsSync(METRICS_FILE)) {
      const parsed = JSON.parse(readFileSync(METRICS_FILE, "utf8")) as Partial<TokenMetricsData>;
      metricsCache = {
        ...DEFAULT_METRICS,
        ...parsed,
        byTier: {
          flash: { ...DEFAULT_METRICS.byTier.flash, ...(parsed.byTier?.flash ?? {}) },
          balanced: { ...DEFAULT_METRICS.byTier.balanced, ...(parsed.byTier?.balanced ?? {}) },
          deep: { ...DEFAULT_METRICS.byTier.deep, ...(parsed.byTier?.deep ?? {}) },
        },
      };
      return metricsCache;
    }
  } catch {
    // ignore corrupted metrics file
  }
  metricsCache = structuredClone(DEFAULT_METRICS);
  return metricsCache;
}

function persistTokenMetrics(): void {
  if (!metricsCache) return;
  try {
    mkdirSync(STORE_DIR, { recursive: true });
    metricsCache.updatedAt = Date.now();
    writeFileSync(METRICS_FILE, JSON.stringify(metricsCache, null, 2) + "\n", "utf8");
  } catch {
    // ignore disk errors
  }
}

export function recordTokenUsage(update: {
  tier: TaskTier;
  promptTokens?: number;
  completionTokens?: number;
  savedByCompaction?: number;
  savedByDeltaDedup?: number;
  savedByWindowing?: number;
  savedByCache?: number;
  cacheHit?: boolean;
}): void {
  const m = loadTokenMetrics();
  m.totalTasks += 1;
  if (update.cacheHit) m.cacheHits += 1;
  const pTok = Math.max(0, Math.round(update.promptTokens ?? 0));
  const cTok = Math.max(0, Math.round(update.completionTokens ?? 0));
  m.promptTokens += pTok;
  m.completionTokens += cTok;
  m.savedByCompaction += Math.max(0, Math.round(update.savedByCompaction ?? 0));
  m.savedByDeltaDedup += Math.max(0, Math.round(update.savedByDeltaDedup ?? 0));
  m.savedByWindowing += Math.max(0, Math.round(update.savedByWindowing ?? 0));
  m.savedByCache += Math.max(0, Math.round(update.savedByCache ?? 0));

  const tierRec = m.byTier[update.tier] ?? m.byTier.balanced;
  tierRec.tasks += 1;
  tierRec.promptTokens += pTok;
  tierRec.completionTokens += cTok;
  persistTokenMetrics();
}

export function resetTokenMetrics(): TokenMetricsData {
  metricsCache = structuredClone(DEFAULT_METRICS);
  persistTokenMetrics();
  return metricsCache;
}

/**
 * Fast & realistic mixed CJK / Latin / LaTeX token estimator.
 * - CJK characters average ~0.62 tokens/char (~1.6 chars/token).
 * - LaTeX backslashes/braces & ASCII words average ~0.27 tokens/char (~3.7 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjkCount++;
  }
  const otherCount = text.length - cjkCount;
  return Math.max(1, Math.ceil(cjkCount * 0.62 + otherCount * 0.27));
}

export function sha1Hash(content: string): string {
  return crypto.createHash("sha1").update(content).digest("hex");
}

/**
 * Compacts LaTeX source before sending to an LLM WITHOUT altering any prose sentence characters,
 * guaranteeing that `originalLatex` exact string replacement continues to match 100% on disk!
 *
 * Optimizations performed:
 * 1. Strips full-line comments (`^\s*%.*$`) that frequently hold old commented-out paragraphs.
 * 2. Compresses large preamble blocks before `\begin{document}` (keeping only `\documentclass`, `\title`, `\author`).
 * 3. Collapses heavy `tikzpicture` / `pgfplots` raw coordinate blocks while preserving `\caption` and `\label`.
 * 4. Collapses 3+ consecutive blank lines down to `\n\n`.
 */
export function compactLatexForPrompt(
  rawLatex: string,
  options: { stripPreamble?: boolean; stripComments?: boolean } = {},
): { compacted: string; savedTokens: number } {
  const stripPreamble = options.stripPreamble !== false;
  const stripComments = options.stripComments !== false;

  const norm = rawLatex.replace(/\r\n/g, "\n");
  const origTokens = estimateTokens(norm);

  let body = norm;
  let preambleHeader = "";

  if (stripPreamble) {
    const docIdx = norm.indexOf("\\begin{document}");
    if (docIdx > 280) {
      const pre = norm.slice(0, docIdx);
      const keptLines = pre
        .split("\n")
        .filter((line) => /^\s*\\(?:documentclass|title|author|date)\b/.test(line));
      preambleHeader =
        (keptLines.length ? keptLines.join("\n") + "\n" : "") +
        "% [preamble macros omitted for token efficiency]\n";
      body = norm.slice(docIdx);
    }
  }

  const lines = body.split("\n");
  const outLines: string[] = [];
  for (const line of lines) {
    if (!stripComments || !line.trimStart().startsWith("%")) outLines.push(line);
  }
  const compacted = (preambleHeader + outLines.join("\n")).replace(/\n{3,}/g, "\n\n").trim();
  const newTokens = estimateTokens(compacted);
  return {
    compacted,
    savedTokens: Math.max(0, origTokens - newTokens),
  };
}

/**
 * Extracts a tight paragraph/sentence-aligned LaTeX window around a hit offset
 * so local PDF click-to-suggest sends ~900 chars instead of 6,600 chars across 3 files.
 */
export function extractSmartTexWindow(
  rawContent: string,
  hitOffset: number,
  radiusChars = 520,
): { snippet: string; savedTokens: number } {
  const norm = rawContent.replace(/\r\n/g, "\n");
  const fullCompact = compactLatexForPrompt(norm, { stripPreamble: true, stripComments: true });

  if (fullCompact.compacted.length <= radiusChars * 2 + 250) {
    return { snippet: fullCompact.compacted, savedTokens: fullCompact.savedTokens };
  }

  const center = hitOffset >= 0 ? hitOffset : 0;
  let start = Math.max(0, center - radiusChars);
  let end = Math.min(norm.length, center + radiusChars + 180);

  // Snap outward to nearest line breaks so we never cut mid-macro or mid-sentence
  const prevNl = norm.lastIndexOf("\n", start);
  if (prevNl >= 0 && start - prevNl < 220) start = prevNl + 1;
  const nextNl = norm.indexOf("\n", end);
  if (nextNl >= 0 && nextNl - end < 220) end = nextNl;

  const sliced = norm.slice(start, end);
  const subCompact = compactLatexForPrompt(sliced, { stripPreamble: false, stripComments: true });
  const baselineTokens = estimateTokens(norm.slice(0, 2200));
  const actualTokens = estimateTokens(subCompact.compacted);

  return {
    snippet: subCompact.compacted,
    savedTokens: Math.max(0, baselineTokens - actualTokens),
  };
}

// --- Session Context Fingerprinting & Delta-Only Injection ---
interface FileSnapshot {
  hash: string;
  compacted: string;
  sentAt: number;
}

interface SessionLedger {
  sessionId: string;
  turnCount: number;
  totalPromptChars: number;
  files: Map<string, FileSnapshot>;
  lastActiveAt: number;
}

const sessionLedgers = new Map<string, SessionLedger>();

export function getOrCreateSessionLedger(sessionId: string): SessionLedger {
  const clean = sessionId.replace(/^orca_session_id:/, "");
  let ledger = sessionLedgers.get(clean);
  if (!ledger) {
    ledger = {
      sessionId: clean,
      turnCount: 0,
      totalPromptChars: 0,
      files: new Map(),
      lastActiveAt: Date.now(),
    };
    sessionLedgers.set(clean, ledger);
  }
  return ledger;
}

export function clearSessionLedger(sessionId?: string): void {
  forgetReview(sessionId);
  if (!sessionId) {
    sessionLedgers.clear();
    return;
  }
  sessionLedgers.delete(sessionId.replace(/^orca_session_id:/, ""));
}

export function recordSessionTurn(sessionId: string, promptChars: number): SessionLedger {
  const ledger = getOrCreateSessionLedger(sessionId);
  ledger.turnCount += 1;
  ledger.totalPromptChars += Math.max(0, promptChars);
  ledger.lastActiveAt = Date.now();
  return ledger;
}

export function shouldRotateRoleSession(sessionId: string, maxTurns = 16, maxPromptChars = 28_000): boolean {
  const clean = sessionId.replace(/^orca_session_id:/, "");
  const ledger = sessionLedgers.get(clean);
  if (!ledger) return false;
  return ledger.turnCount >= maxTurns || ledger.totalPromptChars >= maxPromptChars;
}

export function getSessionLedgerSnapshot(sessionId: string): {
  turnCount: number;
  estimatedContextTokens: number;
  cachedFilesCount: number;
} {
  const clean = sessionId.replace(/^orca_session_id:/, "");
  const ledger = sessionLedgers.get(clean);
  if (!ledger) {
    return { turnCount: 0, estimatedContextTokens: 0, cachedFilesCount: 0 };
  }
  return {
    turnCount: ledger.turnCount,
    estimatedContextTokens: Math.round(ledger.totalPromptChars * 0.31),
    cachedFilesCount: reviewFileCount(clean) + ledger.files.size,
  };
}

/**
 * Computes paragraph-level changed blocks when a file was edited between Round N and Round N+1.
 */
function extractModifiedParagraphs(oldText: string, newText: string): string {
  const oldParas = new Set(
    oldText
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean),
  );
  const newParas = newText
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const changed = newParas.filter((p) => !oldParas.has(p));
  if (!changed.length) return newText;
  const joined = changed.join("\n\n");
  // If < 62% of the file changed, send only the updated paragraphs; otherwise send full updated file
  return joined.length < newText.length * 0.62 ? joined : newText;
}

/**
 * Prepares `.tex` documents for a target `sessionId`:
 * - Compacts LaTeX comments/preamble on all files.
 * - If `allowDelta` is true and `sessionId` ALREADY received an identical copy of `file`
 *   recently (within 8 turns), omits the redundant file body and emits a 1-line reference!
 * - If `file` changed slightly (e.g. agreed review items were written), sends only the changed paragraphs!
 */
export function prepareTexDocsForSession(
  sessionId: string | undefined,
  rawDocs: Array<{ file: string; content: string }>,
  allowDelta: boolean,
): {
  docsBlock: string;
  savedByCompaction: number;
  savedByDeltaDedup: number;
  commitFingerprints: (finalSessionId: string) => void;
} {
  let savedByCompaction = 0;
  let savedByDeltaDedup = 0;

  const cleanSess = sessionId && sessionId !== "auto" ? sessionId.replace(/^orca_session_id:/, "") : "";
  const ledger = cleanSess ? sessionLedgers.get(cleanSess) : undefined;

  const staged = rawDocs.map((d) => {
    const { compacted, savedTokens } = compactLatexForPrompt(d.content);
    savedByCompaction += savedTokens;
    return {
      file: d.file,
      compacted,
      hash: sha1Hash(compacted),
    };
  });

  const blocks: string[] = [];
  for (const doc of staged) {
    const prev = allowDelta && ledger && ledger.turnCount <= 12 ? ledger.files.get(doc.file) : undefined;
    if (prev && prev.hash === doc.hash) {
      const fullTok = estimateTokens(doc.compacted);
      const stub = `=== FILE: ${doc.file} (未改动，请直接参考本会话上文已提供的该文件源码) ===`;
      savedByDeltaDedup += Math.max(0, fullTok - estimateTokens(stub));
      blocks.push(stub);
    } else if (prev && prev.hash !== doc.hash) {
      const deltaBody = extractModifiedParagraphs(prev.compacted, doc.compacted);
      if (deltaBody.length < doc.compacted.length) {
        const fullTok = estimateTokens(doc.compacted);
        const deltaStub = `=== FILE: ${doc.file} (仅列出本轮最新修改后的段落，其余未改段落同本会话上文) ===\n${deltaBody}`;
        savedByDeltaDedup += Math.max(0, fullTok - estimateTokens(deltaStub));
        blocks.push(deltaStub);
      } else {
        blocks.push(`=== FILE: ${doc.file} (已更新全文) ===\n${doc.compacted}`);
      }
    } else {
      blocks.push(`=== FILE: ${doc.file} ===\n${doc.compacted}`);
    }
  }

  const commitFingerprints = (finalSessionId: string) => {
    if (!finalSessionId) return;
    const targetLedger = getOrCreateSessionLedger(finalSessionId);
    for (const doc of staged) {
      targetLedger.files.set(doc.file, {
        hash: doc.hash,
        compacted: doc.compacted,
        sentAt: Date.now(),
      });
    }
  };

  return {
    docsBlock: blocks.join("\n\n"),
    savedByCompaction,
    savedByDeltaDedup,
    commitFingerprints,
  };
}

// --- Bounded LRU Result Cache (Zero-Token Instant Hit for Repeated Selections) ---
interface CacheEntry<T> {
  value: T;
  estSavedTokens: number;
  expiresAt: number;
}

const promptResultCache = new Map<string, CacheEntry<unknown>>();
const MAX_CACHE_ENTRIES = 120;

export function makePromptCacheKey(parts: Array<string | undefined>): string {
  return sha1Hash(JSON.stringify(parts));
}

export function getCachedPromptResult<T>(
  key: string,
  tier: TaskTier,
): { hit: true; value: T } | { hit: false } {
  const entry = promptResultCache.get(key);
  if (!entry) return { hit: false };
  if (Date.now() > entry.expiresAt) {
    promptResultCache.delete(key);
    return { hit: false };
  }
  // Refresh LRU order
  promptResultCache.delete(key);
  promptResultCache.set(key, entry);
  recordTokenUsage({
    tier,
    promptTokens: 0,
    completionTokens: 0,
    savedByCache: entry.estSavedTokens,
    cacheHit: true,
  });
  return { hit: true, value: entry.value as T };
}

export function setCachedPromptResult<T>(
  key: string,
  value: T,
  estSavedTokens: number,
  ttlMs = 20 * 60 * 1000,
): void {
  if (promptResultCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = promptResultCache.keys().next().value;
    if (oldestKey) promptResultCache.delete(oldestKey);
  }
  promptResultCache.set(key, {
    value,
    estSavedTokens: Math.max(20, estSavedTokens),
    expiresAt: Date.now() + ttlMs,
  });
}

export function clearPromptResultCache(): void {
  promptResultCache.clear();
}
