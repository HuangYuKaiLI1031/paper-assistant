import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AppError, resolveUnder, withFileLocks, writeJson } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { analyzeFactChanges } from "./suggestionAlignment.js";

export interface CollaboratorSentenceAnchor {
  anchorId: string;
  texFile: string;
  line: number;
  originalLatex: string;
  protectedFormulas: string[];
  protectedCitations: string[];
  fileSha256: string;
}

export interface CollaboratorReviewPacketManifest {
  schemaVersion: 1;
  packetId: string;
  exportedAt: number;
  readOnly: true;
  entryTex: string;
  fileVersions: Record<string, string>;
  anchors: CollaboratorSentenceAnchor[];
}

export interface CollaboratorIncomingComment {
  anchorId: string;
  texFile?: string;
  originalLatex?: string;
  commentText: string;
  suggestedReplacement?: string;
  severity?: "major" | "minor" | "question" | "praise";
  createdAt?: number;
}

export interface CollaboratorReviewReturnPayload {
  packetId: string;
  reviewerName: string;
  reviewerRole?: "advisor" | "coauthor" | "colleague";
  exportedAt?: number;
  comments: CollaboratorIncomingComment[];
}

export interface StoredCollaboratorComment {
  commentId: string;
  dedupKey: string;
  packetId: string;
  reviewerName: string;
  reviewerRole: "advisor" | "coauthor" | "colleague";
  anchorId: string;
  texFile: string;
  boundLine: number | null;
  originalLatex: string;
  preservedFormulas: string[];
  preservedCitations: string[];
  packetFileSha256: string;
  commentText: string;
  suggestedReplacement?: string;
  severity: "major" | "minor" | "question" | "praise";
  status: "open" | "addressed" | "dismissed";
  importedAt: number;
}

export interface EvaluatedCollaboratorComment extends StoredCollaboratorComment {
  currentFileSha256: string | null;
  conflictStatus: "clean" | "manuscript_changed_anchor_intact" | "manuscript_changed_anchor_missing";
  conflictNote?: string;
  factGuardWarnings: string[];
}

export interface StoredCollaboratorReviewsFile {
  schemaVersion: 1;
  updatedAt: number;
  packets: CollaboratorReviewPacketManifest[];
  comments: StoredCollaboratorComment[];
}

function storePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/collaborator-reviews.json", true);
}

function extractFormulas(latex: string): string[] {
  return (
    latex.match(/(?<!\\)\$\$[\s\S]*?\$\$|(?<!\\)\$(?:\\\$|[^$])*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g) ?? []
  );
}

function extractCitations(latex: string): string[] {
  return latex.match(/\\cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{[^{}]*\}/g) ?? [];
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function loadCollaboratorReviewsStore(paperDir: string): StoredCollaboratorReviewsFile {
  const fp = storePath(paperDir);
  if (!existsSync(fp)) return { schemaVersion: 1, updatedAt: 0, packets: [], comments: [] };
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    packets: Array.isArray(parsed?.packets) ? parsed.packets : [],
    comments: Array.isArray(parsed?.comments) ? parsed.comments : [],
  };
}

export function restoreCollaboratorReviewsFromBackup(paperDir: string): {
  ok: true;
  store: StoredCollaboratorReviewsFile;
} {
  const fp = storePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到合作者审阅记录备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, store: loadCollaboratorReviewsStore(paperDir) };
  });
}

