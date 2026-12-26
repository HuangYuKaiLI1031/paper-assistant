import path from "node:path";
import { AppError, type Edit, fileVersion, publish, resolveUnder, versionOf } from "../../lib/files.js";
import { type CompileLatexInput } from "../../tools/compileLatex.js";
import {
  planPaperProjectSave,
  getPaperLocalConfigPath,
  loadPaperProjectConfig,
  type HighlightColorName,
} from "../configManager.js";
import { dependencyGraph, entryFor, trialCompile } from "../paperTree.js";
import { planPreamble, planStrip } from "../revisionHighlight.js";
import type { PaperWorkspace } from "../store.js";

export async function revise(
  workspace: PaperWorkspace,
  body: Record<string, unknown>,
  strip: boolean,
  signal?: AbortSignal,
) {
  const root = workspace.paperDir;
  const cfgPath = getPaperLocalConfigPath(root);
  const cfgVersion = fileVersion(cfgPath);
  const cfg = loadPaperProjectConfig(root, workspace.name);
  const entry = entryFor(root, String(body.entryTex ?? ""), cfg.mainTexFile || workspace.mainTex);
  const graph = dependencyGraph(root, entry);
  if (graph.missing.length) throw new AppError(422, "主稿依赖不完整，已停止。" + graph.missing.join("、"));
  const prev = cfg.revisionHighlight;
  const color = (body.color ?? prev.color) as HighlightColorName;
  if (!["RoyalBlue", "Crimson", "Teal", "Amber"].includes(color)) throw new AppError(400, "修订颜色无效");
  const revisionHighlight = {
    enabledInPdf: body.enabledInPdf === undefined ? !prev.enabledInPdf : body.enabledInPdf === true,
    markNewEdits: body.markNewEdits === undefined ? prev.markNewEdits : body.markNewEdits === true,
    color,
  };
  const plan = planStrip(root, strip, graph.files);
  const edits: Edit[] = plan.edits;
  if (!strip) planPreamble(root, edits, { ...revisionHighlight, specificEntryTex: entry, onlyEntry: true });
  const touchedFiles = edits.map((edit) => path.relative(root, edit.file).replace(/\\/g, "/"));
  const pdf = entry.replace(/\.tex$/i, ".pdf");
  const pdfPath = resolveUnder(root, pdf);
  const before = fileVersion(pdfPath);
  const planVersion = versionOf(
    JSON.stringify([
      entry,
      strip,
      revisionHighlight,
      cfgVersion,
      before,
      graph.files.map((f) => fileVersion(resolveUnder(root, f))),
    ]),
  );
  if (body.preview === true)
    return { ok: true, planVersion, touchedFiles, entry, removedSpans: strip ? plan.totalSpans : 0 };
  if (body.planVersion && body.planVersion !== planVersion) throw new AppError(409, "主稿已变化，请重新预览");
  if (edits.length || body.autoCompile === true) {
    const trial = await trialCompile(
      root,
      entry,
      edits,
      (body.engine ?? "xelatex") as CompileLatexInput["engine"],
      signal,
    );
    if (!trial.success || !trial.pdf)
      throw new AppError(422, "试编译失败，原文、PDF 和配置均已保留。" + trial.errors.slice(0, 3).join("\n"));
    edits.push({ file: pdfPath, before, data: trial.pdf });
  }
  signal?.throwIfAborted();
  let next = cfg;
  if (!strip) {
    const settings = planPaperProjectSave(
      root,
      { ...cfg, revisionHighlight },
      undefined,
      cfg.updatedAt,
      cfgVersion,
    );
    next = settings.stamped;
    edits.push(...settings.edits);
  }
  const backupDir = publish(edits, strip ? "清理修订标签" : "修订显示设置", { paperDir: root });
  const compiled = edits.some((edit) => edit.file === pdfPath);
  return {
    ok: true,
    paperConfig: next,
    touchedFiles,
    backupDir,
    removedSpans: strip ? plan.totalSpans : 0,
    highlightSpanCount: strip ? 0 : plan.totalSpans,
    compileSuccess: compiled,
    compiledPdf: compiled ? pdf : undefined,
  };
}
