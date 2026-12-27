import { bindings, globalConfig, journal, journals, localConfig } from "./contracts.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import {
  AppError,
  type Edit,
  publish,
  versionOf,
  fileVersion,
  dataRoot,
  resolveUnder,
  writeJson,
  withFileLocks,
} from "../lib/files.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Keep checked-in defaults read-only. Existing installations are readable until the first local save.
export const PLUGIN_ROOT_DIR = path.resolve(__dirname, "..", "..");
export const PLUGIN_CONFIG_DIR = path.join(dataRoot, "config");
export const PLUGIN_TEMPLATES_DIR = path.join(dataRoot, "templates");

const GLOBAL_SETTINGS_FILE = path.join(PLUGIN_CONFIG_DIR, "global-settings.json");
const JOURNALS_CATALOG_FILE = path.join(PLUGIN_CONFIG_DIR, "journals-catalog.json");
export const PAPER_BINDINGS_FILE = path.join(PLUGIN_CONFIG_DIR, "paper-bindings.json");

function settingsSource(file: string) {
  return existsSync(file) ? file : path.join(PLUGIN_ROOT_DIR, "config", path.basename(file));
}

export type TaskRoleId =
  "translate" | "suggest" | "batch_annotate" | "full_review" | "illustrator" | "corpus_analysis" | "chat";

export interface TaskRoleMeta {
  id: TaskRoleId;
  label: string;
  shortLabel: string;
  description: string;
  recommendedTier: "flash" | "balanced" | "deep";
}

export const TASK_ROLE_METAS: TaskRoleMeta[] = [
  {
    id: "translate",
    label: "① 划词极速翻译",
    shortLabel: "翻译",
    description: "PDF/Markdown 划词中英学术直译（推荐最低档极速模型 + 不思考 off）",
    recommendedTier: "flash",
  },
  {
    id: "suggest",
    label: "② 局部改写与多方案建议",
    shortLabel: "局部建议",
    description: "选中词句给出 3 套学术润色选项或即时修改（推荐中档均衡模型 + 低/中思考）",
    recommendedTier: "balanced",
  },
  {
    id: "batch_annotate",
    label: "③ 批量批注统一改写",
    shortLabel: "批量批注",
    description: "多处暂存批注一次性联动生成修改方案（推荐中高档模型 + 中等思考）",
    recommendedTier: "balanced",
  },
  {
    id: "full_review",
    label: "④ 全文审阅与多轮迭代",
    shortLabel: "全文审阅",
    description: "通读全文挑刺、审稿人视角逻辑推敲与多轮批注迭代（推荐主力推理模型 + 高思考）",
    recommendedTier: "deep",
  },
  {
    id: "illustrator",
    label: "⑤ 科研插图绘制与圈选改图",
    shortLabel: "科研插图",
    description: "Adobe Illustrator 矢量图生成及图上圈选空间命中修改（推荐代码/空间强模型 + 中/高思考）",
    recommendedTier: "deep",
  },
  {
    id: "corpus_analysis",
    label: "⑥ 参考库提炼与文献/符号工具",
    shortLabel: "参考库提炼",
    description: "领域库/期刊库风格提炼、防撞车比对与符号一致性扫描（推荐高性价比长上下文模型 + 低思考）",
    recommendedTier: "balanced",
  },
  {
    id: "chat",
    label: "⑦ 自由对话协作助手",
    shortLabel: "自由对话",
    description: "右侧自由对话栏新建会话时的默认 Agent、模型与思考档位",
    recommendedTier: "deep",
  },
];

export interface TaskRoleModelSpec {
  /** Orca agent id ("auto" | "dsh" | "codex" | "antigravity" | "reasonix" | ...) */
  agent: string;
  /** Provider model id from `orca agent models --json`, or "auto" for agent default */
  model: string;
  /** Human-readable label cached for display */
  modelLabel?: string;
  /** Thinking / reasoning effort ("auto" | "off" | "low" | "medium" | "high" | "xhigh" | "max" | ...) */
  effort: string;
}

export type HighlightColorName = "RoyalBlue" | "Crimson" | "Teal" | "Amber";

export interface GlobalAssistantSettings {
  version: number;
  taskRoles: Record<TaskRoleId, TaskRoleModelSpec>;
  defaultRevisionHighlight: {
    enabledInPdf: boolean;
    markNewEdits: boolean;
    color: HighlightColorName;
  };
  updatedAt: number;
}

export type SubmissionStage = "initial" | "discussion" | "revision" | "camera_ready";
export type SubmissionArticleType = "regular" | "challenge" | "resubmission" | "short" | "survey";
export type RuleMeasure =
  "mainPdfPagesIncludingReferences" | "mainTextPagesExcludingReferences" | "referencePages" | "abstractWords";

export interface VenueSubmissionRule {
  id: string;
  edition?: string;
  articleTypes?: SubmissionArticleType[];
  stages?: SubmissionStage[];
  authority: "official" | "advisory" | "unverified";
  strength: "required" | "advisory" | "exempt" | "unverified";
  measure: RuleMeasure;
  max?: number;
  source?: string;
  section?: string;
  verifiedOn?: string;
  scopeNote: string;
}

export type VenueReviewModel = "double_blind" | "single_blind" | "optional_double_blind";

export interface JournalProfile {
  id: string;
  name: string;
  shortName: string;
  publisher: string;
  category: "journal" | "conference";
  reviewModel?: VenueReviewModel;
  issn?: string;
  edition?: string;
  venueSearchQuery: string;
  columns: 1 | 2;
  maxPages?: number;
  abstractMaxWords?: number;
  advisoryAbstractWords?: number;
  officialSourceUrl?: string;
  submissionRules?: VenueSubmissionRule[];
  texClass: string;
  texClassOptions: string;
  extraPackages: string[];
  bibStyle: string;
  abstractBeforeMaketitle: boolean;
  figureSpec: {
    singleColMm: number;
    doubleColMm: number;
    preferredFont: string;
    fontRangePt: [number, number];
  };
  writingConventions: {
    figAbbrevInSentence: string;
    eqAbbrevInSentence: string;
    englishVariant: "US" | "UK";
    styleNotes: string;
  };
  templateSourceUrl?: string;
  custom?: boolean;
}

export interface PaperProjectConfig {
  version: number;
  paperName: string;
  mainTexFile?: string;
  targetJournalId: string;
  activeTemplateId: string;
  submissionStage?: SubmissionStage;
  submissionArticleType?: SubmissionArticleType;
  domainTopic: string;
  domainJournalIds: string[];
  domainCollectLimit: number;
  domainMaxLimit: number;
  journalYearsBack: number;
  revisionHighlight: {
    enabledInPdf: boolean;
    markNewEdits: boolean;
    color: HighlightColorName;
  };
  /** Optional per-paper overrides of task-role Agent/Model/Effort */
  taskRoleOverrides: Partial<Record<TaskRoleId, TaskRoleModelSpec>>;
  injectJournalStyle: boolean;
  injectDomainCorpus: boolean;
  updatedAt: number;
}

export interface PaperBindingRecord {
  workspaceId: string;
  paperName: string;
  paperDir: string;
  codeDir?: string;
  targetJournalId: string;
  activeTemplateId: string;
  domainTopic?: string;
  updatedAt: number;
}

