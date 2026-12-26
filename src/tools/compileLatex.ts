import { randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  statSync,
  lstatSync,
  copyFileSync,
  constants,
  renameSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import path from "node:path";
import { runTool } from "../lib/process.js";
import { acquireFileLocks, AppError, fileVersion, sameFile } from "../lib/files.js";
import { taskScheduler } from "../ui/scheduler.js";

export interface CompileLatexInput {
  texFile: string;
  engine?: "pdflatex" | "xelatex" | "lualatex";
  useLatexmk?: boolean;
  isolated?: boolean;
  outputDir?: string;
  signal?: AbortSignal;
}

export interface CompileLatexResult {
  success: boolean;
  pdfPath: string | null;
  previousPdfPath?: string;
  incompletePdfPath?: string;
  sourceVersion?: string | null;
  generatedAt?: number;
  command: string;
  errors: string[];
  warnings: string[];
  rawOutputTail: string;
}

function parseLatexOutput(output: string): { errors: string[]; warnings: string[] } {
  const lines = output.split(/\r?\n/);
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // file:line: error format (from -file-line-error) or standard ! error
    if (/^.+:\d+:\s+/.test(trimmed) || trimmed.startsWith("! ")) {
      errors.push(trimmed);
    } else if (
      trimmed.includes("LaTeX Warning:") ||
      (trimmed.includes("Package ") && trimmed.includes("Warning:")) ||
      trimmed.includes("Overfull \\hbox") ||
      trimmed.includes("Underfull \\hbox")
    ) {
      warnings.push(trimmed);
    }
  }

  return {
    errors: [...new Set(errors)].slice(0, 50),
    warnings: [...new Set(warnings)]
      .sort((a, b) => Number(/undefined/i.test(b)) - Number(/undefined/i.test(a)))
      .slice(0, 50),
  };
}

export async function compileLatex(input: CompileLatexInput): Promise<CompileLatexResult> {
  const key = path.resolve(path.dirname(input.texFile), input.outputDir || ".", path.basename(input.texFile));
  const release = await taskScheduler.acquireSessionLock(
    "compile:" + (process.platform === "win32" ? key.toLowerCase() : key),
    input.signal,
  );
  try {
    const pdf = key.replace(/\.tex$/i, ".pdf");
    if (pdf === key) throw new AppError(400, "请选择 TeX 文稿");
    const unlock = acquireFileLocks([pdf]);
    try {
      return await keepPreviousPdf(input, pdf);
    } finally {
      unlock();
    }
  } finally {
    release();
  }
}

async function keepPreviousPdf(input: CompileLatexInput, pdf: string) {
  const info = lstatSync(pdf, { throwIfNoEntry: false });
  if (!info) {
    const result = await runCompile(input);
    // TeX can ship earlier pages before it encounters an error. Keep any partial
    // output recoverable, but do not let the file list pick it as a valid preview.
    if (!result.success && result.command && lstatSync(pdf, { throwIfNoEntry: false })?.isFile()) {
      const partial = path.join(path.dirname(pdf), ".pa-failed-" + randomUUID() + ".tmp");
      renameSync(pdf, partial);
      result.incompletePdfPath = partial;
      result.warnings.push("本轮未完成的 PDF 已单独保留在 " + partial);
    }
    return result;
  }
  if (!info.isFile() || info.nlink > 1 || sameFile(input.texFile, pdf))
    throw new AppError(409, "编译目标需要是独立 PDF 文件");
  const saved = path.join(path.dirname(pdf), ".pa-" + randomUUID() + ".tmp");
  copyFileSync(pdf, saved, constants.COPYFILE_EXCL);
  let succeeded = false;
  try {
    const result = await runCompile(input);
    succeeded = result.success;
    if (!succeeded) result.previousPdfPath = pdf;
    return result;
  } finally {
    if (!succeeded && fileVersion(pdf) !== fileVersion(saved)) {
      try {
        utimesSync(saved, info.atime, info.mtime);
        renameSync(saved, pdf);
      } catch {
        throw new AppError(409, "无法恢复上次的 PDF，备份仍在 " + saved);
      }
    } else unlinkSync(saved);
  }
}

