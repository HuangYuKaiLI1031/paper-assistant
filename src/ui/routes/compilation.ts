import { existsSync } from "node:fs";
import path from "node:path";
import { type RouteContext, safeResolve } from "./context.js";
import { AppError } from "../../lib/files.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import { entryFor } from "../paperTree.js";
import { compileLatex } from "../../tools/compileLatex.js";
import { runLatexDiff } from "../../tools/latexDiff.js";
import {
  commitPaperVersion,
  generateGitLatexDiffFile,
  getPaperGitOverview,
  getPaperGitTextDiff,
  initPaperGitRepo,
  planGitCommit,
  restorePaperFromGitRevision,
  unstagePaperGitChanges,
} from "../gitVersion.js";
import { loadPaperProjectConfig } from "../configManager.js";
import { taskScheduler } from "../scheduler.js";

export async function compilationRoute({ req, res, url, active }: RouteContext) {
  // --- Compile LaTeX (Tracked in TaskScheduler) ---
  if (req.method === "POST" && url.pathname === "/api/compile") {
    const body = await readRequestBody(req);
    const requested = String(body.texFile ?? "");
    const pinned =
      body.currentFile === true
        ? undefined
        : loadPaperProjectConfig(active.paperDir, active.name).mainTexFile || active.mainTex;
    const rel = pinned || requested || entryFor(active.paperDir);
    const engine = (body.engine as "pdflatex" | "xelatex" | "lualatex") ?? "xelatex";
    const target = safeResolve(active.paperDir, rel);
    if (!target) {
      sendJson(res, 400, { success: false, errors: ["Invalid path"] });
      return;
    }
    const { promise } = taskScheduler.enqueue({
      kind: "compile",
      title: `编译 ${rel} (${engine})`,
      workspaceId: active.id,
      workspaceName: active.name,
      runner: async ({ signal }) => compileLatex({ signal, texFile: target, engine, useLatexmk: true }),
    });
    const result = await promise;
    sendJson(res, 200, result);
    return;
  }

  // --- Paper Git Version Management APIs ---
  if (req.method === "GET" && url.pathname === "/api/git/overview") {
    const overview = await getPaperGitOverview(active.paperDir, 80);
    sendJson(res, 200, { ok: true, overview });
    return;
  }

  if (req.method === "POST" && ["/api/git/init", "/api/git/commit"].includes(url.pathname)) {
    const body = await readRequestBody(req);
    const plan = await planGitCommit(active.paperDir);
    if (body.preview === true) return sendJson(res, 200, { ...plan, ok: true });
    if (body.planVersion !== plan.planVersion) throw new AppError(409, "请重新预览 Git 变更并确认");
    if (!plan.initialized && (url.pathname.endsWith("/init") || body.autoInitIfMissing === true)) {
      const init = await initPaperGitRepo(active.paperDir, plan.paths);
      return sendJson(res, 200, {
        ...init,
        message: "已初始化 Git 并记录论文基线",
        committed: !!init.initialCommitHash,
      });
    }
    if (url.pathname.endsWith("/init")) throw new AppError(409, "当前论文已经纳入 Git");
    const result = await commitPaperVersion({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      message: String(body.message ?? ""),
      tag: body.tag ? String(body.tag).trim() : undefined,
      files: plan.paths,
    });
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (req.method === "POST" && url.pathname === "/api/git/unstage") {
    await readRequestBody(req);
    const resUnstage = await unstagePaperGitChanges(active.paperDir);
    return sendJson(res, 200, resUnstage);
  }

  if (req.method === "POST" && url.pathname === "/api/git/text-diff") {
    const body = await readRequestBody(req);
    const baseRev = String(body.baseRev ?? "").trim();
    const targetRev = body.targetRev ? String(body.targetRev).trim() : "WORKTREE";
    const filePath = body.filePath ? String(body.filePath).trim() : undefined;
    const diffData = await getPaperGitTextDiff({
      paperDir: active.paperDir,
      baseRev,
      targetRev,
      filePath,
    });
    sendJson(res, 200, { ok: true, ...diffData });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/git/restore") {
    const body = await readRequestBody(req);
    const revision = String(body.revision ?? "").trim();
    const filePath = body.filePath ? String(body.filePath).trim() : undefined;
    if (!revision) {
      sendJson(res, 400, { error: "Missing Git revision" });
      return;
    }
    if (body.preview !== true && !body.planVersion) throw new AppError(400, "请先预览恢复范围");
    const resRestore = await restorePaperFromGitRevision({
      paperDir: active.paperDir,
      revision,
      filePath,
      includeAssets: body.includeAssets === true,
      preview: body.preview === true,
      planVersion: body.planVersion ? String(body.planVersion) : undefined,
    });
    sendJson(res, 200, { ok: true, ...resRestore });
    return;
  }

  // --- Generate LaTeX Diff & Compile (Git Historical Revision Diff OR File-to-File Diff) ---
  if (req.method === "POST" && url.pathname === "/api/diff") {
    const body = await readRequestBody(req);
    const mode = String(body.mode ?? (body.entryTex ? "git" : "files"));
    const outRel = String(body.outputTexFile ?? "paper_diff.tex");
    const engine = (body.engine as "pdflatex" | "xelatex" | "lualatex") ?? "xelatex";
    const outTarget = safeResolve(active.paperDir, outRel);
    if (!outTarget) {
      sendJson(res, 400, { success: false, message: "Invalid output diff path" });
      return;
    }

    const pdfTarget = safeResolve(active.paperDir, outRel.replace(/\.tex$/i, ".pdf"));
    if (!pdfTarget || (!existsSync(outTarget) && existsSync(pdfTarget))) {
      throw new AppError(409, "同名 PDF 已存在，请为差异稿选择新文件名");
    }

    if (mode === "git") {
      const entryTex = String(body.entryTex ?? "").trim();
      const baseRev = body.baseRev ? String(body.baseRev).trim() : undefined;
      const targetRev = body.targetRev ? String(body.targetRev).trim() : undefined;
      if (!entryTex) {
        sendJson(res, 400, { success: false, message: "请选择要生成对比的主 .tex 文件" });
        return;
      }

      const baseShort = baseRev ? baseRev.slice(0, 7) : "前一轮";
      const targetShort = !targetRev || targetRev === "WORKTREE" ? "当前工作区" : targetRev.slice(0, 7);

      const { promise } = taskScheduler.enqueue({
        kind: "diff",
        title: `Git 版本对比 (${baseShort} → ${targetShort})`,
        workspaceId: active.id,
        workspaceName: active.name,
        runner: async ({ signal }) => {
          const gitDiffRes = await generateGitLatexDiffFile({
            paperDir: active.paperDir,
            entryTex,
            baseRev,
            targetRev,
            outputTexFile: outRel,
            signal,
          });
          if (!gitDiffRes.success) {
            return {
              success: false,
              message: gitDiffRes.message,
              errors: [gitDiffRes.message],
            };
          }
          const entryAbs = safeResolve(active.paperDir, entryTex) || outTarget;
          const baseDir = path.dirname(entryAbs);
          const outDir = path.dirname(outTarget);
          const compileRes = await compileLatex({
            texFile: outTarget,
            ...(outDir !== baseDir ? { cwd: baseDir, outputDir: outDir } : {}),
            signal,
            engine,
            useLatexmk: true,
          });
          return {
            ...compileRes,
            baseRevUsed: gitDiffRes.baseRevUsed,
            diffMessage: gitDiffRes.message,
            targetRevUsed: gitDiffRes.targetRevUsed,
            diffTexFile: outRel,
            diffPdfFile: outRel.replace(/\.tex$/i, ".pdf"),
          };
        },
      });
      const out = await promise;
      sendJson(res, 200, out);
      return;
    }

    const oldRel = String(body.oldTexFile ?? "");
    const newRel = String(body.newTexFile ?? "");
    const oldTarget = safeResolve(active.paperDir, oldRel);
    const newTarget = safeResolve(active.paperDir, newRel);
    if (!oldTarget || !newTarget) {
      sendJson(res, 400, { success: false, message: "Invalid diff paths" });
      return;
    }

    const { promise } = taskScheduler.enqueue({
      kind: "diff",
      title: `文件红蓝对比 ${oldRel} → ${newRel}`,
      workspaceId: active.id,
      workspaceName: active.name,
      runner: async ({ signal }) => {
        const diffRes = await runLatexDiff({
          oldTexFile: oldTarget,
          newTexFile: newTarget,
          outputTexFile: outTarget,
          signal,
          flatten: true,
        });
        if (!diffRes.success) {
          return { success: false, message: diffRes.message, errors: [diffRes.message] };
        }
        const baseDir = path.dirname(newTarget);
        const outDir = path.dirname(outTarget);
        const compileRes = await compileLatex({
          signal,
          texFile: outTarget,
          ...(outDir !== baseDir ? { cwd: baseDir, outputDir: outDir } : {}),
          engine,
          useLatexmk: true,
        });
        return {
          ...compileRes,
          diffMessage: diffRes.message,
          diffTexFile: outRel,
          diffPdfFile: outRel.replace(/\.tex$/i, ".pdf"),
        };
      },
    });
    const out = await promise;
    sendJson(res, 200, out);
    return;
  }

  throw new AppError(404, "未知的工作台请求");
}