export const BUILTIN_JOURNALS: JournalProfile[] = [
  {
    id: "ieee-tpami",
    name: "IEEE Transactions on Pattern Analysis and Machine Intelligence (TPAMI)",
    shortName: "IEEE TPAMI",
    publisher: "IEEE",
    category: "journal",
    reviewModel: "single_blind",
    issn: "0162-8828",
    venueSearchQuery: "IEEE Transactions on Pattern Analysis and Machine Intelligence",
    columns: 2,
    officialSourceUrl: "https://www.computer.org/csdl/journal/tp/write-for-us/15083",
    submissionRules: [
      {
        id: "ieee-tpami.pages.unverified",
        authority: "unverified",
        strength: "unverified",
        measure: "mainPdfPagesIncludingReferences",
        source: "https://www.computer.org/publications/author-resources",
        verifiedOn: "2026-12-27",
        scopeNote:
          "TPAMI 具体页数与摘要词数上限待官方正文核实（需区分 Regular / Short / Survey 与出版超页费），不设无依据硬上限",
      },
    ],
    texClass: "IEEEtran",
    texClassOptions: "10pt,journal,compsoc",
    extraPackages: ["amsmath,amsfonts", "graphicx", "booktabs", "cite", "hyperref"],
    bibStyle: "IEEEtran",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 88.9,
      doubleColMm: 182,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "IEEE Computer Society 顶刊风格：句中图表引用缩写为 Fig. 1 / Figs. 1 and 2（句首用 Figure 1），强调理论完备性、复杂度分析与详尽消融实验。",
    },
    templateSourceUrl: "https://ctan.org/pkg/ieeetran",
  },
  {
    id: "ieee-tmi",
    name: "IEEE Transactions on Medical Imaging (TMI)",
    shortName: "IEEE TMI",
    publisher: "IEEE",
    category: "journal",
    reviewModel: "single_blind",
    issn: "0278-0062",
    venueSearchQuery: "IEEE Transactions on Medical Imaging",
    columns: 2,
    maxPages: 10,
    abstractMaxWords: 250,
    officialSourceUrl: "https://ieeetmi.org/authors-instructions/",
    submissionRules: [
      {
        id: "ieee-tmi.regular.initial.pages",
        articleTypes: ["regular"],
        stages: ["initial"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 10,
        source: "https://ieeetmi.org/authors-instructions/",
        section: "1.2",
        verifiedOn: "2026-12-27",
        scopeNote: "普通稿及专刊初投含参考文献最多 10 页（不可将正文超限内容简单移至补充 PDF）",
      },
      {
        id: "ieee-tmi.challenge.initial.pages",
        articleTypes: ["challenge"],
        stages: ["initial"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 14,
        source: "https://ieeetmi.org/authors-instructions/",
        section: "1.2",
        verifiedOn: "2026-12-27",
        scopeNote: "符合条件的 Challenge Paper 初投含参考文献最多 14 页",
      },
      {
        id: "ieee-tmi.resubmission.pages",
        articleTypes: ["resubmission"],
        stages: ["initial", "revision"],
        authority: "official",
        strength: "exempt",
        measure: "mainPdfPagesIncludingReferences",
        source: "https://ieeetmi.org/authors-instructions/",
        section: "1.7",
        verifiedOn: "2026-12-27",
        scopeNote: "收到 Reject/Resubmit 后的重投稿免套初投 10 页硬限制（出版超页费另计）",
      },
      {
        id: "ieee-tmi.revision.pages",
        articleTypes: ["regular", "challenge"],
        stages: ["revision", "camera_ready"],
        authority: "official",
        strength: "advisory",
        measure: "mainPdfPagesIncludingReferences",
        source: "https://ieeetmi.org/authors-instructions/",
        section: "1.7",
        verifiedOn: "2026-12-27",
        scopeNote: "返修与终稿按决定信要求核对篇幅及出版超页费",
      },
      {
        id: "ieee-tmi.abstract",
        authority: "official",
        strength: "required",
        measure: "abstractWords",
        max: 250,
        source: "https://ieeetmi.org/authors-instructions/",
        section: "1.3",
        verifiedOn: "2026-12-27",
        scopeNote: "摘要至多 250 词，单段且自足",
      },
    ],
    texClass: "IEEEtran",
    texClassOptions: "journal",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "cite", "hyperref"],
    bibStyle: "IEEEtran",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 88.9,
      doubleColMm: 182,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "医学影像顶刊规范：句中引用使用 Fig. 1；实验部分高度重视多中心/独立队列划分细节、统计显著性检验（p-value / 95% CI）、临床可解释性与计算开销报告。",
    },
    templateSourceUrl: "https://ctan.org/pkg/ieeetran",
  },
  {
    id: "ieee-tip",
    name: "IEEE Transactions on Image Processing (TIP)",
    shortName: "IEEE TIP",
    publisher: "IEEE",
    category: "journal",
    reviewModel: "single_blind",
    issn: "1057-7149",
    venueSearchQuery: "IEEE Transactions on Image Processing",
    columns: 2,
    maxPages: 13,
    advisoryAbstractWords: 200,
    officialSourceUrl: "https://signalprocessingsociety.org/publications-resources/information-authors",
    submissionRules: [
      {
        id: "ieee-tip.regular.initial.pages",
        articleTypes: ["regular", "resubmission"],
        stages: ["initial"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 13,
        source: "https://signalprocessingsociety.org/publications-resources/information-authors",
        verifiedOn: "2026-12-27",
        scopeNote: "常规稿初投及按新稿重投含图表、证明与参考文献最多 13 页双栏",
      },
      {
        id: "ieee-tip.regular.revision.pages",
        articleTypes: ["regular"],
        stages: ["revision", "camera_ready"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 16,
        source: "https://signalprocessingsociety.org/publications-resources/publications-faq",
        verifiedOn: "2026-12-27",
        scopeNote: "修订与终稿阶段含参考文献最多 16 页双栏",
      },
      {
        id: "ieee-tip.abstract.advisory",
        authority: "advisory",
        strength: "advisory",
        measure: "abstractWords",
        max: 200,
        verifiedOn: "2026-12-27",
        scopeNote: "摘要建议约 200 词（写作建议，未在已查官方页确认为硬上限）",
      },
    ],
    texClass: "IEEEtran",
    texClassOptions: "journal",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "cite", "hyperref"],
    bibStyle: "IEEEtran",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 88.9,
      doubleColMm: 182,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "IEEE 信号与图像处理严谨数学风格：强调严谨数学符号定义（矩阵粗体大写、向量粗体小写）、算法收敛性/复杂度及定量视觉放大对比图。",
    },
    templateSourceUrl: "https://ctan.org/pkg/ieeetran",
  },
  {
    id: "elsevier-media",
    name: "Medical Image Analysis (MedIA - Elsevier)",
    shortName: "MedIA (Elsevier)",
    publisher: "Elsevier",
    category: "journal",
    reviewModel: "double_blind",
    issn: "1361-8415",
    venueSearchQuery: "Medical Image Analysis",
    columns: 2,
    abstractMaxWords: 250,
    officialSourceUrl: "https://www.sciencedirect.com/science/journal/13618415/publish/guide-for-authors",
    submissionRules: [
      {
        id: "elsevier-media.pages.unverified",
        authority: "unverified",
        strength: "unverified",
        measure: "mainPdfPagesIncludingReferences",
        source: "https://www.sciencedirect.com/science/journal/13618415/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        scopeNote:
          "未确认通用硬性页数上限；须另备 Statement of Significance、独立 Highlights 与 Graphical Abstract",
      },
      {
        id: "elsevier-media.abstract",
        authority: "official",
        strength: "required",
        measure: "abstractWords",
        max: 250,
        source: "https://www.sciencedirect.com/science/journal/13618415/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        scopeNote: "摘要至多 250 词；Highlights 单独提交（3–5 条，每条含空格 ≤85 字符）",
      },
    ],
    texClass: "elsarticle",
    texClassOptions: "final,5p,times,twocolumn",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "hyperref"],
    bibStyle: "elsarticle-harv",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 90,
      doubleColMm: 190,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "Elsevier MedIA 顶刊规范：需提交 Statement of Significance、独立 Highlights（3~5 条，每条含空格 ≤85 字符）与 Graphical Abstract，实验强调临床动机、配对统计检验（Wilcoxon / DeLong test）、失败案例分析与 Discussion 独立成节。",
    },
    templateSourceUrl: "https://ctan.org/pkg/elsarticle",
  },
  {
    id: "elsevier-pr",
    name: "Pattern Recognition (Elsevier)",
    shortName: "Pattern Recognition",
    publisher: "Elsevier",
    category: "journal",
    reviewModel: "single_blind",
    issn: "0031-3203",
    venueSearchQuery: "Pattern Recognition",
    columns: 1,
    maxPages: 35,
    officialSourceUrl: "https://www.sciencedirect.com/science/journal/00313203/publish/guide-for-authors",
    submissionRules: [
      {
        id: "elsevier-pr.regular.pages",
        articleTypes: ["regular"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 35,
        source: "https://www.sciencedirect.com/science/journal/00313203/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        scopeNote: "普通稿单栏双倍行距 20–35 页（含图表与参考文献，附录计页请人工复核）；另需 Highlights",
      },
      {
        id: "elsevier-pr.survey.pages",
        articleTypes: ["survey"],
        authority: "official",
        strength: "required",
        measure: "mainPdfPagesIncludingReferences",
        max: 40,
        source: "https://www.sciencedirect.com/science/journal/00313203/publish/guide-for-authors",
        verifiedOn: "2026-12-27",
        scopeNote: "综述稿单栏双倍行距至多 40 页",
      },
    ],
    texClass: "elsarticle",
    texClassOptions: "preprint,12pt",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "hyperref"],
    bibStyle: "elsarticle-num",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 90,
      doubleColMm: 165,
      preferredFont: "ArialMT",
      fontRangePt: [8, 10],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "Elsevier Pattern Recognition 投稿采用单栏双倍行距排版，编号制引用 elsarticle-num，要求清晰的算法伪代码或流程框图与系统性消融实验。",
    },
    templateSourceUrl: "https://ctan.org/pkg/elsarticle",
  },
  {
    id: "cvpr",
    name: "IEEE/CVF Conference on Computer Vision and Pattern Recognition (CVPR)",
    shortName: "CVPR",
    publisher: "IEEE/CVF",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2027",
    venueSearchQuery: "Conference on Computer Vision and Pattern Recognition",
    columns: 2,
    maxPages: 8,
    officialSourceUrl: "https://cvpr.thecvf.com/Conferences/2027/AuthorGuidelines",
    submissionRules: [
      {
        id: "cvpr.2027.main.pages",
        edition: "2027",
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 8,
        source: "https://cvpr.thecvf.com/Conferences/2027/AuthorGuidelines",
        verifiedOn: "2026-12-27",
        scopeNote:
          "CVPR 2027 正文含图表最多 8 页（双盲、须加载当届样式；纯参考文献及必填 LLM Usage Statement 可在额外页）",
      },
    ],
    texClass: "article",
    texClassOptions: "10pt,twocolumn,letterpaper",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "hyperref"],
    bibStyle: "ieeenat_fullname",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 83,
      doubleColMm: 174,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "CVPR 紧凑 8 页双栏节奏：第 1 页右上角常放直击痛点的 Teaser 图，Introduction 末尾用 3 点精炼 Bullet Contributions 收束，表格采用紧凑 booktabs 三线表并高亮提升幅度。",
    },
    templateSourceUrl: "https://github.com/cvpr-org/author-kit",
  },
  {
    id: "neurips",
    name: "Advances in Neural Information Processing Systems (NeurIPS)",
    shortName: "NeurIPS",
    publisher: "NeurIPS",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2026",
    venueSearchQuery: "Neural Information Processing Systems",
    columns: 1,
    maxPages: 9,
    officialSourceUrl: "https://neurips.cc/Conferences/2026/MainTrackHandbook",
    submissionRules: [
      {
        id: "neurips.2026.initial.pages",
        edition: "2026",
        stages: ["initial", "discussion", "revision"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 9,
        source: "https://neurips.cc/Conferences/2026/MainTrackHandbook",
        verifiedOn: "2026-12-27",
        scopeNote:
          "NeurIPS 2026 初投正文最多 9 页（双盲；参考文献、技术附录与必填 Paper Checklist 不计入正文页数）",
      },
      {
        id: "neurips.2026.camera_ready.pages",
        edition: "2026",
        stages: ["camera_ready"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 10,
        source: "https://neurips.cc/Conferences/2026/MainTrackHandbook",
        verifiedOn: "2026-12-27",
        scopeNote: "NeurIPS 2026 终稿正文最多 10 页（不含参考文献、技术附录与 Paper Checklist）",
      },
    ],
    texClass: "article",
    texClassOptions: "10pt",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "natbib", "hyperref"],
    bibStyle: "plainnat",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 139.7,
      doubleColMm: 139.7,
      preferredFont: "ArialMT",
      fontRangePt: [8, 10],
    },
    writingConventions: {
      figAbbrevInSentence: "Figure 1",
      eqAbbrevInSentence: "Equation (1)",
      englishVariant: "US",
      styleNotes:
        "NeurIPS 单栏 5.5 英寸版心：重视问题形式化定义、理论性质/洞察验证、误差棒（mean ± std over multiple seeds）、计算资源说明及明确的 Limitations 段落。",
    },
    templateSourceUrl: "https://neurips.cc",
  },
  {
    id: "icml",
    name: "International Conference on Machine Learning (ICML)",
    shortName: "ICML",
    publisher: "PMLR",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2027",
    venueSearchQuery: "International Conference on Machine Learning",
    columns: 2,
    maxPages: 8,
    officialSourceUrl: "https://icml.cc/Conferences/2027/AuthorInstructions",
    submissionRules: [
      {
        id: "icml.2027.initial.pages",
        edition: "2027",
        stages: ["initial", "discussion", "revision"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 8,
        source: "https://icml.cc/Conferences/2027/AuthorInstructions",
        verifiedOn: "2026-12-27",
        scopeNote:
          "ICML 2027 初投正文最多 8 页（双盲；参考文献、附录及参考文献前的 AI Disclosure Statement 不计入正文页数）",
      },
      {
        id: "icml.2027.camera_ready.pages",
        edition: "2027",
        stages: ["camera_ready"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 9,
        source: "https://icml.cc/Conferences/2027/AuthorInstructions",
        verifiedOn: "2026-12-27",
        scopeNote: "ICML 2027 终稿正文最多 9 页（不含参考文献、附录与 AI Disclosure Statement）",
      },
    ],
    texClass: "article",
    texClassOptions: "10pt,twocolumn",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "natbib", "hyperref"],
    bibStyle: "plainnat",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 82.5,
      doubleColMm: 171.5,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Figure 1",
      eqAbbrevInSentence: "Equation (1)",
      englishVariant: "US",
      styleNotes:
        "ICML 双栏风格：摘要建议 4~6 句紧凑闭环，定理/命题/引理排版严谨，实验部分严格报告超参与随机种子标准差，结尾附 Impact Statement。",
    },
  },
  {
    id: "iclr",
    name: "International Conference on Learning Representations (ICLR)",
    shortName: "ICLR",
    publisher: "OpenReview",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2027",
    venueSearchQuery: "International Conference on Learning Representations",
    columns: 1,
    maxPages: 9,
    officialSourceUrl: "https://iclr.cc/Conferences/2027/AuthorGuidelines",
    submissionRules: [
      {
        id: "iclr.2027.initial.pages",
        edition: "2027",
        stages: ["initial"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 9,
        source: "https://iclr.cc/Conferences/2027/AuthorGuidelines",
        verifiedOn: "2026-12-27",
        scopeNote:
          "ICLR 2027 初投正文最多 9 页（双盲适用于主稿与补充材料；参考文献及必填 AI 使用声明不计入正文页数）",
      },
      {
        id: "iclr.2027.discussion.pages",
        edition: "2027",
        stages: ["discussion", "revision", "camera_ready"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 10,
        source: "https://iclr.cc/Conferences/2027/AuthorGuidelines",
        verifiedOn: "2026-12-27",
        scopeNote: "ICLR 2027 讨论、答辩与终稿阶段正文最多 10 页（不含参考文献与 AI 使用声明）",
      },
    ],
    texClass: "article",
    texClassOptions: "10pt",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "natbib", "hyperref"],
    bibStyle: "plainnat",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 139.7,
      doubleColMm: 139.7,
      preferredFont: "ArialMT",
      fontRangePt: [8, 10],
    },
    writingConventions: {
      figAbbrevInSentence: "Figure 1",
      eqAbbrevInSentence: "Equation (1)",
      englishVariant: "US",
      styleNotes:
        "ICLR 单栏风格：高度重视核心假设的可验证实验（Diagnostic / Toy / Probe Experiments）、消融解耦分析及 Reproducibility Statement。",
    },
  },
  {
    id: "miccai",
    name: "Medical Image Computing and Computer Assisted Intervention (MICCAI - LNCS)",
    shortName: "MICCAI (LNCS)",
    publisher: "Springer",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2026",
    venueSearchQuery: "Medical Image Computing and Computer Assisted Intervention",
    columns: 1,
    maxPages: 8,
    abstractMaxWords: 250,
    officialSourceUrl:
      "https://conferences.miccai.org/2026/files/downloads/MICCAI2026-Submitting-to-MICCAI-Avoiding-Desk-Reject.pdf",
    submissionRules: [
      {
        id: "miccai.2026.main.pages",
        edition: "2026",
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 8,
        source:
          "https://conferences.miccai.org/2026/files/downloads/MICCAI2026-Submitting-to-MICCAI-Avoiding-Desk-Reject.pdf",
        verifiedOn: "2026-12-27",
        scopeNote: "MICCAI 2026 正文内容最多 8 页（必须保留当届模板预置匿名作者区，不可删改或填实名）",
      },
      {
        id: "miccai.2026.refs.pages",
        edition: "2026",
        authority: "official",
        strength: "required",
        measure: "referencePages",
        max: 2,
        source:
          "https://conferences.miccai.org/2026/files/downloads/MICCAI2026-Submitting-to-MICCAI-Avoiding-Desk-Reject.pdf",
        verifiedOn: "2026-12-27",
        scopeNote: "参考文献单独至多 2 页",
      },
      {
        id: "miccai.2026.abstract",
        edition: "2026",
        authority: "official",
        strength: "required",
        measure: "abstractWords",
        max: 250,
        source:
          "https://conferences.miccai.org/2026/files/downloads/MICCAI2026-Submitting-to-MICCAI-Avoiding-Desk-Reject.pdf",
        verifiedOn: "2026-12-27",
        scopeNote: "摘要 150–250 词并附 Keywords",
      },
    ],
    texClass: "llncs",
    texClassOptions: "runningheads",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "hyperref"],
    bibStyle: "splncs04",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 122,
      doubleColMm: 122,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes:
        "Springer LNCS 8 页正文 + 2 页参考文献格式：篇幅极紧凑，摘要 150~250 词附 Keywords，句中用 Fig. 1 / Table 1，架构图需高度凝练。",
    },
    templateSourceUrl: "https://ctan.org/pkg/llncs",
  },
  {
    id: "acm-mm",
    name: "ACM International Conference on Multimedia (ACM MM)",
    shortName: "ACM MM",
    publisher: "ACM",
    category: "conference",
    reviewModel: "double_blind",
    edition: "2026",
    venueSearchQuery: "ACM International Conference on Multimedia",
    columns: 2,
    maxPages: 8,
    officialSourceUrl: "https://2026.acmmm.org/site/cfp-guidelines.html",
    submissionRules: [
      {
        id: "acm-mm.2026.main.pages",
        edition: "2026",
        articleTypes: ["regular"],
        authority: "official",
        strength: "required",
        measure: "mainTextPagesExcludingReferences",
        max: 8,
        source: "https://2026.acmmm.org/site/cfp-guidelines.html",
        verifiedOn: "2026-12-27",
        scopeNote: "ACM MM 2026 技术论文正文 6–8 页（双盲），另加至多 2 页纯参考文献",
      },
      {
        id: "acm-mm.2026.refs.pages",
        edition: "2026",
        articleTypes: ["regular"],
        authority: "official",
        strength: "required",
        measure: "referencePages",
        max: 2,
        source: "https://2026.acmmm.org/site/cfp-guidelines.html",
        verifiedOn: "2026-12-27",
        scopeNote: "纯参考文献至多 2 页",
      },
    ],
    texClass: "acmart",
    texClassOptions: "sigconf",
    extraPackages: ["graphicx", "booktabs"],
    bibStyle: "ACM-Reference-Format",
    abstractBeforeMaketitle: true,
    figureSpec: {
      singleColMm: 84.5,
      doubleColMm: 178,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Figure 1",
      eqAbbrevInSentence: "Equation (1)",
      englishVariant: "US",
      styleNotes:
        "ACM acmart 模板注意：\\begin{abstract}...\\end{abstract} 必须置于 \\maketitle 之前！切勿手动冲突加载 amssymb（acmart 已内置 newtxmath）。",
    },
    templateSourceUrl: "https://ctan.org/pkg/acmart",
  },
  {
    id: "nature-comms",
    name: "Nature Communications",
    shortName: "Nature Comms",
    publisher: "Nature Portfolio",
    category: "journal",
    reviewModel: "optional_double_blind",
    issn: "2041-1723",
    venueSearchQuery: "Nature Communications",
    columns: 1,
    advisoryAbstractWords: 150,
    officialSourceUrl: "https://www.nature.com/ncomms/submit/how-to-submit",
    submissionRules: [
      {
        id: "nature-comms.initial.flexible",
        stages: ["initial"],
        authority: "official",
        strength: "advisory",
        measure: "mainPdfPagesIncludingReferences",
        source: "https://www.nature.com/documents/ncomms-submission-guide.pdf",
        verifiedOn: "2026-12-27",
        scopeNote:
          "初投允许合理范围内的灵活排版（Article 参照约 150 词摘要、5,000 词正文与 10 个展示项），不因 PDF 页数硬判失败；返修按编辑要求收紧",
      },
      {
        id: "nature-comms.abstract.advisory",
        authority: "advisory",
        strength: "advisory",
        measure: "abstractWords",
        max: 150,
        source: "https://www.nature.com/documents/ncomms-submission-guide.pdf",
        verifiedOn: "2026-12-27",
        scopeNote: "Article 摘要参照约 150 词且不含文献引用",
      },
    ],
    texClass: "article",
    texClassOptions: "11pt",
    extraPackages: ["amsmath,amssymb", "graphicx", "booktabs", "geometry", "hyperref"],
    bibStyle: "unsrt",
    abstractBeforeMaketitle: false,
    figureSpec: {
      singleColMm: 88,
      doubleColMm: 180,
      preferredFont: "ArialMT",
      fontRangePt: [6.5, 8.5],
    },
    writingConventions: {
      figAbbrevInSentence: "Fig. 1a",
      eqAbbrevInSentence: "equation (1)",
      englishVariant: "UK",
      styleNotes:
        "Nature Communications 行文规范：Article 摘要通常约 150 词且不含引用；正文顺序通常为 Introduction → Results → Discussion → Methods；子图用小写粗体 a, b, c（引用写 Fig. 1a），强调整体跨学科可读性与统计样本量 n 标注。",
    },
  },
];