async function runCompile(input: CompileLatexInput): Promise<CompileLatexResult> {
  const resolvedTex = path.resolve(input.texFile);
  if (!existsSync(resolvedTex)) {
    return {
      success: false,
      pdfPath: null,
      command: "",
      errors: [`File not found: ${resolvedTex}`],
      warnings: [],
      rawOutputTail: "",
    };
  }

  const cwd = path.dirname(resolvedTex);
  const baseName = path.basename(resolvedTex);
  const stem = path.basename(resolvedTex, path.extname(resolvedTex));
  const engine = input.engine ?? "xelatex";
  if (
    !["xelatex", "pdflatex", "lualatex"].includes(engine) ||
    !/\.tex$/i.test(baseName) ||
    baseName.startsWith("-")
  )
    throw new Error("无效的 TeX 引擎或文件名");
  const sourceVersion = fileVersion(resolvedTex);
  const useLatexmk = input.useLatexmk ?? true;

  let cmd: string;
  let args: string[];

  if (useLatexmk) {
    cmd = "latexmk";
    const engineFlag = engine === "xelatex" ? "-xelatex" : engine === "lualatex" ? "-lualatex" : "-pdf";
    args = [
      ...(input.isolated ? ["-norc", "-latexoption=-no-shell-escape"] : []),
      "-recorder",
      engineFlag,
      "-interaction=nonstopmode",
      "-file-line-error",
      "-halt-on-error",
    ];
    if (input.outputDir) {
      args.push(`-outdir=${input.outputDir}`);
    }
    args.push(baseName);
  } else {
    cmd = engine;
    args = ["-recorder", "-interaction=nonstopmode", "-file-line-error", "-halt-on-error"];
    if (input.outputDir) {
      args.push(`-output-directory=${input.outputDir}`);
    }
    args.push(baseName);
  }

  const commandStr = `${cmd} ${args.join(" ")}`;
  const targetDir = input.outputDir ? path.resolve(cwd, input.outputDir) : cwd;
  const expectedPdf = path.join(targetDir, `${stem}.pdf`);

  const previous = existsSync(expectedPdf) ? statSync(expectedPdf).mtimeMs : undefined;
  const log = path.join(targetDir, stem + ".log");
  const diagnostics = (output: string) => {
    const parsed = parseLatexOutput(output);
    if (existsSync(log)) {
      const final = parseLatexOutput(readFileSync(log, "utf8"));
      parsed.warnings = final.warnings;
      parsed.errors = [...new Set([...parsed.errors, ...final.errors])].slice(0, 50);
    }
    return parsed;
  };
  try {
    const { stdout, stderr } = await runTool(cmd, args, {
      signal: input.signal,
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      timeout: 120_000,
    });
    const combined = `${stdout}\n${stderr}`;
    const { errors, warnings } = diagnostics(combined);
    const pdfExists = existsSync(expectedPdf);

    if (fileVersion(resolvedTex) !== sourceVersion) errors.push("编译期间主文件发生变化，请重新编译");
    if (!pdfExists) errors.push("未生成 PDF，请查看编译日志");
    const success = pdfExists && errors.length === 0;
    return {
      success,
      sourceVersion,
      generatedAt: success ? statSync(expectedPdf).mtimeMs : undefined,
      pdfPath: success ? expectedPdf : null,
      previousPdfPath:
        !success && previous && pdfExists && statSync(expectedPdf).mtimeMs === previous
          ? expectedPdf
          : undefined,
      command: commandStr,
      errors,
      warnings,
      rawOutputTail: combined.slice(-3000),
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`;
    const { errors, warnings } = diagnostics(combined);
    if (errors.length === 0 && e.message) {
      errors.push(e.message);
    }

    return {
      success: false,
      pdfPath: null,
      sourceVersion,
      previousPdfPath:
        previous && existsSync(expectedPdf) && statSync(expectedPdf).mtimeMs === previous
          ? expectedPdf
          : undefined,
      command: commandStr,
      errors,
      warnings,
      rawOutputTail: combined.slice(-3000),
    };
  }
}
