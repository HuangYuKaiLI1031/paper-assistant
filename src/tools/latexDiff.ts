import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { runTool } from "../lib/process.js";
import { fileVersion, publish, sameFile } from "../lib/files.js";

export interface LatexDiffInput {
  oldTexFile: string;
  newTexFile: string;
  outputTexFile: string;
  flatten?: boolean;
  signal?: AbortSignal;
}

export interface LatexDiffResult {
  success: boolean;
  outputTexFile: string;
  message: string;
  flattened?: boolean;
}

export async function runLatexDiff(input: LatexDiffInput): Promise<LatexDiffResult> {
  const oldPath = path.resolve(input.oldTexFile);
  const newPath = path.resolve(input.newTexFile);
  const outPath = path.resolve(input.outputTexFile);
  const useFlatten = input.flatten !== false;

  if (!existsSync(oldPath)) {
    return { success: false, outputTexFile: outPath, message: `Old file not found: ${oldPath}` };
  }
  if (!existsSync(newPath)) {
    return { success: false, outputTexFile: outPath, message: `New file not found: ${newPath}` };
  }

  if (!/\.tex$/i.test(outPath) || sameFile(oldPath, outPath) || sameFile(newPath, outPath)) {
    return { success: false, outputTexFile: outPath, message: "输出必须是独立的 .tex 文件，不能覆盖原稿" };
  }
  const before = fileVersion(outPath);
  if (
    before &&
    !/%DIF (?:PREAMBLE|LATEXDIFF)|%DIF [<>]/i.test(readFileSync(outPath, "utf8").slice(0, 32768))
  ) {
    return { success: false, outputTexFile: outPath, message: "输出位置已有其他文件，请更换文件名" };
  }
  const runOnce = async (flatten: boolean) => {
    const args = flatten
      ? ["--flatten", "--encoding=utf8", oldPath, newPath]
      : ["--encoding=utf8", oldPath, newPath];
    const { stdout } = await runTool("latexdiff", args, {
      cwd: path.dirname(newPath),
      maxBuffer: 25 * 1024 * 1024,
      timeout: 60_000,
      signal: input.signal,
    });
    return stdout;
  };

  try {
    let stdout = "";
    let flattened = useFlatten;
    try {
      stdout = await runOnce(useFlatten);
    } catch (firstErr) {
      if (useFlatten && !input.signal?.aborted) {
        flattened = false;
        stdout = await runOnce(false);
      } else {
        throw firstErr;
      }
    }
    input.signal?.throwIfAborted();
    publish([{ file: outPath, before, data: stdout }], "生成差异稿");
    return {
      success: true,
      flattened,
      outputTexFile: outPath,
      message:
        useFlatten && !flattened
          ? "展平失败，仅对比了主文件，子章节可能未包含"
          : `Generated diff LaTeX file at ${outPath}`,
    };
  } catch (err: unknown) {
    const e = err as { stderr?: string; message?: string };
    return {
      success: false,
      outputTexFile: outPath,
      message: `latexdiff failed: ${e.stderr || e.message || String(err)}`,
    };
  }
}