export const DEFAULT_GLOBAL_SETTINGS: GlobalAssistantSettings = {
  version: 1,
  taskRoles: {
    translate: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配快速模型",
      effort: "off",
    },
    suggest: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配中档均衡模型",
      effort: "low",
    },
    batch_annotate: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配均衡推理模型",
      effort: "medium",
    },
    full_review: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配深度审阅模型",
      effort: "high",
    },
    illustrator: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配代码/空间推理模型",
      effort: "medium",
    },
    corpus_analysis: {
      agent: "auto",
      model: "auto",
      modelLabel: "自动匹配快速模型",
      effort: "low",
    },
    chat: {
      agent: "auto",
      model: "auto",
      modelLabel: "跟随当前对话会话",
      effort: "auto",
    },
  },
  defaultRevisionHighlight: {
    enabledInPdf: true,
    markNewEdits: false,
    color: "RoyalBlue",
  },
  updatedAt: 0,
};

function ensurePluginConfigDirs(): void {
  mkdirSync(PLUGIN_CONFIG_DIR, { recursive: true });
  mkdirSync(PLUGIN_TEMPLATES_DIR, { recursive: true });
}

export function loadGlobalSettings(): GlobalAssistantSettings {
  if (existsSync(settingsSource(GLOBAL_SETTINGS_FILE))) {
    try {
      const parsed = globalConfig.parse(
        JSON.parse(readFileSync(settingsSource(GLOBAL_SETTINGS_FILE), "utf8")),
      );
      const mergedRoles = { ...DEFAULT_GLOBAL_SETTINGS.taskRoles };
      if (parsed.taskRoles && typeof parsed.taskRoles === "object") {
        for (const meta of TASK_ROLE_METAS) {
          const r = parsed.taskRoles[meta.id];
          if (r && typeof r === "object") {
            mergedRoles[meta.id] = {
              agent: r.agent || "auto",
              model: r.model || "auto",
              modelLabel: r.modelLabel || "",
              effort: r.effort || "auto",
            };
          }
        }
      }
      return {
        version: 1,
        taskRoles: mergedRoles,
        defaultRevisionHighlight: {
          enabledInPdf:
            parsed.defaultRevisionHighlight?.enabledInPdf ??
            DEFAULT_GLOBAL_SETTINGS.defaultRevisionHighlight.enabledInPdf,
          markNewEdits:
            parsed.defaultRevisionHighlight?.markNewEdits ??
            DEFAULT_GLOBAL_SETTINGS.defaultRevisionHighlight.markNewEdits,
          color:
            parsed.defaultRevisionHighlight?.color ?? DEFAULT_GLOBAL_SETTINGS.defaultRevisionHighlight.color,
        },
        updatedAt: parsed.updatedAt ?? 0,
      };
    } catch {
      throw new AppError(409, "全局配置损坏，请从备份恢复");
    }
  }
  return structuredClone(DEFAULT_GLOBAL_SETTINGS);
}

