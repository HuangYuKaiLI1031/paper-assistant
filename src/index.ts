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
  "Compile a LaTeX (.tex) file via latexmk or a direct TeX engine; returns PDF path, errors, warnings, and missing-glyph diagnostics.",
  {
    texFile: z.string().describe("Main .tex file path."),
    engine: z.enum(["pdflatex", "xelatex", "lualatex"]).optional().describe("TeX engine (default: xelatex)."),
    useLatexmk: z.boolean().optional().describe("Use latexmk multi-pass build (default: true)."),
    outputDir: z.string().optional().describe("Optional output directory."),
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
  "Search arXiv for real papers and return verified metadata plus draft BibTeX entries.",
  {
    query: z.string().describe("Keywords, title, arXiv ID/URL, or ti:/au: query."),
    maxResults: z.number().int().min(1).max(20).optional().describe("Max results (default: 5)."),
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
  "Generate a flattened latexdiff .tex file from Git revisions (paperDir + entryTex) or two .tex files (oldTexFile + newTexFile).",
  {
    paperDir: z.string().optional().describe("Paper directory for Git revision diff."),
    entryTex: z.string().optional().describe("Entry .tex relative path inside paperDir."),
    baseRev: z.string().optional().describe("Base Git commit/tag (omit for previous round)."),
    targetRev: z.string().optional().describe("Target Git commit/tag or 'WORKTREE'."),
    oldTexFile: z.string().optional().describe("File-diff mode: old .tex path."),
    newTexFile: z.string().optional().describe("File-diff mode: new .tex path."),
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
    .describe("Preview ID to publish after user inspects the PNG preview and approves."),
  approved: z.boolean().optional().describe("True only after explicit user approval of this preview."),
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
  "Inspect Adobe Illustrator status, active artboard dimensions/layers/fonts, and optional PNG/window screenshot.",
  {
    launchIfClosed: z.boolean().optional().describe("Launch Illustrator if closed (default: false)."),
    includeVisualCapture: z
      .boolean()
      .optional()
      .describe("Export artboard preview PNG and Orca window screenshot."),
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
  "Create a publication vector artboard (.ai) in Illustrator with Nature/IEEE/CVPR column presets and optional (a)(b)(c) panels.",
  {
    saveAiPath: z.string().describe("Absolute .ai save path."),
    preset: z
      .enum(["nature-single", "nature-double", "ieee-single", "ieee-double", "cvpr-double", "custom"])
      .optional()
      .describe("Column preset (default: 'cvpr-double')."),
    widthMm: z.number().optional().describe("Custom width (mm)."),
    heightMm: z.number().optional().describe("Custom height (mm)."),
    subPanelsCols: z.number().int().min(0).max(6).optional().describe("Subfigure panel columns (0-6)."),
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
  "Open a .ai, .pdf, .svg, .eps, or .png figure in Adobe Illustrator.",
  {
    filePath: z.string().describe("Figure file path."),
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
  "Preview on an isolated copy (publish only after approval): unify fonts and clamp sizes (7-10.5pt) while preserving scientific colors by default ('none'), or apply a colorblind-safe palette with locked series.",
  {
    ...previewFields,
    fontFamily: z
      .string()
      .optional()
      .describe("PostScript font (e.g. 'ArialMT', 'Helvetica', 'TimesNewRomanPSMT')."),
    minPt: z.number().optional().describe("Min font pt (default: 7)."),
    maxPt: z.number().optional().describe("Max font pt (default: 10.5)."),
    paletteId: z
      .enum(["none", "okabe-ito", "nature-slate", "ieee-classic"])
      .optional()
      .describe("Palette ('none' default preserves original colors)."),
    lockedColors: z
      .array(z.string().max(40))
      .max(32)
      .optional()
      .describe("Hex colors to keep unchanged when recoloring."),
    lockedSeriesNames: z
      .array(z.string().max(120))
      .max(32)
      .optional()
      .describe("Legend/series names (e.g. ['Ours']) to keep unchanged."),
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
  "Run elicited ES3 ExtendScript (with PA SDK) on an isolated figure copy; preview PNG first, publish only after user approval.",
  {
    ...previewFields,
    jsxCode: z.string().max(128000).describe("ES3 ExtendScript body using PA SDK."),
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
  "Preview first, publish after approval: export active figure as .ai + cropped vector .pdf + .png under figures/ and return LaTeX figure snippet.",
  {
    ...previewFields,
    paperDir: z.string().describe("Paper root directory."),
    figureBaseName: z.string().describe("Base filename without extension."),
    subDir: z.string().optional().describe("Target subdirectory (default: 'figures')."),
    caption: z.string().optional().describe("Figure caption."),
    label: z.string().optional().describe("Figure label (e.g. 'fig:arch')."),
    doubleColumn: z.boolean().optional().describe("Use figure* two-column float."),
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
