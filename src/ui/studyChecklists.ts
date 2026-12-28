import { existsSync, readFileSync } from "node:fs";
import { AppError, resolveUnder, withFileLocks, writeJson } from "../lib/files.js";

export type StudyChecklistId = "claim-2024" | "neurips-ml" | "tripod-ai" | "prisma-2020" | "strobe";

export type ChecklistItemStatus = "unreviewed" | "has_evidence" | "needs_addition" | "not_applicable";

export interface StudyChecklistItemSpec {
  itemNumber: string; // Verbatim original guideline item ID, e.g. "CLAIM-7", "NeurIPS-5"
  section: string;
  topic: string;
  requirement: string;
  neverAutoFabricate?: boolean;
}

export interface StudyChecklistDefinition {
  id: StudyChecklistId;
  name: string;
  studyDomain: string;
  version: string;
  sourceUrl: string;
  verifiedDate: string;
  applicableWhen: string;
  items: StudyChecklistItemSpec[];
}

export interface ChecklistItemResponse {
  itemNumber: string;
  status: ChecklistItemStatus;
  locationFile?: string;
  locationSection?: string;
  locationLine?: number | null;
  locationPage?: number | null;
  evidenceQuote?: string;
  rationale: string;
  confirmedBy?: string;
  updatedAt: number;
}

export interface StoredStudyChecklistsFile {
  schemaVersion: 1;
  updatedAt: number;
  activeChecklistId: StudyChecklistId | null;
  responsesByChecklist: Partial<Record<StudyChecklistId, Record<string, ChecklistItemResponse>>>;
}

