import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { extractJsonObjectFromLlm } from "../lib/jsonExtract.js";
import { texText } from "../lib/citations.js";
import { buildJournalLatexDocument } from "./templateManager.js";
import {
  AppError,
  type Edit,
  fileVersion,
  publish,
  resolveUnder,
  withFileLocks,
  writeJson,
} from "../lib/files.js";
import {
  getJournalById,
  loadPaperProjectConfig,
  updatePaperProjectConfig,
  type JournalProfile,
} from "./configManager.js";
import { loadCorpusIndex } from "./referenceCorpus.js";

export type IdeationStage = 1 | 2 | 3 | 4 | 5;
export type IdeationMoveRole = "context" | "gap" | "claim" | "evidence" | "limitation";

export interface IdeationStageMeta {
  stage: IdeationStage;
  shortLabel: string;
  title: string;
  framework: string;
  goal: string;
  starterPrompt: string;
}

export const IDEATION_STAGE_METAS: IdeationStageMeta[] = [
  {
    stage: 1,
    shortLabel: "① 选题象限",
    title: "灵感锚定与可行性×价值筛选",
    framework: "Uri Alon 选题帕累托前沿 + Heilmeier Q2 现状瓶颈",
    goal: "明确研究领域、现有方案在何种场景失效、手头已有数据/算力，对比 2–3 个切入方向。",
    starterPrompt:
      "我想构思一篇新论文。目前关注的研究方向/初步想法是：【在此简述你的课题、痛点或手头已有的数据/实验现象】，请帮我用 Uri Alon 可行性×价值框架拆解 2–3 个切入方向。",
  },
  {
    stage: 2,
    shortLabel: "② 假设翻转",
    title: "隐含假设翻转 (Bit-Flip) 与唯一洞察",
    framework: "Stanford CS197 Bit-Flip + Simon Peyton Jones 'One Ping'",
    goal: "用不带行话的一句话锁定：前人默认了哪条旧假设？我们如何翻转它？读者带走的唯一核心洞察是什么？",
    starterPrompt:
      "围绕我们选定的方向，请帮我提炼 CS197 Bit-Flip（前人隐含假设 → 我们的翻转机制）和一句话核心洞察（One Ping），并给出 3 个高辨识度候选论文标题。",
  },
  {
    stage: 3,
    shortLabel: "③ 贡献与终考",
    title: "可证伪贡献与决定性消融实验设计",
    framework: "DARPA Heilmeier Q8 终考 + SPJ 前向引用贡献法",
    goal: "拟定 3–4 条可证伪贡献，设计剥离参数量/数据量混杂因素的决定性消融实验，以及头号风险备选方案。",
    starterPrompt:
      "请帮我把核心洞察转化为 3–4 条可证伪的 Contributions（绑定拟设章节），并设计能单独证明假设翻转有效的决定性消融实验与风险退路。",
  },
  {
    stage: 4,
    shortLabel: "④ 图表骨架",
    title: "核心图表骨架先行（先定图再写字）",
    framework: "George Whitesides 图表先行法 + Bang Wong / Wilke 视觉规范",
    goal: "在动笔写正文前，先锁定支撑全文故事线的 4–5 张核心图与三线表及其一句话定量/机制结论。",
    starterPrompt:
      "请按 Whitesides 图表先行法，帮我规划支撑全文主线的 4–5 个核心图表（总览架构图、主对比三线表、决定性消融图、机理/边界案例图），明确各自的标签与一句话结论。",
  },
  {
    stage: 5,
    shortLabel: "⑤ 章节大纲",
    title: "C-C-C 逐节大纲定稿与 LaTeX 骨架生成",
    framework: "Mensh & Kording C-C-C 结构法 + Swales CARS + Nature 摘要五步法",
    goal: "生成每节到段落角色的完整论文大纲，确认后一键导出大纲文档或生成可编译模块化 LaTeX 论文骨架。",
    starterPrompt:
      "请汇总以上确认的方向、洞察、贡献与核心图表，生成完整的 C-C-C 逐节段落级论文大纲，便于我审定后一键生成模块化 LaTeX 工程。",
  },
];

export interface IdeationCandidateDirection {
  title: string;
  feasibility: string;
  novelty: string;
  summary: string;
}

export interface IdeationContributionItem {
  claim: string;
  sectionRef: string;
  verification: string;
}

export interface IdeationBackboneArtifact {
  label: string;
  kind: "figure" | "table";
  visualType: string;
  takeaway: string;
  status: "have_data" | "planned";
}

export interface IdeationOutlineSection {
  file: string;
  title: string;
  label: string;
  moves: Array<{
    role: IdeationMoveRole;
    gist: string;
    anchorRef?: string;
  }>;
}

export interface IdeationBlueprint {
  researchTopic: string;
  bottleneck: string;
  selectedDirection: string;
  candidateDirections: IdeationCandidateDirection[];
  priorAssumption: string;
  bitFlip: string;
  onePing: string;
  titleCandidates: string[];
  selectedTitle: string;
  contributions: IdeationContributionItem[];
  decisiveAblation: string;
  riskAndFallback: string;
  backboneFigures: IdeationBackboneArtifact[];
  outlineSections: IdeationOutlineSection[];
}

export interface IdeationChatTurn {
  id: string;
  role: "user" | "assistant";
  text: string;
  stage: IdeationStage;
  source?: "agent" | "offline_coach";
  modelLabel?: string;
  suggestedReplies?: string[];
  createdAt: number;
}

export interface PaperIdeationState {
  schemaVersion: 1;
  updatedAt: number;
  stage: IdeationStage;
  language: "zh" | "en";
  sessionId: string;
  blueprint: IdeationBlueprint;
  messages: IdeationChatTurn[];
}

export function createEmptyIdeationBlueprint(): IdeationBlueprint {
  return {
    researchTopic: "",
    bottleneck: "",
    selectedDirection: "",
    candidateDirections: [],
    priorAssumption: "",
    bitFlip: "",
    onePing: "",
    titleCandidates: [],
    selectedTitle: "",
    contributions: [],
    decisiveAblation: "",
    riskAndFallback: "",
    backboneFigures: [],
    outlineSections: [],
  };
}

export function createEmptyIdeationState(lang: "zh" | "en" = "en"): PaperIdeationState {
  return {
    schemaVersion: 1,
    updatedAt: 0,
    stage: 1,
    language: lang,
    sessionId: "",
    blueprint: createEmptyIdeationBlueprint(),
    messages: [],
  };
}

function ideationStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/ideation.json", true);
}

function clampStage(val: unknown, fallback: IdeationStage = 1): IdeationStage {
  const n = Number(val);
  if (n === 1 || n === 2 || n === 3 || n === 4 || n === 5) return n;
  return fallback;
}

function normalizeMoveRole(val: unknown): IdeationMoveRole {
  const s = String(val ?? "").toLowerCase();
  if (s === "gap" || s === "claim" || s === "evidence" || s === "limitation" || s === "context") return s;
  return "context";
}

