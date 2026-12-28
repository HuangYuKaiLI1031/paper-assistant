import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { AppError, resolveUnder } from "../lib/files.js";
import { extractPdfLayout } from "./pdfInteractive.js";

export type ProofDiffCategory =
  | "dropped_minus_sign"
  | "author_order_or_name"
  | "figure_legend_or_panel_swap"
  | "numeric_or_unit_change"
  | "formula_or_symbol"
  | "affiliation_or_funding"
  | "citation_or_link";

export interface ProofFindingItem {
  id: string;
  category: ProofDiffCategory;
  severity: "critical" | "warning" | "info";
  requiresConfirmation: true;
  status: "pending_confirmation";
  acceptedExcerpt: string;
  proofExcerpt: string;
  explanation: string;
  suggestedCorrectionQuery: string;
}

export interface ProofComparisonReport {
  checkedAt: number;
  acceptedSourceLabel: string;
  proofSourceLabel: string;
  autoReplyToPublisher: false;
  autoReplyBlockedNote: string;
  summary: {
    totalFindings: number;
    criticalCount: number;
    warningCount: number;
    droppedMinusSignCount: number;
    legendSwapCount: number;
    authorOrderCount: number;
  };
  findings: ProofFindingItem[];
  correctionListMarkdown: string;
}

export interface ResearchArchiveArtifactEntry {
  relPath: string;
  archivedRelPath: string;
  role: string;
  byteSize: number;
  sha256: string;
}

export interface ResearchArchiveManifest {
  schemaVersion: 1;
  archiveId: string;
  createdAt: number;
  readOnlyArchive: true;
  autoSubmitted: false;
  venueName: string;
  manuscriptId: string;
  finalDoi: string;
  finalCitation: string;
  submissionReceiptNote: string;
  publicDataUrl: string;
  publicCodeUrl: string;
  license: string;
  artifacts: ResearchArchiveArtifactEntry[];
  manifestNotice: string;
}

async function loadDocumentText(
  paperDir: string,
  input: { fileRelPath?: string; rawText?: string; label?: string },
): Promise<{ text: string; label: string }> {
  if (input.rawText !== undefined && input.rawText.trim()) {
    return { text: input.rawText.replace(/\r\n?/g, "\n"), label: input.label || "直接输入文本" };
  }
  const rel = (input.fileRelPath || "").trim().replace(/\\/g, "/");
  if (!rel) throw new AppError(400, "请提供录用稿或校样文件路径（或直接粘贴文本）");
  const abs = resolveUnder(paperDir, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new AppError(404, `找不到比对文件: ${rel}`);
  }
  if (/\.pdf$/i.test(rel)) {
    const layout = await extractPdfLayout(abs);
    const full = layout.pages.map((p) => `[Page ${p.page}]\n${p.fullText}`).join("\n\n");
    return { text: full, label: rel };
  }
  return { text: readFileSync(abs, "utf8").replace(/\r\n?/g, "\n"), label: rel };
}

function stripTexMarkupForProof(raw: string, label = ""): string {
  const isTex =
    /\.tex$/i.test(label) ||
    /\\(?:documentclass|begin\{|section\*?\{|usepackage\b|textbf\{|cite\{)/.test(raw);
  const withoutComments = isTex ? raw.replace(/(?<!\\)%[^\n]*/g, "") : raw;
  return withoutComments
    .replace(/\\(?:textbf|textit|emph|text|mathrm|mathbf)\{([^{}]*)\}/g, "$1")
    .replace(/~/g, " ");
}

function extractAuthorLines(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\\author\s*\{([\s\S]*?)\}/g)) {
    out.push(
      m[1]
        .replace(/\\and\b/g, ", ")
        .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})?/g, "")
        .trim(),
    );
  }
  for (const m of text.matchAll(/^(?:Authors?|作者)\s*[:：]\s*(.+)$/gim)) {
    out.push(m[1].trim());
  }
  return out.filter(Boolean);
}

function parseAuthorSequence(line: string): string[] {
  return line
    .replace(/\band\b/gi, ",")
    .replace(/\d+|[†*‡§]/g, "")
    .split(/[,，;；、]+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 2);
}

