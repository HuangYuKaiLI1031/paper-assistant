import { existsSync, readFileSync, statSync } from "node:fs";
import { AppError, resolveUnder } from "../lib/files.js";
import {
  getJournalById,
  listJournalsCatalog,
  type JournalProfile,
  type SubmissionArticleType,
  type SubmissionStage,
} from "./configManager.js";
import { inspectCompiledPdfFigures } from "./figureQualityCheck.js";
import { walkFiles } from "./paperTree.js";
import { resolveVenueAnonymityPolicy } from "./submissionBundle.js";
import { inspectSubmissionMaterials } from "./submissionMaterials.js";

export interface VenueFigureSpec {
  singleColumnWidthMm: number | null;
  doubleColumnWidthMm: number | null;
  minPhotoDpi: number | null;
  minLineArtDpi: number | null;
  specSource: string;
}

export interface VenueComparisonCard {
  venueId: string;
  name: string;
  shortName: string;
  category: "journal" | "conference" | "other";
  edition?: string;
  officialGuidelinesUrl: string | null;
  scopeSummary: string;
  reviewModel: "double_blind" | "single_blind" | "optional_double_blind";
  reviewModelLabel: string;
  anonymityRequired: boolean;
  pageBudgetSummary: string;
  feeAndOaBasis: string;
  /** Strictly null — never fabricate unverified acceptance rates or review turnaround times! */
  acceptanceRateEstimate: null;
  reviewTurnaroundEstimate: null;
  unverifiedMetricsNotice: string;
  figureSpec: VenueFigureSpec;
  requiredMaterials: Array<{ id: string; title: string; status: string }>;
  missingRequiredMaterials: string[];
  figuresNeedingRelayout: Array<{ figureRef: string; reason: string }>;
  declarationsNeedingReverification: string[];
}

export interface VenueTransferDiff {
  fromVenueId: string;
  fromVenueName: string;
  toVenueId: string;
  toVenueName: string;
  newlyRequiredMaterials: string[];
  figuresNeedingRelayout: string[];
  declarationsNeedingRecheck: string[];
  reviewModelShift: string;
}

export interface VenueComparisonReport {
  comparedAt: number;
  stage: SubmissionStage;
  articleType: SubmissionArticleType;
  venues: VenueComparisonCard[];
  transferDiffs: VenueTransferDiff[];
  strictHonestyPolicy: string;
}

const KNOWN_VENUE_META: Record<
  string,
  {
    scopeSummary: string;
    feeAndOaBasis: string;
    figureSpec: VenueFigureSpec;
    aiPolicyNote: string;
  }
