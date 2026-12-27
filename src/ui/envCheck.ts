import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { AppError, dataRoot, publish, resolveUnder, fileVersion } from "../lib/files.js";

export type CapabilityStatus = "ready" | "degraded" | "optional_missing" | "missing";

export interface CapabilityReportItem {
  id: "editing" | "tex_pdf" | "ai" | "git" | "plotting";
  title: string;
  status: CapabilityStatus;
  summary: string;
  detectedTools: string[];
  missingTools: string[];
  affectedFeatures: string[];
  unaffectedNote: string;
  remediation?: string;
}

export interface EnvironmentSelfCheckReport {
  checkedAt: number;
  platform: NodeJS.Platform;
  nodeVersion: string;
  canEditAndCompileOffline: boolean;
  popplerReady: boolean;
  orcaReady: boolean;
  capabilities: CapabilityReportItem[];
}

function defaultWhich(binary: string): boolean {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(cmd, [binary], {
    windowsHide: true,
    stdio: "ignore",
    timeout: 3500,
  });
  return res.status === 0;
}

function popplerRemediation(platform: NodeJS.Platform, missing: string[]): string {
  const list = missing.join("、");
  if (platform === "win32") {
    return `缺少 Poppler 组件（${list}）。修复方式：在终端执行 winget install oschwartz10612.Poppler（或 scoop install poppler / choco install poppler），将 Poppler 的 Library\\bin 目录加入系统 PATH 后重启工作台。`;
  }
  if (platform === "darwin") {
    return `缺少 Poppler 组件（${list}）。修复方式：执行 brew install poppler 后重启工作台。`;
  }
  return `缺少 Poppler 组件（${list}）。修复方式：执行 sudo apt install poppler-utils（或对应发行版包管理器安装 poppler-utils）后重启工作台。`;
}

function texRemediation(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return "未检测到 LaTeX 编译引擎。请安装 TeX Live（推荐，含 latexmk、xelatex、ctex）或 MiKTeX，并确保 bin 目录已在 PATH 中。";
  }
  if (platform === "darwin") {
    return "未检测到 LaTeX 编译引擎。请执行 brew install --cask mactex-no-gui 或安装 MacTeX / TeX Live。";
  }
  return "未检测到 LaTeX 编译引擎。请安装 texlive-full 或 texlive-xetex + latexmk + texlive-lang-chinese。";
}

