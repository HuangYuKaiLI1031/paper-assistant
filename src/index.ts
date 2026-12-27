import path from "node:path";
import { pinFigure, planFigure, previewFigure, publishFigure } from "./tools/illustratorWorkflow.js";
import { validateScript } from "./tools/figureOperations.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { compileLatex } from "./tools/compileLatex.js";
import {
  captureIllustratorViaOrcaComputer,
  createPublicationArtboardInIllustrator,
  serialIllustrator,
  exportActiveArtboardPreviewPng,
  getIllustratorStatus,
  harmonizeIllustratorAcademicStyle,
  inspectIllustratorActiveDocument,
  JournalFigurePresetId,
  openFigureInIllustrator,
} from "./tools/illustratorBridge.js";
import { runLatexDiff } from "./tools/latexDiff.js";
import { searchArxiv } from "./tools/searchArxiv.js";
import { generateGitLatexDiffFile } from "./ui/gitVersion.js";
import { resolveOrcaCli } from "./ui/orcaAgent.js";

const server = new McpServer({
  name: "paper-assistant",
  version: "0.1.0",
});

server.tool(
  "compile_latex",
  "Compile a LaTeX (.tex) file using latexmk or a direct TeX engine and return structured errors, warnings, and the generated PDF path.",
  {
    texFile: z.string().describe("Path to the main .tex file to compile."),
    engine: z
      .enum(["pdflatex", "xelatex", "lualatex"])
      .optional()
      .describe("TeX engine to use (default: xelatex)."),
    useLatexmk: z
      .boolean()
      .optional()
      .describe("Whether to compile via latexmk for automatic multi-pass builds (default: true)."),
    outputDir: z
      .string()
      .optional()
      .describe("Optional output directory relative to the .tex file or absolute path."),
  },
  async (params) => {
    const result = await compileLatex(params);
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      isError: !result.success,
    };
  },
);

server.tool(
  "search_arxiv",
  "Search arXiv for real academic papers and return arXiv metadata and draft BibTeX entries for author verification.",
  {
    query: z.string().describe("Keywords, paper title, arXiv ID/URL, or a field query such as ti: or au:."),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(20)
      .optional()
      .describe("Maximum number of papers to return (default: 5)."),
  },
  async ({ query, maxResults }) => {
    const papers = await searchArxiv(query, maxResults ?? 5);
    return {
      content: [{ type: "text", text: JSON.stringify(papers, null, 2) }],
    };
  },
);

server.tool(
  "latex_diff",
  "Generate a marked-up latexdiff .tex file (with multi-file \\input flattening). Supports Git revision comparison (defaults to comparing against the previous Git round when paperDir + entryTex are provided) OR file-to-file comparison.",
  {
    paperDir: z
      .string()
      .optional()
      .describe("Paper directory for Git-based revision diffing (preferred over V1/V2 files)."),
    entryTex: z
      .string()
      .optional()
      .describe("Main .tex relative filename inside paperDir (e.g. 'main.tex') for Git diffing."),
    baseRev: z
      .string()
      .optional()
      .describe("Git base commit hash or tag (omit to automatically diff against the previous round)."),
    targetRev: z
      .string()
      .optional()
      .describe("Git target commit/tag or 'WORKTREE' (omit for smart default)."),
    oldTexFile: z.string().optional().describe("Legacy mode: path to original .tex file."),
    newTexFile: z.string().optional().describe("Legacy mode: path to revised .tex file."),
    outputTexFile: z.string().optional().describe("Output diff .tex path (default: 'paper_diff.tex')."),
  },
  async (params) => {
    if (params.paperDir && params.entryTex) {
      const gitDiff = await generateGitLatexDiffFile({
        paperDir: params.paperDir,
        entryTex: params.entryTex,
        baseRev: params.baseRev,
        targetRev: params.targetRev,
        outputTexFile: params.outputTexFile,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(gitDiff, null, 2) }],
        isError: !gitDiff.success,
      };
    }
    if (!params.oldTexFile || !params.newTexFile) {
      return {
        content: [
          {
            type: "text",
            text: "Provide either (paperDir + entryTex) for Git revision diff or (oldTexFile + newTexFile) for file diff.",
          },
        ],
        isError: true,
      };
    }
    const result = await runLatexDiff({
      oldTexFile: params.oldTexFile,
      newTexFile: params.newTexFile,
      outputTexFile: params.outputTexFile || "paper_diff.tex",
      flatten: true,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      isError: !result.success,
    };
  },
);