function sanitizeBlueprintPatch(
  base: IdeationBlueprint,
  patch?: Partial<Record<keyof IdeationBlueprint, unknown>> | null,
): IdeationBlueprint {
  if (!patch || typeof patch !== "object") return structuredClone(base);
  const next = structuredClone(base);
  const strFields: Array<
    | "researchTopic"
    | "bottleneck"
    | "selectedDirection"
    | "priorAssumption"
    | "bitFlip"
    | "onePing"
    | "selectedTitle"
    | "decisiveAblation"
    | "riskAndFallback"
  > = [
    "researchTopic",
    "bottleneck",
    "selectedDirection",
    "priorAssumption",
    "bitFlip",
    "onePing",
    "selectedTitle",
    "decisiveAblation",
    "riskAndFallback",
  ];
  for (const key of strFields) {
    if (typeof patch[key] === "string") {
      const val = (patch[key] as string).trim();
      if (val || Object.prototype.hasOwnProperty.call(patch, key)) {
        next[key] = val.slice(0, 2000);
      }
    }
  }
  if (Array.isArray(patch.titleCandidates)) {
    const titles = patch.titleCandidates
      .map((x) => String(x ?? "").trim())
      .filter(Boolean)
      .slice(0, 6);
    if (titles.length || patch.titleCandidates.length === 0) {
      next.titleCandidates = titles;
      if (!next.selectedTitle && titles[0]) next.selectedTitle = titles[0];
    }
  }
  if (Array.isArray(patch.candidateDirections)) {
    next.candidateDirections = patch.candidateDirections
      .filter((d) => d && typeof d === "object")
      .map((d) => {
        const rec = d as Record<string, unknown>;
        return {
          title: String(rec.title ?? "")
            .trim()
            .slice(0, 240),
          feasibility: String(rec.feasibility ?? "高")
            .trim()
            .slice(0, 80),
          novelty: String(rec.novelty ?? "高")
            .trim()
            .slice(0, 80),
          summary: String(rec.summary ?? "")
            .trim()
            .slice(0, 600),
        };
      })
      .filter((d) => d.title)
      .slice(0, 5);
  }
  if (Array.isArray(patch.contributions)) {
    next.contributions = patch.contributions
      .filter((c) => c && typeof c === "object")
      .map((c, idx) => {
        const rec = c as Record<string, unknown>;
        return {
          claim: String(rec.claim ?? "")
            .trim()
            .slice(0, 600),
          sectionRef: String(rec.sectionRef ?? (idx === 0 ? "sec:method" : "sec:experiments"))
            .trim()
            .replace(/^\\ref\{|\}$/g, "")
            .slice(0, 80),
          verification: String(rec.verification ?? "")
            .trim()
            .slice(0, 400),
        };
      })
      .filter((c) => c.claim)
      .slice(0, 6);
  }
  if (Array.isArray(patch.backboneFigures)) {
    next.backboneFigures = patch.backboneFigures
      .filter((f) => f && typeof f === "object")
      .map((f, idx) => {
        const rec = f as Record<string, unknown>;
        const kind: "figure" | "table" = rec.kind === "table" ? "table" : "figure";
        const defaultLabel = kind === "table" ? `tab:main_${idx + 1}` : `fig:core_${idx + 1}`;
        return {
          label:
            String(rec.label ?? defaultLabel)
              .trim()
              .replace(/^\\label\{|\}$/g, "")
              .replace(/[^A-Za-z0-9_:-]/g, "_")
              .slice(0, 80) || defaultLabel,
          kind,
          visualType: String(rec.visualType ?? (kind === "table" ? "Booktabs 三线表" : "方法架构/定量图"))
            .trim()
            .slice(0, 120),
          takeaway: String(rec.takeaway ?? "")
            .trim()
            .slice(0, 500),
          status: rec.status === "have_data" ? ("have_data" as const) : ("planned" as const),
        };
      })
      .filter((f) => f.takeaway || f.label)
      .slice(0, 8);
  }
  if (Array.isArray(patch.outlineSections)) {
    next.outlineSections = patch.outlineSections
      .filter((s) => s && typeof s === "object")
      .map((s, idx) => {
        const rec = s as Record<string, unknown>;
        const rawFile = String(rec.file ?? `sections/sec_${idx + 1}.tex`)
          .trim()
          .replace(/\\/g, "/")
          .replace(/^\/+/, "");
        const safeFile = /\.tex$/i.test(rawFile) ? rawFile : `${rawFile}.tex`;
        const movesRaw = Array.isArray(rec.moves) ? rec.moves : [];
        return {
          file: safeFile.includes("..") ? `sections/sec_${idx + 1}.tex` : safeFile,
          title: String(rec.title ?? `Section ${idx + 1}`)
            .trim()
            .slice(0, 160),
          label:
            String(rec.label ?? `sec:s${idx + 1}`)
              .trim()
              .replace(/[^A-Za-z0-9_:-]/g, "_")
              .slice(0, 80) || `sec:s${idx + 1}`,
          moves: movesRaw
            .filter((m) => m && typeof m === "object")
            .map((m) => {
              const mr = m as Record<string, unknown>;
              return {
                role: normalizeMoveRole(mr.role),
                gist: String(mr.gist ?? "")
                  .trim()
                  .slice(0, 500),
                ...(mr.anchorRef ? { anchorRef: String(mr.anchorRef).trim().slice(0, 80) } : {}),
              };
            })
            .filter((m) => m.gist)
            .slice(0, 10),
        };
      })
      .filter((s) => s.title)
      .slice(0, 10);
  }
  return next;
}

export function loadPaperIdeationState(paperDir: string): PaperIdeationState {
  if (!paperDir || !existsSync(paperDir)) return createEmptyIdeationState("en");
  const fp = ideationStorePath(paperDir);
  if (!existsSync(fp)) return createEmptyIdeationState("en");
  try {
    const raw = JSON.parse(readFileSync(fp, "utf8")) as Record<string, unknown>;
    const base = createEmptyIdeationState(raw.language === "zh" ? "zh" : "en");
    return {
      schemaVersion: 1,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
      stage: clampStage(raw.stage, 1),
      language: raw.language === "zh" ? "zh" : "en",
      sessionId: typeof raw.sessionId === "string" ? raw.sessionId : "",
      blueprint: sanitizeBlueprintPatch(
        base.blueprint,
        raw.blueprint as Partial<Record<keyof IdeationBlueprint, unknown>> | undefined,
      ),
      messages: Array.isArray(raw.messages)
        ? raw.messages
            .filter((m) => m && typeof m === "object" && typeof (m as { text?: unknown }).text === "string")
            .slice(-40)
            .map((m) => {
              const rec = m as Record<string, unknown>;
              return {
                id: String(rec.id || randomUUID().slice(0, 8)),
                role: rec.role === "assistant" ? ("assistant" as const) : ("user" as const),
                text: String(rec.text ?? "").slice(0, 12000),
                stage: clampStage(rec.stage, 1),
                ...(rec.source === "agent" || rec.source === "offline_coach" ? { source: rec.source } : {}),
                ...(typeof rec.modelLabel === "string" ? { modelLabel: rec.modelLabel } : {}),
                ...(Array.isArray(rec.suggestedReplies)
                  ? {
                      suggestedReplies: rec.suggestedReplies
                        .map((x) => String(x ?? "").trim())
                        .filter(Boolean)
                        .slice(0, 4),
                    }
                  : {}),
                createdAt: typeof rec.createdAt === "number" ? rec.createdAt : 0,
              };
            })
        : [],
    };
  } catch {
    return createEmptyIdeationState("en");
  }
}