export function saveGlobalSettings(
  next: GlobalAssistantSettings,
  expected = next.updatedAt,
): GlobalAssistantSettings {
  ensurePluginConfigDirs();
  const stamped = { ...next, updatedAt: Math.max(Date.now(), expected + 1) };
  if (!globalConfig.safeParse(stamped).success) throw new AppError(400, "通用设置字段无效");
  withFileLocks([GLOBAL_SETTINGS_FILE], () => {
    if (loadGlobalSettings().updatedAt !== expected)
      throw new AppError(409, "全局配置已更改，请重新打开设置");
    writeJson(GLOBAL_SETTINGS_FILE, stamped);
  });
  return stamped;
}

export function updateGlobalSettings(patch: {
  ifUpdatedAt?: number;
  taskRoles?: Partial<Record<TaskRoleId, Partial<TaskRoleModelSpec>>>;
  defaultRevisionHighlight?: Partial<GlobalAssistantSettings["defaultRevisionHighlight"]>;
}): GlobalAssistantSettings {
  const cur = loadGlobalSettings();
  if (patch.taskRoles) {
    for (const meta of TASK_ROLE_METAS) {
      const incoming = patch.taskRoles[meta.id];
      if (incoming) {
        cur.taskRoles[meta.id] = {
          agent: incoming.agent ?? cur.taskRoles[meta.id].agent,
          model: incoming.model ?? cur.taskRoles[meta.id].model,
          modelLabel: incoming.modelLabel ?? cur.taskRoles[meta.id].modelLabel,
          effort: incoming.effort ?? cur.taskRoles[meta.id].effort,
        };
      }
    }
  }
  if (patch.defaultRevisionHighlight) {
    cur.defaultRevisionHighlight = {
      ...cur.defaultRevisionHighlight,
      ...patch.defaultRevisionHighlight,
    };
  }
  return saveGlobalSettings(cur, patch.ifUpdatedAt);
}