> = {
  "ieee-tmi": {
    scopeSummary: "医学影像重建、分割、配准、检测、影像物理与临床转化算法",
    feeAndOaBasis:
      "传统订阅模式可选混合 OA；具体超页费与 OA APC 请以 IEEE TMI 官网最新公示为准（本工具不臆测具体金额）。",
    figureSpec: {
      singleColumnWidthMm: 88.9,
      doubleColumnWidthMm: 181.8,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "IEEE Author Center Graphics Guidelines (300 dpi color/gray, 600 dpi line art)",
    },
    aiPolicyNote: "IEEE AI 文本披露政策：区分生成内容与一般语法编辑，须说明工具与章节范围。",
  },
  "ieee-tip": {
    scopeSummary: "图像处理理论、复原、压缩、增强、分析与计算机视觉底层方法",
    feeAndOaBasis: "传统订阅模式可选混合 OA；具体超页费与 OA APC 请以 IEEE TIP 官网公示为准。",
    figureSpec: {
      singleColumnWidthMm: 88.9,
      doubleColumnWidthMm: 181.8,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "IEEE Author Center Graphics Guidelines",
    },
    aiPolicyNote: "IEEE AI 文本披露政策。",
  },
  "ieee-tpami": {
    scopeSummary: "模式识别、计算机视觉、机器学习与人工智能旗舰长文",
    feeAndOaBasis: "传统订阅模式可选混合 OA；具体页数上限与费用请以 IEEE TPAMI 当期官方作者指南核实。",
    figureSpec: {
      singleColumnWidthMm: 88.9,
      doubleColumnWidthMm: 181.8,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "IEEE Author Center Graphics Guidelines",
    },
    aiPolicyNote: "IEEE AI 文本披露政策。",
  },
  "elsevier-media": {
    scopeSummary: "医学影像分析、计算解剖、手术导航与临床验证高影响力期刊",
    feeAndOaBasis: "支持传统订阅与混合 OA；具体 APC 请以 ScienceDirect / MedIA 官网最新页面为准。",
    figureSpec: {
      singleColumnWidthMm: 90,
      doubleColumnWidthMm: 190,
      minPhotoDpi: 300,
      minLineArtDpi: 1000,
      specSource: "MedIA / Elsevier Guide for Authors (300 dpi photo, 1000 dpi bitmap line art)",
    },
    aiPolicyNote: "Elsevier AI 声明政策：需单独说明生成式 AI 辅助写作用途，禁止 AI 署名或伪造科研图像。",
  },
  "elsevier-pr": {
    scopeSummary: "模式识别理论、特征学习、聚类分类与视觉分析",
    feeAndOaBasis: "支持传统订阅与混合 OA；具体 APC 请以 Elsevier Pattern Recognition 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 90,
      doubleColumnWidthMm: 190,
      minPhotoDpi: 300,
      minLineArtDpi: 1000,
      specSource: "Elsevier Artwork Guidelines",
    },
    aiPolicyNote: "Elsevier AI 声明政策。",
  },
  cvpr: {
    scopeSummary: "计算机视觉与模式识别顶会（视觉感知、三维重建、多模态、生成与医学视觉）",
    feeAndOaBasis: "会议注册费模式（非期刊 APC）；具体注册标准请以当届 CVPR 官网公布为准。",
    figureSpec: {
      singleColumnWidthMm: 82.5,
      doubleColumnWidthMm: 174.6,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "CVPR LaTeX two-column layout (column ~82.5 mm)",
    },
    aiPolicyNote: "CVPR 2027 强制要求披露 LLM/AI 使用声明（即使未使用亦须明确声明）。",
  },
  "nature-comms": {
    scopeSummary: "跨学科高影响力综合自然科学研究（需面向更广泛读者说明科学意义与可重复性）",
    feeAndOaBasis:
      "完全开放获取（Gold OA）期刊，录用后收取 APC；最新金额与减免政策请以 Nature Communications 官网为准（不在此臆测数字）。",
    figureSpec: {
      singleColumnWidthMm: 88,
      doubleColumnWidthMm: 180,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "Nature Portfolio Figure Specifications (88 mm single / 180 mm double, sans-serif 5–7 pt)",
    },
    aiPolicyNote:
      "Nature Portfolio AI 政策：必须如实记录工具用途并由作者承担全部科研责任，须配 Reporting Summary。",
  },
  neurips: {
    scopeSummary: "神经信息处理、机器学习理论、深度学习与基础模型顶会",
    feeAndOaBasis: "会议注册费模式；具体费用以当届 NeurIPS 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 139.7,
      doubleColumnWidthMm: 139.7,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "NeurIPS single-column layout (5.5 in = 139.7 mm)",
    },
    aiPolicyNote: "NeurIPS Paper Checklist 与 LLM 使用披露要求。",
  },
  icml: {
    scopeSummary: "国际机器学习顶会（算法、优化、统计学习与实证研究）",
    feeAndOaBasis: "会议注册费模式；具体费用以当届 ICML 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 82.5,
      doubleColumnWidthMm: 171.5,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "ICML two-column layout",
    },
    aiPolicyNote: "ICML 官方 AI/LLM 使用与 Impact Statement 要求。",
  },
  iclr: {
    scopeSummary: "表征学习、深度学习架构、基础模型与理论顶会",
    feeAndOaBasis: "会议注册费模式；具体费用以当届 ICLR 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 139.7,
      doubleColumnWidthMm: 139.7,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "ICLR single-column layout (5.5 in = 139.7 mm)",
    },
    aiPolicyNote: "ICLR 官方 LLM 使用披露与 Reproducibility Statement 要求。",
  },
  miccai: {
    scopeSummary: "医学图像计算与计算机辅助介入顶会",
    feeAndOaBasis: "会议注册费模式；具体费用以当届 MICCAI 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 122,
      doubleColumnWidthMm: 122,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "Springer LNCS single-column layout (122 mm text width)",
    },
    aiPolicyNote: "MICCAI 匿名双盲与 AI 使用及临床伦理/数据可用性声明要求。",
  },
  "acm-mm": {
    scopeSummary: "多媒体计算、跨模态检索、音视频理解与生成顶会",
    feeAndOaBasis: "ACM 会议注册及可选开放获取政策；具体费用请以当届 ACM MM 官网为准。",
    figureSpec: {
      singleColumnWidthMm: 84.5,
      doubleColumnWidthMm: 177.8,
      minPhotoDpi: 300,
      minLineArtDpi: 600,
      specSource: "ACM sigconf two-column layout",
    },
    aiPolicyNote: "ACM Policy on Authorship & Generative AI Disclosure。",
  },
};