export function savePaperIdeationState(params: {
  paperDir: string;
  stage?: IdeationStage;
  language?: "zh" | "en";
  sessionId?: string;
  blueprintPatch?: Partial<Record<keyof IdeationBlueprint, unknown>>;
  appendMessages?: IdeationChatTurn[];
  reset?: boolean;
  ifUpdatedAt?: number;
}): PaperIdeationState {
  const fp = ideationStorePath(params.paperDir);
  return withFileLocks([fp], () => {
    const cur = loadPaperIdeationState(params.paperDir);
    if (params.ifUpdatedAt !== undefined && cur.updatedAt > 0 && params.ifUpdatedAt !== cur.updatedAt) {
      throw new AppError(409, "论文构思状态已被更新，请刷新后重试");
    }
    const base = params.reset ? createEmptyIdeationState(params.language ?? cur.language) : cur;
    const next: PaperIdeationState = {
      schemaVersion: 1,
      updatedAt: Math.max(Date.now(), cur.updatedAt + 1),
      stage: params.stage ? clampStage(params.stage, base.stage) : base.stage,
      language: params.language ?? base.language,
      sessionId: params.sessionId !== undefined ? params.sessionId : base.sessionId,
      blueprint: params.blueprintPatch
        ? sanitizeBlueprintPatch(base.blueprint, params.blueprintPatch)
        : base.blueprint,
      messages: params.appendMessages?.length
        ? [...base.messages, ...params.appendMessages].slice(-40)
        : base.messages,
    };
    writeJson(fp, next);
    return next;
  });
}

export function buildIdeationMentorPrompt(params: {
  state: PaperIdeationState;
  userMessage: string;
  targetStage?: IdeationStage;
  journal?: JournalProfile | null;
  corpusTitles?: string[];
  hasExistingSession: boolean;
}): string {
  const activeStage = params.targetStage ?? params.state.stage;
  const stageMeta = IDEATION_STAGE_METAS.find((s) => s.stage === activeStage) || IDEATION_STAGE_METAS[0];
  const venueInfo = params.journal
    ? `${params.journal.name}${params.journal.edition ? ` (${params.journal.edition})` : ""} · ${
        params.journal.category === "conference" ? "会议" : "期刊"
      } · ${params.journal.writingConventions.styleNotes}`
    : "未绑定特定刊会（按通用高水平学术论文规范规划）";

  const bpCompact = Object.fromEntries(
    Object.entries(params.state.blueprint).filter(([, v]) =>
      Array.isArray(v) ? v.length > 0 : Boolean(String(v ?? "").trim()),
    ),
  );
  const recentTurns = params.hasExistingSession
    ? []
    : params.state.messages
        .slice(-6)
        .map((m) => `[${m.role === "user" ? "作者" : "导师"}]: ${m.text.slice(0, 600)}`);

  // Only emit stage-relevant blueprintPatch example keys to save ~45% schema tokens per turn
  const patchExample: Record<string, unknown> =
    activeStage === 1
      ? {
          researchTopic: "仅填本轮已明确或更新的字段，未涉及字段省略",
          bottleneck: "现有方法痛点",
          candidateDirections: [
            { title: "候选方向名", feasibility: "高/中", novelty: "高/中", summary: "切入逻辑" },
          ],
          selectedDirection: "已选定的研究方向",
        }
      : activeStage === 2
        ? {
            priorAssumption: "前人隐含旧假设 (Old Bit)",
            bitFlip: "本文翻转机制 (Our Flip)",
            onePing: "一句话无行话核心洞察 (One Ping)",
            titleCandidates: ["候选标题1", "候选标题2"],
            selectedTitle: "当前首选标题",
          }
        : activeStage === 3
          ? {
              contributions: [
                { claim: "可证伪贡献点", sectionRef: "sec:method", verification: "对应验证实验/消融" },
              ],
              decisiveAblation: "剥离混杂因素的决定性消融实验设计",
              riskAndFallback: "头号实验风险与退路方案",
            }
          : activeStage === 4
            ? {
                backboneFigures: [
                  {
                    label: "fig:overview",
                    kind: "figure",
                    visualType: "方法总览架构图 / Booktabs三线表 / 消融曲线",
                    takeaway: "该图表承载的一句话核心结论",
                    status: "planned",
                  },
                ],
              }
            : {
                outlineSections: [
                  {
                    file: "sections/intro.tex",
                    title: "Introduction",
                    label: "sec:intro",
                    moves: [{ role: "gap", gist: "本段核心段意", anchorRef: "fig:overview" }],
                  },
                ],
              };

  const personaLines = params.hasExistingSession
    ? [
        "继续论文构思导师会话（勿调工具，禁造假实验数值/虚构文献，沿用首轮刊会与学术准则，回复 150–320 字中文）。",
      ]
    : [
        "你是资深学术论文构思导师（融合 Uri Alon 选题象限、Stanford CS197 Bit-Flip 假设翻转、Simon Peyton Jones 'One Ping'、DARPA Heilmeier 终考、George Whitesides 图表先行法与 Mensh & Kording C-C-C 大纲法）。",
        "请勿调用外部写盘命令，通过苏格拉底式多轮对话帮作者在动笔前把写作方向、核心洞察、图表骨架与章节大纲打磨锋利。",
        "硬性学术准则：1) 严禁编造虚假实验数值、p值或虚构文献；2) 警惕无洞察的模块堆砌，追问隐含假设与无混杂消融；3) 每次回复 150–320 字中文，先确认共识再给方案与 1–2 个关键决策问题。",
        "",
        `目标文稿语言: ${params.state.language === "zh" ? "中文学术论文" : "英文学术论文 (English Manuscript)"}`,
        `目标刊会背景: ${venueInfo}`,
        params.corpusTitles?.length
          ? `项目参考库已有文献标题（供定位防撞车参考，勿编造未列细节）:\n- ${params.corpusTitles.slice(0, 6).join("\n- ")}`
          : "",
      ];

  return [
    ...personaLines,
    `当前构思阶段: 第 ${activeStage}/5 步 — ${stageMeta.title}（方法论：${stageMeta.framework}；本步目标：${stageMeta.goal}）`,
    Object.keys(bpCompact).length
      ? `当前已锁定构思蓝图 JSON:\n${JSON.stringify(bpCompact)}`
      : "当前构思蓝图尚为空白（首轮构思）。",
    recentTurns.length ? `近期对话上下文:\n${recentTurns.join("\n")}` : "",
    `作者本轮输入:\n「${params.userMessage.trim()}」`,
    "",
    `阶段推进规则：若作者本轮已回答或确认第 ${activeStage} 步的核心问题，请将 nextStage 设为 ${Math.min(5, activeStage + 1)} 推进到下一步；若仍需追问关键缺失信息则保持 ${activeStage}。`,
    "请严格只输出一个 JSON 对象（不要在 JSON 外附加多余说明），格式如下：",
    JSON.stringify({
      replyMarkdown: "给作者的自然多轮对话回复（简洁 Markdown，含方向评估/建议 + 1-2 个聚焦问题）",
      nextStage: activeStage,
      suggestedReplies: ["可一键点击的回答选项 1", "回答选项 2", "回答选项 3"],
      blueprintPatch: patchExample,
    }),
  ]
    .filter(Boolean)
    .join("\n");
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  return extractJsonObjectFromLlm(raw);
}