function extractNegativeNumbers(text: string): Array<{ raw: string; absNum: string; context: string }> {
  const out: Array<{ raw: string; absNum: string; context: string }> = [];
  const re = /(?<![A-Za-z0-9_])([-−])(\d+(?:\.\d+)?)(?![A-Za-z0-9_])/g;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    // Ignore hyphenated ranges like "2020-2025" or "10-20" where preceded by digit
    if (idx > 0 && /\d/.test(text[idx - 1])) continue;
    const context = text
      .slice(Math.max(0, idx - 28), Math.min(text.length, idx + m[0].length + 28))
      .replace(/\s+/g, " ")
      .trim();
    out.push({ raw: m[0], absNum: m[2], context });
  }
  return out;
}

function extractLegendMappings(text: string): Array<{ key: string; target: string; raw: string }> {
  const out: Array<{ key: string; target: string; raw: string }> = [];
  // Matches patterns like "blue solid: Ours", "red curve = Baseline", "(a) Ours", "Panel a: Baseline", "蓝线：本文方法"
  const re =
    /\b((?:solid|dashed|dotted|red|blue|green|orange|black|purple|gray|grey|panel\s+[a-z]|subfig(?:ure)?\s+[a-z]|fig(?:ure)?\.?\s*\d+[a-z])(?:\s+(?:solid|dashed|dotted|line|curve|bar|circle|square|triangle|red|blue|green|orange|black))?)\s*[:=—–-]\s*([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_\s\u4e00-\u9fa5-]{0,32}?)(?=[,;.;。；，)\n]|$)/gi;
  for (const m of text.matchAll(re)) {
    out.push({
      key: m[1].toLowerCase().replace(/\s+/g, " ").trim(),
      target: m[2].trim(),
      raw: m[0].trim(),
    });
  }
  const parenRe =
    /\(([a-fA-F])\)\s+([A-Za-z0-9_\u4e00-\u9fa5][A-Za-z0-9_\s\u4e00-\u9fa5-]{0,30}?)(?=[,;.;。；，)\n]|$)/g;
  for (const m of text.matchAll(parenRe)) {
    out.push({
      key: `panel(${m[1].toLowerCase()})`,
      target: m[2].trim(),
      raw: m[0].trim(),
    });
  }
  return out;
}

function extractGrantIds(text: string): string[] {
  const hits = new Set<string>();
  const re =
    /\b(?:NSFC|NIH|NSF|ERC|ERC-[A-Z]+|R01|U01|K99|NKRDPC|Grant(?:\s+No\.?)?|No\.?)\s*[:#-]?\s*([A-Z0-9]{2,}[A-Z0-9-]{3,})\b/gi;
  for (const m of text.matchAll(re)) hits.add(m[0].replace(/\s+/g, " ").trim());
  for (const m of text.matchAll(/\b\d{4}-\d{4}-\d{4}-\d{3}[\dX]\b/g)) hits.add(`ORCID:${m[0]}`);
  return [...hits];
}

function extractFormulaRelations(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/\b([pPrR]\s*(?:<=|>=|<|>|≤|≥|=)\s*\d+(?:\.\d+)?(?:e-?\d+)?)/g)) {
    hits.push(m[1].replace(/\s+/g, "").replace("≤", "<=").replace("≥", ">="));
  }
  return hits;
}

function extractUrlsAndDois(text: string): string[] {
  const hits = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s)}\]>,"']+/gi)) hits.add(m[0].replace(/[.,;]+$/, ""));
  for (const m of text.matchAll(/\b10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/g))
    hits.add(m[0].replace(/[.,;]+$/, ""));
  return [...hits];
}

/**
 * Side-by-side comparison between Accepted Manuscript and Publisher Proof.
 * Explicitly detects & gates for manual confirmation:
 * - Dropped minus signs (-5 -> 5, −0.12 -> 0.12)
 * - Swapped figure legend / panel mappings
 * - Author order or spelling changes
 * - Numeric/unit drift, formula inequality flips, funding/ORCID changes, and broken links
 * Strictly read-only: generates a correction list & never auto-replies to publisher!
 */