export const STUDY_CHECKLIST_CATALOG: Record<StudyChecklistId, StudyChecklistDefinition> = {
  "claim-2024": {
    id: "claim-2024",
    name: "CLAIM 2024（医学影像 AI 报告规范）",
    studyDomain: "医学影像人工智能（诊断、分割、检测、重建等）",
    version: "CLAIM 2024 Update",
    sourceUrl: "https://pmc.ncbi.nlm.nih.gov/articles/PMC11304031/",
    verifiedDate: "2026-12-27",
    applicableWhen: "仅适用于医学影像 AI 方法与应用研究，不加载系统综述或临床随机试验条目",
    items: [
      {
        itemNumber: "CLAIM-1",
        section: "Title / Abstract",
        topic: "AI 方法与影像任务标识",
        requirement: "在题目或摘要中明确说明所使用的医学影像 AI 方法类型与临床任务。",
      },
      {
        itemNumber: "CLAIM-2",
        section: "Title / Abstract",
        topic: "结构化摘要要素",
        requirement: "摘要涵盖研究背景、数据集规模与来源、评估指标及主要发现（含不确定性）。",
      },
      {
        itemNumber: "CLAIM-4",
        section: "Introduction",
        topic: "研究目标与临床用途",
        requirement: "明确临床使用场景、预期受益群体与待解决的现有局限。",
      },
      {
        itemNumber: "CLAIM-5",
        section: "Methods · Study Design",
        topic: "前瞻性/回顾性与多中心设计",
        requirement: "说明研究属于前瞻性还是回顾性、单中心还是多中心及研究周期。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-7",
        section: "Methods · Data",
        topic: "数据来源与伦理审批",
        requirement: "说明数据采集来源、伦理审批编号或知情同意豁免情况（绝不可自动编造批号）。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-9",
        section: "Methods · Data",
        topic: "纳入与排除标准",
        requirement: "明确病例或图像纳入、排除标准及最终剔除样本数与原因。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-11",
        section: "Methods · Data",
        topic: "图像预处理步骤",
        requirement: "详细描述重采样、强度归一化、配准、裁剪及去标识化等预处理流程。",
      },
      {
        itemNumber: "CLAIM-14",
        section: "Methods · Ground Truth",
        topic: "金标准/参考标准定义",
        requirement: "说明标注或金标准来源、标注者资质人数及一致性（如 Kappa/ICC）。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-20",
        section: "Methods · Data Partitions",
        topic: "患者级划分防泄漏",
        requirement: "明确训练/验证/测试集比例，并确认同一受试者或机构未跨集合泄漏。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-22",
        section: "Methods · Model",
        topic: "模型结构与输入输出",
        requirement: "清晰描述模型架构、输入维度、输出形式及可复现的软件/硬件环境。",
      },
      {
        itemNumber: "CLAIM-25",
        section: "Methods · Training",
        topic: "训练超参、增强与随机种子",
        requirement: "列出优化器、学习率策略、数据增强、早停条件与随机种子设置。",
      },
      {
        itemNumber: "CLAIM-28",
        section: "Methods · Evaluation",
        topic: "性能指标与统计检验",
        requirement: "说明核心评价指标、95% 置信区间或多次重复离散度、多重比较及统计检验方法。",
      },
      {
        itemNumber: "CLAIM-32",
        section: "Methods · Evaluation",
        topic: "外部验证与鲁棒性",
        requirement: "说明外部独立测试集验证、亚组分析（如设备/年龄/性别）及失败案例分析。",
      },
      {
        itemNumber: "CLAIM-35",
        section: "Results",
        topic: "病例流与人口学特征",
        requirement: "报告各数据集样本量、受试者流转（建议流程图）与基线人口学分布。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "CLAIM-37",
        section: "Results",
        topic: "模型表现与不确定性",
        requirement: "按训练/验证/外部测试分别给出指标点估计与不确定性区间。",
      },
      {
        itemNumber: "CLAIM-40",
        section: "Discussion",
        topic: "局限性、偏倚与泛化边界",
        requirement: "讨论数据偏倚、域偏移、潜在临床风险与不能外推的适用边界。",
      },
      {
        itemNumber: "CLAIM-42",
        section: "Other Information",
        topic: "注册号、代码与数据可用性",
        requirement: "声明研究注册号（如适用）、代码/权重公开地址、数据申请途径与资助来源。",
        neverAutoFabricate: true,
      },
    ],
  },
  "neurips-ml": {
    id: "neurips-ml",
    name: "NeurIPS Paper Checklist（机器学习研究检查表）",
    studyDomain: "机器学习、深度学习、计算机视觉与理论/实证算法研究",
    version: "NeurIPS Paper Checklist",
    sourceUrl: "https://neurips.cc/public/guides/PaperChecklist",
    verifiedDate: "2026-12-27",
    applicableWhen: "仅适用于机器学习方法、基准与理论实证论文，不加载临床医学或系统综述条目",
    items: [
      {
        itemNumber: "NeurIPS-1",
        section: "Claims",
        topic: "核心主张与实验匹配",
        requirement: "摘要与引言中的主要主张均与理论推导或实验结果严格一致并说明边界。",
      },
      {
        itemNumber: "NeurIPS-2",
        section: "Limitations",
        topic: "独立局限性讨论",
        requirement: "明确讨论方法假设、计算开销、失效场景及结论不成立的条件。",
      },
      {
        itemNumber: "NeurIPS-3",
        section: "Theory",
        topic: "理论假设与完整证明",
        requirement: "所有定理均列出完整前提假设并在正文或附录提供完整证明。",
      },
      {
        itemNumber: "NeurIPS-4",
        section: "Reproducibility",
        topic: "实验可复现性细节",
        requirement: "完整披露数据集切分、超参数搜索范围、预处理与评测协议。",
      },
      {
        itemNumber: "NeurIPS-5",
        section: "Open Access",
        topic: "代码与数据访问",
        requirement: "说明匿名审阅或终稿阶段的代码与脚本获取方式及复现命令。",
      },
      {
        itemNumber: "NeurIPS-6",
        section: "Experimental Setting",
        topic: "训练与评测细节",
        requirement: "报告全部超参、基线公平调优方式与随机种子设定。",
      },
      {
        itemNumber: "NeurIPS-7",
        section: "Error Bars",
        topic: "误差棒与统计显著性",
        requirement: "报告多次随机种子/交叉验证的均值与离散度（明确是 SD、SE 还是 95% CI）。",
      },
      {
        itemNumber: "NeurIPS-8",
        section: "Compute",
        topic: "算力与运行时间",
        requirement: "报告 GPU/CPU 型号、单次与总实验时长及显存消耗。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "NeurIPS-10",
        section: "Broader Impacts",
        topic: "社会影响与潜在滥用风险",
        requirement: "讨论潜在正面/负面社会影响及相应缓解措施。",
      },
      {
        itemNumber: "NeurIPS-12",
        section: "Licenses",
        topic: "既有资产与许可证",
        requirement: "准确引用所使用的开源数据集、预训练模型及对应许可证。",
      },
      {
        itemNumber: "NeurIPS-15",
        section: "Human Subjects",
        topic: "人类受试者与伦理审查",
        requirement: "如涉及人工标注或用户实验，说明报酬标准、知情同意与 IRB 审批。",
        neverAutoFabricate: true,
      },
    ],
  },
  "tripod-ai": {
    id: "tripod-ai",
    name: "TRIPOD+AI（临床预测模型报告规范）",
    studyDomain: "基于回归或机器学习的临床诊断/预后预测模型开发与验证",
    version: "TRIPOD+AI (BMJ 2024)",
    sourceUrl: "https://equator-network.org/reporting-guidelines/tripod/",
    verifiedDate: "2026-12-27",
    applicableWhen: "仅适用于临床预测模型开发、更新或外部验证研究",
    items: [
      {
        itemNumber: "TRIPOD-1",
        section: "Title",
        topic: "标识开发或验证研究",
        requirement: "在题目中明确指出模型开发、验证还是两者兼具，以及目标人群与结局。",
      },
      {
        itemNumber: "TRIPOD-5",
        section: "Methods · Source of Data",
        topic: "队列来源与时间窗",
        requirement: "描述队列/病例对照设计、数据采集起止时间与中心分布。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "TRIPOD-7",
        section: "Methods · Outcome",
        topic: "结局定义与盲法评估",
        requirement: "明确临床结局定义、评估时间点及评估者是否对预测因子设盲。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "TRIPOD-9",
        section: "Methods · Missing Data",
        topic: "缺失数据处理策略",
        requirement: "报告各预测因子缺失比例与插补或完整病例处理方式。",
      },
      {
        itemNumber: "TRIPOD-11",
        section: "Methods · Sample Size",
        topic: "样本量与事件数依据",
        requirement: "说明样本量与阳性事件数（EPV）的计算依据。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "TRIPOD-14",
        section: "Methods · Fairness",
        topic: "亚组公平性与校准",
        requirement: "说明不同人群亚组上的区分度、校准曲线（Calibration）与净获益（DCA）。",
      },
      {
        itemNumber: "TRIPOD-22",
        section: "Results",
        topic: "校准与区分度完整报告",
        requirement: "报告 AUROC/C-index、校准斜率/截距与置信区间，并给出可复算模型规格。",
      },
      {
        itemNumber: "TRIPOD-27a",
        section: "Other",
        topic: "方案注册与患者/公众参与",
        requirement: "说明研究方案是否预注册以及患者或公众参与（PPI）情况。",
        neverAutoFabricate: true,
      },
    ],
  },
  "prisma-2020": {
    id: "prisma-2020",
    name: "PRISMA 2020（系统综述与 Meta 分析规范）",
    studyDomain: "系统综述（Systematic Review）与 Meta 分析",
    version: "PRISMA 2020",
    sourceUrl: "https://www.prisma-statement.org/prisma-2020",
    verifiedDate: "2026-12-27",
    applicableWhen: "仅适用于系统综述与 Meta 分析，不加载普通 Related Work",
    items: [
      {
        itemNumber: "PRISMA-1",
        section: "Title",
        topic: "标明系统综述",
        requirement: "在标题中明确标出该研究为系统综述（或 Meta 分析）。",
      },
      {
        itemNumber: "PRISMA-5",
        section: "Methods · Eligibility",
        topic: "纳入与排除标准",
        requirement: "明确研究纳入排除标准以及合成结果分组方式。",
      },
      {
        itemNumber: "PRISMA-6",
        section: "Methods · Information Sources",
        topic: "数据库与末次检索日期",
        requirement: "列出所有检索的数据库、注册平台及各自最后检索日期。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "PRISMA-7",
        section: "Methods · Search Strategy",
        topic: "完整可复现检索式",
        requirement: "提供至少全部数据库的完整布尔检索式、过滤条件与限制。",
      },
      {
        itemNumber: "PRISMA-11",
        section: "Methods · Risk of Bias",
        topic: "偏倚风险评估工具",
        requirement: "说明偏倚风险评估工具及独立评估人数与分歧处理机制。",
      },
      {
        itemNumber: "PRISMA-16a",
        section: "Results · Study Selection",
        topic: "PRISMA 筛选流程图",
        requirement: "报告初检、去重、初筛、全文排查与最终纳入数量及排除原因。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "PRISMA-24a",
        section: "Other · Registration",
        topic: "PROSPERO 等预注册信息",
        requirement: "提供综述预注册平台与编号，或明确声明未注册。",
        neverAutoFabricate: true,
      },
    ],
  },
  strobe: {
    id: "strobe",
    name: "STROBE（观察性研究报告规范）",
    studyDomain: "队列研究、病例对照研究与横断面观察性研究",
    version: "STROBE Statement",
    sourceUrl: "https://www.strobe-statement.org/",
    verifiedDate: "2026-12-27",
    applicableWhen: "仅适用于观察性流行病学或临床观察性研究",
    items: [
      {
        itemNumber: "STROBE-1a",
        section: "Title / Abstract",
        topic: "标明观察性设计类型",
        requirement: "在题目或摘要中指明队列、病例对照或横断面研究设计。",
      },
      {
        itemNumber: "STROBE-5",
        section: "Methods · Setting",
        topic: "研究场所与随访周期",
        requirement: "描述研究地点、招募时间、暴露与随访起止日期。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "STROBE-7",
        section: "Methods · Variables",
        topic: "结局、暴露与混杂因素",
        requirement: "清晰定义所有结局、暴露变量、潜在混杂因素及效应修饰因子。",
      },
      {
        itemNumber: "STROBE-9",
        section: "Methods · Bias",
        topic: "偏倚控制措施",
        requirement: "说明针对选择偏倚、信息偏倚与混杂偏倚所采取的控制措施。",
      },
      {
        itemNumber: "STROBE-12",
        section: "Methods · Statistical Methods",
        topic: "统计模型与敏感性分析",
        requirement: "描述混杂校正方法、缺失值处理、亚组交互检验及敏感性分析。",
      },
      {
        itemNumber: "STROBE-13a",
        section: "Results · Participants",
        topic: "各阶段受试者人数",
        requirement: "报告符合条件、纳入、随访完成与纳入分析的各阶段人数及失访原因。",
        neverAutoFabricate: true,
      },
      {
        itemNumber: "STROBE-19",
        section: "Discussion · Limitations",
        topic: "局限性与因果推断边界",
        requirement: "讨论潜在偏倚方向和幅度，避免将观察性关联表述为因果关系。",
      },
    ],
  },
};

function checklistStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/study-checklists.json", true);
}

export function loadStudyChecklistStore(paperDir: string): StoredStudyChecklistsFile {
  const fp = checklistStorePath(paperDir);
  if (!existsSync(fp)) {
    return { schemaVersion: 1, updatedAt: 0, activeChecklistId: null, responsesByChecklist: {} };
  }
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    activeChecklistId: parsed?.activeChecklistId ?? null,
    responsesByChecklist: parsed?.responsesByChecklist || {},
  };
}

export function restoreStudyChecklistsFromBackup(paperDir: string): {
  ok: true;
  store: StoredStudyChecklistsFile;
} {
  const fp = checklistStorePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到研究检查表备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, store: loadStudyChecklistStore(paperDir) };
  });
}

export function getStudyChecklistState(params: { paperDir: string; checklistId?: StudyChecklistId }) {
  const store = loadStudyChecklistStore(params.paperDir);
  const selectedId = params.checklistId ?? store.activeChecklistId;
  const available = Object.values(STUDY_CHECKLIST_CATALOG).map((c) => ({
    id: c.id,
    name: c.name,
    studyDomain: c.studyDomain,
    version: c.version,
    itemCount: c.items.length,
    sourceUrl: c.sourceUrl,
  }));

  if (!selectedId || !STUDY_CHECKLIST_CATALOG[selectedId]) {
    return {
      updatedAt: store.updatedAt,
      activeChecklistId: null,
      available,
      checklist: null,
      items: [],
      summary: { total: 0, hasEvidence: 0, needsAddition: 0, notApplicable: 0, unreviewed: 0 },
    };
  }

  const def = STUDY_CHECKLIST_CATALOG[selectedId];
  const savedMap = store.responsesByChecklist[selectedId] || {};
  const items = def.items.map((spec) => {
    const resp = savedMap[spec.itemNumber];
    return {
      ...spec,
      status: resp?.status ?? ("unreviewed" as ChecklistItemStatus),
      locationFile: resp?.locationFile || "",
      locationSection: resp?.locationSection || "",
      locationLine: resp?.locationLine ?? null,
      locationPage: resp?.locationPage ?? null,
      evidenceQuote: resp?.evidenceQuote || "",
      rationale: resp?.rationale || "",
      confirmedBy: resp?.confirmedBy || "",
      updatedAt: resp?.updatedAt ?? 0,
    };
  });

  return {
    updatedAt: store.updatedAt,
    activeChecklistId: selectedId,
    available,
    checklist: {
      id: def.id,
      name: def.name,
      studyDomain: def.studyDomain,
      version: def.version,
      sourceUrl: def.sourceUrl,
      verifiedDate: def.verifiedDate,
      applicableWhen: def.applicableWhen,
    },
    items,
    summary: {
      total: items.length,
      hasEvidence: items.filter((i) => i.status === "has_evidence").length,
      needsAddition: items.filter((i) => i.status === "needs_addition").length,
      notApplicable: items.filter((i) => i.status === "not_applicable").length,
      unreviewed: items.filter((i) => i.status === "unreviewed").length,
    },
  };
}