export function parseIdeationAgentReply(
  rawReply: string,
  currentStage: IdeationStage,
): {
  replyMarkdown: string;
  nextStage: IdeationStage;
  suggestedReplies: string[];
  blueprintPatch: Partial<Record<keyof IdeationBlueprint, unknown>>;
} {
  const parsed = extractFirstJsonObject(rawReply);
  if (!parsed) {
    // Salvage replyMarkdown if LLM output truncated mid-JSON so raw broken JSON is never dumped into chat
    const mdMatch = rawReply.match(/"replyMarkdown"\s*:\s*"((?:\\.|[^"\\])*)/);
    const salvaged = mdMatch
      ? mdMatch[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim()
      : rawReply
          .trim()
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/, "");
    return {
      replyMarkdown: salvaged || "已收到构思输入，请继续补充或推进下一步。",
      nextStage: currentStage,
      suggestedReplies: [
        currentStage < 5 ? `确认当前结论，推进至第 ${currentStage + 1} 步` : "确认大纲，准备生成 LaTeX 骨架",
      ],
      blueprintPatch: {},
    };
  }
  const replyMarkdown =
    typeof parsed.replyMarkdown === "string" && parsed.replyMarkdown.trim()
      ? parsed.replyMarkdown.trim()
      : typeof parsed.reply === "string" && parsed.reply.trim()
        ? parsed.reply.trim()
        : rawReply.trim();
  const nextStage = clampStage(parsed.nextStage, currentStage);
  const suggestedReplies = Array.isArray(parsed.suggestedReplies)
    ? parsed.suggestedReplies
        .map((s) => String(s ?? "").trim())
        .filter(Boolean)
        .slice(0, 4)
    : [];
  const rawPatch =
    parsed.blueprintPatch &&
    typeof parsed.blueprintPatch === "object" &&
    !Array.isArray(parsed.blueprintPatch)
      ? (parsed.blueprintPatch as Record<string, unknown>)
      : {};
  const DUMMY_PLACEHOLDER_RE =
    /仅填本轮|未涉及的字段|^(?:现有方法痛点|已选定的研究方向|前人隐含旧假设\s*\(Old Bit\)|本文翻转机制\s*\(Our Flip\)|一句话无行话核心洞察\s*\(One Ping\)|当前首选标题|剥离混杂因素的决定性消融实验设计|头号实验风险与退路方案)$/;
  const nonEmptyPatch: Partial<Record<keyof IdeationBlueprint, unknown>> = {};
  for (const [k, v] of Object.entries(rawPatch)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && (!v.trim() || DUMMY_PLACEHOLDER_RE.test(v.trim()))) continue;
    if (Array.isArray(v)) {
      const cleanedArr = v.filter((item) => {
        if (typeof item === "string") return Boolean(item.trim()) && !/^候选标题[12]$/.test(item.trim());
        if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          if (rec.title === "候选方向名" || rec.claim === "可证伪贡献点" || rec.gist === "本段核心段意")
            return false;
        }
        return true;
      });
      if (cleanedArr.length === 0) continue;
      nonEmptyPatch[k as keyof IdeationBlueprint] = cleanedArr;
      continue;
    }
    nonEmptyPatch[k as keyof IdeationBlueprint] = v;
  }
  return {
    replyMarkdown,
    nextStage,
    suggestedReplies,
    blueprintPatch: nonEmptyPatch,
  };
}

export function buildDefaultOutlineSections(
  bp: IdeationBlueprint,
  lang: "zh" | "en",
): IdeationOutlineSection[] {
  const zh = lang === "zh";
  const figOverview = bp.backboneFigures.find((f) => f.kind === "figure")?.label || "fig:overview";
  const tabMain = bp.backboneFigures.find((f) => f.kind === "table")?.label || "tab:main_results";
  const figAblation =
    bp.backboneFigures.find((f) => f.kind === "figure" && /ablation|消融/i.test(f.label + f.visualType))
      ?.label || "fig:ablation";

  return [
    {
      file: "sections/intro.tex",
      title: zh ? "引言" : "Introduction",
      label: "sec:intro",
      moves: [
        {
          role: "context",
          gist:
            (zh ? "研究背景与现实代价：" : "Domain stakes & context: ") +
            (bp.researchTopic || (zh ? "界定核心任务场景与重要性" : "Establish concrete problem stakes")),
        },
        {
          role: "gap",
          gist:
            (zh ? "现有隐含假设与失效瓶颈 (Bit-Flip)：" : "Implicit assumption & bottleneck (Bit-Flip): ") +
            (bp.priorAssumption ||
              bp.bottleneck ||
              (zh ? "指出前人方法失效条件" : "Identify prior failure mode")),
        },
        {
          role: "claim",
          gist:
            (zh ? "本文唯一核心洞察与破局机制：" : "Our core insight ('One Ping') & mechanism: ") +
            (bp.bitFlip ||
              bp.onePing ||
              bp.selectedDirection ||
              (zh ? "概述核心方法并指向总览图" : "Present core mechanism")),
          anchorRef: figOverview,
        },
      ],
    },
    {
      file: "sections/related.tex",
      title: zh ? "相关工作" : "Related Work",
      label: "sec:related",
      moves: [
        {
          role: "context",
          gist: zh
            ? "技术流派谱系一：主流方法进展及其能力边界（善意肯定前人贡献）"
            : "Methodological camp A: strengths and structural trade-offs of dominant baselines",
        },
        {
          role: "gap",
          gist: zh
            ? "技术流派谱系二与本文定位对比：阐明现有路线为何未能同时兼顾目标约束"
            : "Methodological camp B & positioning: how our mechanism bridges the structural gap",
        },
      ],
    },
    {
      file: "sections/method.tex",
      title: zh ? "方法" : "Methodology",
      label: "sec:method",
      moves: [
        {
          role: "context",
          gist: zh
            ? "问题形式化定义（输入、输出、符号约定）与方法自顶向下总览"
            : "Problem formulation (inputs, outputs, notation) and top-down architectural overview",
          anchorRef: figOverview,
        },
        {
          role: "claim",
          gist:
            (zh
              ? "核心机制模块推导（C-C-C：子瓶颈 → 形式化方程 → 有效性直觉）："
              : "Core mechanism module (C-C-C): ") +
            (bp.bitFlip || bp.onePing || (zh ? "核心算法与优化目标" : "Core formulation & objective")),
        },
      ],
    },
    {
      file: "sections/experiments.tex",
      title: zh ? "实验与结果分析" : "Experiments and Results",
      label: "sec:experiments",
      moves: [
        {
          role: "context",
          gist: zh
            ? "实验设置与可复现协议：数据集划分、公平基线、评价指标与实现细节"
            : "Reproducible setup: datasets, splits, fair baselines, metrics, and error-bar protocol",
        },
        {
          role: "evidence",
          gist: zh
            ? "主实验对比（结论先行主题句）：在核心基准上验证主指标提升"
            : "Main quantitative comparison (claim-led topic sentence) against fair baselines",
          anchorRef: tabMain,
        },
        {
          role: "evidence",
          gist:
            (zh ? "决定性消融与机理分析：" : "Decisive ablation isolating the Bit-Flip: ") +
            (bp.decisiveAblation ||
              (zh ? "剥离混杂因素单独验证核心模块有效性" : "Isolate core mechanism without confounders")),
          anchorRef: figAblation,
        },
      ],
    },
    {
      file: "sections/conclusion.tex",
      title: zh ? "讨论、局限与结论" : "Discussion, Limitations, and Conclusion",
      label: "sec:conclusion",
      moves: [
        {
          role: "claim",
          gist: zh
            ? "正面回应引言核心科学问题，总结方法机理与核心实验证据"
            : "Direct answer to the central research question and synthesis of principal findings",
        },
        {
          role: "limitation",
          gist:
            (zh
              ? "诚实局限、失效边界与下一步可检验方向："
              : "Honest limitations, failure modes, and testable next steps: ") +
            (bp.riskAndFallback ||
              (zh ? "明确适用前提与边界条件" : "Calibrate scope boundaries transparently")),
        },
      ],
    },
  ];
}