export function listJournalsCatalog(): JournalProfile[] {
  let customJournals: JournalProfile[] = [];
  if (existsSync(settingsSource(JOURNALS_CATALOG_FILE))) {
    try {
      customJournals = journals.parse(
        JSON.parse(readFileSync(settingsSource(JOURNALS_CATALOG_FILE), "utf8")),
      ).customJournals;
    } catch {
      throw new AppError(409, "期刊目录已损坏，请从备份恢复");
    }
  }

  const byId = new Map<string, JournalProfile>();
  for (const j of BUILTIN_JOURNALS) byId.set(j.id, j);
  for (const cj of customJournals) byId.set(cj.id, { ...cj, custom: true });
  return [...byId.values()];
}

export function getJournalById(journalId: string): JournalProfile | undefined {
  if (!journalId) return undefined;
  return listJournalsCatalog().find((j) => j.id === journalId);
}

export interface VenueRuleCheckItem {
  ruleId: string;
  measure: RuleMeasure;
  authority: "official" | "advisory" | "unverified";
  strength: "required" | "advisory" | "exempt" | "unverified";
  limit?: number;
  actual?: number;
  status: "within_limit" | "over_limit" | "advisory_exceeded" | "exempt" | "unverified" | "unchecked";
  edition?: string;
  source?: string;
  section?: string;
  verifiedOn?: string;
  scopeNote: string;
  message: string;
}

export interface VenueRuleEvaluation {
  venueId: string;
  venueName: string;
  shortName: string;
  category: "journal" | "conference";
  edition?: string;
  stage: SubmissionStage;
  articleType: SubmissionArticleType;
  pageRule: VenueRuleCheckItem;
  referencePageRule?: VenueRuleCheckItem;
  abstractRule: VenueRuleCheckItem;
  overLimit: boolean;
  warnings: string[];
}

const STAGE_LABELS: Record<SubmissionStage, string> = {
  initial: "初投",
  discussion: "讨论/答辩",
  revision: "返修",
  camera_ready: "终稿",
};

const ARTICLE_TYPE_LABELS: Record<SubmissionArticleType, string> = {
  regular: "普通稿",
  challenge: "Challenge 稿",
  resubmission: "退修重投",
  short: "短文",
  survey: "综述",
};

