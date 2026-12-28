import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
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
  cwd?: string;
  engine?: "pdflatex" | "xelatex" | "lualatex";
  useLatexmk?: boolean;
  isolated?: boolean;
  outputDir?: string;
  signal?: AbortSignal;
}

export interface MissingCharacterSummary {
  count: number;
  uniqueCount: number;
  glyphs: string[];
  fonts: string[];
  hasCjk: boolean;
  suggestion: string;
}

export interface CompileLatexResult {
  success: boolean;
  deliverable?: boolean;
  pdfPath: string | null;
  previousPdfPath?: string;
  incompletePdfPath?: string;
  sourceVersion?: string | null;
  generatedAt?: number;
  command: string;
  errors: string[];
  warnings: string[];
  missingCharacters?: MissingCharacterSummary;
  rawOutputTail: string;
}

function isCjkCodePoint(cp: number | undefined): boolean {
  return (
    cp !== undefined &&
    ((cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x20000 && cp <= 0x2fa1f))
  );
}

function parseLatexOutput(output: string): {
  errors: string[];
  warnings: string[];
  missingCharacters?: MissingCharacterSummary;
} {
  const lines = output.split(/\r?\n/);
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingGlyphs: string[] = [];
  const missingFonts: string[] = [];
  let missingCount = 0;
  let missingHasCjk = false;

  for (let i = 0; i < lines.length; i++) {
    let trimmed = lines[i].trim();
    if (!trimmed) continue;

    if (
      trimmed.startsWith("Missing character:") &&
      !trimmed.endsWith("!") &&
      i + 1 < lines.length &&
      lines[i + 1].trim() &&
      !/^(?:Missing character:|! |LaTeX |Package |Overfull |Underfull |\()/.test(lines[i + 1].trim())
    ) {
      trimmed += lines[++i].trim();
    }

    if (/^Missing character:\s+/i.test(trimmed)) {
      missingCount++;
      const m = trimmed.match(/^Missing character:\s*There is no\s+(.+?)\s+in font\s+(.+?)(?:!|$)/i);
      if (m) {
        const rawGlyph = m[1].trim();
        let glyph = rawGlyph;
        let cp: number | undefined;
        const uMatch = rawGlyph.match(/^(.+?)\s*\(U\+([0-9A-Fa-f]{4,6})\)$/);
        const caretMatch = rawGlyph.match(/^\^\^\^\^([0-9a-fA-F]{4})$/);
        if (uMatch) {
          glyph = uMatch[1].trim();
          cp = parseInt(uMatch[2], 16);
        } else if (caretMatch) {
          cp = parseInt(caretMatch[1], 16);
          glyph = String.fromCodePoint(cp);
        } else {
          cp = glyph.codePointAt(0);
        }
        if (isCjkCodePoint(cp) || Array.from(glyph).some((ch) => isCjkCodePoint(ch.codePointAt(0)))) {
          missingHasCjk = true;
        }
        if (glyph && !missingGlyphs.includes(glyph)) missingGlyphs.push(glyph);
        const cleanFont = m[2]
          .replace(/:mapping=[^;\s]+;?/g, "")
          .replace(/;$/, "")
          .replace(/^\[|\]$/g, "")
          .trim();
        if (cleanFont && !missingFonts.includes(cleanFont)) missingFonts.push(cleanFont);
      }
      continue;
    }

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

  let missingCharacters: MissingCharacterSummary | undefined;
  const dedupWarnings = [...new Set(warnings)].sort(
    (a, b) => Number(/undefined/i.test(b)) - Number(/undefined/i.test(a)),
  );

  if (missingCount > 0) {
    const suggestion = missingHasCjk
      ? "建议改用 XeLaTeX/LuaLaTeX 并加载 ctex 宏包（如 \\usepackage[UTF8]{ctex} 或 ctexart 文档类），或通过 xeCJK 指定本机中文字体；英文期刊模板请先确认是否允许中文字体包。"
      : "当前字体缺少上述字符或符号，建议检查字体配置、编码宏包或更换覆盖该 Unicode 字符集的字体。";
    const glyphSample =
      missingGlyphs.slice(0, 12).join("、") +
      (missingGlyphs.length > 12 ? ` 等 ${missingGlyphs.length} 种字符` : "");
    const fontSample = missingFonts.slice(0, 3).join("、") || "当前字体";
    const mergedWarning =
      `Missing character 缺字告警：共 ${missingCount} 处字符在字体 ${fontSample} 中缺失` +
      (missingGlyphs.length ? `（涉及 ${missingGlyphs.length} 种字符：${glyphSample}）` : "") +
      `，PDF 中将空白或显示替代符，不可直接交付。${suggestion}`;
    dedupWarnings.unshift(mergedWarning);
    missingCharacters = {
      count: missingCount,
      uniqueCount: missingGlyphs.length,
      glyphs: missingGlyphs,
      fonts: missingFonts,
      hasCjk: missingHasCjk,
      suggestion,
    };
  }

  return {
    errors: [...new Set(errors)].slice(0, 50),
    warnings: dedupWarnings.slice(0, 50),
    missingCharacters,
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
      deliverable: false,
      pdfPath: null,
      command: "",
      errors: [`File not found: ${resolvedTex}`],
      warnings: [],
      rawOutputTail: "",
    };
  }

  const cwd = input.cwd ? path.resolve(input.cwd) : path.dirname(resolvedTex);
  const baseName = path.basename(resolvedTex);
  const texArg = input.cwd ? path.relative(cwd, resolvedTex).replace(/\\/g, "/") : baseName;
  const stem = path.basename(resolvedTex, path.extname(resolvedTex));
  const engine = input.engine ?? "xelatex";
  if (
    !["xelatex", "pdflatex", "lualatex"].includes(engine) ||
    !/\.tex$/i.test(baseName) ||
    baseName.startsWith("-") ||
    texArg.startsWith("-")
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
    args.push(texArg);
  } else {
    cmd = engine;
    args = ["-recorder", "-interaction=nonstopmode", "-file-line-error", "-halt-on-error"];
    if (input.outputDir) {
      args.push(`-output-directory=${input.outputDir}`);
    }
    args.push(texArg);
  }

  const commandStr = `${cmd} ${args.join(" ")}`;
  const targetDir = input.outputDir ? path.resolve(cwd, input.outputDir) : cwd;
  if (input.outputDir) {
    mkdirSync(targetDir, { recursive: true });
  }
  const expectedPdf = path.join(targetDir, `${stem}.pdf`);

  const previous = existsSync(expectedPdf) ? statSync(expectedPdf).mtimeMs : undefined;
  const log = path.join(targetDir, stem + ".log");
  const diagnostics = (output: string) => {
    const parsed = parseLatexOutput(output);
    if (existsSync(log)) {
      const final = parseLatexOutput(readFileSync(log, "utf8"));
      parsed.warnings = final.warnings;
      parsed.missingCharacters = final.missingCharacters ?? parsed.missingCharacters;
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
    const { errors, warnings, missingCharacters } = diagnostics(combined);
    const pdfExists = existsSync(expectedPdf);

    if (fileVersion(resolvedTex) !== sourceVersion) errors.push("编译期间主文件发生变化，请重新编译");
    if (!pdfExists) errors.push("未生成 PDF，请查看编译日志");
    const success = pdfExists && errors.length === 0;
    const deliverable = success && !missingCharacters;
    return {
      success,
      deliverable,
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
      ...(missingCharacters ? { missingCharacters } : {}),
      rawOutputTail: combined.slice(-3000),
    };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const combined = `${e.stdout ?? ""}\n${e.stderr ?? ""}\n${e.message ?? ""}`;
    const { errors, warnings, missingCharacters } = diagnostics(combined);
    if (errors.length === 0 && e.message) {
      errors.push(e.message);
    }

    return {
      success: false,
      deliverable: false,
      pdfPath: null,
      sourceVersion,
      previousPdfPath:
        previous && existsSync(expectedPdf) && statSync(expectedPdf).mtimeMs === previous
          ? expectedPdf
          : undefined,
      command: commandStr,
      errors,
      warnings,
      ...(missingCharacters ? { missingCharacters } : {}),
      rawOutputTail: combined.slice(-3000),
    };
  }
}