export async function compareAcceptedVsProof(params: {
  paperDir: string;
  accepted: { fileRelPath?: string; rawText?: string; label?: string };
  proof: { fileRelPath?: string; rawText?: string; label?: string };
}): Promise<ProofComparisonReport> {
  const accDoc = await loadDocumentText(params.paperDir, params.accepted);
  const prfDoc = await loadDocumentText(params.paperDir, params.proof);

  const accText = stripTexMarkupForProof(accDoc.text, accDoc.label);
  const prfText = stripTexMarkupForProof(prfDoc.text, prfDoc.label);

  const findings: ProofFindingItem[] = [];
  let seq = 0;
  const pushFinding = (f: Omit<ProofFindingItem, "id" | "requiresConfirmation" | "status">) => {
    seq++;
    findings.push({
      id: `PRF-${seq}`,
      requiresConfirmation: true,
      status: "pending_confirmation",
      ...f,
    });
  };

  // 1. Author order / name changes
  const accAuthorLines = extractAuthorLines(accDoc.text);
  const prfAuthorLines = extractAuthorLines(prfDoc.text);
  if (accAuthorLines.length && prfAuthorLines.length) {
    const accSeq = parseAuthorSequence(accAuthorLines[0]);
    const prfSeq = parseAuthorSequence(prfAuthorLines[0]);
    if (accSeq.length >= 2 && prfSeq.length >= 2 && accSeq.join("|") !== prfSeq.join("|")) {
      const sameSet =
        accSeq.length === prfSeq.length &&
        [...accSeq].sort().join("|").toLowerCase() === [...prfSeq].sort().join("|").toLowerCase();
      pushFinding({
        category: "author_order_or_name",
        severity: "critical",
        acceptedExcerpt: accSeq.join(", "),
        proofExcerpt: prfSeq.join(", "),
        explanation: sameSet
          ? "校样中的作者署名顺序与录用稿不一致（检测到作者次序变化），必须人工核对并向出版社提出更正！"
          : "校样中的作者姓名拼写或作者人数与录用稿不一致，请逐人核查。",
        suggestedCorrectionQuery: `Please restore the author list and order exactly as in the accepted manuscript: "${accSeq.join(", ")}".`,
      });
    }
  }

  // 2. Dropped minus signs (both ASCII '-' and Unicode '−')
  const accNegs = extractNegativeNumbers(accText);
  const prfNegs = extractNegativeNumbers(prfText);
  const prfNegCountByAbs = new Map<string, number>();
  for (const n of prfNegs) prfNegCountByAbs.set(n.absNum, (prfNegCountByAbs.get(n.absNum) ?? 0) + 1);
  const accNegCountByAbs = new Map<string, number>();
  for (const n of accNegs) accNegCountByAbs.set(n.absNum, (accNegCountByAbs.get(n.absNum) ?? 0) + 1);

  const reportedAbs = new Set<string>();
  for (const neg of accNegs) {
    if (reportedAbs.has(neg.absNum)) continue;
    const accCount = accNegCountByAbs.get(neg.absNum) ?? 0;
    const prfCount = prfNegCountByAbs.get(neg.absNum) ?? 0;
    if (prfCount < accCount) {
      // Check if positive version appears in proof
      const posRe = new RegExp(`(?<![\\d.−-])${neg.absNum.replace(/\./g, "\\.")}(?![\\d.])`);
      const posMatch = prfText.match(posRe);
      if (posMatch) {
        reportedAbs.add(neg.absNum);
        const pIdx = posMatch.index ?? 0;
        const pCtx = prfText
          .slice(Math.max(0, pIdx - 28), Math.min(prfText.length, pIdx + neg.absNum.length + 28))
          .replace(/\s+/g, " ")
          .trim();
        pushFinding({
          category: "dropped_minus_sign",
          severity: "critical",
          acceptedExcerpt: neg.context,
          proofExcerpt: pCtx,
          explanation: `校样疑似丢失负号：录用稿中为 ${neg.raw}，校样中对应数值变为正数 ${neg.absNum}（负号缺失会反转科研结论，须立即确认）。`,
          suggestedCorrectionQuery: `Please restore the missing minus sign in "${neg.raw}" (currently typeset as "${neg.absNum}").`,
        });
      }
    }
  }

  // 3. Figure legend / panel label swaps
  const accLegends = extractLegendMappings(accText);
  const prfLegends = extractLegendMappings(prfText);
  const prfLegendMap = new Map(prfLegends.map((l) => [l.key, l]));
  const legendSwaps: Array<{ acc: (typeof accLegends)[number]; prf: (typeof prfLegends)[number] }> = [];
  for (const al of accLegends) {
    const pl = prfLegendMap.get(al.key);
    if (pl && al.target.toLowerCase() !== pl.target.toLowerCase()) {
      legendSwaps.push({ acc: al, prf: pl });
    }
  }
  if (legendSwaps.length > 0) {
    for (const pair of legendSwaps) {
      pushFinding({
        category: "figure_legend_or_panel_swap",
        severity: "critical",
        acceptedExcerpt: pair.acc.raw,
        proofExcerpt: pair.prf.raw,
        explanation: `图例/子图对应关系变化：录用稿中 "${pair.acc.key}" 对应 "${pair.acc.target}"，校样中变为 "${pair.prf.target}"（疑似图例换位或面板错标）。`,
        suggestedCorrectionQuery: `Please correct the figure legend/panel mapping: "${pair.acc.raw}" (currently shown as "${pair.prf.raw}").`,
      });
    }
  }

  // 4. Formula / statistical inequality flips (e.g., p<0.05 vs p>0.05)
  const accRels = extractFormulaRelations(accText);
  const prfRels = extractFormulaRelations(prfText);
  for (const r of accRels) {
    if (!prfRels.includes(r)) {
      const flipped = r.includes("<") ? r.replace("<", ">") : r.includes(">") ? r.replace(">", "<") : "";
      if (flipped && prfRels.includes(flipped)) {
        pushFinding({
          category: "formula_or_symbol",
          severity: "critical",
          acceptedExcerpt: r,
          proofExcerpt: flipped,
          explanation: `统计不等式/公式符号方向反转：录用稿为 "${r}"，校样中变为 "${flipped}"。`,
          suggestedCorrectionQuery: `Please correct the inequality sign from "${flipped}" back to "${r}".`,
        });
      }
    }
  }

  // 5. Funding grant IDs / ORCIDs missing or modified in proof
  const accGrants = extractGrantIds(accText);
  const prfGrants = new Set(extractGrantIds(prfText));
  for (const g of accGrants) {
    if (!prfGrants.has(g)) {
      pushFinding({
        category: "affiliation_or_funding",
        severity: "warning",
        acceptedExcerpt: g,
        proofExcerpt: "（校样中未原样出现）",
        explanation: `资助编号或 ORCID 标识 "${g}" 在校样中缺失或拼写变化，请核对致谢与作者信息。`,
        suggestedCorrectionQuery: `Please verify and retain the exact grant/ORCID identifier "${g}".`,
      });
    }
  }

  // 6. URL / DOI links missing or altered
  const accLinks = extractUrlsAndDois(accText);
  const prfLinks = new Set(extractUrlsAndDois(prfText));
  for (const link of accLinks) {
    if (!prfLinks.has(link)) {
      pushFinding({
        category: "citation_or_link",
        severity: "warning",
        acceptedExcerpt: link,
        proofExcerpt: "（校样中未完整匹配该链接/DOI）",
        explanation: `链接或 DOI "${link}" 在校样中发生断行损坏或缺失，请核实超链接可点击性。`,
        suggestedCorrectionQuery: `Please ensure the URL/DOI "${link}" is intact and properly linked.`,
      });
    }
  }

  // 7. Numeric-unit pair drift (e.g., 10 ms -> 10 s, 91.4% -> 94.1%)
  const unitRe = /\b(\d+(?:\.\d+)?)\s*(%|ms|s|mm|cm|nm|Hz|kHz|MHz|GHz|dB|mg|kg|mL|uL|MB|GB)\b/g;
  const accUnits = new Map<string, number>();
  for (const m of accText.matchAll(unitRe)) {
    const k = `${m[1]} ${m[2]}`;
    accUnits.set(k, (accUnits.get(k) ?? 0) + 1);
  }
  const prfUnits = new Map<string, number>();
  for (const m of prfText.matchAll(unitRe)) {
    const k = `${m[1]} ${m[2]}`;
    prfUnits.set(k, (prfUnits.get(k) ?? 0) + 1);
  }
  for (const [k, cnt] of accUnits) {
    if ((prfUnits.get(k) ?? 0) < cnt) {
      pushFinding({
        category: "numeric_or_unit_change",
        severity: "warning",
        acceptedExcerpt: k,
        proofExcerpt: "（校样中该数值+单位组合减少或变更）",
        explanation: `数值或计量单位 "${k}" 在校样中的出现次数少于录用稿，请核查是否排版误改单位或数字。`,
        suggestedCorrectionQuery: `Please verify the numeric value and unit "${k}" against the accepted manuscript.`,
      });
    }
  }

  const mdLines = [
    "# 出版社校样核查与更正清单（供作者人工审核提交）",
    "",
    `- 录用稿来源：${accDoc.label}`,
    `- 出版社校样来源：${prfDoc.label}`,
    `- 核查时间：${new Date().toISOString()}`,
    "- **重要声明**：本更正清单仅供作者逐条核实后手工提交至出版社校样系统，工具**绝不**自动对外回复出版社。",
    "",
    findings.length === 0
      ? "未检出作者顺序、负号丢失、图例换位、资助号或数值单位异常（仍建议人工通读版式与分页）。"
      : "| 编号 | 风险 | 类别 | 录用稿原文 | 校样内容 | 建议更正英文表述 (Publisher Query) |",
    ...(findings.length
      ? [
          "| --- | --- | --- | --- | --- | --- |",
          ...findings.map(
            (f) =>
              `| ${f.id} | ${f.severity === "critical" ? "高危·必确认" : "待核对"} | ${f.category} | ${f.acceptedExcerpt.replace(/\|/g, "\\|")} | ${f.proofExcerpt.replace(/\|/g, "\\|")} | ${f.suggestedCorrectionQuery.replace(/\|/g, "\\|")} |`,
          ),
        ]
      : []),
    "",
  ];

  return {
    checkedAt: Date.now(),
    acceptedSourceLabel: accDoc.label,
    proofSourceLabel: prfDoc.label,
    autoReplyToPublisher: false,
    autoReplyBlockedNote:
      "校样更正清单仅供作者逐条人工核实后提交出版社，本工具绝不自动对外发送邮件或提交回复。",
    summary: {
      totalFindings: findings.length,
      criticalCount: findings.filter((f) => f.severity === "critical").length,
      warningCount: findings.filter((f) => f.severity === "warning").length,
      droppedMinusSignCount: findings.filter((f) => f.category === "dropped_minus_sign").length,
      legendSwapCount: findings.filter((f) => f.category === "figure_legend_or_panel_swap").length,
      authorOrderCount: findings.filter((f) => f.category === "author_order_or_name").length,
    },
    findings,
    correctionListMarkdown: mdLines.join("\n"),
  };
}

