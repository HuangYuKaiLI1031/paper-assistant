import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { AppError, type Edit, publish, resolveUnder, versionOf } from "../../lib/files.js";
import { trialCompile } from "../paperTree.js";
import type { CompileLatexInput } from "../../tools/compileLatex.js";
import { loadPaperProjectConfig } from "../configManager.js";
import { getPaperGitOverview, commitPaperVersion } from "../gitVersion.js";
import { planPreamble, wrapReplacementInHighlightMacro } from "../revisionHighlight.js";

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

function anchors(s: string) {
  return (
    s.match(
      /\\(?:\w*cite\w*|label|(?:eq|auto|c|C)?ref)\*?(?:\[[^\]]*\])*\{[^}]*\}|[-+]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?/g,
    ) ?? []
  )
    .sort()
    .join("\n");
}

function locate(text: string, item: Change, highlight: boolean, round: number) {
  const orig = item.originalLatex.replace(/\r\n/g, "\n");
  const start = text.indexOf(orig);
  if (start === -1) throw new AppError(409, "原句已变化，请重新定位");
  if (text.indexOf(orig, start + 1) >= 0) throw new AppError(409, "原句存在多处匹配，请增加上下文");
  let replacement = item.replacementLatex.replace(/\r\n/g, "\n");
  const end = start + orig.length;
  if (
    highlight &&
    !(/\\parev(?:\[[^\]]*\])?\{\s*$/.test(text.slice(0, start)) && /^\s*\}/.test(text.slice(end)))
  ) {
    replacement = wrapReplacementInHighlightMacro(replacement, String(round));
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
    sensitive: string[] = [];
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
      if (anchors(it.originalLatex) !== anchors(it.replacementLatex)) sensitive.push(id);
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
  if (sensitive.length && body.confirmAnchors !== true)
    throw new AppError(422, "修改涉及数值、引文或标签，请核对并明确确认", { sensitive });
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
  let gitCommittedHash: string | undefined, warning: string | undefined;
  if (git?.initialized) {
    try {
      const post = await commitPaperVersion({
        paperDir: root,
        message: String(body.commitMessage || "论文修订 R" + round),
        files: touchedFiles,
      });
      gitCommittedHash = post.hash;
    } catch (e) {
      warning = "已写入文件，但未能记录 Git 版本。" + String(e);
    }
  }
  return {
    ok: true,
    path: body.path,
    highlighted,
    appliedIds: [...ids],
    failed,
    touchedFiles,
    gitCommittedHash,
    warning,
    backupDir,
    versions: Object.fromEntries(edits.map((e, i) => [touchedFiles[i], versionOf(e.data!)])),
  };
}
