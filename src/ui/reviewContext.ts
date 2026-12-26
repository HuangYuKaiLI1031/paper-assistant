import { versionOf } from "../lib/files.js";
import { reviewParts, partText, type ReviewDoc } from "./reviewDocuments.js";

export interface ReviewUsage {
  mode: "full" | "delta" | "reuse" | "file";
  fallback?: boolean;
  sentChars: number;
  totalChars: number;
  removedFiles: number;
}

type ReviewItem = {
  id: string;
  targetTexFile: string;
  issue: string;
  originalLatex: string;
  proposedLatex: string;
};
type PreviousReview = {
  docs: ReviewDoc[];
  scope: string;
  assistant: string;
  summary?: string;
  digest?: string;
  items?: Map<string, { position: number; original: string; proposal: string }>;
  requirement?: string;
  guidance?: string;
};

// Only the latest paper attached to a particular live chat may be referenced.
// Bound the in-memory snapshots. No manuscript or session cache is written to disk.
const snapshots = new Map<string, PreviousReview>();
export function forgetReview(sessionId?: string) {
  if (sessionId) snapshots.delete(sessionId.replace(/^orca_session_id:/, ""));
  else snapshots.clear();
}
export function reviewFileCount(sessionId: string) {
  return snapshots.get(sessionId)?.docs.length ?? 0;
}

// Each edit describes a half-open interval in the previous LF-normalized file.
// Split by sentence as well as line, so editing a single sentence in a long
// one-line abstract does not transmit the other sentences.
function spans(text: string) {
  const boundaries = [0];
  for (const m of text.matchAll(/\n|[。！？]|[.!?]\}+[ \t]*|[.!?][ \t]+/g)) {
    const end = m.index + m[0].length;
    if (boundaries.length > 50_000) break;
    boundaries.push(end);
  }
  if (boundaries.at(-1) !== text.length) boundaries.push(text.length);
  return boundaries;
}
export function reviewEdits(before: string, after: string) {
  if (before === after) return [];
  const a = spans(before),
    b = spans(after);
  // Match repeated sentences by occurrence, then keep a longest increasing
  // subsequence. Unlike a set difference, this preserves order and deletions.
  const positions = new Map<string, number[]>();
  for (let i = a.length - 2; i >= 0; i--) {
    const token = before.slice(a[i], a[i + 1]).trimEnd();
    const indices = positions.get(token) ?? [];
    indices.push(i);
    positions.set(token, indices);
  }
  const chain: { i: number; j: number; parent: number }[] = [];
  const tails: number[] = [];
  for (let j = 0; j < b.length - 1; j++) {
    const i = positions.get(after.slice(b[j], b[j + 1]).trimEnd())?.pop();
    if (i === undefined) continue;
    let lo = 0,
      hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (chain[tails[mid]].i < i) lo = mid + 1;
      else hi = mid;
    }
    chain.push({ i, j, parent: tails[lo - 1] ?? -1 });
    tails[lo] = chain.length - 1;
  }
  const matches = [{ i: a.length - 1, j: b.length - 1 }];
  for (let k = tails.at(-1) ?? -1; k >= 0; k = chain[k].parent) matches.push(chain[k]);
  let oldAt = 0,
    newAt = 0;
  const edits: { start: number; end: number; text: string }[] = [];
  for (const { i, j } of matches.reverse()) {
    const end = a[i];
    const text = after.slice(newAt, b[j]);
    if (text !== before.slice(oldAt, end)) edits.push({ start: oldAt, end, text });
    if (i === a.length - 1) break;
    // Treat a change to the separator independently of the matched text:
    // appending a sentence or deleting the final paragraph must not resend
    // the unchanged sentence immediately before it.
    const oldSpan = before.slice(a[i], a[i + 1]),
      newSpan = after.slice(b[j], b[j + 1]);
    const length = oldSpan === newSpan ? oldSpan.length : oldSpan.trimEnd().length;
    oldAt = a[i] + length;
    newAt = b[j] + length;
  }
  return edits;
}