function escapeHtmlBasic(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildOfflineCollaboratorHtml(manifest: CollaboratorReviewPacketManifest): string {
  const safeManifestJson = JSON.stringify(manifest).replace(/</g, "\\u003c");
  const rowsHtml = manifest.anchors
    .map(
      (a) =>
        `<div class="anchor-card" data-anchor-id="${escapeHtmlBasic(a.anchorId)}">
  <div class="meta"><code>${escapeHtmlBasic(a.anchorId)}</code> · ${escapeHtmlBasic(a.texFile)}:L${a.line}</div>
  <pre class="src">${escapeHtmlBasic(a.originalLatex)}</pre>
  <textarea class="c-input" placeholder="针对此句填写评阅意见（保留公式与 \\cite 原锚点）..."></textarea>
  <input class="s-input" placeholder="可选：建议修改后的表达..." />
</div>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Paper Assistant 离线合作者审阅稿 (${escapeHtmlBasic(manifest.packetId)})</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 920px; margin: 24px auto; padding: 0 16px; background: #f8fafc; color: #0f172a; }
  header { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
  .anchor-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; margin-bottom: 12px; }
  .meta { font-size: 12px; color: #475569; margin-bottom: 6px; }
  .src { background: #f1f5f9; padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: 13px; margin: 0 0 8px; }
  textarea, input { width: 100%; box-sizing: border-box; margin-top: 6px; padding: 7px 9px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 13px; }
  button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px; font-weight: 600; cursor: pointer; }
</style>
</head>
<body>
<header>
  <h2>离线合作者/导师审阅稿（只读原文 · 结构化批注往返）</h2>
  <p>审阅包编号：<code>${escapeHtmlBasic(manifest.packetId)}</code> · 导出于 ${new Date(manifest.exportedAt).toISOString()}</p>
  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
    <input id="reviewerName" style="max-width:220px;margin:0;" placeholder="评阅人姓名（如 Prof. Zhang）" />
    <select id="reviewerRole" style="padding:7px;border-radius:6px;border:1px solid #cbd5e1;">
      <option value="advisor">导师 (Advisor)</option>
      <option value="coauthor">合作者 (Co-author)</option>
      <option value="colleague">同门/同行 (Colleague)</option>
    </select>
    <button id="exportJsonBtn" type="button">导出结构化批注 JSON</button>
  </div>
</header>
<main>${rowsHtml}</main>
<script>
const PACKET = ${safeManifestJson};
document.getElementById('exportJsonBtn').onclick = () => {
  const reviewerName = document.getElementById('reviewerName').value.trim() || 'Anonymous Reviewer';
  const reviewerRole = document.getElementById('reviewerRole').value;
  const comments = [];
  for (const card of document.querySelectorAll('.anchor-card')) {
    const commentText = card.querySelector('.c-input').value.trim();
    const suggestedReplacement = card.querySelector('.s-input').value.trim();
    if (!commentText && !suggestedReplacement) continue;
    const anchorId = card.dataset.anchorId;
    const anchor = PACKET.anchors.find(a => a.anchorId === anchorId);
    comments.push({
      anchorId,
      texFile: anchor?.texFile,
      originalLatex: anchor?.originalLatex,
      commentText: commentText || '建议修改表达',
      suggestedReplacement: suggestedReplacement || undefined,
      severity: 'minor',
      createdAt: Date.now()
    });
  }
  const payload = { packetId: PACKET.packetId, reviewerName, reviewerRole, exportedAt: PACKET.exportedAt, comments };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'review-comments-' + reviewerName.replace(/[^a-zA-Z0-9_-]+/g, '_') + '.json';
  a.click();
};
</script>
</body>
</html>`;
}

/**
 * Exports an offline read-only review packet (HTML + structured manifest.json)
 * freezing sentence anchors, protected math formulas, and \cite keys.
 */
export function exportCollaboratorReviewPacket(params: { paperDir: string; entryTex?: string }): {
  ok: true;
  packet: CollaboratorReviewPacketManifest;
  exportDirRel: string;
  htmlRel: string;
  manifestRel: string;
} {
  const cfg = loadPaperProjectConfig(params.paperDir);
  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  if (!texFiles.length) throw new AppError(404, "当前论文目录没有可导出的 .tex 文件");

  const entry = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
  const ordered = dependencyGraph(params.paperDir, entry, (abs) =>
    existsSync(abs) ? readFileSync(abs, "utf8") : "",
  ).files;

  const fileVersions: Record<string, string> = {};
  const anchors: CollaboratorSentenceAnchor[] = [];
  let seq = 0;

  for (const rel of ordered) {
    const abs = resolveUnder(params.paperDir, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const raw = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n");
    const fileSha = sha256Text(raw);
    fileVersions[rel] = fileSha;

    const masked = maskTex(raw);
    const rawLines = raw.split("\n");
    const maskedLines = masked.split("\n");
    for (let i = 0; i < rawLines.length; i++) {
      const mLine = maskedLines[i].trim();
      const origLine = rawLines[i].trim();
      if (!mLine || mLine.length < 8) continue;
      if (
        /^\\(?:documentclass|usepackage|begin\{document\}|end\{document\}|maketitle|bibliography)/.test(
          origLine,
        )
      ) {
        continue;
      }
      seq++;
      anchors.push({
        anchorId: `A${seq}`,
        texFile: rel,
        line: i + 1,
        originalLatex: origLine,
        protectedFormulas: extractFormulas(origLine),
        protectedCitations: extractCitations(origLine),
        fileSha256: fileSha,
      });
    }
  }

  const packetId = `pkt-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const manifest: CollaboratorReviewPacketManifest = {
    schemaVersion: 1,
    packetId,
    exportedAt: Date.now(),
    readOnly: true,
    entryTex: entry,
    fileVersions,
    anchors,
  };

  const exportDirRel = `exports/review-packet-${packetId}`;
  const exportDirAbs = resolveUnder(params.paperDir, exportDirRel, true);
  mkdirSync(exportDirAbs, { recursive: true });
  const htmlRel = `${exportDirRel}/review-packet.html`;
  const manifestRel = `${exportDirRel}/packet.json`;
  writeFileSync(
    path.join(exportDirAbs, "review-packet.html"),
    buildOfflineCollaboratorHtml(manifest),
    "utf8",
  );
  writeFileSync(path.join(exportDirAbs, "packet.json"), JSON.stringify(manifest, null, 2), "utf8");

  const fp = storePath(params.paperDir);
  withFileLocks([fp], () => {
    const st = loadCollaboratorReviewsStore(params.paperDir);
    const updatedAt = Math.max(Date.now(), st.updatedAt + 1);
    writeJson(fp, {
      schemaVersion: 1,
      updatedAt,
      packets: [...st.packets.slice(-19), manifest],
      comments: st.comments,
    });
  });

  return { ok: true, packet: manifest, exportDirRel, htmlRel, manifestRel };
}

/**
 * Imports structured collaborator/advisor annotations without overwriting other reviewers
 * commenting on the same sentence, deduplicating repeated imports, flagging manuscript
 * version conflicts, and preserving original formula & citation anchors.
 */
export function importCollaboratorAnnotations(params: {
  paperDir: string;
  payload: CollaboratorReviewReturnPayload;
  ifUpdatedAt?: number;
}): {
  ok: true;
  addedCount: number;
  deduplicatedCount: number;
  conflictCount: number;
  updatedAt: number;
  evaluated: EvaluatedCollaboratorComment[];
} {
  const payload = params.payload;
  const reviewerName = String(payload?.reviewerName || "").trim();
  if (!reviewerName) throw new AppError(400, "导入评阅意见必须包含评阅人姓名 (reviewerName)");
  if (!Array.isArray(payload?.comments) || payload.comments.length === 0) {
    throw new AppError(400, "导入的评阅包不包含任何批注条目");
  }

  const fp = storePath(params.paperDir);
  return withFileLocks([fp], () => {
    const store = loadCollaboratorReviewsStore(params.paperDir);
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "合作者审阅记录已被其他操作更新，请刷新后重试");
    }

    const packet = store.packets.find((p) => p.packetId === payload.packetId);
    const existingDedup = new Set(store.comments.map((c) => c.dedupKey));
    const nextComments = structuredClone(store.comments);

    let addedCount = 0;
    let deduplicatedCount = 0;
    const now = Date.now();

    for (const incoming of payload.comments) {
      const anchorId = String(incoming.anchorId || "").trim();
      const commentText = String(incoming.commentText || "").trim();
      if (!anchorId || !commentText) continue;

      const anchor = packet?.anchors.find((a) => a.anchorId === anchorId);
      const texFile = (anchor?.texFile || incoming.texFile || "").trim().replace(/\\/g, "/");
      const originalLatex = anchor?.originalLatex || String(incoming.originalLatex || "").trim();
      if (!texFile || !originalLatex) continue;

      const suggested = incoming.suggestedReplacement?.trim() || undefined;
      const dedupKey = sha256Text(
        [
          payload.packetId || "",
          reviewerName.toLowerCase(),
          anchorId,
          commentText.replace(/\s+/g, " "),
          (suggested || "").replace(/\s+/g, " "),
        ].join("|"),
      );

      if (existingDedup.has(dedupKey)) {
        deduplicatedCount++;
        continue;
      }
      existingDedup.add(dedupKey);
      addedCount++;

      nextComments.push({
        commentId: `cc-${randomUUID().slice(0, 8)}`,
        dedupKey,
        packetId: payload.packetId || "external",
        reviewerName,
        reviewerRole: payload.reviewerRole || "coauthor",
        anchorId,
        texFile,
        boundLine: anchor?.line ?? null,
        originalLatex,
        preservedFormulas: anchor?.protectedFormulas ?? extractFormulas(originalLatex),
        preservedCitations: anchor?.protectedCitations ?? extractCitations(originalLatex),
        packetFileSha256: anchor?.fileSha256 || packet?.fileVersions[texFile] || "",
        commentText,
        suggestedReplacement: suggested,
        severity: incoming.severity || "minor",
        status: "open",
        importedAt: now,
      });
    }

    const updatedAt = Math.max(now, store.updatedAt + 1);
    writeJson(fp, {
      schemaVersion: 1,
      updatedAt,
      packets: store.packets,
      comments: nextComments,
    });

    const evaluated = evaluateCollaboratorComments(params.paperDir, nextComments);
    return {
      ok: true,
      addedCount,
      deduplicatedCount,
      conflictCount: evaluated.filter((e) => e.conflictStatus !== "clean").length,
      updatedAt,
      evaluated,
    };
  });
}

export function evaluateCollaboratorComments(
  paperDir: string,
  comments?: StoredCollaboratorComment[],
): EvaluatedCollaboratorComment[] {
  const list = comments ?? loadCollaboratorReviewsStore(paperDir).comments;
  const fileCache = new Map<string, { raw: string; sha: string } | null>();

  const readCurrent = (rel: string) => {
    if (fileCache.has(rel)) return fileCache.get(rel)!;
    try {
      const abs = resolveUnder(paperDir, rel);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        fileCache.set(rel, null);
        return null;
      }
      const raw = readFileSync(abs, "utf8").replace(/\r\n?/g, "\n");
      const info = { raw, sha: sha256Text(raw) };
      fileCache.set(rel, info);
      return info;
    } catch {
      fileCache.set(rel, null);
      return null;
    }
  };

  return list.map((c) => {
    const curr = readCurrent(c.texFile);
    let conflictStatus: EvaluatedCollaboratorComment["conflictStatus"] = "clean";
    let conflictNote: string | undefined;

    if (!curr) {
      conflictStatus = "manuscript_changed_anchor_missing";
      conflictNote = `目标源文件 ${c.texFile} 已不存在；已保留原始公式与引文锚点供人工核查`;
    } else if (c.packetFileSha256 && curr.sha !== c.packetFileSha256) {
      if (curr.raw.includes(c.originalLatex)) {
        conflictStatus = "manuscript_changed_anchor_intact";
        conflictNote = `源文件 ${c.texFile} 自审阅包导出后已发生改动（版本变化），原句及公式/引文锚点仍可定位，采纳前请核对上下文`;
      } else {
        conflictStatus = "manuscript_changed_anchor_missing";
        conflictNote = `冲突：源文件 ${c.texFile} 中该原句已被改写或删除；严禁静默覆盖，已完整保留原锚点及公式/引文（公式 ${c.preservedFormulas.length} 处、引文 ${c.preservedCitations.length} 处）`;
      }
    }

    const factGuardWarnings: string[] = [];
    if (c.suggestedReplacement) {
      const fact = analyzeFactChanges(c.originalLatex, c.suggestedReplacement);
      if (!fact.ok) {
        if (fact.structuralError) factGuardWarnings.push(fact.structuralError);
        factGuardWarnings.push(...fact.reasons);
      }
      for (const f of c.preservedFormulas) {
        if (!c.suggestedReplacement.includes(f)) {
          factGuardWarnings.push(`建议修改文本未保留原公式锚点: ${f}`);
        }
      }
      for (const cite of c.preservedCitations) {
        if (!c.suggestedReplacement.includes(cite)) {
          factGuardWarnings.push(`建议修改文本未保留原引文锚点: ${cite}`);
        }
      }
    }

    return {
      ...c,
      currentFileSha256: curr?.sha ?? null,
      conflictStatus,
      conflictNote,
      factGuardWarnings: [...new Set(factGuardWarnings)],
    };
  });
}

export function getCollaboratorReviewOverview(paperDir: string) {
  const store = loadCollaboratorReviewsStore(paperDir);
  const evaluated = evaluateCollaboratorComments(paperDir, store.comments);
  const byAnchor: Record<string, EvaluatedCollaboratorComment[]> = {};
  for (const item of evaluated) {
    byAnchor[item.anchorId] = byAnchor[item.anchorId] ?? [];
    byAnchor[item.anchorId].push(item);
  }
  const reviewers = [...new Set(evaluated.map((c) => c.reviewerName))];
  return {
    updatedAt: store.updatedAt,
    packetCount: store.packets.length,
    latestPacket: store.packets.at(-1) ?? null,
    reviewers,
    comments: evaluated,
    groupedByAnchor: byAnchor,
    summary: {
      totalComments: evaluated.length,
      multiReviewerAnchors: Object.values(byAnchor).filter(
        (arr) => new Set(arr.map((x) => x.reviewerName)).size >= 2,
      ).length,
      conflictCount: evaluated.filter((c) => c.conflictStatus !== "clean").length,
      factWarningCount: evaluated.filter((c) => c.factGuardWarnings.length > 0).length,
    },
  };
}
