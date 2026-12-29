import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AppError, type Edit, publish, resolveUnder, versionOf } from "../../lib/files.js";
import { maskTex, redactTexCommentsWithMap, trialCompile } from "../paperTree.js";
import type { CompileLatexInput } from "../../tools/compileLatex.js";
import { loadPaperProjectConfig } from "../configManager.js";
import { getPaperGitOverview, commitPaperVersion } from "../gitVersion.js";
import { planPreamble, wrapReplacementInHighlightMacro } from "../revisionHighlight.js";
import { analyzeFactChanges } from "../suggestionAlignment.js";

const change = z.object({
  id: z.string().min(1),
  targetTexFile: z
    .string()
    .trim()
    .min(1)
    .regex(/\.tex$/i),
  originalLatex: z.string().refine((t) => !!t.trim()),
  replacementLatex: z.string().refine((t) => !!t.trim()),
  version: z.string().length(64).optional(),
});
type Change = z.infer<typeof change>;
type Span = { start: number; end: number; replacement: string; id: string };

function locate(text: string, item: Change, highlight: boolean, round: number) {
  const orig = item.originalLatex.replace(/\r\n/g, "\n");
  const masked = maskTex(text);

  // Collect raw matches that are NOT completely inside a %-commented block
  const activeHits: Array<{ start: number; end: number }> = [];
  for (let pos = text.indexOf(orig); pos >= 0; pos = text.indexOf(orig, pos + 1)) {
    const end = pos + orig.length;
    if (masked.slice(pos, end).trim().length > 0 || !orig.trim()) {
      activeHits.push({ start: pos, end });
    }
  }

  let start = -1;
  let end = -1;
  const preservedInlineComments: string[] = [];
  if (activeHits.length === 1) {
    start = activeHits[0].start;
    end = activeHits[0].end;
  } else if (activeHits.length > 1) {
    throw new AppError(409, "原句存在多处匹配，请增加上下文");
  } else {
    // Fallback: comment-transparent match for multi-line review anchors where inline `%` comments were redacted
    const mapped = redactTexCommentsWithMap(text);
    const rStart = mapped.text.indexOf(orig);
    if (rStart === -1) throw new AppError(409, "原句已变化，请重新定位");
    if (mapped.text.indexOf(orig, rStart + 1) >= 0) {
      throw new AppError(409, "原句存在多处匹配，请增加上下文");
    }
    start = mapped.rawOffsets[rStart];
    end = mapped.rawOffsets[rStart + orig.length - 1] + 1;
    const rawSpan = text.slice(start, end);
    const commentScanRe =
      /\\(?:[%\\]|verb\*?([^\w\s]).*?\1|begin\{(verbatim\*?|lstlisting|minted|comment)\}[\s\S]*?\\end\{\2\})|(%[^\r\n]*)/g;
    for (const cm of rawSpan.matchAll(commentScanRe)) {
      if (cm[3]) preservedInlineComments.push(cm[3].trim());
    }
  }

  let replacement = item.replacementLatex.replace(/\r\n/g, "\n");
  if (
    highlight &&
    !(/\\parev(?:\[[^\]]*\])?\{\s*$/.test(text.slice(0, start)) && /^\s*\}/.test(text.slice(end)))
  ) {
    replacement = wrapReplacementInHighlightMacro(replacement, String(round));
  }
  const missingComments = preservedInlineComments.filter((c) => !replacement.includes(c));
  if (missingComments.length) {
    const needsTrailingNewline = end < text.length && text[end] !== "\n";
    replacement = `${replacement} ${missingComments.join("\n")}${needsTrailingNewline ? "\n" : ""}`;
  }
  return { start, end, replacement, id: item.id };
}