/**
 * Freezes a read-only final research archive directory with SHA-256 checksums for
 * accepted manuscript, proof, correction list, receipt metadata, final DOI/citation,
 * and public data/code links.
 */
export function createReadOnlyResearchArchive(params: {
  paperDir: string;
  venueName: string;
  manuscriptId?: string;
  finalDoi?: string;
  finalCitation?: string;
  submissionReceiptNote?: string;
  publicDataUrl?: string;
  publicCodeUrl?: string;
  license?: string;
  includeFiles: Array<{ relPath: string; role: string }>;
  correctionListMarkdown?: string;
}): {
  ok: true;
  archiveDirRel: string;
  manifestRel: string;
  manifest: ResearchArchiveManifest;
} {
  const archiveId = `arc-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
  const archiveDirRel = `exports/research-archive-${archiveId}`;
  const archiveDirAbs = resolveUnder(params.paperDir, archiveDirRel, true);
  mkdirSync(path.join(archiveDirAbs, "files"), { recursive: true });

  const artifacts: ResearchArchiveArtifactEntry[] = [];
  const seen = new Set<string>();

  for (const item of params.includeFiles || []) {
    const rel = item.relPath.trim().replace(/\\/g, "/");
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const srcAbs = resolveUnder(params.paperDir, rel);
    if (!existsSync(srcAbs) || !statSync(srcAbs).isFile()) {
      throw new AppError(404, `归档文件不存在: ${rel}`);
    }
    const destRelInside = `files/${rel}`;
    const destAbs = path.join(archiveDirAbs, destRelInside);
    mkdirSync(path.dirname(destAbs), { recursive: true });
    copyFileSync(srcAbs, destAbs);
    const buf = readFileSync(destAbs);
    try {
      chmodSync(destAbs, 0o444);
    } catch {
      // Best-effort read-only attribute on platform
    }
    artifacts.push({
      relPath: rel,
      archivedRelPath: destRelInside,
      role: item.role || "artifact",
      byteSize: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
    });
  }

  if (params.correctionListMarkdown?.trim()) {
    const corrRel = "PROOF_CORRECTIONS.md";
    const corrAbs = path.join(archiveDirAbs, corrRel);
    writeFileSync(corrAbs, params.correctionListMarkdown, "utf8");
    const buf = readFileSync(corrAbs);
    try {
      chmodSync(corrAbs, 0o444);
    } catch {}
    artifacts.push({
      relPath: corrRel,
      archivedRelPath: corrRel,
      role: "proof_correction_list",
      byteSize: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
    });
  }

  const manifest: ResearchArchiveManifest = {
    schemaVersion: 1,
    archiveId,
    createdAt: Date.now(),
    readOnlyArchive: true,
    autoSubmitted: false,
    venueName: params.venueName.trim() || "Target Venue",
    manuscriptId: (params.manuscriptId || "").trim(),
    finalDoi: (params.finalDoi || "").trim(),
    finalCitation: (params.finalCitation || "").trim(),
    submissionReceiptNote: (params.submissionReceiptNote || "").trim(),
    publicDataUrl: (params.publicDataUrl || "").trim(),
    publicCodeUrl: (params.publicCodeUrl || "").trim(),
    license: (params.license || "").trim(),
    artifacts,
    manifestNotice: "本目录为只读研究归档（含 SHA-256 完整性校验），不自动对外投递或修改原论文目录。",
  };

  const manifestAbs = path.join(archiveDirAbs, "ARCHIVE_MANIFEST.json");
  writeFileSync(manifestAbs, JSON.stringify(manifest, null, 2), "utf8");
  const readmeAbs = path.join(archiveDirAbs, "README_ARCHIVE.md");
  writeFileSync(
    readmeAbs,
    [
      `# Read-Only Research Archive (${archiveId})`,
      "",
      `- Venue: ${manifest.venueName}`,
      `- Manuscript ID: ${manifest.manuscriptId || "N/A"}`,
      `- Final DOI: ${manifest.finalDoi || "Pending"}`,
      `- Citation: ${manifest.finalCitation || "Pending"}`,
      `- Public Code: ${manifest.publicCodeUrl || "N/A"}`,
      `- Public Data: ${manifest.publicDataUrl || "N/A"}`,
      `- License: ${manifest.license || "N/A"}`,
      `- Receipt Note: ${manifest.submissionReceiptNote || "N/A"}`,
      `- Archived Files (${artifacts.length}):`,
      ...artifacts.map(
        (a) => `  - \`${a.archivedRelPath}\` (${a.role}, SHA-256: \`${a.sha256.slice(0, 16)}...\`)`,
      ),
      "",
    ].join("\n"),
    "utf8",
  );
  try {
    chmodSync(manifestAbs, 0o444);
    chmodSync(readmeAbs, 0o444);
  } catch {}

  return {
    ok: true,
    archiveDirRel,
    manifestRel: `${archiveDirRel}/ARCHIVE_MANIFEST.json`,
    manifest,
  };
}

