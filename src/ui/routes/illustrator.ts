import { readFileSync } from "node:fs";
import { AppError, fileVersion, resolveUnder, versionOf } from "../../lib/files.js";
import { type CompileLatexInput } from "../../tools/compileLatex.js";
import { serialIllustrator, inspectIllustratorActiveDocument } from "../../tools/illustratorBridge.js";
import {
  pinFigure,
  verifyFigure,
  publishFigure,
  planFigure,
  previewFigure,
  discardFigure,
} from "../../tools/illustratorWorkflow.js";
import { loadPaperProjectConfig } from "../configManager.js";
import { dependencyGraph, entryFor, maskTex, trialCompile } from "../paperTree.js";
import { getPaperGitOverview, commitPaperVersion } from "../gitVersion.js";
import type { PaperWorkspace } from "../store.js";

export async function inspectFigure(paperDir: string) {
  return serialIllustrator(async () => {
    const doc = await inspectIllustratorActiveDocument();
    const target = pinFigure(paperDir, doc);
    await verifyFigure(target);
    return { docSummary: doc, target };
  });
}
export function previewPlan(
  ws: PaperWorkspace,
  target: Awaited<ReturnType<typeof inspectFigure>>["target"],
  action: Parameters<typeof planFigure>[2],
  format: Record<string, unknown> = {},
) {
  return planFigure(ws.binding!, target, action, {
    paperDir: ws.paperDir,
    figureBaseName: format.figureBaseName ? String(format.figureBaseName) : undefined,
    caption: format.caption ? String(format.caption) : undefined,
    label: format.label ? String(format.label) : undefined,
    doubleColumn: format.doubleColumn === true,
  });
}
export async function confirmFigure(ws: PaperWorkspace, body: Record<string, unknown>, step: string) {
  const owner = ws.binding!,
    id = String(body.id ?? "");
  if (step === "discard") {
    discardFigure(owner, id);
    return { discarded: true };
  }
  if (step === "preview") return previewFigure(owner, id, body.approved === true);
  if (step !== "publish") throw new AppError(404, "未知插图操作");
  const root = ws.paperDir;
  if (body.saveMode === "overwrite" || body.saveMode === "backup") {
    if (body.insertIntoTex || body.autoGitCommit || body.targetTexFile || body.version)
      throw new AppError(400, "覆盖图稿时不能同时插入正文或提交 Git");
    const result = await publishFigure(
      owner,
      id,
      body.approved === true,
      undefined,
      body.saveMode === "backup" ? "backup" : true,
    );
    return {
      ...result,
      insertedTex: false,
      compiledPdf: "",
      compileSuccess: false,
      warning: result.refreshWarning ?? "",
    };
  }
  let entry = "",
    compiledPdf = "",
    warning = "";
  const out = await publishFigure(owner, id, body.approved === true, async (output, edits) => {
    if (body.insertIntoTex !== true) return;
    entry = entryFor(
      root,
      String(body.targetTexFile ?? ""),
      loadPaperProjectConfig(root).mainTexFile || ws.mainTex,
    );
    if (body.targetTexFile !== entry) throw new AppError(409, "主稿入口已变化，请重新预览");
    const file = resolveUnder(root, entry),
      source = readFileSync(file, "utf8");
    if (versionOf(source) !== body.version) throw new AppError(409, "主稿已变化，插图未写入");
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const visible = maskTex(source);
    const start = visible.indexOf("\\begin{document}"),
      end = visible.lastIndexOf("\\end{document}");
    if (start < 0 || end <= start) throw new AppError(422, "无法识别主稿正文位置");
    const label = output.latexSnippet.match(/\\label\{([^}]+)\}/)?.[1];
    const graph = dependencyGraph(root, entry);
    if (
      !label ||
      graph.missing.length ||
      graph.files.some((f) =>
        maskTex(readFileSync(resolveUnder(root, f), "utf8")).includes("\\label{" + label + "}"),
      )
    ) {
      throw new AppError(409, "插图标签重复或主稿依赖不全，请核对后重新预览");
    }
    const packageLine = /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bgraphicx\b/.test(visible)
      ? ""
      : "\\usepackage{graphicx}" + eol;
    const snippet = output.latexSnippet.replace(/\n/g, eol);
    const data =
      source.slice(0, start) +
      packageLine +
      source.slice(start, end) +
      eol +
      snippet +
      eol +
      source.slice(end);
    edits.push({ file, before: versionOf(source), data });
    compiledPdf = entry.replace(/\.tex$/i, ".pdf");
    const path = resolveUnder(root, compiledPdf),
      before = fileVersion(path);
    const trial = await trialCompile(
      root,
      entry,
      edits,
      (body.engine ?? "xelatex") as CompileLatexInput["engine"],
    );
    if (!trial.success || !trial.pdf)
      throw new AppError(422, "试编译失败，主稿和插图均未改动。" + trial.errors.slice(0, 2).join("\n"));
    edits.push({ file: path, before, data: trial.pdf });
  });
  if (body.autoGitCommit === true && entry) {
    try {
      if ((await getPaperGitOverview(root, 1)).initialized)
        await commitPaperVersion({
          paperDir: root,
          message: "导出插图 " + out.pdfRelPath,
          files: [entry, out.aiRelPath, out.pdfRelPath, out.pngRelPath],
        });
    } catch (e) {
      warning = "输出已保存，Git 未记录。" + String(e);
    }
  }
  return { ...out, insertedTex: !!entry, compiledPdf, compileSuccess: !!compiledPdf, warning };
}