export function prepareReviewUpdate(docs: ReviewDoc[], prior?: ReviewDoc[]) {
  const totalChars = docs.reduce((n, d) => n + d.content.length, 0);
  if (!prior)
    return {
      usage: { mode: "full", totalChars, sentChars: totalChars, removedFiles: 0 } as ReviewUsage,
      blocks: reviewParts(docs, 9000).map(partText),
    };
  const remaining = new Map(prior.map((d) => [d.file, d.content]));
  const changes: ReviewDoc[] = [];
  let sentChars = 0;
  for (const d of docs) {
    const before = remaining.get(d.file);
    remaining.delete(d.file);
    if (before === d.content) continue;
    if (before === undefined) {
      sentChars += d.content.length;
      changes.push({ file: d.file, content: "新增文件\n" + d.content });
      continue;
    }
    const edits = reviewEdits(before, d.content);
    // Give line and column coordinates in addition to offsets. All edits
    // refer to the same previous revision, including insertions at EOF.
    let at = 0,
      line = 1,
      base = 0;
    const position = (offset: number) => {
      while (at < offset) {
        if (before[at++] === "\n") {
          line++;
          base = at;
        }
      }
      return line + ":" + (at - base + 1);
    };
    const content = edits
      .map((e) => {
        sentChars += e.text.length;
        const from = position(e.start),
          to = position(e.end);
        if (!e.text) return "删除 [" + from + ", " + to + ")";
        return (
          (from === to ? "插入 " + from : "替换 [" + from + ", " + to + ")") + " 为 " + JSON.stringify(e.text)
        );
      })
      .join("\n");
    changes.push({ file: d.file, content });
  }
  for (const file of remaining.keys()) changes.push({ file, content: "已移出本稿，忽略此文件旧内容。" });
  const usage: ReviewUsage = {
    mode: changes.length ? "delta" : "reuse",
    totalChars,
    sentChars,
    removedFiles: remaining.size,
  };
  const blocks = reviewParts(changes, 9000).map(partText);
  if (!changes.length) blocks.push("本次稿件未变，沿用本会话最近确认的整稿。");
  else
    blocks[0] =
      "仅更新下列差异，其余沿用本会话上版。坐标为旧稿行:列（从1起，含起点不含终点），新文为 JSON 字符串。\n" +
      blocks[0];
  return { usage, blocks };
}

export function startReview(sessionId: string, scope: string, lastReply: string, force = false) {
  // Claim the last successful snapshot while holding the session lock. A
  // failure, cancellation or partial review leaves no ambiguous baseline.
  const cached = snapshots.get(sessionId);
  snapshots.delete(sessionId);
  const prior =
    !force && lastReply && cached?.scope === scope && cached.assistant === versionOf(lastReply)
      ? cached
      : undefined;
  const state: PreviousReview = prior ?? { docs: [], scope, assistant: "" };
  return {
    prior: prior?.docs,
    summary(value?: string) {
      if (!value) return "";
      const key = versionOf(value);
      if (state.summary === key) return "";
      state.summary = key;
      return value;
    },
    digest(value?: string) {
      if (!value) return "";
      const key = versionOf(value);
      if (state.digest === key) return "";
      state.digest = key;
      return value;
    },
    guidance(value: string) {
      const key = versionOf(value);
      if (state.guidance === key) return "沿用上一轮投稿目标和写作参考。";
      state.guidance = key;
      return value;
    },
    requirement(value?: string) {
      if (!value) {
        state.requirement = undefined;
        return "";
      }
      const key = versionOf(value);
      if (state.requirement === key) return "沿用此前的审阅要求。";
      state.requirement = key;
      return value;
    },
    knownItem(id: string, file: string, original: string, proposal: string) {
      const item = state.items?.get(id);
      if (item?.original !== versionOf(JSON.stringify([file, original]))) return;
      return { position: item.position, sameProposal: item.proposal === versionOf(proposal) };
    },
    reviewed(summary: string, items: ReviewItem[]) {
      state.summary = versionOf(summary);
      state.digest = versionOf(
        items
          .map(
            (it, i) =>
              "#" +
              (i + 1) +
              " [" +
              it.targetTexFile +
              "] " +
              it.issue +
              " | " +
              it.originalLatex +
              " -> " +
              it.proposedLatex,
          )
          .join("\n"),
      );
      state.items = new Map(
        items.map((it, i) => [
          it.id,
          {
            position: i + 1,
            original: versionOf(JSON.stringify([it.targetTexFile, it.originalLatex])),
            proposal: versionOf(it.proposedLatex),
          },
        ]),
      );
    },
    commit(reply: string, docs?: ReviewDoc[]) {
      if (!reply || !(docs ?? state.docs).length) return;
      state.assistant = versionOf(reply);
      if (docs) state.docs = docs;
      if (snapshots.size >= 12) snapshots.delete(snapshots.keys().next().value!);
      snapshots.set(sessionId, state);
    },
  };
}