export function saveStudyChecklistItem(params: {
  paperDir: string;
  checklistId: StudyChecklistId;
  ifUpdatedAt?: number;
  setActiveOnly?: boolean;
  itemNumber?: string;
  status?: ChecklistItemStatus;
  locationFile?: string;
  locationSection?: string;
  locationLine?: number | null;
  locationPage?: number | null;
  evidenceQuote?: string;
  rationale?: string;
  confirmedBy?: string;
}) {
  const def = STUDY_CHECKLIST_CATALOG[params.checklistId];
  if (!def) throw new AppError(400, `未知的研究类型检查表: ${params.checklistId}`);
  const fp = checklistStorePath(params.paperDir);

  return withFileLocks([fp], () => {
    const store = loadStudyChecklistStore(params.paperDir);
    if (params.ifUpdatedAt !== undefined && store.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "研究检查表已被其他操作更新，请刷新后重试");
    }

    const updatedAt = Math.max(Date.now(), store.updatedAt + 1);
    const next: StoredStudyChecklistsFile = {
      schemaVersion: 1,
      updatedAt,
      activeChecklistId: params.checklistId,
      responsesByChecklist: structuredClone(store.responsesByChecklist),
    };

    if (!params.setActiveOnly && params.itemNumber) {
      const spec = def.items.find((i) => i.itemNumber === params.itemNumber);
      if (!spec) {
        throw new AppError(
          400,
          `条目 ${params.itemNumber} 不属于当前所选检查表 ${def.name}（每种研究仅加载适用条目）`,
        );
      }
      const status = params.status ?? "unreviewed";
      const rationale = (params.rationale ?? "").trim();
      const locFile = (params.locationFile ?? "").trim().replace(/\\/g, "/");
      const locSection = (params.locationSection ?? "").trim();

      if ((status === "not_applicable" || status === "needs_addition") && !rationale) {
        throw new AppError(
          400,
          `将 ${spec.itemNumber} 标为「${status === "not_applicable" ? "不适用" : "需补充"}」时必须填写理由`,
        );
      }
      if (status === "has_evidence" && !locFile && !locSection) {
        throw new AppError(
          400,
          `将 ${spec.itemNumber} 标为「有证据」时必须填写稿件文件或章节/页码位置（不可空填）`,
        );
      }

      const bucket = next.responsesByChecklist[params.checklistId] || {};
      bucket[spec.itemNumber] = {
        itemNumber: spec.itemNumber,
        status,
        locationFile: locFile || undefined,
        locationSection: locSection || undefined,
        locationLine:
          typeof params.locationLine === "number" && params.locationLine >= 1
            ? Math.floor(params.locationLine)
            : null,
        locationPage:
          typeof params.locationPage === "number" && params.locationPage >= 1
            ? Math.floor(params.locationPage)
            : null,
        evidenceQuote: (params.evidenceQuote ?? "").trim() || undefined,
        rationale,
        confirmedBy: (params.confirmedBy ?? "").trim() || undefined,
        updatedAt,
      };
      next.responsesByChecklist[params.checklistId] = bucket;
    }

    writeJson(fp, next);
    return {
      ok: true as const,
      state: getStudyChecklistState({ paperDir: params.paperDir, checklistId: params.checklistId }),
    };
  });
}