export async function inspectEnvironmentCapabilities(options?: {
  paperDir?: string;
  which?: (bin: string) => boolean;
  checkOrca?: () => Promise<Array<{ id: string; name: string }>>;
}): Promise<EnvironmentSelfCheckReport> {
  const which = options?.which ?? defaultWhich;
  const platform = process.platform;

  const paperDirOk = options?.paperDir ? existsSync(options.paperDir) : true;
  const editingItem: CapabilityReportItem = {
    id: "editing",
    title: "本地编写与数据制表",
    status: paperDirOk ? "ready" : "degraded",
    summary: paperDirOk
      ? `Node.js ${process.version} 就绪，论文源码编辑、草稿保护、三线表生成与离线快照完全可用`
      : "当前绑定的论文目录不存在或尚未创建，请在论文库重新指定目录或一键创建示例",
    detectedTools: [`node (${process.version})`],
    missingTools: [],
    affectedFeatures: paperDirOk ? [] : ["当前工作区文件读写"],
    unaffectedNote: "本地编写不依赖联网、Orca 或 Adobe Illustrator。",
    remediation: paperDirOk ? undefined : "点击顶部「论文库」选择有效文件夹，或直接创建内置中英示例论文。",
  };

  const texBins = ["xelatex", "pdflatex", "latexmk"];
  const popplerBins = ["pdftotext", "pdftoppm", "pdfinfo", "pdfimages"];
  const foundTex = texBins.filter((b) => which(b));
  const missingTex = texBins.filter((b) => !foundTex.includes(b));
  const foundPoppler = popplerBins.filter((b) => which(b));
  const missingPoppler = popplerBins.filter((b) => !foundPoppler.includes(b));

  const hasAnyTexEngine = foundTex.includes("xelatex") || foundTex.includes("pdflatex");
  const popplerReady =
    foundPoppler.includes("pdftotext") &&
    foundPoppler.includes("pdftoppm") &&
    foundPoppler.includes("pdfinfo");

  let texStatus: CapabilityStatus = "ready";
  const texAffected: string[] = [];
  const texFixes: string[] = [];
  if (!hasAnyTexEngine) {
    texStatus = "missing";
    texAffected.push("LaTeX 编译生成 PDF", "中文 ctex / XeLaTeX 排版", "换刊模板隔离试编译");
    texFixes.push(texRemediation(platform));
  } else if (!foundTex.includes("xelatex")) {
    texStatus = "degraded";
    texAffected.push("XeLaTeX 中文编译（当前仅检测到 pdfLaTeX）");
    texFixes.push("建议安装完整 TeX Live 以启用 xelatex 与 ctex 中文排版。");
  }
  if (!popplerReady) {
    if (texStatus === "ready") texStatus = "degraded";
    texAffected.push(
      "交互式 PDF 划词与智能选句",
      "PDF 与 LaTeX 源稿双向定位",
      "PDF 页面上的 R1 审阅标记与真人黄标叠加",
      "参考库 PDF 文献全文提取与成稿分辨率检查",
    );
    texFixes.push(popplerRemediation(platform, missingPoppler));
  }

  const texPdfItem: CapabilityReportItem = {
    id: "tex_pdf",
    title: "LaTeX 编译与交互式 PDF (TeX + Poppler)",
    status: texStatus,
    summary:
      texStatus === "ready"
        ? `编译引擎（${foundTex.join(" / ")}）与 Poppler PDF 解析组件全部就绪`
        : !hasAnyTexEngine
          ? "未检测到 TeX 编译引擎，无法在本地把 .tex 编译为 PDF"
          : !popplerReady
            ? "LaTeX 编译可用，但缺少 Poppler 组件，交互式 PDF 选句与页内标记受限"
            : "部分编译辅助工具缺失",
    detectedTools: [...foundTex, ...foundPoppler],
    missingTools: [...missingTex, ...missingPoppler],
    affectedFeatures: texAffected,
    unaffectedNote: hasAnyTexEngine
      ? "即使缺少 Poppler，LaTeX 编译输出 PDF 与「原生视图」PDF 预览仍可正常使用。"
      : "即使未安装 TeX，源码编辑、反向提纲、缩写检查与三线表代码生成仍可使用。",
    remediation: texFixes.length ? texFixes.join(" ") : undefined,
  };

  let agents: Array<{ id: string; name: string }> = [];
  if (options?.checkOrca) {
    agents = await options.checkOrca().catch(() => []);
  }
  const orcaReady = agents.length > 0;
  const aiItem: CapabilityReportItem = {
    id: "ai",
    title: "AI 审阅、润色与翻译 (Orca Agent)",
    status: orcaReady ? "ready" : "optional_missing",
    summary: orcaReady
      ? `已连接 Orca 多智能体运行时（可用 Agent：${agents.map((a) => a.name || a.id).join("、")}）`
      : "未检测到活跃的 Orca Agent，当前处于纯本地离线写作与编译模式",
    detectedTools: agents.map((a) => a.id),
    missingTools: orcaReady ? [] : ["orca"],
    affectedFeatures: orcaReady
      ? []
      : ["划词极速翻译", "局部多方案润色", "全文审阅与多轮迭代", "AI 自然语言绘图"],
    unaffectedNote:
      "没有 Orca 时，打开项目、新建中英示例、LaTeX 编辑与编译、PDF 阅读、数据制表与 Git 版本管理均完全可用。",
    remediation: orcaReady
      ? undefined
      : "如需启用 AI 审阅与润色，请启动本机 Orca 客户端并登录任一模型 Agent，随后点助手栏右上角「刷新」。",
  };

  const hasGit = which("git");
  const hasLatexdiff = which("latexdiff");
  const gitAffected: string[] = [];
  const gitFixes: string[] = [];
  if (!hasGit) {
    gitAffected.push("论文历史版本时间线与安全回退", "基于 Git 历史节点的修订对比");
    gitFixes.push(
      platform === "win32"
        ? "安装 Git for Windows（winget install Git.Git）并重启工作台。"
        : "安装 git 命令行工具（brew install git 或 apt install git）。",
    );
  }
  if (!hasLatexdiff) {
    gitAffected.push("生成红蓝修订高亮对比 PDF (latexdiff)");
    gitFixes.push("在 TeX Live 中执行 tlmgr install latexdiff（并确保系统已安装 Perl）。");
  }
  const gitItem: CapabilityReportItem = {
    id: "git",
    title: "版本时间线与修订对比 (Git + latexdiff)",
    status: hasGit && hasLatexdiff ? "ready" : hasGit ? "degraded" : "optional_missing",
    summary:
      hasGit && hasLatexdiff
        ? "Git 版本管理与 latexdiff 红蓝对比均已就绪"
        : hasGit
          ? "Git 版本时间线可用，缺少 latexdiff（仍可使用内置 \\parev 颜色高亮）"
          : "未检测到 Git，历史版本时间线暂不可用（本地自动文件备份仍正常工作）",
    detectedTools: [hasGit ? "git" : "", hasLatexdiff ? "latexdiff" : ""].filter(Boolean),
    missingTools: [!hasGit ? "git" : "", !hasLatexdiff ? "latexdiff" : ""].filter(Boolean),
    affectedFeatures: gitAffected,
    unaffectedNote: "每次批量改稿与换刊都会在本地保留独立文件备份，不依赖 Git 也可一键撤销最近一批修改。",
    remediation: gitFixes.length ? gitFixes.join(" ") : undefined,
  };

  const bridgeSupported = platform === "win32" || platform === "darwin";
  const plottingItem: CapabilityReportItem = {
    id: "plotting",
    title: "科研矢量绘图联动 (Adobe Illustrator)",
    status: bridgeSupported ? "ready" : "optional_missing",
    summary: bridgeSupported
      ? "当前系统支持 Illustrator 脚本桥接（按需在「插图」页点击连接检测本机 Illustrator 实例）"
      : "当前系统不支持 Illustrator COM/AppleScript 桥接，使用本地插图预览与圈选批注模式",
    detectedTools: bridgeSupported ? [platform === "win32" ? "Windows COM Bridge" : "macOS AppleScript"] : [],
    missingTools: bridgeSupported ? [] : ["Illustrator Bridge"],
    affectedFeatures: bridgeSupported ? [] : ["Illustrator 原生画板实时控制"],
    unaffectedNote: "不安装 Adobe Illustrator 也可正常预览论文插图、全屏放大圈选批注、插入三线表并编译 PDF。",
  };

  return {
    checkedAt: Date.now(),
    platform,
    nodeVersion: process.version,
    canEditAndCompileOffline: paperDirOk && hasAnyTexEngine,
    popplerReady,
    orcaReady,
    capabilities: [editingItem, texPdfItem, aiItem, gitItem, plottingItem],
  };
}