export function runOfflineIdeationCoachTurn(params: {
  state: PaperIdeationState;
  userMessage: string;
  targetStage?: IdeationStage;
  journal?: JournalProfile | null;
}): {
  replyMarkdown: string;
  nextStage: IdeationStage;
  suggestedReplies: string[];
  blueprintPatch: Partial<Record<keyof IdeationBlueprint, unknown>>;
} {
  const text = params.userMessage.trim();
  const stage = params.targetStage ?? params.state.stage;
  const bp = params.state.blueprint;
  const lang = params.state.language;
  const venueLabel = params.journal ? params.journal.shortName : lang === "zh" ? "目标中文期刊" : "目标刊会";

  const explicitJump = text.match(/进入第\s*([2-5])\s*步/);
  const stageSlotFilled = (s: IdeationStage): boolean => {
    if (s === 1) return Boolean(bp.researchTopic);
    if (s === 2) return Boolean(bp.bitFlip || bp.onePing);
    if (s === 3) return bp.contributions.length > 0;
    if (s === 4) return bp.backboneFigures.length > 0;
    return bp.outlineSections.length > 0;
  };
  const wantsNext = /下一步|确认|继续|进入第\s*[2-5]|生成大纲/i.test(text);
  const effectiveStage: IdeationStage = explicitJump
    ? clampStage(Number(explicitJump[1]), stage)
    : wantsNext && stage < 5 && stageSlotFilled(stage)
      ? clampStage(stage + 1, stage)
      : stage;

  if (effectiveStage === 1) {
    const topic = bp.researchTopic || text.slice(0, 140);
    return {
      replyMarkdown: [
        `**[本地结构化构思向导 · 第 1/5 步：选题象限与痛点]**（针对 ${venueLabel}）`,
        "",
        `已记录你的研究切入话题：**${topic}**。`,
        "按 **Uri Alon 可行性 × 科学价值（Pareto 前沿）** 与 **Heilmeier Q2**，建议先从以下两个角度收敛方向：",
        "1. **机制深挖型（高洞察/中等工程量）**：聚焦现有主流方法在一个关键边界条件下的失效机理，用轻量结构改进解决它；",
        "2. **问题重定义型（高新颖度）**：指出当前评测或建模假设忽略了真实场景约束，提出新形式化与验证基准。",
        "",
        "**请告诉我**：① 现有方法最让你不满的**具体失效现象/痛点**是什么？② 你手头**已有的数据集与算力**更支撑哪个方向？",
      ].join("\n"),
      nextStage: 2,
      suggestedReplies: [
        "采用方向1（机制深挖），继续提炼假设翻转 (Bit-Flip)",
        "采用方向2（问题重定义），继续提炼核心洞察",
      ],
      blueprintPatch: {
        researchTopic: topic,
        selectedDirection: bp.selectedDirection || topic,
        candidateDirections: bp.candidateDirections.length
          ? bp.candidateDirections
          : [
              {
                title: "边界失效机理破局（推荐）",
                feasibility: "高",
                novelty: "中高",
                summary: `针对「${topic.slice(0, 48)}」中现有基线的核心失效场景提出针对性机制并做严格消融。`,
              },
              {
                title: "隐含建模假设重定义",
                feasibility: "中",
                novelty: "高",
                summary: `翻转「${topic.slice(0, 48)}」领域的默认假设，构建更贴合真实约束的建模范式。`,
              },
            ],
      },
    };
  }

  if (effectiveStage === 2) {
    const flipText = !wantsNext ? text : bp.bitFlip || bp.researchTopic;
    const baseTopic = bp.researchTopic || flipText.slice(0, 60) || "Proposed Method";
    const titles =
      lang === "zh"
        ? [
            `面向${baseTopic.slice(0, 22)}的假设解耦与可验证建模方法`,
            `突破默认约束：一种高效的${baseTopic.slice(0, 20)}新机制`,
          ]
        : [
            `Beyond the Default Assumption: Calibrated Modeling for ${baseTopic.slice(0, 42)}`,
            `Rethinking ${baseTopic.slice(0, 36)} via Explicit Mechanism Decoupling`,
          ];
    return {
      replyMarkdown: [
        "**[本地结构化构思向导 · 第 2/5 步：CS197 假设翻转 (Bit-Flip) 与唯一洞察]**",
        "",
        "出色的论文往往只把**一个核心洞察（Simon Peyton Jones 'One Ping'）**讲透，而不是拼凑模块：",
        `- **痛点 / 旧假设 (Old Bit)**：${bp.priorAssumption || flipText.slice(0, 110)}`,
        "- **请在右侧蓝图或下一条回复中确认**：",
        "  1. 前人默认了哪条**看似理所当然但实际不成立的前提**？",
        "  2. 如果审稿人半年后只记得你论文的**一句话洞察**，那句话是什么？",
      ].join("\n"),
      nextStage: 3,
      suggestedReplies: [
        "已明确翻转假设，进入第 3 步设计贡献与决定性消融",
        "帮我进一步收紧一句话核心洞察 (One Ping)",
      ],
      blueprintPatch: {
        bottleneck: bp.bottleneck || flipText.slice(0, 200),
        priorAssumption: bp.priorAssumption || `现有方法默认假设：${flipText.slice(0, 120)}`,
        bitFlip: bp.bitFlip || `翻转机制：针对「${flipText.slice(0, 100)}」显式建模关键约束`,
        onePing: bp.onePing || flipText.slice(0, 150),
        titleCandidates: bp.titleCandidates.length ? bp.titleCandidates : titles,
        selectedTitle: bp.selectedTitle || titles[0],
      },
    };
  }

  if (effectiveStage === 3) {
    const note = !wantsNext ? text : "";
    return {
      replyMarkdown: [
        "**[本地结构化构思向导 · 第 3/5 步：DARPA Heilmeier 终考与可证伪贡献]**",
        "",
        "已为你草拟 3 条绑定章节前向引用的**可证伪贡献结构**（摒弃空洞的路线图废话段）。",
        "- **关键提醒（防审稿人质疑混杂因素）**：你的消融实验必须保持参数量、训练轮数与数据增强严格一致，**单独开关被翻转的核心机制**。",
        "- **请确认**：你的主对比数据集/基线是什么？如果主实验提升不如预期，头号退路（例如特定低资源/长尾子集优势）是什么？",
      ].join("\n"),
      nextStage: 4,
      suggestedReplies: ["贡献与消融清晰，进入第 4 步规划核心图表骨架", "补充我的具体数据集与基线名称"],
      blueprintPatch: {
        ...(note ? { decisiveAblation: note.slice(0, 260) } : {}),
        decisiveAblation:
          bp.decisiveAblation ||
          note.slice(0, 260) ||
          "在完全相同的骨干参数量与训练预算下，单独移除/替换核心翻转模块，对比主指标与误差范围。",
        riskAndFallback:
          bp.riskAndFallback ||
          "若全局平均指标差距较小，深入拆解困难子集/低信噪比边界下的稳定性收益与计算效率优势。",
        contributions: bp.contributions.length
          ? bp.contributions
          : [
              {
                claim: `揭示现有方法在「${(bp.bottleneck || bp.researchTopic || "目标场景").slice(0, 40)}」下的隐含假设瓶颈并形式化问题边界`,
                sectionRef: "sec:intro",
                verification: "理论/动机对照分析",
              },
              {
                claim: `提出核心机制（${(bp.bitFlip || bp.onePing || "核心模块").slice(0, 48)}），无需额外推理开销即可对齐目标约束`,
                sectionRef: "sec:method",
                verification: "方法形式化与复杂度分析",
              },
              {
                claim: "在标准基准上与公平基线及无混杂消融进行对比，明确增益来源与失效边界",
                sectionRef: "sec:experiments",
                verification: "主对比三线表与决定性消融实验",
              },
            ],
      },
    };
  }

  if (effectiveStage === 4) {
    return {
      replyMarkdown: [
        "**[本地结构化构思向导 · 第 4/5 步：Whitesides 核心图表骨架先行]**",
        "",
        "George Whitesides 强调：**“图表就是论文的脊梁，动笔写正文前先定好核心图与三线表。”**",
        "已为你锁定 4 个核心展示锚点（`fig:overview`、`tab:main_results`、`fig:ablation`、`fig:qualitative`）：",
        "- 你可以在上方蓝图看板微调每张图的一句话结论；",
        "- 确认后回复进入第 5 步，即可生成完整 **C-C-C 段落级大纲** 并一键落盘模块化 `.tex` 骨架！",
      ].join("\n"),
      nextStage: 5,
      suggestedReplies: [
        "确认这 4 个核心图表，生成第 5 步完整章节大纲",
        "我想增加一张计算开销/超参敏感性分析图",
      ],
      blueprintPatch: {
        backboneFigures: bp.backboneFigures.length
          ? bp.backboneFigures
          : [
              {
                label: "fig:overview",
                kind: "figure",
                visualType: "方法总览与假设翻转对比图（左：旧范式瓶颈；右：本文机制）",
                takeaway: bp.onePing || "直观展示本文如何翻转前人默认假设并打通核心数据流。",
                status: "planned",
              },
              {
                label: "tab:main_results",
                kind: "table",
                visualType: "Booktabs 主实验定量对比三线表（含均值±标准差）",
                takeaway: "在相同划分与预算下对比代表性基线（待填入真实实验结果）。",
                status: "planned",
              },
              {
                label: "fig:ablation",
                kind: "figure",
                visualType: "决定性消融与关键超参趋势图（直接标注 + 色盲安全色）",
                takeaway: bp.decisiveAblation || "剥离混杂因素后单独验证核心模块的净收益。",
                status: "planned",
              },
              {
                label: "fig:qualitative",
                kind: "figure",
                visualType: "典型案例可视化与边界失效样本分析组图 (a)(b)(c)",
                takeaway: "定性展示困难样本上的改进机理及极端条件下的诚实边界。",
                status: "planned",
              },
            ],
      },
    };
  }

  const nextBp: IdeationBlueprint = {
    ...bp,
    backboneFigures: bp.backboneFigures.length
      ? bp.backboneFigures
      : [
          {
            label: "fig:overview",
            kind: "figure",
            visualType: "方法总览架构图",
            takeaway: bp.onePing || "核心机制数据流总览",
            status: "planned",
          },
          {
            label: "tab:main_results",
            kind: "table",
            visualType: "主实验对比三线表",
            takeaway: "标准基准上的公平定量比较",
            status: "planned",
          },
        ],
  };
  const sections = bp.outlineSections.length ? bp.outlineSections : buildDefaultOutlineSections(nextBp, lang);

  return {
    replyMarkdown: [
      "**[本地结构化构思向导 · 第 5/5 步：C-C-C 章节段落大纲已就绪]**",
      "",
      `已按 **Mensh & Kording (Context–Content–Conclusion)** 与 **Swales CARS** 为《**${
        bp.selectedTitle || bp.researchTopic || "新论文草稿"
      }**》生成 ${sections.length} 个模块化章节大纲（含每段论证角色与图表引用锚点）。`,
      "",
      "现在你可以点击面板底部的：",
      "- **「导出大纲 Markdown」**：保存完整研究构思卡与逐节提纲至 `IDEATION_OUTLINE.md`；",
      "- **「生成 LaTeX 论文骨架」**：先预览文件清单，确认后一键生成可编译的 `main.tex` + `sections/*.tex` 模块化工程（绝不伪造任何实验数字）！",
    ].join("\n"),
    nextStage: 5,
    suggestedReplies: ["微调引言与实验章节的段落重点"],
    blueprintPatch: {
      backboneFigures: nextBp.backboneFigures,
      outlineSections: sections,
    },
  };
}