function pickBestRule(
  rules: VenueSubmissionRule[],
  measures: RuleMeasure[],
  stage: SubmissionStage,
  articleType: SubmissionArticleType,
): VenueSubmissionRule | undefined {
  let best: { rule: VenueSubmissionRule; score: number } | undefined;
  for (const rule of rules) {
    if (!measures.includes(rule.measure)) continue;
    if (rule.articleTypes && !rule.articleTypes.includes(articleType)) continue;
    if (rule.stages && !rule.stages.includes(stage)) continue;
    const score = (rule.articleTypes ? 2 : 0) + (rule.stages ? 1 : 0);
    if (!best || score > best.score) best = { rule, score };
  }
  return best?.rule;
}

function buildRuleCheckItem(
  rule: VenueSubmissionRule,
  actual: number | undefined,
  venueLabel: string,
  unit: "页" | "词",
): VenueRuleCheckItem {
  const base = {
    ruleId: rule.id,
    measure: rule.measure,
    authority: rule.authority,
    strength: rule.strength,
    limit: rule.max,
    actual,
    edition: rule.edition,
    source: rule.source,
    section: rule.section,
    verifiedOn: rule.verifiedOn,
    scopeNote: rule.scopeNote,
  };
  if (rule.strength === "exempt") {
    return {
      ...base,
      status: "exempt",
      message: `${venueLabel}：${rule.scopeNote}`,
    };
  }
  if (rule.strength === "unverified" || rule.max === undefined) {
    return {
      ...base,
      status: rule.strength === "advisory" ? "unchecked" : "unverified",
      message: `${venueLabel}：${rule.scopeNote}`,
    };
  }
  if (actual === undefined || !Number.isFinite(actual)) {
    return {
      ...base,
      status: "unchecked",
      message: `${venueLabel}：上限 ${rule.max} ${unit}（${rule.scopeNote}）`,
    };
  }
  if (actual > rule.max) {
    const overBy = actual - rule.max;
    const isHard = rule.strength === "required";
    return {
      ...base,
      status: isHard ? "over_limit" : "advisory_exceeded",
      message: isHard
        ? `${venueLabel} 超出官方上限：当前 ${actual} ${unit} > 上限 ${rule.max} ${unit}（超出 ${overBy} ${unit}；${rule.scopeNote}）`
        : `${venueLabel} 超出写作建议值：当前 ${actual} ${unit} > 参考 ${rule.max} ${unit}（${rule.scopeNote}）`,
    };
  }
  return {
    ...base,
    status: "within_limit",
    message: `${venueLabel} 符合上限：当前 ${actual} ${unit} ≤ ${rule.max} ${unit}（${rule.scopeNote}）`,
  };
}

export function evaluateVenueSubmissionRules(params: {
  journal: JournalProfile | string;
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
  pageCount?: number;
  totalPages?: number;
  mainTextPages?: number;
  referencePages?: number;
  abstractWords?: number;
}): VenueRuleEvaluation {
  const resolved = typeof params.journal === "string" ? getJournalById(params.journal) : params.journal;
  if (!resolved) throw new AppError(400, "未知的期刊或会议配置");
  const stage: SubmissionStage = params.stage ?? "initial";
  const articleType: SubmissionArticleType = params.articleType ?? "regular";
  const rules = resolved.submissionRules ?? [];
  const label = `${resolved.shortName}${resolved.edition ? " " + resolved.edition : ""}（${STAGE_LABELS[stage]}·${ARTICLE_TYPE_LABELS[articleType]}）`;

  const matchedPageRule =
    pickBestRule(
      rules,
      ["mainPdfPagesIncludingReferences", "mainTextPagesExcludingReferences"],
      stage,
      articleType,
    ) ??
    (resolved.maxPages !== undefined
      ? {
          id: `${resolved.id}.custom.pages`,
          authority: resolved.custom ? "unverified" : "official",
          strength: resolved.custom ? "advisory" : "required",
          measure:
            resolved.category === "conference"
              ? "mainTextPagesExcludingReferences"
              : "mainPdfPagesIncludingReferences",
          max: resolved.maxPages,
          source: resolved.officialSourceUrl,
          scopeNote: resolved.custom
            ? `用户自定义页数上限 ${resolved.maxPages} 页（未附官方核验条款）`
            : `上限 ${resolved.maxPages} 页`,
        }
      : {
          id: `${resolved.id}.pages.unknown`,
          authority: "unverified",
          strength: "unverified",
          measure:
            resolved.category === "conference"
              ? "mainTextPagesExcludingReferences"
              : "mainPdfPagesIncludingReferences",
          source: resolved.officialSourceUrl,
          scopeNote: "暂无已核实页数上限（待查）",
        });

  const pageActual =
    matchedPageRule.measure === "mainTextPagesExcludingReferences"
      ? (params.mainTextPages ??
        (params.totalPages !== undefined && params.referencePages !== undefined
          ? Math.max(0, params.totalPages - params.referencePages)
          : params.pageCount))
      : (params.totalPages ??
        params.pageCount ??
        (params.mainTextPages !== undefined
          ? params.mainTextPages + (params.referencePages ?? 0)
          : undefined));

  const pageRule = buildRuleCheckItem(matchedPageRule, pageActual, label, "页");

  const matchedRefRule = pickBestRule(rules, ["referencePages"], stage, articleType);
  const referencePageRule = matchedRefRule
    ? buildRuleCheckItem(matchedRefRule, params.referencePages, label + "参考文献", "页")
    : undefined;

  const matchedAbstractRule =
    pickBestRule(rules, ["abstractWords"], stage, articleType) ??
    (resolved.abstractMaxWords !== undefined
      ? {
          id: `${resolved.id}.custom.abstract`,
          authority: resolved.custom ? "unverified" : "official",
          strength: resolved.custom ? "advisory" : "required",
          measure: "abstractWords",
          max: resolved.abstractMaxWords,
          source: resolved.officialSourceUrl,
          scopeNote: resolved.custom
            ? `用户自定义摘要上限 ${resolved.abstractMaxWords} 词（未附官方核验条款）`
            : `摘要至多 ${resolved.abstractMaxWords} 词`,
        }
      : resolved.advisoryAbstractWords !== undefined
        ? {
            id: `${resolved.id}.advisory.abstract`,
            authority: "advisory",
            strength: "advisory",
            measure: "abstractWords",
            max: resolved.advisoryAbstractWords,
            source: resolved.officialSourceUrl,
            scopeNote: `摘要参考约 ${resolved.advisoryAbstractWords} 词（写作建议）`,
          }
        : {
            id: `${resolved.id}.abstract.unknown`,
            authority: "unverified",
            strength: "unverified",
            measure: "abstractWords",
            source: resolved.officialSourceUrl,
            scopeNote: "暂无已核实摘要词数上限（待查）",
          });

  const abstractRule = buildRuleCheckItem(matchedAbstractRule, params.abstractWords, label + "摘要", "词");

  const warnings: string[] = [];
  if (pageRule.status === "over_limit") warnings.push(pageRule.message);
  if (referencePageRule?.status === "over_limit") warnings.push(referencePageRule.message);
  if (abstractRule.status === "over_limit") warnings.push(abstractRule.message);

  return {
    venueId: resolved.id,
    venueName: resolved.name,
    shortName: resolved.shortName,
    category: resolved.category,
    edition: resolved.edition,
    stage,
    articleType,
    pageRule,
    referencePageRule,
    abstractRule,
    overLimit: warnings.length > 0,
    warnings,
  };
}