export async function applyChanges(root: string, body: Record<string, unknown>, batch: boolean) {
  const input = batch ? body.items : [{ ...body, id: "edit", targetTexFile: body.path }];
  if (!Array.isArray(input) || !input.length || input.length > 500)
    throw new AppError(400, "请选择 1 至 500 项修改");
  const cfg = loadPaperProjectConfig(root);
  const highlighted = (body.highlightChange ?? cfg.revisionHighlight.markNewEdits) === true;
  const ids = new Set<string>(),
    failed: Array<{ id: string; index: number; error: string }> = [],
    sensitive: string[] = [],
    structural: Array<{ id: string; error: string }> = [],
    reasonsByItem: Record<string, string[]> = {};
  const grouped = new Map<string, { raw: string; spans: Span[]; rel: string }>();
  const round = Number.isSafeInteger(body.round) ? Number(body.round) : 1;
  for (const [index, item] of input.entries()) {
    const parsed = change.safeParse(item);
    const id = String(item?.id ?? index);
    try {
      if (!parsed.success || ids.has(id)) throw new AppError(422, "缺少文件、原文、替换文本或标识重复");
      ids.add(id);
      const it = parsed.data;
      const file = resolveUnder(root, it.targetTexFile);
      if (!existsSync(file) || !statSync(file).isFile()) throw new AppError(404, "找不到目标文件");
      if (statSync(file).size > 12 * 1024 * 1024) throw new AppError(413, "目标文件过大，无法执行替换");
      const group = grouped.get(file) ?? {
        raw: readFileSync(file, "utf8"),
        spans: [] as Span[],
        rel: it.targetTexFile,
      };
      if (!it.version || it.version !== versionOf(group.raw))
        throw new AppError(409, "原稿版本不一致，请重新预览");
      const span = locate(group.raw.replace(/\r\n/g, "\n"), it, highlighted, round);
      if (group.spans.some((s) => s.start < span.end && s.end > span.start))
        throw new AppError(409, "多处修改区间重叠");
      const fact = analyzeFactChanges(it.originalLatex, it.replacementLatex);
      if (fact.structuralError) {
        structural.push({ id, error: fact.structuralError });
      } else if (!fact.ok) {
        sensitive.push(id);
        reasonsByItem[id] = fact.reasons;
      }
      group.spans.push(span);
      grouped.set(file, group);
    } catch (error) {
      failed.push({ id, index, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (failed.length) {
    const invalid = new Set(failed.map((f) => f.index));
    for (const [index, item] of input.entries())
      if (!invalid.has(index))
        failed.push({ id: String(item?.id ?? index), index, error: "同批存在冲突，尚未执行" });
    throw new AppError(409, failed[0].error, { failed, appliedIds: [] });
  }
  if (structural.length) {
    throw new AppError(422, `${structural[0].error}，请先修复 TeX 结构后再写入`, {
      structural,
    });
  }
  if (sensitive.length && body.confirmAnchors !== true) {
    const uniqueReasons = [...new Set(Object.values(reasonsByItem).flat())];
    throw new AppError(422, `修改涉及关键科研事实（${uniqueReasons.join("、")}），请核对并明确确认`, {
      sensitive,
      reasonsByItem,
    });
  }
  const edits: Edit[] = [];
  for (const [file, g] of grouped) {
    let data = g.raw.replace(/\r\n/g, "\n");
    for (const span of g.spans.sort((a, b) => b.start - a.start)) {
      data = data.slice(0, span.start) + span.replacement + data.slice(span.end);
    }
    if (g.raw.includes("\r\n")) data = data.replace(/\n/g, "\r\n");
    edits.push({ file, before: versionOf(g.raw), data });
  }
  if (highlighted) {
    const plan = planPreamble(root, edits, {
      affectedOnly: true,
      enabledInPdf: cfg.revisionHighlight.enabledInPdf,
      color: cfg.revisionHighlight.color,
    });
    for (const entry of plan.affectedEntries) {
      const trial = await trialCompile(
        root,
        entry,
        edits,
        (body.engine ?? "xelatex") as CompileLatexInput["engine"],
      );
      if (!trial.success)
        throw new AppError(
          422,
          "修订试编译失败，未写入文件。" + entry + " " + trial.errors.slice(0, 3).join("\n"),
        );
    }
  }
  const touchedFiles = edits.map((e) => path.relative(root, e.file).replace(/\\/g, "/"));
  const autoGit = body.autoGitCommit === true;
  const git = autoGit ? await getPaperGitOverview(root, 3) : null;
  const backupDir = publish(edits, "论文修订 R" + round, { paperDir: root });
  const backupId = backupDir ? path.basename(backupDir) : undefined;
  let gitCommittedHash: string | undefined,
    warning: string | undefined,
    gitError: string | undefined,
    gitStatus: "committed" | "failed" | "skipped" = "skipped";
  if (git?.initialized) {
    try {
      const post = await commitPaperVersion({
        paperDir: root,
        message: String(body.commitMessage || "论文修订 R" + round),
        files: touchedFiles,
      });
      gitCommittedHash = post.hash;
      gitStatus = "committed";
    } catch (e) {
      gitStatus = "failed";
      gitError = e instanceof Error ? e.message : String(e);
      warning = "已写入文件，但未能记录 Git 版本。" + gitError;
    }
  } else if (autoGit) {
    gitStatus = "skipped";
  }
  const versions = Object.fromEntries(edits.map((e, i) => [touchedFiles[i], versionOf(e.data!)]));
  const primaryRel = typeof body.path === "string" ? body.path.replace(/\\/g, "/") : "";
  return {
    ok: true,
    path: body.path,
    ...(primaryRel && versions[primaryRel] ? { version: versions[primaryRel] } : {}),
    highlighted,
    appliedIds: [...ids],
    failed,
    touchedFiles,
    gitStatus,
    gitCommittedHash,
    gitError,
    warning,
    backupDir,
    backupId,
    versions,
  };
}

export async function undoBatchChanges(root: string, backupId: string) {
  if (!/^\d+-[0-9a-f-]+$/i.test(backupId)) throw new AppError(400, "无效的批次备份标识");
  const backupDir = resolveUnder(root, path.join("tmp", "backups", backupId), true);
  const manifestFile = path.join(backupDir, "manifest.json");
  if (!existsSync(manifestFile) || !statSync(manifestFile).isFile()) {
    throw new AppError(404, "未找到该批次的备份清单，无法自动撤销");
  }
  let manifest: {
    reason?: string;
    files?: Array<{
      index: number;
      file: string;
      stored?: string;
      before: string | null;
      after: string | null;
    }>;
  };
  try {
    manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  } catch {
    throw new AppError(409, "备份清单损坏，请人工核对文件");
  }
  if (!Array.isArray(manifest.files) || !manifest.files.length) {
    throw new AppError(409, "备份清单中没有可恢复的文件");
  }

  const inverse: Edit[] = [];
  const restoredFiles: string[] = [];
  const versions: Record<string, string> = {};

  for (const entry of manifest.files) {
    const rel = path.relative(root, entry.file).replace(/\\/g, "/");
    const target = resolveUnder(root, rel);
    const currentRaw = existsSync(target) && statSync(target).isFile() ? readFileSync(target) : null;
    const currentVer = currentRaw ? versionOf(currentRaw) : null;
    if (currentVer !== entry.after) {
      throw new AppError(409, `${rel} 在本批写入后已有新修改，已停止自动撤销，请对比后再处理`);
    }
    if (entry.before === null) {
      inverse.push({ file: target, before: currentVer, data: null });
    } else {
      if (!entry.stored) throw new AppError(409, `${rel} 缺少原始备份内容`);
      const storedPath = resolveUnder(backupDir, entry.stored, true);
      if (!existsSync(storedPath) || !statSync(storedPath).isFile()) {
        throw new AppError(409, `${rel} 的备份文件已缺失`);
      }
      const prevBytes = readFileSync(storedPath);
      if (versionOf(prevBytes) !== entry.before) {
        throw new AppError(409, `${rel} 的备份摘要校验不一致`);
      }
      inverse.push({ file: target, before: currentVer, data: prevBytes });
      versions[rel] = entry.before;
    }
    restoredFiles.push(rel);
  }

  publish(inverse, "撤销批次修改 " + backupId, { paperDir: root });
  return {
    ok: true,
    backupId,
    restoredFiles,
    versions,
  };
}