// User-owned Illustrator documents are never the execution target.
const previewFields = {
  publishPreviewId: z
    .string()
    .optional()
    .describe(
      "Pass a prior previewId only after reviewing its image and receiving user approval to publish a new copy.",
    ),
  approved: z.boolean().optional().describe("True only with explicit user approval of this exact preview."),
};
async function mcpFigure(
  tool: string,
  params: { publishPreviewId?: string; approved?: boolean; paperDir?: string },
  action: Parameters<typeof planFigure>[2],
) {
  if (params.publishPreviewId) return publishFigure(tool, params.publishPreviewId, params.approved === true);
  if (action.jsxCode) {
    validateScript(action.jsxCode);
    if (!server.server.getClientCapabilities()?.elicitation)
      throw Error("当前 MCP 客户端不支持交互确认，未执行高级 JSX。请在工作台审阅并确认脚本。");
  }
  const doc = await serialIllustrator(inspectIllustratorActiveDocument);
  if (!doc.fullPath) throw Error("请先选中已保存的矢量图稿");
  const root = params.paperDir ? path.resolve(params.paperDir) : path.dirname(doc.fullPath);
  const target = pinFigure(root, doc);
  if (action.jsxCode) {
    const response = await server.server.elicitInput({
      mode: "form",
      message:
        "请审阅完整脚本。JSX 有本机文件权限，副本不能隔离脚本。是否允许在此图稿副本上执行一次？\n" +
        target.file +
        "\n" +
        action.jsxCode,
      requestedSchema: {
        type: "object",
        properties: { execute: { type: "boolean", title: "已审阅并同意执行" } },
        required: ["execute"],
      },
    });
    if (response.action !== "accept" || response.content?.execute !== true)
      throw Error("未获执行确认，未运行任何修改脚本");
  }
  const plan = planFigure(tool, target, action, { ...params, paperDir: root });
  const preview = await previewFigure(tool, plan.planId, true);
  return {
    ...preview,
    requiresUserApproval: true,
    instructions:
      "Show the PNG preview and filenames to the user. Only after approval, call this same tool with publishPreviewId and approved=true.",
  };
}
// --- Adobe Illustrator Academic Vector Figure MCP Tools ---
server.tool(
  "illustrator_inspect",
  "Check Adobe Illustrator status, inspect the active vector figure (dimensions in pt/mm, layers, text items, fonts), and optionally capture a visual screenshot via Orca computer-use.",
  {
    launchIfClosed: z
      .boolean()
      .optional()
      .describe("Launch Adobe Illustrator if it is not currently running (default: false)."),
    includeVisualCapture: z
      .boolean()
      .optional()
      .describe(
        "Export an artboard preview PNG and capture the live Illustrator window via Orca computer-use.",
      ),
  },
  async ({ launchIfClosed, includeVisualCapture }) => {
    const status = await getIllustratorStatus(Boolean(launchIfClosed));
    let previewPngPath: string | undefined;
    let orcaWindowScreenshotPath: string | undefined;
    if (includeVisualCapture && status.running && status.activeDoc?.hasDocument) {
      const prev = await exportActiveArtboardPreviewPng().catch(() => null);
      previewPngPath = prev?.pngPath;
      const winShot = await captureIllustratorViaOrcaComputer(resolveOrcaCli());
      orcaWindowScreenshotPath = winShot.screenshotPath;
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ...status, previewPngPath, orcaWindowScreenshotPath }, null, 2),
        },
      ],
    };
  },
);

server.tool(
  "illustrator_create_figure",
  "Create a new publication-standard vector artboard (.ai) in Adobe Illustrator using Nature / IEEE / CVPR column presets and optional (a)(b)(c) multi-panel layout.",
  {
    saveAiPath: z
      .string()
      .describe("Absolute path where the new .ai file should be saved (e.g. '.../figures/framework.ai')."),
    preset: z
      .enum(["nature-single", "nature-double", "ieee-single", "ieee-double", "cvpr-double", "custom"])
      .optional()
      .describe("Journal column size preset (default: 'cvpr-double')."),
    widthMm: z.number().optional().describe("Custom artboard width in millimeters."),
    heightMm: z.number().optional().describe("Custom artboard height in millimeters."),
    subPanelsCols: z
      .number()
      .int()
      .min(0)
      .max(6)
      .optional()
      .describe("Optional number of (a)(b)(c) subfigure columns to scaffold."),
  },
  async (params) => {
    const created = await serialIllustrator(() =>
      createPublicationArtboardInIllustrator({
        saveAiAbsPath: params.saveAiPath,
        presetId: params.preset as JournalFigurePresetId | undefined,
        widthMm: params.widthMm,
        heightMm: params.heightMm,
        subPanelsCols: params.subPanelsCols,
      }),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(created, null, 2) }],
    };
  },
);