function resolveVenueMeta(j: JournalProfile) {
  return (
    KNOWN_VENUE_META[j.id] ?? {
      scopeSummary: j.writingConventions?.styleNotes || "自定义目标刊会（请以官方 Aims & Scope 为准）",
      feeAndOaBasis: "无已核实的官方费用/OA 数据，请查阅目标刊会官网（本工具不猜测费用）。",
      figureSpec: {
        singleColumnWidthMm: j.figureSpec?.singleColMm ?? (j.columns === 1 ? 140 : 85),
        doubleColumnWidthMm: j.figureSpec?.doubleColMm ?? (j.columns === 1 ? 140 : 175),
        minPhotoDpi: 300,
        minLineArtDpi: 600,
        specSource: "通用学术排版建议（未找到该自定义刊的官方图件规格）",
      },
      aiPolicyNote: "请对照该目标刊会官网最新的 AI 使用与伦理披露要求核实声明。",
    }
  );
}

function summarizePageBudget(j: JournalProfile, stage: SubmissionStage): string {
  const specs = (j.submissionRules || []).filter((r) => !r.stages || r.stages.includes(stage));
  const verified = specs.filter((r) => r.authority === "official" && typeof r.max === "number");
  if (verified.length) {
    return verified
      .map(
        (r) =>
          `${r.scopeNote}（上限 ${r.max}，口径：${r.measure === "mainTextPagesExcludingReferences" ? "正文不含文献" : r.measure === "abstractWords" ? "摘要词数" : "含参考文献"}）`,
      )
      .join("；");
  }
  const unverified = specs.find((r) => r.authority === "unverified");
  if (unverified) return `官方页数待核查：${unverified.scopeNote}`;
  return "未核实具体页数硬上限，请查阅官方作者指南";
}

function reviewModelZh(rm: "double_blind" | "single_blind" | "optional_double_blind"): string {
  if (rm === "double_blind") return "双盲评审 (Double-Blind)";
  if (rm === "optional_double_blind") return "默认单盲 / 可选双盲 (Optional Double-Blind)";
  return "单盲评审 (Single-Blind)";
}

/**
 * Compares 2+ candidate submission venues side-by-side against the current manuscript,
 * detailing newly required materials, figures requiring re-layout (column width / DPI),
 * and declarations needing re-verification — without ever fabricating acceptance rates,
 * review turnaround durations, or unverified fees.
 */