export function upsertCustomJournal(profile: Partial<JournalProfile> & { name: string }): JournalProfile {
  ensurePluginConfigDirs();
  const id =
    profile.id?.trim() ||
    "custom-" +
      profile.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 28) +
      "-" +
      Date.now().toString(36).slice(-4);

  const parsedMaxPages =
    profile.maxPages !== undefined && profile.maxPages !== null && Number(profile.maxPages) > 0
      ? Number(profile.maxPages)
      : undefined;
  const parsedAbstractMax =
    profile.abstractMaxWords !== undefined &&
    profile.abstractMaxWords !== null &&
    Number(profile.abstractMaxWords) > 0
      ? Number(profile.abstractMaxWords)
      : undefined;

  const created: JournalProfile = {
    id,
    name: profile.name.trim(),
    shortName: (profile.shortName || profile.name).trim().slice(0, 24),
    publisher: (profile.publisher || "Custom").trim(),
    category: profile.category === "conference" ? "conference" : "journal",
    issn: profile.issn?.trim() || undefined,
    edition: profile.edition?.trim() || undefined,
    venueSearchQuery: (profile.venueSearchQuery || profile.name).trim(),
    columns: profile.columns === 1 ? 1 : 2,
    maxPages: parsedMaxPages,
    abstractMaxWords: parsedAbstractMax,
    officialSourceUrl: profile.officialSourceUrl?.trim() || undefined,
    texClass: (profile.texClass || "article").trim(),
    texClassOptions: (profile.texClassOptions || (profile.columns === 2 ? "10pt,twocolumn" : "11pt")).trim(),
    extraPackages: profile.extraPackages?.length
      ? profile.extraPackages
      : ["amsmath,amssymb", "graphicx", "booktabs", "hyperref"],
    bibStyle: (profile.bibStyle || "unsrt").trim(),
    abstractBeforeMaketitle: Boolean(profile.abstractBeforeMaketitle),
    figureSpec: profile.figureSpec || {
      singleColMm: 88,
      doubleColMm: 178,
      preferredFont: "ArialMT",
      fontRangePt: [7.5, 9.5],
    },
    writingConventions: profile.writingConventions || {
      figAbbrevInSentence: "Fig. 1",
      eqAbbrevInSentence: "Eq. (1)",
      englishVariant: "US",
      styleNotes: "遵循目标期刊最新近期录用论文的排版与学术表达规范。",
    },
    templateSourceUrl: profile.templateSourceUrl,
    custom: true,
  };

  if (!/^[\w-]+$/.test(id)) throw new AppError(400, "无效期刊 ID");
  if (!journal.safeParse(created).success) throw new AppError(400, "期刊资料不完整或格式无效");
  withFileLocks([JOURNALS_CATALOG_FILE], () => {
    const customOnly = listJournalsCatalog().filter((j) => j.custom);
    const nextCustom = [...customOnly.filter((x) => x.id !== id), created];
    writeJson(JOURNALS_CATALOG_FILE, {
      version: 1,
      builtinCount: BUILTIN_JOURNALS.length,
      customJournals: nextCustom,
    });
  });
  return created;
}

/**
 * Paper-specific directory `.paper-assistant` inside the paper project folder!
 */
export function getPaperLocalConfigPath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/project-config.json", true);
}

/**
 * Ensures `<paperDir>/.gitignore` excludes `corpora/` and `.paper-assistant/` so
 * dual-track reference libraries and local paper assistant caches stay out of Git!
 */
export function planLocalExclusions(paperDir: string): Edit | undefined {
  const root = path.resolve(paperDir);
  if (!existsSync(root)) return;
  const file = resolveUnder(root, ".gitignore");
  const contents = existsSync(file) ? readFileSync(file) : null;
  const raw = contents?.toString("utf8") ?? "";
  if (contents && !contents.equals(Buffer.from(raw)))
    throw new AppError(409, "请先检查 .gitignore 的文本编码");
  const lines = raw.split(/\r?\n/);
  const missing = ["corpora/", ".paper-assistant/", "/tmp/backups/"].filter((item) => !lines.includes(item));
  if (!missing.length) return;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const data =
    raw +
    (raw && !raw.endsWith("\n") ? eol : "") +
    "# Paper Assistant local files" +
    eol +
    missing.join(eol) +
    eol;
  return { file, before: contents ? versionOf(contents) : null, data };
}
export function ensurePaperGitIgnoreExcludesCorpora(paperDir: string) {
  const plan = planLocalExclusions(paperDir);
  if (plan) publish([plan], "补充本地资料忽略规则", { paperDir });
}

export function loadPaperProjectConfig(paperDir: string, paperName = ""): PaperProjectConfig {
  const globalCfg = loadGlobalSettings();
  const cfgPath = getPaperLocalConfigPath(paperDir);
  if (existsSync(cfgPath)) {
    try {
      const parsed = localConfig.parse(JSON.parse(readFileSync(cfgPath, "utf8")));
      if (parsed.mainTexFile) resolveUnder(paperDir, parsed.mainTexFile);
      return {
        version: 1,
        paperName: parsed.paperName || paperName || path.basename(paperDir),
        mainTexFile: parsed.mainTexFile || "",
        targetJournalId: parsed.targetJournalId || "",
        activeTemplateId: parsed.activeTemplateId || "",
        submissionStage: parsed.submissionStage ?? "initial",
        submissionArticleType: parsed.submissionArticleType ?? "regular",
        domainTopic: parsed.domainTopic || "",
        domainJournalIds: parsed.domainJournalIds ?? [],
        domainCollectLimit: Math.min(parsed.domainCollectLimit ?? 8, parsed.domainMaxLimit ?? 50),
        domainMaxLimit: parsed.domainMaxLimit ?? 50,
        journalYearsBack: parsed.journalYearsBack ?? 2,
        revisionHighlight: {
          enabledInPdf:
            parsed.revisionHighlight?.enabledInPdf ?? globalCfg.defaultRevisionHighlight.enabledInPdf,
          markNewEdits:
            parsed.revisionHighlight?.markNewEdits ?? globalCfg.defaultRevisionHighlight.markNewEdits,
          color: parsed.revisionHighlight?.color ?? globalCfg.defaultRevisionHighlight.color,
        },
        taskRoleOverrides: parsed.taskRoleOverrides || {},
        injectJournalStyle: parsed.injectJournalStyle !== false,
        injectDomainCorpus: parsed.injectDomainCorpus !== false,
        updatedAt: parsed.updatedAt ?? 0,
      };
    } catch {
      throw new AppError(409, "论文配置损坏，请检查原始文件或从备份恢复");
    }
  }

  return {
    version: 1,
    paperName: paperName || path.basename(paperDir),
    targetJournalId: "",
    activeTemplateId: "",
    submissionStage: "initial",
    submissionArticleType: "regular",
    domainTopic: "",
    domainJournalIds: [],
    domainCollectLimit: 8,
    domainMaxLimit: 50,
    journalYearsBack: 2,
    revisionHighlight: { ...globalCfg.defaultRevisionHighlight },
    taskRoleOverrides: {},
    injectJournalStyle: true,
    injectDomainCorpus: true,
    updatedAt: 0,
  };
}

function jsonEdits(file: string, before: string | null, next: unknown): Edit[] {
  const result: Edit[] = [];
  if (before !== null) {
    const previous = readFileSync(file);
    if (versionOf(previous) !== before) throw new AppError(409, "配置已变更，请刷新后再保存");
    result.push({ file: file + ".bak", before: fileVersion(file + ".bak"), data: previous });
  }
  result.push({ file, before, data: JSON.stringify(next, null, 2) + "\n" });
  return result;
}