server.tool(
  "illustrator_open_file",
  "Open an existing .ai, .pdf, .svg, .eps, or .png figure directly in Adobe Illustrator for vector inspection or editing.",
  {
    filePath: z.string().describe("Path to the figure file to open in Adobe Illustrator."),
  },
  async ({ filePath }) => {
    const opened = await serialIllustrator(() => openFigureInIllustrator(filePath));
    return {
      content: [{ type: "text", text: JSON.stringify(opened, null, 2) }],
    };
  },
);

server.tool(
  "illustrator_harmonize_style",
  "Preview on a separate copy first, then publish with explicit user approval. Batch-unify all fonts and clamp font sizes to journal bounds (e.g. 7-10.5pt) while preserving original scientific colors by default (paletteId: 'none'), or optionally apply a colorblind-safe palette with locked series colors.",
  {
    ...previewFields,
    fontFamily: z
      .string()
      .optional()
      .describe("PostScript font family name (e.g. 'ArialMT', 'Helvetica', 'TimesNewRomanPSMT')."),
    minPt: z.number().optional().describe("Minimum allowed font size in pt (default: 7)."),
    maxPt: z.number().optional().describe("Maximum allowed font size in pt (default: 10.5)."),
    paletteId: z
      .enum(["none", "okabe-ito", "nature-slate", "ieee-classic"])
      .optional()
      .describe(
        "Optional academic color palette ('none' by default: unify fonts/sizes only and preserve all original colors).",
      ),
    lockedColors: z
      .array(z.string().max(40))
      .max(32)
      .optional()
      .describe(
        "Original hex colors (e.g. ['#0066BB']) whose data series must keep their exact original color when recoloring.",
      ),
    lockedSeriesNames: z
      .array(z.string().max(120))
      .max(32)
      .optional()
      .describe(
        "Legend or series labels (e.g. ['Ours', 'Baseline']) whose curves, bars, or markers must keep their original color.",
      ),
  },
  async (params) => {
    const res = await mcpFigure("style", params, {
      summary:
        params.paletteId && params.paletteId !== "none" ? "统一字体与指定配色" : "统一字体并保留原图科研配色",
      run: () => harmonizeIllustratorAcademicStyle(params),
    });
    return {
      content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
    };
  },
);

server.tool(
  "illustrator_run_jsx",
  "Request human approval before running advanced ES3 ExtendScript on an isolated Illustrator document copy. Scripts retain full host privileges. Preview first, publish only an approved new file.",
  {
    ...previewFields,
    jsxCode: z.string().max(128000).describe("ES3 ExtendScript function body, using the PA drawing SDK."),
  },
  async (params) => {
    const result = await mcpFigure("jsx", params, {
      summary: "高级脚本图稿副本",
      jsxCode: validateScript(params.jsxCode),
      advanced: true,
    });
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  },
);

server.tool(
  "illustrator_export_latex",
  "Preview first and publish a separate copy with explicit user approval. Export the active Illustrator figure as an editable .ai master + cropped vector .pdf + high-DPI .png inside the paper's figures/ directory and generate the ready-to-insert LaTeX figure environment.",
  {
    ...previewFields,
    paperDir: z.string().describe("Root directory of the LaTeX paper."),
    figureBaseName: z.string().describe("Base filename without extension (e.g. 'method_arch')."),
    subDir: z.string().optional().describe("Subdirectory under paperDir (default: 'figures')."),
    caption: z.string().optional().describe("LaTeX figure caption."),
    label: z.string().optional().describe("LaTeX figure label (e.g. 'fig:method_arch')."),
    doubleColumn: z.boolean().optional().describe("Use figure* two-column spanning environment."),
  },
  async (params) => {
    const exported = await mcpFigure("export", params, { summary: "导出图稿副本" });
    return {
      content: [{ type: "text", text: JSON.stringify(exported, null, 2) }],
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Failed to start paper-assistant MCP server:", err);
  process.exit(1);
});