export function exportStudyChecklistReport(params: { paperDir: string; checklistId: StudyChecklistId }): {
  checklistId: StudyChecklistId;
  checklistName: string;
  sourceUrl: string;
  markdown: string;
  latexTable: string;
} {
  const st = getStudyChecklistState(params);
  if (!st.checklist) throw new AppError(404, "未选择研究检查表");
  const statusZh: Record<ChecklistItemStatus, string> = {
    has_evidence: "有证据 (Reported)",
    needs_addition: "需补充 (Needs Addition)",
    not_applicable: "不适用 (N/A)",
    unreviewed: "待核查 (Unreviewed)",
  };

  const formatLoc = (it: (typeof st.items)[number]) => {
    const parts: string[] = [];
    if (it.locationFile) parts.push(it.locationFile + (it.locationLine ? `:L${it.locationLine}` : ""));
    if (it.locationSection) parts.push(it.locationSection);
    if (it.locationPage) parts.push(`Page ${it.locationPage}`);
    return parts.join(" · ") || "—";
  };

  const mdLines = [
    `# ${st.checklist.name}`,
    "",
    `- 版本与出处：${st.checklist.version} (${st.checklist.sourceUrl})`,
    `- 核对进度：共 ${st.summary.total} 项（有证据 ${st.summary.hasEvidence} / 需补充 ${st.summary.needsAddition} / 不适用 ${st.summary.notApplicable} / 待核查 ${st.summary.unreviewed}）`,
    "",
    "| 原版编号 | 章节 | 核对要点 | 状态 | 稿件位置 | 理由与说明 |",
    "| --- | --- | --- | --- | --- | --- |",
    ...st.items.map(
      (it) =>
        `| ${it.itemNumber} | ${it.section} | ${it.topic} | ${statusZh[it.status]} | ${formatLoc(it)} | ${(it.rationale || it.evidenceQuote || "—").replace(/\|/g, "\\|")} |`,
    ),
    "",
  ];

  const esc = (s: string) =>
    String(s).replace(/[\\&%$#_{}~^]/g, (ch) => {
      if (ch === "\\") return "\\textbackslash{}";
      if (ch === "~") return "\\textasciitilde{}";
      if (ch === "^") return "\\textasciicircum{}";
      return "\\" + ch;
    });
  const texLines = [
    "% Reporting Checklist Export — preserves verbatim guideline item numbers",
    "\\begin{table}[htbp]",
    "\\centering",
    `\\caption{${esc(st.checklist.name)} Compliance Summary}`,
    "\\begin{tabular}{llllp{5.5cm}}",
    "\\toprule",
    "Item ID & Section & Status & Manuscript Location & Notes \\\\",
    "\\midrule",
    ...st.items.map(
      (it) =>
        `${esc(it.itemNumber)} & ${esc(it.section)} & ${esc(statusZh[it.status])} & ${esc(formatLoc(it))} & ${esc((it.rationale || it.evidenceQuote || "--").slice(0, 140))} \\\\`,
    ),
    "\\bottomrule",
    "\\end{tabular}",
    "\\end{table}",
  ];

  return {
    checklistId: st.checklist.id,
    checklistName: st.checklist.name,
    sourceUrl: st.checklist.sourceUrl,
    markdown: mdLines.join("\n"),
    latexTable: texLines.join("\n"),
  };
}