/** Config, bindings, previous usable versions and ignore rules form one publication. */
export function planPaperProjectSave(
  paperDir: string,
  config: PaperProjectConfig,
  workspaceMeta?: { workspaceId: string; codeDir?: string },
  expected = config.updatedAt,
  expectedVersion?: string | null,
) {
  const absDir = path.resolve(paperDir);
  const stamped: PaperProjectConfig = { ...config, updatedAt: Math.max(Date.now(), expected + 1) };
  if (stamped.domainCollectLimit > stamped.domainMaxLimit)
    throw new AppError(400, "领域收录篇数不能超过最大篇数。");
  if (!localConfig.safeParse(stamped).success) throw new AppError(400, "论文设置字段无效");
  const cfg = getPaperLocalConfigPath(absDir);
  if (stamped.mainTexFile) resolveUnder(absDir, stamped.mainTexFile);
  const before = fileVersion(cfg);
  if (expectedVersion !== undefined && before !== expectedVersion)
    throw new AppError(409, "项目配置已变更，请重新预览");
  const bindingBefore = workspaceMeta ? fileVersion(PAPER_BINDINGS_FILE) : null;
  if (loadPaperProjectConfig(absDir).updatedAt !== expected)
    throw new AppError(409, "论文配置已变更，请重新打开设置");
  const nextBindings = workspaceMeta
    ? mergeBinding({
        workspaceId: workspaceMeta.workspaceId,
        paperName: stamped.paperName,
        paperDir: absDir,
        codeDir: workspaceMeta.codeDir,
        targetJournalId: stamped.targetJournalId,
        activeTemplateId: stamped.activeTemplateId,
        domainTopic: stamped.domainTopic,
        updatedAt: stamped.updatedAt,
      })
    : undefined;
  const exclusions = planLocalExclusions(absDir);
  const edits = exclusions ? [exclusions] : [];
  edits.push(...jsonEdits(cfg, before, stamped));
  if (nextBindings) edits.push(...jsonEdits(PAPER_BINDINGS_FILE, bindingBefore, nextBindings));
  return { stamped, edits };
}

export function savePaperProjectConfig(
  paperDir: string,
  config: PaperProjectConfig,
  workspaceMeta?: { workspaceId: string; codeDir?: string },
  expected = config.updatedAt,
): PaperProjectConfig {
  const plan = planPaperProjectSave(paperDir, config, workspaceMeta, expected);
  publish(plan.edits, "更新论文配置与绑定", false);
  return plan.stamped;
}

export function updatePaperProjectConfig(
  paperDir: string,
  patch: Partial<Omit<PaperProjectConfig, "version" | "updatedAt">>,
  workspaceMeta?: { workspaceId: string; paperName?: string; codeDir?: string },
  expected?: number,
): PaperProjectConfig {
  const cur = loadPaperProjectConfig(paperDir, workspaceMeta?.paperName);
  const next: PaperProjectConfig = {
    ...cur,
    paperName: patch.paperName ?? cur.paperName,
    mainTexFile: patch.mainTexFile !== undefined ? patch.mainTexFile : cur.mainTexFile,
    targetJournalId: patch.targetJournalId !== undefined ? patch.targetJournalId : cur.targetJournalId,
    activeTemplateId: patch.activeTemplateId !== undefined ? patch.activeTemplateId : cur.activeTemplateId,
    submissionStage:
      patch.submissionStage !== undefined ? patch.submissionStage : (cur.submissionStage ?? "initial"),
    submissionArticleType:
      patch.submissionArticleType !== undefined
        ? patch.submissionArticleType
        : (cur.submissionArticleType ?? "regular"),
    domainTopic: patch.domainTopic ?? cur.domainTopic,
    domainJournalIds: patch.domainJournalIds ?? cur.domainJournalIds,
    domainCollectLimit:
      patch.domainCollectLimit ??
      Math.min(cur.domainCollectLimit, patch.domainMaxLimit ?? cur.domainMaxLimit),
    domainMaxLimit: patch.domainMaxLimit ?? cur.domainMaxLimit,
    journalYearsBack: patch.journalYearsBack ?? cur.journalYearsBack,
    revisionHighlight: patch.revisionHighlight
      ? { ...cur.revisionHighlight, ...patch.revisionHighlight }
      : cur.revisionHighlight,
    taskRoleOverrides:
      patch.taskRoleOverrides !== undefined ? patch.taskRoleOverrides : cur.taskRoleOverrides,
    injectJournalStyle:
      patch.injectJournalStyle !== undefined ? patch.injectJournalStyle : cur.injectJournalStyle,
    injectDomainCorpus:
      patch.injectDomainCorpus !== undefined ? patch.injectDomainCorpus : cur.injectDomainCorpus,
    updatedAt: Date.now(),
  };
  return savePaperProjectConfig(paperDir, next, workspaceMeta, expected ?? cur.updatedAt);
}

export function loadPaperBindings(): PaperBindingRecord[] {
  if (!existsSync(settingsSource(PAPER_BINDINGS_FILE))) return [];
  try {
    return bindings.parse(JSON.parse(readFileSync(settingsSource(PAPER_BINDINGS_FILE), "utf8"))).bindings;
  } catch {
    throw new AppError(409, "绑定记录已损坏");
  }
}

export function syncPaperBindingInPluginRoot(record: PaperBindingRecord): void {
  withFileLocks([PAPER_BINDINGS_FILE], () => writeJson(PAPER_BINDINGS_FILE, mergeBinding(record)));
}
function mergeBinding(record: PaperBindingRecord) {
  const list = loadPaperBindings();
  const normDir = path.resolve(record.paperDir).toLowerCase();
  const filtered = list.filter(
    (b) => b.workspaceId !== record.workspaceId && path.resolve(b.paperDir).toLowerCase() !== normDir,
  );
  filtered.unshift({ ...record, paperDir: path.resolve(record.paperDir) });
  return bindings.parse({ version: 1, bindings: filtered });
}

/**
 * Resolves the effective `{ agent, model, effort }` for any TaskRole on a given paper:
 * 1. Explicit temporary request override (if user changed inline pill for this run)
 * 2. Paper-specific override in `<paperDir>/.paper-assistant/project-config.json`
 * 3. Universal default in `~/.paper-assistant/config/global-settings.json`
 */
export function resolveEffectiveTaskRoleSpec(
  role: TaskRoleId,
  paperDir?: string,
  inlineOverride?: Partial<TaskRoleModelSpec>,
): TaskRoleModelSpec & { source: "inline" | "paper" | "global" } {
  const globalCfg = loadGlobalSettings();
  const base = globalCfg.taskRoles[role] || { agent: "auto", model: "auto", effort: "auto" };
  const paperCfg = paperDir ? loadPaperProjectConfig(paperDir) : null;
  const paperOv = paperCfg?.taskRoleOverrides?.[role];

  let merged: TaskRoleModelSpec = { ...base };
  let source: "inline" | "paper" | "global" = "global";

  function merge(spec: Partial<TaskRoleModelSpec> | undefined, kind: "paper" | "inline") {
    if (!spec) return;
    const available = (v?: string) => (v && v !== "inherit" ? v : undefined);
    const agent = available(spec.agent),
      model = available(spec.model),
      effort = available(spec.effort);
    if (!agent && !model && !effort) return;
    const agentChanged = !!agent && agent !== merged.agent;
    const modelChanged = agentChanged || (!!model && model !== merged.model);
    merged = {
      agent: agent || merged.agent,
      model: model || (agentChanged ? "auto" : merged.model),
      modelLabel: spec.modelLabel ?? (modelChanged ? undefined : merged.modelLabel),
      effort: effort || (modelChanged ? "auto" : merged.effort),
    };
    source = kind;
  }
  merge(paperOv, "paper");
  merge(inlineOverride, "inline");
  return { ...merged, source };
}
