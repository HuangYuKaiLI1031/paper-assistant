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
 * guaranteeing that `originalLatex` exact string replacement continues to match 100% on disk.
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

// --- Session Turn & Context Budget Ledger ---
interface SessionLedger {
  sessionId: string;
  turnCount: number;
  totalPromptChars: number;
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
      lastActiveAt: Date.now(),
    };
    sessionLedgers.set(clean, ledger);
  }
  return ledger;
}

export function seedSessionLedgerIfEmpty(sessionId: string, turnCount = 0, totalPromptChars = 0): void {
  const clean = sessionId.replace(/^orca_session_id:/, "");
  if (!clean || sessionLedgers.has(clean)) return;
  if (turnCount <= 0 && totalPromptChars <= 0) return;
  sessionLedgers.set(clean, {
    sessionId: clean,
    turnCount: Math.max(0, Math.floor(turnCount)),
    totalPromptChars: Math.max(0, Math.floor(totalPromptChars)),
    lastActiveAt: Date.now(),
  });
}

export function getRawSessionLedgerCounts(sessionId: string): {
  turnCount: number;
  totalPromptChars: number;
} {
  const clean = sessionId.replace(/^orca_session_id:/, "");
  const ledger = sessionLedgers.get(clean);
  return {
    turnCount: ledger?.turnCount ?? 0,
    totalPromptChars: ledger?.totalPromptChars ?? 0,
  };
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
    cachedFilesCount: reviewFileCount(clean),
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