export function verifyResearchArchiveIntegrity(params: { paperDir: string; archiveDirRel: string }): {
  valid: boolean;
  archiveId: string;
  checkedCount: number;
  mismatches: Array<{ archivedRelPath: string; reason: string }>;
} {
  const dirAbs = resolveUnder(params.paperDir, params.archiveDirRel);
  const manifestAbs = path.join(dirAbs, "ARCHIVE_MANIFEST.json");
  if (!existsSync(manifestAbs)) throw new AppError(404, "归档目录缺少 ARCHIVE_MANIFEST.json");
  const manifest = JSON.parse(readFileSync(manifestAbs, "utf8")) as ResearchArchiveManifest;
  const mismatches: Array<{ archivedRelPath: string; reason: string }> = [];

  for (const art of manifest.artifacts || []) {
    const fileAbs = path.join(dirAbs, art.archivedRelPath);
    if (!existsSync(fileAbs)) {
      mismatches.push({ archivedRelPath: art.archivedRelPath, reason: "归档文件缺失" });
      continue;
    }
    const sha = createHash("sha256").update(readFileSync(fileAbs)).digest("hex");
    if (sha !== art.sha256) {
      mismatches.push({
        archivedRelPath: art.archivedRelPath,
        reason: `SHA-256 不一致（预期 ${art.sha256.slice(0, 12)}，实测 ${sha.slice(0, 12)}）`,
      });
    }
  }
  return {
    valid: mismatches.length === 0,
    archiveId: manifest.archiveId,
    checkedCount: (manifest.artifacts || []).length,
    mismatches,
  };
}