export function buildStarterProjectFiles(lang: "en" | "zh"): Record<string, string> {
  if (lang === "zh") {
    return {
      "main.tex": [
        "\\documentclass[11pt]{article}",
        "\\usepackage[UTF8,fontset=fandol]{ctex}",
        "\\usepackage{amsmath,amssymb,graphicx,booktabs,geometry,hyperref}",
        "\\geometry{a4paper,margin=2.4cm}",
        "",
        "\\title{面向医学影像分析的可验证论文写作工作流示例}",
        "\\author{示例作者 \\quad 科研方法实验室}",
        "\\date{\\today}",
        "",
        "\\begin{document}",
        "\\maketitle",
        "",
        "\\begin{abstract}",
        "本文演示一套离线可编辑、可编译的中英混排科研论文最小示例。即便在未启动外部 AI 服务的环境下，作者依然可以完成章节组织、三线表生成、公式排版与 XeLaTeX 编译预览。实验示例表明，结构化核对流程在合成基准上取得了 0.942 的宏平均 AUC。",
        "\\end{abstract}",
        "",
        "\\section{引言}\\label{sec:intro}",
        "高质量科研写作不仅要求表达准确，还需要确保摘要主张、正文段落与实验数据表格保持一致~\\cite{he2016deep}。现有写作流程往往缺乏对实验数值和引用状态的本地一致性核对（研究空缺）。",
        "",
        "针对上述问题，本文展示一种轻量化的本地 LaTeX 论文工程结构（核心主张），在第~\\ref{sec:method} 节给出方法符号定义，并在表~\\ref{tab:results} 中汇报合成消融数据。",
        "",
        "\\input{sections/method}",
        "",
        "\\section{实验结果与局限}\\label{sec:results}",
        "表~\\ref{tab:results} 对比了基线方法与完整核对流程的合成指标。完整流程将 AUC 从 0.885 提升至 0.942，同时保持较低延迟。",
        "",
        "\\begin{table}[htbp]",
        "  \\centering",
        "  \\caption{合成基准上的定量结果对比}",
        "  \\label{tab:results}",
        "  \\begin{tabular}{lcc}",
        "    \\toprule",
        "    方法 & AUC $\\uparrow$ & 耗时 (ms) $\\downarrow$ \\\\",
        "    \\midrule",
        "    Baseline & 0.885 & 18.4 \\\\",
        "    Proposed Workflow & \\textbf{0.942} & \\textbf{12.6} \\\\",
        "    \\bottomrule",
        "  \\end{tabular}",
        "\\end{table}",
        "",
        "本研究的局限在于当前仅使用小型合成数据进行排版功能演示，后续可扩展至多中心真实数据集。",
        "",
        "\\bibliographystyle{unsrt}",
        "\\bibliography{refs}",
        "\\end{document}",
        "",
      ].join("\n"),
      "sections/method.tex": [
        "\\section{方法概述}\\label{sec:method}",
        "设输入样本集合为 $\\mathcal{D} = \\{(x_i, y_i)\\}_{i=1}^{N}$，模型预测概率记为 $\\hat{y}_i = f_{\\theta}(x_i)$。我们采用交叉熵损失函数（Cross-Entropy Loss, CEL）进行优化：",
        "\\begin{equation}\\label{eq:loss}",
        "  \\mathcal{L}(\\theta) = -\\frac{1}{N}\\sum_{i=1}^{N} \\bigl(y_i \\log \\hat{y}_i + (1 - y_i)\\log(1 - \\hat{y}_i)\\bigr).",
        "\\end{equation}",
        "在后续推理中，CEL 与表~\\ref{tab:results} 中的评价指标共同用于监控收敛稳定性。",
        "",
      ].join("\n"),
      "refs.bib": [
        "@inproceedings{he2016deep,",
        "  title={Deep Residual Learning for Image Recognition},",
        "  author={He, Kaiming and Zhang, Xiangyu and Ren, Shaoqing and Sun, Jian},",
        "  booktitle={Proceedings of the IEEE Conference on Computer Vision and Pattern Recognition},",
        "  pages={770--778},",
        "  year={2016}",
        "}",
        "",
      ].join("\n"),
      "data/results.csv": [
        "Method,AUC,Time (ms)",
        "Baseline,0.885,18.4",
        "Proposed Workflow,0.942,12.6",
        "",
      ].join("\n"),
    };
  }

  return {
    "main.tex": [
      "\\documentclass[11pt]{article}",
      "\\usepackage{amsmath,amssymb,graphicx,booktabs,geometry,hyperref}",
      "\\geometry{margin=1in}",
      "",
      "\\title{Reproducible Manuscript Authoring with Local Evidence Checks}",
      "\\author{Example Author \\\\ Department of Computational Science}",
      "\\date{\\today}",
      "",
      "\\begin{document}",
      "\\maketitle",
      "",
      "\\begin{abstract}",
      "We present a self-contained English LaTeX starter manuscript that compiles locally without requiring an external AI service. Across our synthetic benchmark, the verified authoring workflow reaches an AUC of 0.948 while reducing formatting revision time.",
      "\\end{abstract}",
      "",
      "\\section{Introduction}\\label{sec:intro}",
      "Modern scientific manuscripts combine prose, mathematical notation, and tabular experimental evidence~\\cite{vaswani2017attention}. However, manual synchronization across tables and text frequently introduces silent inconsistencies (research gap).",
      "",
      "In this starter template, we demonstrate a clean multi-file project layout (main claim), formalize our objective in Section~\\ref{sec:method}, and summarize quantitative evidence in Table~\\ref{tab:ablation}.",
      "",
      "\\input{sections/method}",
      "",
      "\\section{Results and Limitations}\\label{sec:results}",
      "As shown in Table~\\ref{tab:ablation}, the structured verification pipeline improves macro AUC from 0.891 to 0.948 compared with the unverified baseline.",
      "",
      "\\begin{table}[htbp]",
      "  \\centering",
      "  \\caption{Quantitative comparison on the synthetic benchmark.}",
      "  \\label{tab:ablation}",
      "  \\begin{tabular}{lcc}",
      "    \\toprule",
      "    Method & AUC $\\uparrow$ & Latency (ms) $\\downarrow$ \\\\",
      "    \\midrule",
      "    Baseline & 0.891 & 16.2 \\\\",
      "    Verified Workflow & \\textbf{0.948} & \\textbf{11.4} \\\\",
      "    \\bottomrule",
      "  \\end{tabular}",
      "\\end{table}",
      "",
      "A limitation of this example is that all reported numbers are synthetic fixtures intended solely for verifying local LaTeX compilation and table tools.",
      "",
      "\\bibliographystyle{unsrt}",
      "\\bibliography{refs}",
      "\\end{document}",
      "",
    ].join("\n"),
    "sections/method.tex": [
      "\\section{Methodology}\\label{sec:method}",
      "Given $N$ paired observations $\\{(x_i, y_i)\\}_{i=1}^{N}$, we optimize a regularized Empirical Risk Minimization (ERM) objective:",
      "\\begin{equation}\\label{eq:erm}",
      "  \\min_{\\theta} \\frac{1}{N} \\sum_{i=1}^{N} \\ell\\bigl(f_{\\theta}(x_i), y_i\\bigr) + \\lambda \\lVert \\theta \\rVert_2^2.",
      "\\end{equation}",
      "ERM provides a deterministic baseline for evaluating downstream reporting consistency in Table~\\ref{tab:ablation}.",
      "",
    ].join("\n"),
    "refs.bib": [
      "@inproceedings{vaswani2017attention,",
      "  title={Attention Is All You Need},",
      "  author={Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob and Jones, Llion and Gomez, Aidan N and Kaiser, Lukasz and Polosukhin, Illia},",
      "  booktitle={Advances in Neural Information Processing Systems},",
      "  volume={30},",
      "  year={2017}",
      "}",
      "",
    ].join("\n"),
    "data/ablation.csv": [
      "Method,AUC,Latency (ms)",
      "Baseline,0.891,16.2",
      "Verified Workflow,0.948,11.4",
      "",
    ].join("\n"),
  };
}

