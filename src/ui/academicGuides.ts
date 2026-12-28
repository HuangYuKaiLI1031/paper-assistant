export interface AcademicGuideCard {
  id: string;
  kind: "section" | "figure";
  matchPattern: RegExp;
  shortTag: string;
  titleZh: string;
  titleEn: string;
  authorities: string[];
  coreRule: string;
  checklist: string[];
  antiPatterns: string[];
  aiAuditPrompt: string;
}

export const ANTI_AIGC_CLICHES = [
  "delve into",
  "pivotal",
  "testament to",
  "underscores",
  "tapestry",
  "realm of",
  "revolutionary",
  "groundbreaking",
] as const;

export const ACADEMIC_GUIDE_CARDS: AcademicGuideCard[] = [
  {
    id: "sec-title-keywords",
    kind: "section",
    matchPattern: /\\title\b|keywords|标题|题目|关键词/i,
    shortTag: "标题/关键词",
    titleZh: "标题与关键词要诀",
    titleEn: "Title & Keywords",
    authorities: ["Mensh & Kording 2017", "Nature Author Guide"],
    coreRule: "在 12–15 个实词内前置「研究对象 + 核心机制 + 关键结果」，让检索者一眼抓准贡献。",
    checklist: [
      "前 5 个词放入高信息量领域名词，按目标刊习惯选陈述式（直接亮结论）或精准描述式。",
      "选 4–6 个正交关键词补充检索维度，避免与标题原词简单重复。",
      "缩写仅限领域公认词（如 MRI、LLM），不放自造项目代号而无解释。",
    ],
    antiPatterns: [
      "空洞前缀：A Study of... / Towards... / Novel... / An Investigation into...",
      "堆砌模糊形容词却看不出具体任务与机制。",
    ],
    aiAuditPrompt:
      "请按 Mensh & Kording 与顶刊标题规范审视当前论文标题与关键词：剔除 A Study of/Novel/Towards 等空洞前缀，给出 3 个高辨识度候选标题（描述式与结论式各备选）及正交关键词建议。",
  },
  {
    id: "sec-abstract",
    kind: "section",
    matchPattern: /abstract|摘要/i,
    shortTag: "摘要五步法",
    titleZh: "摘要（Nature 五步结构法）",
    titleEn: "Abstract (5-Move Structure)",
    authorities: ["Nature Summary Paragraph", "Mensh & Kording 2017"],
    coreRule: "用 5 步自足微缩全文，让跨子领域同行不翻正文也能读懂痛点、机制、主指标与适用边界。",
    checklist: [
      "① 背景 (1–2句)：交代真实领域需求与研究舞台。",
      "② 痛点 (However...)：直指现有方法在何种条件下失效。",
      "③ 破局 (Here we show/propose...)：一句话点明核心机制。",
      "④ 定量主结果：给出具体数据集/基准上的核心指标提升（严格与正文表格一致）。",
      "⑤ 边界与启示：校准结论适用范围与实际意义。",
    ],
    antiPatterns: [
      "摘要内塞入文献引用编号、未展开缩写或“结果将在正文讨论”式悬念废话。",
      "无数字支撑的夸张副词（vastly superior, groundbreaking）。",
    ],
    aiAuditPrompt:
      "请按 Nature 五步摘要法（背景→具体痛点→核心机制→定量主结果→校准边界）诊断当前摘要，标出缺失步骤、AIGC套话或与正文不一致的风险点，并给出紧凑改写建议（严禁编造任何数值）。",
  },
  {
    id: "sec-introduction",
    kind: "section",
    matchPattern: /intro|introduction|引言|绪论/i,
    shortTag: "引言 CARS",
    titleZh: "引言（CARS 模型 + 可证伪贡献）",
    titleEn: "Introduction (CARS + Verifiable Contributions)",
    authorities: ["Swales CARS", "Simon Peyton Jones", "CS197 Bit-Flip"],
    coreRule: "快速从大背景收束到「被前人默认却不成立的隐含假设 (Bit-Flip)」，尽早亮出唯一核心洞察。",
    checklist: [
      "Move 1 立舞台：用具体场景代价切入，不写教科书式历史铺垫。",
      "Move 2 破假设 (Bit-Flip)：指出前人方法共同依赖哪条隐含假设及其失效边界。",
      "Move 3 亮王牌 (One Ping)：在第一页就用清晰例子说透本文核心机制。",
      "可核验贡献清单：列 3–4 条可证伪贡献，每条直接绑定后文 \\ref{sec:...} 或核心图表。",
    ],
    antiPatterns: [
      "末尾冗余的八股路线图段（The rest of this paper is organized as follows...）。",
      "把核心想法藏到第 4 页才揭晓，或罗列不可证伪的“功能堆砌”当贡献。",
    ],
    aiAuditPrompt:
      "请用 Swales CARS 模型、CS197 Bit-Flip 假设翻转与 Simon Peyton Jones 贡献规范检查当前引言：隐含假设翻转是否锋利？核心洞察是否尽早出场？贡献列表是否可证伪并直连后文 \\ref？",
  },
  {
    id: "sec-related-work",
    kind: "section",
    matchPattern: /related|literature|background|prior|相关工作|文献综述/i,
    shortTag: "相关工作谱系",
    titleZh: "相关工作（谱系分类对比法）",
    titleEn: "Related Work (Thematic Taxonomy)",
    authorities: ["Simon Peyton Jones", "Swales & Feak"],
    coreRule: "按技术路线或权衡维度构建「方法谱系对比」，用学术善意肯定前人长处后再点出结构性空缺。",
    checklist: [
      "按 2–4 个方法流派或设计权衡轴组织小节，而非按发表年份流水账排列。",
      "善意对待基线（Charitable framing）：先肯定其解决了什么，再指出何种约束下不足。",
      "每小节末尾用 1–2 句自然收束到本文机制如何弥合该权衡缺口。",
    ],
    antiPatterns: [
      "流水账罗列：Author A [1] 做了 X；Author B [2] 做了 Y；Author C [3] 做了 Z。",
      "稻草人式贬低前人工作（Straw-manning）来硬凑创新性。",
    ],
    aiAuditPrompt:
      "请检查当前相关工作章节是否存在“[1]做了X，[2]做了Y”的时间流水账或贬低基线倾向，并建议如何按方法流派/权衡维度重构为清晰的学术谱系对比（保留全部真实 \\cite 不变）。",
  },
  {
    id: "sec-methods",
    kind: "section",
    matchPattern: /method|approach|methodology|algorithm|model|framework|方法|算法|模型/i,
    shortTag: "方法自顶向下",
    titleZh: "方法（自顶向下与可复现纪律）",
    titleEn: "Methods (Top-Down & Reproducible)",
    authorities: ["Mensh & Kording 2017", "Gopen & Swan 1990"],
    coreRule: "先给系统总览与设计直觉，再下沉到严谨公式；每个符号首次出场即定义且全文一符一义。",
    checklist: [
      "开篇形式化定义输入、输出、优化目标，并指向总览架构图（Fig. 1/2）。",
      "每个子模块遵循 C-C-C：该模块解决什么子瓶颈 → 数学定义 → 为何这样设计有效。",
      "明确张量维度、物理单位与超参角色；把模型原理与数据集/训练工程细节分层交代。",
    ],
    antiPatterns: [
      "一上来堆砌十几个未交代动机的数学符号（Notation soup）。",
      "同一字母在不同小节指代不同变量，或遗漏随机种子/划分协议等复现关键项。",
    ],
    aiAuditPrompt:
      "请按自顶向下原则与 Mensh & Kording C-C-C 结构诊断当前方法章节：是否先给总览直觉再进公式？各模块动机是否清晰？是否存在未定义或跨节冲突的数学符号？",
  },
  {
    id: "sec-results",
    kind: "section",
    matchPattern: /result|experiment|evaluation|ablation|empirical|实验|结果|评估|消融/i,
    shortTag: "结果结论先行",
    titleZh: "实验结果（结论先行与消融纪律）",
    titleEn: "Results (Claim-Led & Ablation Discipline)",
    authorities: ["Gopen & Swan 1990", "Mensh & Kording 2017"],
    coreRule: "每段首句直接亮出实验发现（把图表号放括号作证据），并用无混杂消融单独验证核心翻转假设。",
    checklist: [
      "主题句结论先行：「方法 X 在低剂量队列将误差降低 18% (Table 2)」，而非「Table 2 展示了实验结果」。",
      "公平对比：确认基线在相同数据划分、调参预算与评价口径下比较。",
      "决定性消融：剥离额外参数量/数据量等混杂因素，单独证明核心 Bit-Flip 机制贡献。",
      "完整报告样本量 n、误差范围（SD / SEM / 95% CI）以及极端/失败边界表现。",
    ],
    antiPatterns: [
      "指针式废话开头：Table 1 shows... / Figure 3 illustrates the results of...",
      "只报均值不报离散度，或回避方法失效的边界条件。",
    ],
    aiAuditPrompt:
      "请检查当前实验结果章节：将“Table X shows...”指针式开头改写为结论先行主题句（严禁改动任何数值、单位、正负号与方法归属），并指出消融论证或统计报告（n/误差棒）可补强之处。",
  },
  {
    id: "sec-discussion-conclusion",
    kind: "section",
    matchPattern: /discussion|conclusion|limitation|future|讨论|结论|局限|展望/i,
    shortTag: "讨论/局限倒漏斗",
    titleZh: "讨论与结论（倒漏斗与诚实局限）",
    titleEn: "Discussion & Conclusion (Inverted Funnel)",
    authorities: ["Mensh & Kording 2017", "Whitesides 2004"],
    coreRule: "从核心问题的正面回答出发，向外延展到机理解释、前人异同、诚实局限与可检验的下一步。",
    checklist: [
      "首段直接回应引言提出的核心科学问题，与摘要主张严丝合缝。",
      "解释指标提升背后的机理原因，客观分析与前人结论一致或相左之处。",
      "坦诚交代具体失效模式与适用前提（审稿人更信任主动划清边界的作者）。",
      "提出具体、可操作、可证伪的后续验证问题，而非空泛口号。",
    ],
    antiPatterns: [
      "把摘要原封不动复制粘贴一遍充当结论。",
      "在结论中突然抛出一组正文从未出现过的新实验数据，或写假局限。",
    ],
    aiAuditPrompt:
      "请按倒漏斗结构审视当前讨论与结论章节：是否清晰回应了引言核心问题而未简单照搬摘要？结论力度是否被实验证据严格校准？局限性表述是否诚实得体？",
  },
  {
    id: "fig-architecture-schematic",
    kind: "figure",
    matchPattern: /arch|overview|pipeline|schematic|framework|架构|流程|总览|原理/i,
    shortTag: "架构原理图",
    titleZh: "架构与方法原理图十诫",
    titleEn: "Architecture & Pipeline Schematics",
    authorities: ["Bang Wong (Nature Methods)", "Whitesides 2004"],
    coreRule: "单一主阅读轴 + 视觉显著性分层，让审稿人 10 秒内看懂数据流向与你的核心创新模块。",
    checklist: [
      "严格沿「从左到右」或「从上到下」单一主轴排版，利用相近性分组（Gestalt）。",
      "常规/冻结骨干用低饱和中性灰退后，仅用 1 种主强调色聚焦核心创新模块。",
      "区分箭头语义：如实线表前向张量流、虚线表损失监督或梯度反传，并在图注交代。",
      "图中数学符号与方法章节公式字体、上下标保持 100% 一致，缩印后字号 ≥7pt。",
    ],
    antiPatterns: [
      "交叉缠绕的“意大利面条”连线与大小不一的文本框。",
      "3D 立体阴影、刺眼彩虹渐变背景或无关剪贴画装饰（Chartjunk）。",
    ],
    aiAuditPrompt:
      "请按 Bang Wong (Nature Methods) 架构图视觉层级规范，帮我规划或优化当前论文总览图的模块主轴流向、中性灰vs强调色分层、箭头语义区分与公式符号对齐。",
  },
  {
    id: "fig-quantitative-plot",
    kind: "figure",
    matchPattern: /plot|line|bar|scatter|ablation|error|曲线|柱状|散点|误差/i,
    shortTag: "定量误差图",
    titleZh: "定量对比与误差分布图要诀",
    titleEn: "Quantitative Plots & Uncertainty",
    authorities: ["Claus Wilke 2019", "Rougier et al. 2014"],
    coreRule: "最大化数据墨水比：优先曲线旁直接标注、双重编码防黑白打印失真，并诚实展示数据离散度。",
    checklist: [
      "曲线较少时优先在曲线末端直接标方法名（Direct labeling），减少视线来回跳图例。",
      "双重编码（Redundant coding）：Okabe-Ito 色盲安全色 + 不同线型/点形，黑白打印亦清晰。",
      "小样本连续数据尽量叠加原始散点/配对连线或置信区间，柱状图 Y 轴必须从 0 起算。",
      "坐标轴完整标明「物理量 + 单位 + 优劣方向（↑/↓）」。",
    ],
    antiPatterns: [
      "软件默认灰底粗网格线、截断非零基线的柱状图造成视觉夸大。",
      "画了误差棒却不写明究竟是 ±SD、±SEM 还是 95% CI。",
    ],
    aiAuditPrompt:
      "请按 Claus Wilke 与 Rougier 科研图表十诫检查该定量图的坐标轴单位、零基线、直接标注、色盲/黑白双重编码以及误差棒（SD/SEM/95% CI）定义完整性。",
  },
  {
    id: "fig-colormap-heatmap",
    kind: "figure",
    matchPattern: /heatmap|colormap|attention|spatial|color|热力|色阶|配色/i,
    shortTag: "科学配色/热力图",
    titleZh: "热力图与科学无障碍配色规范",
    titleEn: "Scientific Colormaps & Accessibility",
    authorities: ["Fabio Crameri et al. (Nat Commun 2020)", "Okabe & Ito"],
    coreRule: "色阶几何结构必须匹配数据数学属性，严禁使用制造虚假视觉边界的 Jet/Rainbow 彩虹色。",
    checklist: [
      "单调连续量 (0→max)：选用感知均匀色阶（viridis / cividis / batlow）。",
      "正负发散量 (-→0→+)：中性色必须严格锚定在零点或物理阈值（RdBu / vik）。",
      "离散分类 (≤7类)：采用 Okabe-Ito 色盲友好调色板，锁定本文方法 (Ours) 专属主色。",
      "所有伪彩图必须附带标明数值范围与物理单位的 Colorbar。",
    ],
    antiPatterns: [
      "使用 Jet / Rainbow 彩虹色阶扭曲梯度感知且灰度打印完全失效。",
      "纯红绿叠加对比导致约 8% 红绿色觉差异读者无法分辨。",
    ],
    aiAuditPrompt:
      "请按 Crameri (Nature Communications) 科学配色准则与 Okabe-Ito 色盲安全规范检查插图配色：确保分类图跨图锁色一致、连续热力图感知均匀且附带单位 Colorbar。",
  },
  {
    id: "fig-multipanel-caption",
    kind: "figure",
    matchPattern: /panel|caption|subfig|compound|子图|组图|图注/i,
    shortTag: "组图与自洽图注",
    titleZh: "多子图排版与自洽图注规范",
    titleEn: "Multi-Panel Layout & Self-Contained Captions",
    authorities: ["Nature Research Figure Guide", "Rougier Rule 4"],
    coreRule: "跨子图统一坐标尺度便于横向目视比较，图注须独立自足交代总结论、各子图含义与统计定义。",
    checklist: [
      "子图角标统一置于左上角（按刊规用无衬线粗体 a, b, c 或 (a)(b)(c)），全文字号一致。",
      "横向对比的多子图共享相同坐标轴范围；按最终排版栏宽核验有效分辨率 ≥300/600/1000 dpi。",
      "图注首句点明整图核心结论，随后逐一说明各子图、样本量 n、误差指标与显著性符号。",
    ],
    antiPatterns: [
      "拉伸变形图片长宽比，或不同子图字号忽大忽小。",
      "电报式残缺图注（如“Results on Dataset X.”）逼迫审稿人回正文翻找符号含义。",
    ],
    aiAuditPrompt:
      "请按 Nature Research Figure Guide 检查当前组图与图注：首句是否点明核心观察？各子图 (a)(b) 是否与正文引用严格对应？样本量 n、单位、误差棒和缩写是否自足完整？",
  },
];

export function listAcademicGuides(kind?: "section" | "figure"): AcademicGuideCard[] {
  return kind ? ACADEMIC_GUIDE_CARDS.filter((c) => c.kind === kind) : ACADEMIC_GUIDE_CARDS;
}

export function matchSectionGuideCard(hint: string): AcademicGuideCard {
  const clean = (hint || "").trim();
  const sections = ACADEMIC_GUIDE_CARDS.filter((c) => c.kind === "section");
  if (!clean) return sections.find((c) => c.id === "sec-introduction") || sections[0];
  for (const card of sections) {
    if (card.id !== "sec-title-keywords" && card.matchPattern.test(clean)) return card;
  }
  if (sections[0].matchPattern.test(clean)) return sections[0];
  return sections.find((c) => c.id === "sec-introduction") || sections[0];
}