export async function compareSubmissionVenues(params: {
  paperDir: string;
  venueIds: string[];
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
}): Promise<VenueComparisonReport> {
  const uniqueIds = [...new Set((params.venueIds || []).map((s) => s.trim()).filter(Boolean))];
  if (uniqueIds.length < 2) {
    throw new AppError(400, "选刊与转投比较至少需要选择 2 个不同的目标刊会");
  }
  const stage: SubmissionStage = params.stage ?? "initial";
  const articleType: SubmissionArticleType = params.articleType ?? "regular";

  const journals: JournalProfile[] = uniqueIds.map((id) => {
    const j = getJournalById(id);
    if (!j) throw new AppError(404, `找不到目标刊会配置: ${id}`);
    return j;
  });

  // Inspect existing figures in paperDir (compiled PDF placements if available, else figure assets)
  const allFiles = walkFiles(params.paperDir);
  const figAssets = allFiles.filter(
    (f) => /\.(?:png|jpe?g|pdf|svg|eps|ai)$/i.test(f) && /(?:fig|img)/i.test(f),
  );
  const mainPdfRel =
    allFiles.find((f) => f === "main.pdf") || allFiles.find((f) => /\.pdf$/i.test(f) && !f.includes("/"));
  let pdfPlacements: Array<{ label: string; widthMm: number; effectivePpi: number | null; kind: string }> =
    [];
  if (mainPdfRel) {
    try {
      const figReport = await inspectCompiledPdfFigures({
        paperDir: params.paperDir,
        pdfRelPath: mainPdfRel,
      });
      pdfPlacements = (figReport.rasterPlacements || []).map((p) => ({
        label: p.label || p.matchedFigurePath || `P${p.page}#${p.pdfObjectNum}`,
        widthMm: p.placedWidthMm,
        effectivePpi: p.effectivePpi ?? null,
        kind: p.figureKind || "unconfirmed",
      }));
    } catch {
      // No compiled PDF or Poppler unavailable: continue with static asset & column-width checks
    }
  }

  // Also scan LaTeX \includegraphics width cues
  const texFiles = allFiles.filter((f) => /\.tex$/i.test(f) && !/^(?:tmp|exports|corpora)\//i.test(f));
  let hasDoubleColFigEnv = false;
  let hasSingleColFigEnv = false;
  for (const tf of texFiles.slice(0, 12)) {
    try {
      const abs = resolveUnder(params.paperDir, tf);
      if (!existsSync(abs) || !statSync(abs).isFile()) continue;
      const content = readFileSync(abs, "utf8");
      if (/\\begin\{figure\*\}/.test(content)) hasDoubleColFigEnv = true;
      if (/\\begin\{figure\}/.test(content)) hasSingleColFigEnv = true;
    } catch {
      // ignore
    }
  }

  const cards: VenueComparisonCard[] = journals.map((j) => {
    const meta = resolveVenueMeta(j);
    const anonPolicy = resolveVenueAnonymityPolicy(j, stage);
    const materials = inspectSubmissionMaterials({
      paperDir: params.paperDir,
      journalId: j.id,
      stage,
    });

    const requiredMaterials = materials.items
      .filter((it) => it.requirement === "required")
      .map((it) => ({ id: it.itemId, title: it.title, status: it.status }));
    const missingRequiredMaterials = requiredMaterials
      .filter((it) => it.status !== "ready")
      .map((it) => it.title);

    const figuresNeedingRelayout: Array<{ figureRef: string; reason: string }> = [];
    for (const pl of pdfPlacements) {
      if (meta.figureSpec.doubleColumnWidthMm && pl.widthMm > meta.figureSpec.doubleColumnWidthMm + 4) {
        figuresNeedingRelayout.push({
          figureRef: pl.label,
          reason: `当前成稿宽 ${pl.widthMm.toFixed(1)} mm 超出 ${j.shortName} 最大版心宽度 ${meta.figureSpec.doubleColumnWidthMm} mm，需缩放重排`,
        });
      }
      const minDpi =
        pl.kind === "line_art"
          ? (meta.figureSpec.minLineArtDpi ?? 600)
          : (meta.figureSpec.minPhotoDpi ?? 300);
      if (pl.effectivePpi !== null && pl.effectivePpi < minDpi) {
        figuresNeedingRelayout.push({
          figureRef: pl.label,
          reason: `当前有效分辨率约 ${Math.round(pl.effectivePpi)} ppi，低于 ${j.shortName} 建议标准 (${minDpi} dpi)`,
        });
      }
    }
    if (j.columns === 1 && hasDoubleColFigEnv) {
      figuresNeedingRelayout.push({
        figureRef: "figure* 环境",
        reason: `${j.shortName} 为单栏模板（版心约 ${meta.figureSpec.singleColumnWidthMm} mm），需将双栏 figure* 调整为单栏 figure 并核对宽图比例`,
      });
    } else if (j.columns === 2 && figAssets.length > 0 && !pdfPlacements.length) {
      figuresNeedingRelayout.push({
        figureRef: `插图资源 (${figAssets.length} 个)`,
        reason: `转投 ${j.shortName}（单栏 ${meta.figureSpec.singleColumnWidthMm} mm / 双栏 ${meta.figureSpec.doubleColumnWidthMm} mm，线图最低 ${meta.figureSpec.minLineArtDpi} dpi）前需按实际栏宽复算有效分辨率与字号`,
      });
    } else if ((hasSingleColFigEnv || hasDoubleColFigEnv) && j.id === "elsevier-media") {
      figuresNeedingRelayout.push({
        figureRef: "位图线图清晰度",
        reason: "MedIA 对位图线图要求最低 1000 dpi（矢量图优先），转投前须逐图核查成稿分辨率",
      });
    }

    const declarationsNeedingReverification = [
      anonPolicy.required
        ? `匿名双盲声明与去署名核查（${j.shortName} ${stage} 阶段强制双盲）`
        : `作者实名署名与致谢/基金核对（${j.shortName} ${stage} 阶段无需匿名）`,
      meta.aiPolicyNote,
      ...(j.id === "nature-comms" ? ["Nature Portfolio Reporting Summary 与数据/代码可用性声明"] : []),
      ...(j.id === "elsevier-media"
        ? ["Statement of Significance 必答项、CRediT 贡献声明与伦理/利益冲突说明"]
        : []),
      ...(j.id === "cvpr" ? ["CVPR 当届官方模板检查、8 页正文边界与 LLM 使用声明"] : []),
    ];

    const officialUrl = j.officialSourceUrl || j.submissionRules?.find((r) => r.source)?.source || null;

    return {
      venueId: j.id,
      name: j.name,
      shortName: j.shortName,
      category: j.category || "journal",
      edition: j.edition,
      officialGuidelinesUrl: officialUrl,
      scopeSummary: meta.scopeSummary,
      reviewModel: anonPolicy.reviewModel,
      reviewModelLabel: reviewModelZh(anonPolicy.reviewModel),
      anonymityRequired: anonPolicy.required,
      pageBudgetSummary: summarizePageBudget(j, stage),
      feeAndOaBasis: meta.feeAndOaBasis,
      acceptanceRateEstimate: null,
      reviewTurnaroundEstimate: null,
      unverifiedMetricsNotice:
        "无官方依据绝不猜测录用率、审稿周期或具体 APC 金额；所有判断均附规则来源或标明待查官网。",
      figureSpec: meta.figureSpec,
      requiredMaterials,
      missingRequiredMaterials,
      figuresNeedingRelayout,
      declarationsNeedingReverification,
    };
  });

  // Compute transfer diffs from first venue (baseline) to every other selected venue
  const transferDiffs: VenueTransferDiff[] = [];
  const base = cards[0];
  const baseMatIds = new Set(base.requiredMaterials.map((m) => m.id));
  for (let i = 1; i < cards.length; i++) {
    const target = cards[i];
    const newlyRequiredMaterials = target.requiredMaterials
      .filter((m) => !baseMatIds.has(m.id))
      .map((m) => m.title);

    const figDiffs: string[] = [];
    if (
      base.figureSpec.singleColumnWidthMm &&
      target.figureSpec.singleColumnWidthMm &&
      Math.abs(base.figureSpec.singleColumnWidthMm - target.figureSpec.singleColumnWidthMm) >= 5
    ) {
      figDiffs.push(
        `单栏宽度变化：${base.shortName} (${base.figureSpec.singleColumnWidthMm} mm) → ${target.shortName} (${target.figureSpec.singleColumnWidthMm} mm)，单栏图字号与长宽比需复核`,
      );
    }
    if (
      base.figureSpec.minLineArtDpi &&
      target.figureSpec.minLineArtDpi &&
      target.figureSpec.minLineArtDpi > base.figureSpec.minLineArtDpi
    ) {
      figDiffs.push(
        `位图线图 DPI 要求提高：${base.figureSpec.minLineArtDpi} dpi → ${target.figureSpec.minLineArtDpi} dpi`,
      );
    }
    for (const f of target.figuresNeedingRelayout) {
      figDiffs.push(`${f.figureRef}：${f.reason}`);
    }

    const reviewModelShift =
      base.anonymityRequired !== target.anonymityRequired
        ? target.anonymityRequired
          ? `审稿制由非匿名转为双盲匿名（转投 ${target.shortName} 须移除作者、机构、致谢及自曝链接并重扫 5 面匿名）`
          : `审稿制由双盲转为单盲/非匿名（转投 ${target.shortName} 须恢复完整作者署名与机构/资助信息）`
        : `审稿制保持一致（${target.reviewModelLabel}）`;

    const declarationsNeedingRecheck = [
      reviewModelShift,
      ...target.declarationsNeedingReverification.filter(
        (d) => !base.declarationsNeedingReverification.includes(d),
      ),
    ];

    transferDiffs.push({
      fromVenueId: base.venueId,
      fromVenueName: base.shortName,
      toVenueId: target.venueId,
      toVenueName: target.shortName,
      newlyRequiredMaterials,
      figuresNeedingRelayout: [...new Set(figDiffs)],
      declarationsNeedingRecheck: [...new Set(declarationsNeedingRecheck)],
      reviewModelShift,
    });
  }

  return {
    comparedAt: Date.now(),
    stage,
    articleType,
    venues: cards,
    transferDiffs,
    strictHonestyPolicy:
      "所有对比项均基于本地已核实规则与当前稿件实测数据；对未核实的录用率、费用与审稿周期一律不作猜测。",
  };
}

export function listComparableVenues() {
  return listJournalsCatalog().map((j) => ({
    id: j.id,
    shortName: j.shortName,
    name: j.name,
    category: j.category || "journal",
    reviewModel: j.reviewModel || (j.category === "conference" ? "double_blind" : "single_blind"),
  }));
}