export function populateStarterFilesInDir(params: {
  lang: "en" | "zh";
  paperDir?: string;
  createDedicatedWorkspaceDir?: boolean;
}): {
  paperDir: string;
  createdFiles: string[];
  recommendedEngine: "xelatex" | "pdflatex";
  workspaceName: string;
} {
  const filesMap = buildStarterProjectFiles(params.lang);
  let targetDir: string;
  if (params.createDedicatedWorkspaceDir || !params.paperDir) {
    const baseRoot = path.join(dataRoot, "examples");
    mkdirSync(baseRoot, { recursive: true });
    const slug = params.lang === "zh" ? "starter-zh" : "starter-en";
    let candidate = path.join(baseRoot, slug);
    let idx = 2;
    while (existsSync(candidate) && readdirSync(candidate).length > 0) {
      candidate = path.join(baseRoot, `${slug}-${idx++}`);
    }
    mkdirSync(candidate, { recursive: true });
    targetDir = candidate;
  } else {
    targetDir = path.resolve(params.paperDir);
    mkdirSync(targetDir, { recursive: true });
  }

  const conflicts: string[] = [];
  for (const rel of Object.keys(filesMap)) {
    const abs = resolveUnder(targetDir, rel);
    if (existsSync(abs)) conflicts.push(rel);
  }
  if (conflicts.length) {
    throw new AppError(
      409,
      `当前目录已存在同名文件（${conflicts.join("、")}），为保护既有稿件未覆盖；可选择「新建独立示例项目」。`,
    );
  }

  const edits = Object.entries(filesMap).map(([rel, content]) => {
    const abs = resolveUnder(targetDir, rel);
    return { file: abs, before: fileVersion(abs), data: content };
  });
  publish(edits, params.lang === "zh" ? "初始化中文科研示例论文" : "初始化英文科研示例论文", {
    paperDir: targetDir,
  });

  return {
    paperDir: targetDir,
    createdFiles: Object.keys(filesMap),
    recommendedEngine: params.lang === "zh" ? "xelatex" : "pdflatex",
    workspaceName: params.lang === "zh" ? "中文科研论文示例 (XeLaTeX)" : "English Starter Paper",
  };
}