export function renderIdeationOutlineMarkdown(state: PaperIdeationState, venueName = "通用学术论文"): string {
  const bp = state.blueprint;
  const title = bp.selectedTitle || bp.titleCandidates[0] || bp.researchTopic || "未命名论文构思大纲";
  const sections = bp.outlineSections.length
    ? bp.outlineSections
    : buildDefaultOutlineSections(bp, state.language);

  const lines: string[] = [
    `# 论文构思与写作大纲：${title}`,
    "",
    `> 目标刊会：${venueName} · 文稿语言：${state.language === "zh" ? "中文" : "English"} · 当前阶段：第 ${state.stage}/5 步`,
    "",
    "## 一、核心研究定位（Research Card）",
    `- **研究主题**：${bp.researchTopic || "（待补充）"}`,
    `- **选定方向**：${bp.selectedDirection || "（待补充）"}`,
    `- **现状瓶颈 (Heilmeier Q2)**：${bp.bottleneck || "（待补充）"}`,
    `- **前人隐含假设 (Old Bit)**：${bp.priorAssumption || "（待补充）"}`,
    `- **本文假设翻转 (Our Bit-Flip)**：${bp.bitFlip || "（待补充）"}`,
    `- **唯一核心洞察 (One Ping)**：${bp.onePing || "（待补充）"}`,
    "",
  ];

  if (bp.titleCandidates.length > 0) {
    lines.push("## 二、候选标题");
    for (const t of bp.titleCandidates) {
      lines.push(`- ${t === bp.selectedTitle ? `**★ ${t}**` : t}`);
    }
    lines.push("");
  }

  lines.push("## 三、可证伪贡献与决定性验证（Heilmeier Final Exam）");
  if (bp.contributions.length) {
    bp.contributions.forEach((c, i) => {
      lines.push(
        `${i + 1}. **${c.claim}** （对应章节：\`\\ref{${c.sectionRef}}\`${c.verification ? ` · 验证：${c.verification}` : ""}）`,
      );
    });
  } else {
    lines.push("- （待补充可证伪贡献条目）");
  }
  lines.push(`- **决定性消融实验**：${bp.decisiveAblation || "（待补充）"}`);
  lines.push(`- **头号风险与备选方案**：${bp.riskAndFallback || "（待补充）"}`);
  lines.push("");

  lines.push("## 四、核心图表骨架（Whitesides Visual Backbone）");
  if (bp.backboneFigures.length) {
    lines.push("| 标签 | 类型 | 视觉形式 | 状态 | 一句话核心结论 (Claim Takeaway) |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const f of bp.backboneFigures) {
      lines.push(
        `| \`${f.label}\` | ${f.kind === "table" ? "三线表" : "图稿"} | ${f.visualType} | ${
          f.status === "have_data" ? "✓ 已有数据" : "◌ 待制图/实验"
        } | ${f.takeaway} |`,
      );
    }
  } else {
    lines.push("- （待规划核心图表）");
  }
  lines.push("");

  lines.push("## 五、逐节段落级写作大纲（Mensh & Kording C-C-C）");
  const roleNames: Record<IdeationMoveRole, string> = {
    context: "背景铺垫 (Context)",
    gap: "研究空缺 (Gap)",
    claim: "核心主张 (Claim)",
    evidence: "实验证据 (Evidence)",
    limitation: "局限与边界 (Limitation)",
  };
  for (const sec of sections) {
    lines.push(`### \`${sec.file}\` — ${sec.title} (\`\\label{${sec.label}}\`)`);
    for (const mv of sec.moves) {
      lines.push(
        `- **[${roleNames[mv.role]}]** ${mv.gist}${mv.anchorRef ? ` → 关联 \`\\ref{${mv.anchorRef}}\`` : ""}`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function exportIdeationOutlineFile(params: { paperDir: string; writeRootCopy?: boolean }): {
  markdown: string;
  internalRelPath: string;
  rootRelPath?: string;
} {
  const state = loadPaperIdeationState(params.paperDir);
  const cfg = loadPaperProjectConfig(params.paperDir);
  const journal = getJournalById(cfg.targetJournalId);
  const md = renderIdeationOutlineMarkdown(state, journal?.name || "通用学术论文");

  const internalAbs = resolveUnder(params.paperDir, ".paper-assistant/IDEATION_OUTLINE.md", true);
  const edits: Edit[] = [
    {
      file: internalAbs,
      before: existsSync(internalAbs) ? fileVersion(internalAbs) : null,
      data: md,
    },
  ];
  let rootRelPath: string | undefined;
  if (params.writeRootCopy !== false) {
    rootRelPath = "IDEATION_OUTLINE.md";
    const rootAbs = resolveUnder(params.paperDir, rootRelPath);
    edits.push({
      file: rootAbs,
      before: existsSync(rootAbs) ? fileVersion(rootAbs) : null,
      data: md,
    });
  }
  publish(edits, "导出论文构思研究卡与写作大纲", { paperDir: params.paperDir });
  return {
    markdown: md,
    internalRelPath: ".paper-assistant/IDEATION_OUTLINE.md",
    ...(rootRelPath ? { rootRelPath } : {}),
  };
}

export function scaffoldLatexFromIdeation(params: {
  paperDir: string;
  previewOnly?: boolean;
  overwriteExisting?: boolean;
}): {
  ok: true;
  previewOnly: boolean;
  recommendedEngine: "xelatex" | "pdflatex";
  files: Array<{ relPath: string; content: string; exists: boolean }>;
  conflicts: string[];
  backupId?: string;
} {
  const state = loadPaperIdeationState(params.paperDir);
  const cfg = loadPaperProjectConfig(params.paperDir);
  const journal = getJournalById(cfg.targetJournalId);
  const zh = state.language === "zh";
  const bp = state.blueprint;

  const sections = bp.outlineSections.length
    ? bp.outlineSections
    : buildDefaultOutlineSections(bp, state.language);
  const figures = bp.backboneFigures.length
    ? bp.backboneFigures
    : [
        {
          label: "fig:overview",
          kind: "figure" as const,
          visualType: zh ? "方法总览架构图" : "Architectural overview schematic",
          takeaway: bp.onePing || (zh ? "核心机制流程示意" : "Overview of the proposed mechanism"),
          status: "planned" as const,
        },
        {
          label: "tab:main_results",
          kind: "table" as const,
          visualType: "Booktabs",
          takeaway: zh
            ? "主实验公平对比（待填入真实实验数值）"
            : "Quantitative baseline comparison (fill verified results)",
          status: "planned" as const,
        },
      ];

  const paperTitle =
    bp.selectedTitle ||
    bp.titleCandidates[0] ||
    bp.researchTopic ||
    (zh
      ? "待定论文标题：基于假设翻转的科研方法研究"
      : "Working Title: Sharpening the Core Research Hypothesis");

  const scaffoldTexText = (raw: string): string => {
    if (!raw) return "";
    const stashed: string[] = [];
    const masked = raw.replace(
      /\$[^$\n]+\$|\\(?:cite|citep|citet|ref|eqref|cref|emph|textbf|textit|texttt)\*?(?:\[[^\]]*\])?\{[^{}\n]*\}/g,
      (tok) => {
        const idx = stashed.length;
        stashed.push(tok);
        return `@@PASCFLDTOK${idx}@@`;
      },
    );
    return texText(masked).replace(/@@PASCFLDTOK(\d+)@@/g, (_, idx) => stashed[Number(idx)] ?? "");
  };

  const docClass = zh ? "article" : journal?.texClass || "article";
  const docOpts = zh ? "11pt" : journal?.texClassOptions || "11pt";
  const bibStyle = zh ? "unsrt" : journal?.bibStyle || "unsrt";
  const recommendedEngine: "xelatex" | "pdflatex" = zh ? "xelatex" : "pdflatex";
  const hasFullWinCjkFonts =
    process.platform === "win32" &&
    existsSync("C:/Windows/Fonts/simsun.ttc") &&
    existsSync("C:/Windows/Fonts/simkai.ttf") &&
    existsSync("C:/Windows/Fonts/simfang.ttf");
  const ctexPkg = hasFullWinCjkFonts ? "\\usepackage[UTF8]{ctex}" : "\\usepackage[UTF8,fontset=fandol]{ctex}";

  const preambleLines: string[] = [
    `\\documentclass[${docOpts}]{${docClass}}`,
    ...(zh ? [ctexPkg] : []),
    docClass === "acmart"
      ? "\\usepackage{amsmath,graphicx,booktabs}"
      : "\\usepackage{amsmath,amssymb,graphicx,booktabs,hyperref}",
    ...(docClass === "article" ? [zh ? "\\geometry{a4paper,margin=2.4cm}" : ""] : []).filter(Boolean),
  ];
  if (docClass === "article" && zh) {
    preambleLines.splice(2, 1, "\\usepackage{amsmath,amssymb,graphicx,booktabs,geometry,hyperref}");
  } else if (docClass === "article" && !zh) {
    preambleLines.splice(
      1,
      1,
      "\\usepackage{amsmath,amssymb,graphicx,booktabs,geometry,hyperref}",
      "\\geometry{margin=1in}",
    );
  }

  const abstractScaffold = zh
    ? [
        `% [摘要五步法 · 1.背景] ${bp.researchTopic || "交代领域重要背景与实际应用价值。"}`,
        `% [摘要五步法 · 2.痛点] ${bp.bottleneck || bp.priorAssumption || "指出当前主流方法在关键约束下的失效原因。"}`,
        `% [摘要五步法 · 3.机制] ${bp.bitFlip || bp.onePing || "一句话点明本文提出的核心方法与破局直觉。"}`,
        "% [摘要五步法 · 4.定量结果] 在此填入真实实验基准上的核心指标提升（切勿填写未实测数字）。",
        "% [摘要五步法 · 5.边界启示] 总结方法的适用条件与潜在学术/实际价值。",
        `${scaffoldTexText(bp.onePing || bp.researchTopic || "本文围绕核心科学问题展开结构化建模与实验验证（请按上方五步提纲替换为正式摘要正文）。")}`,
      ].join("\n")
    : [
        `% [Abstract Move 1 - Context] ${bp.researchTopic || "State the concrete domain stakes."}`,
        `% [Abstract Move 2 - Gap] ${bp.bottleneck || bp.priorAssumption || "However, prior approaches break under key constraints."}`,
        `% [Abstract Move 3 - Approach] ${bp.bitFlip || bp.onePing || "Here we propose our core mechanism."}`,
        "% [Abstract Move 4 - Principal Results] Insert verified quantitative improvements on your benchmark (never fabricate numbers).",
        "% [Abstract Move 5 - Implication & Scope] State calibrated applicability boundaries.",
        `${scaffoldTexText(bp.onePing || bp.researchTopic || "We investigate the central research question outlined above (replace with finalized 5-move abstract prose).")}`,
      ].join("\n");

  const inputLines = sections.map((s) => `\\input{${s.file.replace(/\.tex$/i, "")}}`);
  const useVenueBuilder =
    !zh && journal && ["acmart", "elsarticle", "llncs", "IEEEtran"].includes(journal.texClass);
  const mainTex = useVenueBuilder
    ? "% Generated from Paper Assistant Multi-Turn Ideation Blueprint (.paper-assistant/ideation.json)\n" +
      buildJournalLatexDocument({
        journal: journal!,
        title: scaffoldTexText(paperTitle),
        authorRaw: "Author Name",
        authors: ["Author Name"],
        institutions: ["Institution"],
        abstractText: abstractScaffold,
        bodyLatex: inputLines.join("\n"),
        bibFiles: ["refs"],
      })
    : [
        "% Generated from Paper Assistant Multi-Turn Ideation Blueprint (.paper-assistant/ideation.json)",
        ...preambleLines,
        "",
        `\\title{${scaffoldTexText(paperTitle)}}`,
        zh ? "\\author{作者姓名 \\quad 研究机构}" : "\\author{Author Name \\\\ Institution}",
        "\\date{\\today}",
        "",
        "\\begin{document}",
        ...(journal?.abstractBeforeMaketitle
          ? ["\\begin{abstract}", abstractScaffold, "\\end{abstract}", "", "\\maketitle"]
          : ["\\maketitle", "", "\\begin{abstract}", abstractScaffold, "\\end{abstract}"]),
        "",
        ...inputLines,
        "",
        `\\bibliographystyle{${bibStyle}}`,
        "\\bibliography{refs}",
        "\\end{document}",
        "",
      ].join("\n");

  const placedArtifacts = new Set<string>();
  const renderArtifactStub = (art: IdeationBackboneArtifact): string => {
    placedArtifacts.add(art.label);
    if (art.kind === "table") {
      return [
        "\\begin{table}[htbp]",
        "  \\centering",
        `  \\caption{${scaffoldTexText(art.takeaway || (zh ? "主实验定量结果对比（待填入实测数据）" : "Quantitative comparison (TODO: fill verified numbers)"))}}`,
        `  \\label{${art.label}}`,
        "  \\begin{tabular}{lcc}",
        "    \\toprule",
        zh ? "    方法 & 主指标 1 & 主指标 2 \\\\" : "    Method & Primary Metric & Secondary Metric \\\\",
        "    \\midrule",
        "    Baseline & -- & -- \\\\",
        "    Ours & -- & -- \\\\",
        "    \\bottomrule",
        "  \\end{tabular}",
        "\\end{table}",
      ].join("\n");
    }
    return [
      "\\begin{figure}[htbp]",
      "  \\centering",
      `  % [TODO: 放入图稿文件后取消下一行注释，如 figures/${art.label.replace(/^fig:/, "")}.pdf]`,
      `  \\fbox{\\parbox{0.82\\linewidth}{\\centering\\vspace{1.4em}\\textbf{${scaffoldTexText(art.visualType)}}\\\\[0.4em]\\small ${scaffoldTexText(art.takeaway)}\\vspace{1.4em}}}`,
      `  \\caption{${scaffoldTexText(art.takeaway || art.visualType)}}`,
      `  \\label{${art.label}}`,
      "\\end{figure}",
    ].join("\n");
  };

  const fileMap = new Map<string, string>();
  fileMap.set("main.tex", mainTex);

  sections.forEach((sec, secIdx) => {
    const body: string[] = [`\\section{${scaffoldTexText(sec.title)}}\\label{${sec.label}}`, ""];
    for (const mv of sec.moves) {
      const roleTag = mv.role.toUpperCase();
      body.push(`% [PA-ROLE: ${mv.role}${mv.anchorRef ? ` | anchor: ${mv.anchorRef}` : ""}]`);
      body.push(`% [${roleTag} 段意] ${mv.gist}`);
      const refTail = mv.anchorRef
        ? zh
          ? `（参见~\\ref{${mv.anchorRef}}）`
          : ` (see~\\ref{${mv.anchorRef}})`
        : "";
      body.push(`${scaffoldTexText(mv.gist)}${refTail}${zh ? "。" : "."}`);
      body.push("");

      if (mv.anchorRef) {
        const hitArt = figures.find((f) => f.label === mv.anchorRef && !placedArtifacts.has(f.label));
        if (hitArt) {
          body.push(renderArtifactStub(hitArt), "");
        }
      }
    }

    // Inject verifiable forward-referenced Contributions list at end of Introduction!
    if (secIdx === 0 && bp.contributions.length > 0) {
      body.push(
        zh
          ? "本文的主要贡献总结如下（每项均可由后续章节独立核验）："
          : "Our main verifiable contributions are summarized as follows:",
      );
      body.push("\\begin{itemize}");
      for (const c of bp.contributions) {
        const secPtr = c.sectionRef
          ? zh
            ? `（第~\\ref{${c.sectionRef}} 节）`
            : ` (Section~\\ref{${c.sectionRef}})`
          : "";
        body.push(`  \\item ${scaffoldTexText(c.claim)}${secPtr}${zh ? "。" : "."}`);
      }
      body.push("\\end{itemize}", "");
    }

    // Place any remaining unplaced figures/tables into the Experiments/Results section
    const isExpSec =
      /experiment|result|eval|实验|结果/i.test(sec.title + sec.file) || secIdx === sections.length - 2;
    if (isExpSec) {
      for (const art of figures) {
        if (!placedArtifacts.has(art.label)) {
          body.push(renderArtifactStub(art), "");
        }
      }
    }

    fileMap.set(sec.file, body.join("\n"));
  });

  // Include refs.bib only if it does not already exist on disk (never clobber user's bibliography!)
  const bibAbs = resolveUnder(params.paperDir, "refs.bib");
  if (!existsSync(bibAbs)) {
    const corpusItems = (() => {
      try {
        return loadCorpusIndex(params.paperDir)
          .filter((it) => it.bibtex?.trim())
          .slice(0, 8);
      } catch {
        return [];
      }
    })();
    const bibContent = corpusItems.length
      ? corpusItems.map((it) => it.bibtex!.trim()).join("\n\n") + "\n"
      : "% Verified BibTeX entries for this manuscript (use Academic Reference Library or search_arxiv to add real citations)\n";
    fileMap.set("refs.bib", bibContent);
  }

  const files: Array<{ relPath: string; content: string; exists: boolean }> = [];
  const conflicts: string[] = [];
  for (const [relPath, content] of fileMap.entries()) {
    const abs = resolveUnder(params.paperDir, relPath);
    const exists = existsSync(abs) && statSync(abs).isFile();
    if (exists) conflicts.push(relPath);
    files.push({ relPath, content, exists });
  }

  if (params.previewOnly) {
    return {
      ok: true,
      previewOnly: true,
      recommendedEngine,
      files,
      conflicts,
    };
  }

  if (conflicts.length > 0 && params.overwriteExisting !== true) {
    throw new AppError(
      409,
      `论文目录已存在同名文件（${conflicts.join("、")}），请先预览确认覆盖（系统将自动在 tmp/backups 保留原文件备份）`,
      { conflicts },
    );
  }

  const outlineMd = renderIdeationOutlineMarkdown(state, journal?.name || "通用学术论文");
  const internalOutlineAbs = resolveUnder(params.paperDir, ".paper-assistant/IDEATION_OUTLINE.md", true);

  const edits: Edit[] = [
    ...files.map((f) => {
      const abs = resolveUnder(params.paperDir, f.relPath);
      return {
        file: abs,
        before: existsSync(abs) ? fileVersion(abs) : null,
        data: f.content,
      };
    }),
    {
      file: internalOutlineAbs,
      before: existsSync(internalOutlineAbs) ? fileVersion(internalOutlineAbs) : null,
      data: outlineMd,
    },
  ];

  const backupDir = publish(edits, "根据多轮构思蓝图生成模块化 LaTeX 论文骨架", {
    paperDir: params.paperDir,
  });
  const backupId = backupDir ? path.basename(backupDir) : undefined;
  try {
    updatePaperProjectConfig(params.paperDir, { mainTexFile: "main.tex" });
  } catch {}

  return {
    ok: true,
    previewOnly: false,
    recommendedEngine,
    files,
    conflicts,
    ...(backupId ? { backupId } : {}),
  };
}
