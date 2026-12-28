import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { AppError, fileVersion, resolveUnder, withFileLocks, writeJson } from "../lib/files.js";
import {
  getJournalById,
  loadPaperProjectConfig,
  type JournalProfile,
  type SubmissionArticleType,
  type SubmissionStage,
} from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";
import { taskScheduler, type ScheduledTaskKind } from "./scheduler.js";

export type MaterialItemId =
  | "title_page"
  | "authors_affiliations"
  | "credit_contributions"
  | "declarations_and_ai"
  | "cover_letter"
  | "highlights"
  | "significance_statement"
  | "graphical_abstract"
  | "reporting_checklist";

export type ExternalAiPurpose =
  "grammar_polish" | "translation" | "code_or_plot_script" | "literature_search" | "brainstorming" | "other";

export interface AuthorRosterEntry {
  id: string;
  name: string;
  affiliation: string;
  email?: string;
  orcid?: string;
  isCorresponding?: boolean;
  creditRoles: string[];
}

export interface ExternalAiToolRecord {
  id: string;
  toolName: string;
  modelOrVersion: string;
  usagePurpose: ExternalAiPurpose;
  sectionsAffected: string;
  humanVerificationNote: string;
  addedAt: number;
}

export interface HumanApprovalAttestation {
  status: "unconfirmed" | "confirmed_by_author";
  confirmedByName: string;
  confirmedAt: number | null;
  note: string;
}

export interface HumanAiDeclarationState {
  choice: "unselected" | "used_ai_disclosed" | "no_ai_used";
  confirmedByAuthor: boolean;
  confirmedByName: string;
  confirmedAt: number | null;
  statementText: string;
}

export interface StoredSubmissionMaterialsState {
  schemaVersion: 1;
  updatedAt: number;
  separateTitlePageRequired?: boolean;
  authors: AuthorRosterEntry[];
  competingInterestsText: string;
  fundingStatementText: string;
  ethicsStatementText: string;
  reportingChecklistName: string;
  externalAiTools: ExternalAiToolRecord[];
  allAuthorsApproved: HumanApprovalAttestation;
  aiDeclaration: HumanAiDeclarationState;
}

export interface ObservedLocalAiHint {
  taskKind: ScheduledTaskKind;
  count: number;
  modelsObserved: string[];
  disclaimer: string;
}

export interface SubmissionMaterialCheckItem {
  itemId: MaterialItemId;
  title: string;
  requirement: "required" | "recommended" | "not_applicable";
  deliveryForm: "standalone_file" | "in_manuscript_or_portal" | "human_attestation";
  status:
    | "ready"
    | "missing_standalone_file"
    | "pending_author_confirmation"
    | "incomplete"
    | "optional_missing"
    | "not_applicable";
  expectedFilePattern?: string;
  expectedSearchDir?: string;
  detectedLocation?: {
    kind: "standalone_file" | "in_manuscript" | "metadata_store";
    file: string;
    line?: number;
    version?: string | null;
  };
  basis: {
    venueId: string;
    venueName: string;
    stage: SubmissionStage;
    articleType: SubmissionArticleType;
    sourceUrl?: string;
    verifiedOn: string;
    note: string;
  };
  detail: string;
  remediation: string;
}

export interface SubmissionMaterialsReport {
  checkedAt: number;
  venueId: string;
  venueName: string;
  shortName: string;
  edition?: string;
  stage: SubmissionStage;
  articleType: SubmissionArticleType;
  state: StoredSubmissionMaterialsState;
  observedLocalAiHints: ObservedLocalAiHint[];
  localLogCannotProveNoAiWarning: string;
  suggestedAiDisclosureDraft: string;
  items: SubmissionMaterialCheckItem[];
  missingRequiredFiles: Array<{
    itemId: MaterialItemId;
    title: string;
    expectedSearchDir: string;
    expectedFilePattern: string;
  }>;
  pendingHumanConfirmations: string[];
  allRequiredReady: boolean;
}

const AI_TASK_KINDS = new Set<ScheduledTaskKind>([
  "translate",
  "suggest",
  "full-review",
  "review-item-iterate",
  "review-batch-iterate",
  "review-followup",
  "illustrator-edit",
  "batch-annotate-suggest",
  "ideation-turn",
]);

function materialsStorePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/submission-materials.json", true);
}

function defaultMaterialsState(): StoredSubmissionMaterialsState {
  return {
    schemaVersion: 1,
    updatedAt: 0,
    authors: [],
    competingInterestsText: "",
    fundingStatementText: "",
    ethicsStatementText: "",
    reportingChecklistName: "",
    externalAiTools: [],
    allAuthorsApproved: {
      status: "unconfirmed",
      confirmedByName: "",
      confirmedAt: null,
      note: "",
    },
    aiDeclaration: {
      choice: "unselected",
      confirmedByAuthor: false,
      confirmedByName: "",
      confirmedAt: null,
      statementText: "",
    },
  };
}

export function loadSubmissionMaterialsState(paperDir: string): StoredSubmissionMaterialsState {
  const fp = materialsStorePath(paperDir);
  if (!existsSync(fp)) return defaultMaterialsState();
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  const base = defaultMaterialsState();
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    separateTitlePageRequired:
      typeof parsed?.separateTitlePageRequired === "boolean" ? parsed.separateTitlePageRequired : undefined,
    authors: Array.isArray(parsed?.authors) ? parsed.authors : base.authors,
    competingInterestsText:
      typeof parsed?.competingInterestsText === "string" ? parsed.competingInterestsText : "",
    fundingStatementText: typeof parsed?.fundingStatementText === "string" ? parsed.fundingStatementText : "",
    ethicsStatementText: typeof parsed?.ethicsStatementText === "string" ? parsed.ethicsStatementText : "",
    reportingChecklistName:
      typeof parsed?.reportingChecklistName === "string" ? parsed.reportingChecklistName : "",
    externalAiTools: Array.isArray(parsed?.externalAiTools) ? parsed.externalAiTools : [],
    allAuthorsApproved:
      parsed?.allAuthorsApproved?.status === "confirmed_by_author" &&
      typeof parsed?.allAuthorsApproved?.confirmedByName === "string" &&
      parsed.allAuthorsApproved.confirmedByName.trim()
        ? {
            status: "confirmed_by_author",
            confirmedByName: parsed.allAuthorsApproved.confirmedByName.trim(),
            confirmedAt:
              typeof parsed.allAuthorsApproved.confirmedAt === "number"
                ? parsed.allAuthorsApproved.confirmedAt
                : null,
            note: String(parsed.allAuthorsApproved.note ?? ""),
          }
        : base.allAuthorsApproved,
    aiDeclaration:
      parsed?.aiDeclaration && typeof parsed.aiDeclaration === "object"
        ? {
            choice:
              parsed.aiDeclaration.choice === "used_ai_disclosed" ||
              parsed.aiDeclaration.choice === "no_ai_used"
                ? parsed.aiDeclaration.choice
                : "unselected",
            confirmedByAuthor:
              Boolean(parsed.aiDeclaration.confirmedByAuthor) &&
              (parsed.aiDeclaration.choice === "used_ai_disclosed" ||
                parsed.aiDeclaration.choice === "no_ai_used") &&
              Boolean(String(parsed.aiDeclaration.confirmedByName ?? "").trim()),
            confirmedByName: String(parsed.aiDeclaration.confirmedByName ?? "").trim(),
            confirmedAt:
              typeof parsed.aiDeclaration.confirmedAt === "number" ? parsed.aiDeclaration.confirmedAt : null,
            statementText: String(parsed.aiDeclaration.statementText ?? ""),
          }
        : base.aiDeclaration,
  };
}

export function collectObservedLocalAiHints(workspaceId?: string): ObservedLocalAiHint[] {
  if (!workspaceId) return [];
  const tasks = taskScheduler.listTasks({ workspaceId, includeResult: false });
  const grouped = new Map<ScheduledTaskKind, { count: number; models: Set<string> }>();
  for (const t of tasks) {
    if (!AI_TASK_KINDS.has(t.kind)) continue;
    if (t.status === "cancelled") continue;
    const cur = grouped.get(t.kind) ?? { count: 0, models: new Set<string>() };
    cur.count += 1;
    if (t.modelLabel) cur.models.add(t.modelLabel);
    else if (t.agent) cur.models.add(t.agent);
    grouped.set(t.kind, cur);
  }
  return [...grouped.entries()].map(([taskKind, v]) => ({
    taskKind,
    count: v.count,
    modelsObserved: [...v.models],
    disclaimer: "仅供作者回忆本工作台会话内的辅助操作；日志为空绝不代表未使用外部 AI 工具。",
  }));
}

const PURPOSE_LABELS: Record<ExternalAiPurpose, string> = {
  grammar_polish: "语言润色与语法校对 (language editing & grammar polishing)",
  translation: "中英学术表达翻译辅助 (translation assistance)",
  code_or_plot_script: "分析或绘图脚本编写辅助 (code/plotting script assistance)",
  literature_search: "文献检索与阅读归纳 (literature search & summarization)",
  brainstorming: "结构梳理与提纲讨论 (outline & brainstorming)",
  other: "其他科研辅助用途 (other author-supervised assistance)",
};

export function composeSuggestedAiDisclosureDraft(params: {
  journal?: JournalProfile;
  choice: HumanAiDeclarationState["choice"];
  confirmedByAuthor: boolean;
  externalAiTools: ExternalAiToolRecord[];
  observedLocalAiHints: ObservedLocalAiHint[];
}): string {
  const prefix = params.confirmedByAuthor ? "" : "[草稿·待通讯作者核实确认] ";
  if (params.choice === "unselected") {
    return "[尚未由作者选择 AI 使用情况：系统不会凭本地日志自动填写“未使用 AI”，请先补登记外部工具并由作者明确选择与确认]";
  }
  if (params.choice === "no_ai_used") {
    if (params.journal?.id === "cvpr" || params.journal?.id === "icml" || params.journal?.id === "iclr") {
      return `${prefix}LLM Usage Statement: The authors confirm that no large language models or generative AI tools were used in the ideation, experimentation, coding, data analysis, or manuscript writing of this work.`;
    }
    return `${prefix}Declaration of Generative AI in Scientific Writing: The authors declare that no generative AI or AI-assisted technologies were used during the preparation of this manuscript.`;
  }

  const toolNames = [
    ...params.externalAiTools.map((t) => `${t.toolName}${t.modelOrVersion ? ` (${t.modelOrVersion})` : ""}`),
  ];
  if (toolNames.length === 0 && params.observedLocalAiHints.length > 0) {
    const models = [...new Set(params.observedLocalAiHints.flatMap((h) => h.modelsObserved))];
    toolNames.push(models.length ? models.join(", ") : "Paper Assistant AI writing assistant");
  }
  const uniqueTools = [...new Set(toolNames)];
  const toolsPhrase = uniqueTools.length > 0 ? uniqueTools.join("; ") : "[请填写具体工具与模型名称]";
  const purposes = [
    ...new Set(params.externalAiTools.map((t) => PURPOSE_LABELS[t.usagePurpose] || t.usagePurpose)),
  ];
  const purposePhrase =
    purposes.length > 0 ? purposes.join(", ") : "language polishing and readability improvement";

  return `${prefix}LLM / Generative AI Usage Statement: During the preparation of this work, the authors used ${toolsPhrase} strictly for ${purposePhrase}. After using these tool(s), the authors thoroughly reviewed, verified, and edited the content as needed and take full responsibility for the scientific integrity and content of the publication.`;
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

export function saveSubmissionMaterialsState(params: {
  paperDir: string;
  workspaceId?: string;
  ifUpdatedAt?: number;
  previewOnly?: boolean;
  autoFillFromSystemLogs?: boolean;
  separateTitlePageRequired?: boolean;
  authors?: Array<{
    id?: string;
    name: string;
    affiliation?: string;
    email?: string;
    orcid?: string;
    isCorresponding?: boolean;
    creditRoles?: string[];
  }>;
  competingInterestsText?: string;
  fundingStatementText?: string;
  ethicsStatementText?: string;
  reportingChecklistName?: string;
  addExternalAiTool?: {
    toolName: string;
    modelOrVersion?: string;
    usagePurpose?: ExternalAiPurpose;
    sectionsAffected?: string;
    humanVerificationNote?: string;
  };
  removeExternalAiToolId?: string;
  externalAiTools?: ExternalAiToolRecord[];
  confirmAllAuthorsApproved?: {
    confirmed: boolean;
    confirmedByName?: string;
    note?: string;
  };
  updateAiDeclaration?: {
    choice?: HumanAiDeclarationState["choice"];
    confirmedByAuthor?: boolean;
    confirmedByName?: string;
    statementText?: string;
  };
}): {
  ok: true;
  previewOnly: boolean;
  changedFields: string[];
  state: StoredSubmissionMaterialsState;
} {
  if (params.autoFillFromSystemLogs) {
    throw new AppError(
      422,
      "禁止凭系统日志自动勾选“所有作者同意”或“未使用 AI”；所有投稿合规声明必须由作者本人核实确认",
    );
  }

  const fp = materialsStorePath(params.paperDir);
  return withFileLocks([fp], () => {
    let cur: StoredSubmissionMaterialsState;
    try {
      cur = loadSubmissionMaterialsState(params.paperDir);
    } catch {
      throw new AppError(409, "投稿材料清单配置已损坏，请先从 .bak 备份恢复");
    }
    if (params.ifUpdatedAt !== undefined && cur.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "投稿材料清单已被其他会话修改，请刷新后再保存");
    }

    const next: StoredSubmissionMaterialsState = structuredClone(cur);
    const changedFields: string[] = [];

    if (
      params.separateTitlePageRequired !== undefined &&
      params.separateTitlePageRequired !== next.separateTitlePageRequired
    ) {
      next.separateTitlePageRequired = params.separateTitlePageRequired;
      changedFields.push("separateTitlePageRequired");
    }

    if (params.authors !== undefined) {
      next.authors = params.authors.map((a) => {
        const name = String(a.name ?? "").trim();
        if (!name) throw new AppError(400, "作者姓名不能为空");
        return {
          id: a.id?.trim() || `au-${randomUUID().slice(0, 8)}`,
          name,
          affiliation: String(a.affiliation ?? "").trim(),
          email: a.email ? String(a.email).trim() : undefined,
          orcid: a.orcid ? String(a.orcid).trim() : undefined,
          isCorresponding: Boolean(a.isCorresponding),
          creditRoles: Array.isArray(a.creditRoles)
            ? a.creditRoles.map((r) => String(r).trim()).filter(Boolean)
            : [],
        };
      });
      changedFields.push("authors");
    }

    if (
      params.competingInterestsText !== undefined &&
      params.competingInterestsText !== next.competingInterestsText
    ) {
      next.competingInterestsText = params.competingInterestsText.trim();
      changedFields.push("competingInterestsText");
    }
    if (
      params.fundingStatementText !== undefined &&
      params.fundingStatementText !== next.fundingStatementText
    ) {
      next.fundingStatementText = params.fundingStatementText.trim();
      changedFields.push("fundingStatementText");
    }
    if (params.ethicsStatementText !== undefined && params.ethicsStatementText !== next.ethicsStatementText) {
      next.ethicsStatementText = params.ethicsStatementText.trim();
      changedFields.push("ethicsStatementText");
    }
    if (
      params.reportingChecklistName !== undefined &&
      params.reportingChecklistName !== next.reportingChecklistName
    ) {
      next.reportingChecklistName = params.reportingChecklistName.trim();
      changedFields.push("reportingChecklistName");
    }

    let toolsChanged = false;
    if (params.externalAiTools !== undefined) {
      next.externalAiTools = params.externalAiTools.map((t) => {
        const toolName = String(t.toolName ?? "").trim();
        if (!toolName) throw new AppError(400, "外部 AI 工具名称不能为空");
        return {
          id: t.id || `ai-${randomUUID().slice(0, 8)}`,
          toolName,
          modelOrVersion: String(t.modelOrVersion ?? "").trim(),
          usagePurpose: t.usagePurpose || "other",
          sectionsAffected: String(t.sectionsAffected ?? "").trim(),
          humanVerificationNote: String(t.humanVerificationNote ?? "").trim(),
          addedAt: typeof t.addedAt === "number" ? t.addedAt : Date.now(),
        };
      });
      toolsChanged = true;
      changedFields.push("externalAiTools");
    }
    if (params.addExternalAiTool) {
      const toolName = String(params.addExternalAiTool.toolName ?? "").trim();
      if (!toolName)
        throw new AppError(400, "请填写要补登记的外部 AI 工具名称（如 ChatGPT、Claude、Grammarly）");
      next.externalAiTools.push({
        id: `ai-${randomUUID().slice(0, 8)}`,
        toolName,
        modelOrVersion: String(params.addExternalAiTool.modelOrVersion ?? "").trim(),
        usagePurpose: params.addExternalAiTool.usagePurpose ?? "grammar_polish",
        sectionsAffected: String(params.addExternalAiTool.sectionsAffected ?? "").trim(),
        humanVerificationNote: String(params.addExternalAiTool.humanVerificationNote ?? "").trim(),
        addedAt: Date.now(),
      });
      toolsChanged = true;
      if (!changedFields.includes("externalAiTools")) changedFields.push("externalAiTools");
    }
    if (params.removeExternalAiToolId) {
      const beforeLen = next.externalAiTools.length;
      next.externalAiTools = next.externalAiTools.filter((t) => t.id !== params.removeExternalAiToolId);
      if (next.externalAiTools.length !== beforeLen) {
        toolsChanged = true;
        if (!changedFields.includes("externalAiTools")) changedFields.push("externalAiTools");
      }
    }

    // Adding or removing external AI tools requires the author to re-confirm the AI declaration unless confirmed in the same call
    if (toolsChanged && !params.updateAiDeclaration?.confirmedByAuthor) {
      next.aiDeclaration.confirmedByAuthor = false;
      next.aiDeclaration.confirmedAt = null;
    }

    if (params.confirmAllAuthorsApproved !== undefined) {
      if (params.confirmAllAuthorsApproved.confirmed) {
        const signer = String(params.confirmAllAuthorsApproved.confirmedByName ?? "").trim();
        if (!signer) {
          throw new AppError(
            422,
            "确认“所有作者均已审阅并同意投稿”时，必须填写核实确认的作者姓名（不可由系统自动代填）",
          );
        }
        next.allAuthorsApproved = {
          status: "confirmed_by_author",
          confirmedByName: signer,
          confirmedAt: Date.now(),
          note: String(params.confirmAllAuthorsApproved.note ?? "").trim(),
        };
      } else {
        next.allAuthorsApproved = {
          status: "unconfirmed",
          confirmedByName: "",
          confirmedAt: null,
          note: "",
        };
      }
      changedFields.push("allAuthorsApproved");
    }

    if (params.updateAiDeclaration !== undefined) {
      const upd = params.updateAiDeclaration;
      const choice = upd.choice ?? next.aiDeclaration.choice;
      const wantsConfirm = upd.confirmedByAuthor ?? next.aiDeclaration.confirmedByAuthor;
      const signer =
        upd.confirmedByName !== undefined
          ? String(upd.confirmedByName).trim()
          : next.aiDeclaration.confirmedByName;
      const observedHints = collectObservedLocalAiHints(params.workspaceId);

      if (choice === "no_ai_used" && (next.externalAiTools.length > 0 || observedHints.length > 0)) {
        throw new AppError(
          422,
          "当前已存在补登记的外部 AI 工具或本工作台 AI 调用记录，不能声明“未使用任何 AI 工具”；请改为“已使用并如实披露”或先核实记录",
        );
      }
      if (wantsConfirm) {
        if (choice === "unselected") {
          throw new AppError(
            422,
            "请先明确选择“已使用 AI 并如实披露”或“经全体作者核实未使用 AI”，再进行作者确认",
          );
        }
        if (!signer) {
          throw new AppError(422, "确认 AI 使用声明时必须填写确认人姓名（不可仅凭系统日志自动确认）");
        }
      }

      next.aiDeclaration = {
        choice,
        confirmedByAuthor: Boolean(wantsConfirm),
        confirmedByName: wantsConfirm ? signer : signer,
        confirmedAt: wantsConfirm ? Date.now() : null,
        statementText:
          upd.statementText !== undefined
            ? String(upd.statementText).trim()
            : next.aiDeclaration.statementText,
      };
      changedFields.push("aiDeclaration");
    }

    next.updatedAt = Math.max(Date.now(), cur.updatedAt + 1);
    if (!params.previewOnly) {
      writeJson(fp, next);
    }

    return {
      ok: true,
      previewOnly: Boolean(params.previewOnly),
      changedFields,
      state: next,
    };
  });
}

export function restoreSubmissionMaterialsFromBackup(paperDir: string): {
  ok: true;
  state: StoredSubmissionMaterialsState;
} {
  const fp = materialsStorePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到投稿材料清单备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, state: loadSubmissionMaterialsState(paperDir) };
  });
}

export function inspectSubmissionMaterials(params: {
  paperDir: string;
  workspaceId?: string;
  journalId?: string;
  stage?: SubmissionStage;
  articleType?: SubmissionArticleType;
  entryTex?: string;
  signal?: AbortSignal;
}): SubmissionMaterialsReport {
  if (params.signal?.aborted) throw new AppError(499, "投稿材料核查已取消");
  const cfg = loadPaperProjectConfig(params.paperDir);
  const rawJournalId = (params.journalId ?? cfg.targetJournalId ?? "").trim();
  const journalId = rawJournalId || "general";
  const journal = rawJournalId ? getJournalById(rawJournalId) : undefined;
  const stage: SubmissionStage = params.stage ?? cfg.submissionStage ?? "initial";
  const articleType: SubmissionArticleType = params.articleType ?? cfg.submissionArticleType ?? "regular";

  const state = loadSubmissionMaterialsState(params.paperDir);
  const observedLocalAiHints = collectObservedLocalAiHints(params.workspaceId);
  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);

  let docs: Array<{ file: string; raw: string; masked: string }> = [];
  if (texFiles.length > 0) {
    try {
      const entryFile = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
      const graph = dependencyGraph(params.paperDir, entryFile);
      docs = (graph.files.length ? graph.files : [entryFile]).map((f) => {
        const raw = readFileSync(resolveUnder(params.paperDir, f), "utf8").replace(/\r\n?/g, "\n");
        return { file: f, raw, masked: maskTex(raw) };
      });
    } catch {
      docs = [];
    }
  }

  const findStandaloneFile = (re: RegExp) => {
    const hit = allFiles.find((f) => re.test(f));
    if (!hit) return undefined;
    const abs = resolveUnder(params.paperDir, hit);
    if (!existsSync(abs) || !statSync(abs).isFile()) return undefined;
    return {
      kind: "standalone_file" as const,
      file: hit,
      version: fileVersion(abs),
    };
  };

  const findInManuscript = (re: RegExp) => {
    for (const d of docs) {
      const m = re.exec(d.masked);
      if (m) {
        return {
          kind: "in_manuscript" as const,
          file: d.file,
          line: lineNumberAt(d.raw, m.index),
        };
      }
    }
    return undefined;
  };

  const isDoubleBlindConf =
    journal?.category === "conference" && (stage === "initial" || stage === "discussion");
  const baseBasis = {
    venueId: journalId,
    venueName: journal?.name || (rawJournalId ? journalId : "通用学术稿件（未设置目标刊会）"),
    stage,
    articleType,
    sourceUrl: journal?.officialSourceUrl,
    verifiedOn: "2026-12-27",
  };

  const items: SubmissionMaterialCheckItem[] = [];

  // 1. Title Page (标题页)
  const titlePageStandalone = findStandaloneFile(/(?:^|\/)title[-_ ]?page\.(?:tex|md|txt|docx|pdf)$/i);
  if (isDoubleBlindConf) {
    items.push({
      itemId: "title_page",
      title: "独立标题页 (Title Page)",
      requirement: "not_applicable",
      deliveryForm: "in_manuscript_or_portal",
      status: "not_applicable",
      basis: {
        ...baseBasis,
        note: `${journal?.shortName || journalId} 双盲初投阶段不在稿内或附件中附带实名标题页（作者信息仅填投稿系统）`,
      },
      detail: titlePageStandalone
        ? `检测到本地存在 ${titlePageStandalone.file}；双盲阶段请勿将该实名标题页混入匿名审稿包`
        : "双盲阶段无需提交实名标题页",
      remediation: "保持主稿匿名，仅在投稿系统表单登记作者信息。",
    });
  } else if (state.separateTitlePageRequired) {
    items.push({
      itemId: "title_page",
      title: "独立标题页文件 (Separate Title Page)",
      requirement: "required",
      deliveryForm: "standalone_file",
      expectedSearchDir: "./",
      expectedFilePattern: "title_page.{tex,md,docx,pdf}",
      detectedLocation: titlePageStandalone,
      status: titlePageStandalone ? "ready" : "missing_standalone_file",
      basis: {
        ...baseBasis,
        note: "当前稿件开启了双盲期刊拆分标题页要求，须提供独立 Title Page 文件",
      },
      detail: titlePageStandalone
        ? `已定位独立标题页文件: ${titlePageStandalone.file}`
        : "论文目录 (./) 未找到独立标题页文件 title_page.{tex,md,docx,pdf}",
      remediation:
        "请在论文根目录创建 title_page.tex 或 title_page.md，汇总题目、全体作者、单位、通讯邮箱与资助信息。",
    });
  } else {
    const titleInTex = findInManuscript(/\\title(?:\[[^\]]*\])?\s*\{/);
    items.push({
      itemId: "title_page",
      title: "标题页与稿头元数据 (Title & Frontmatter)",
      requirement: "required",
      deliveryForm: "in_manuscript_or_portal",
      detectedLocation: titlePageStandalone ?? titleInTex,
      status: titlePageStandalone || titleInTex ? "ready" : "incomplete",
      basis: {
        ...baseBasis,
        note: "单盲或允许合稿初投的期刊可直接在主稿首页包含标题与作者区，或单独上传 Title Page",
      },
      detail: titlePageStandalone
        ? `已提供独立标题页 ${titlePageStandalone.file}`
        : titleInTex
          ? `已在主稿 ${titleInTex.file}:L${titleInTex.line} 检测到 \\title`
          : "未在主稿或独立文件中检测到论文标题区",
      remediation: "请确认主稿首页含完整题目与通讯作者信息，或开启独立 Title Page 检查。",
    });
  }

  // 2. Authors, Affiliations & All-Author Approval (作者、单位与全体作者同意确认)
  const hasAuthorsRegistered = state.authors.length > 0;
  const hasCorresponding = state.authors.some((a) => a.isCorresponding);
  const authorApprovalOk = state.allAuthorsApproved.status === "confirmed_by_author";
  items.push({
    itemId: "authors_affiliations",
    title: "作者名单、通讯作者与“全体作者同意投稿”确认",
    requirement: "required",
    deliveryForm: "human_attestation",
    detectedLocation: hasAuthorsRegistered
      ? { kind: "metadata_store", file: ".paper-assistant/submission-materials.json" }
      : undefined,
    status:
      !hasAuthorsRegistered || !hasCorresponding
        ? "incomplete"
        : authorApprovalOk
          ? "ready"
          : "pending_author_confirmation",
    basis: {
      ...baseBasis,
      note: "所有期刊/会议均要求全体署名作者审阅定稿并同意投稿；系统绝不凭提交日志自动勾选",
    },
    detail: !hasAuthorsRegistered
      ? "尚未登记作者与单位名单"
      : !hasCorresponding
        ? `已登记 ${state.authors.length} 位作者，但尚未标记通讯作者`
        : !authorApprovalOk
          ? `已登记 ${state.authors.length} 位作者；待通讯作者人工确认“全体作者均已审阅并同意投稿”`
          : `已登记 ${state.authors.length} 位作者，并由 ${state.allAuthorsApproved.confirmedByName} 人工确认全体作者同意`,
    remediation: "请核对作者顺序、单位、ORCID 与通讯作者标记，并由通讯作者本人确认全体作者知情同意。",
  });

  // 3. CRediT / Author Contributions (作者贡献声明)
  const creditInTex = findInManuscript(
    /\\(?:sub)*section\*?\s*\{[^}]*(?:Author\s+Contributions?|CRediT)[^}]*\}|\bCRediT\s+authorship\s+contribution\b/i,
  );
  const creditInRoster =
    state.authors.length > 0 && state.authors.every((a) => a.creditRoles && a.creditRoles.length > 0);
  const creditReq: SubmissionMaterialCheckItem["requirement"] =
    journalId === "nature-comms" || journalId === "elsevier-media" || journalId === "elsevier-pr"
      ? "required"
      : isDoubleBlindConf
        ? "not_applicable"
        : "recommended";
  items.push({
    itemId: "credit_contributions",
    title: "作者贡献声明 (CRediT / Author Contributions)",
    requirement: creditReq,
    deliveryForm: "in_manuscript_or_portal",
    detectedLocation:
      creditInTex ??
      (creditInRoster
        ? { kind: "metadata_store", file: ".paper-assistant/submission-materials.json" }
        : undefined),
    status:
      creditReq === "not_applicable"
        ? "not_applicable"
        : creditInTex || creditInRoster
          ? "ready"
          : creditReq === "required"
            ? "incomplete"
            : "optional_missing",
    basis: {
      ...baseBasis,
      note:
        creditReq === "required"
          ? `${journal?.shortName || journalId} 要求按 CRediT 或逐人角色明确每位作者的具体研究贡献`
          : "建议提前整理每位作者的 CRediT 贡献角色以备投稿系统填报或终稿披露",
    },
    detail:
      creditReq === "not_applicable"
        ? "双盲初投阶段不在主稿内列出实名作者贡献（录用终稿阶段补充）"
        : creditInTex
          ? `已在主稿 ${creditInTex.file}:L${creditInTex.line} 检测到贡献章节`
          : creditInRoster
            ? `已在材料清单中为全部 ${state.authors.length} 位作者分配 CRediT 角色`
            : "尚未检测到 CRediT 贡献角色分配或稿内 Author Contributions 节",
    remediation: "请为每位登记作者勾选/填写 CRediT 角色（如 Conceptualization, Methodology, Writing）。",
  });

  // 4. Declarations & Human-Confirmed AI Usage Record (利益冲突/资助/AI 使用声明)
  const aiConfirmed = state.aiDeclaration.confirmedByAuthor && state.aiDeclaration.choice !== "unselected";
  const coiReady =
    Boolean(state.competingInterestsText.trim()) ||
    Boolean(
      findInManuscript(
        /\\(?:sub)*section\*?\s*\{[^}]*(?:Competing\s+Interests?|Conflicts?\s+of\s+Interest)[^}]*\}/i,
      ),
    );
  const needCoiNow = !isDoubleBlindConf;
  items.push({
    itemId: "declarations_and_ai",
    title: "利益冲突、资助与作者确认的 AI 使用声明",
    requirement: "required",
    deliveryForm: "human_attestation",
    detectedLocation: {
      kind: "metadata_store",
      file: ".paper-assistant/submission-materials.json",
    },
    status: !aiConfirmed ? "pending_author_confirmation" : needCoiNow && !coiReady ? "incomplete" : "ready",
    basis: {
      ...baseBasis,
      note: "外部与本地 AI 工具使用情况须如实汇总并由作者本人确认，严禁凭本地日志为空自动填报“未使用 AI”",
    },
    detail: !aiConfirmed
      ? `AI 使用声明待作者确认（已补登记外部工具 ${state.externalAiTools.length} 项 · 工作台会话参考记录 ${observedLocalAiHints.length} 类）`
      : needCoiNow && !coiReady
        ? `AI 声明已由 ${state.aiDeclaration.confirmedByName} 确认，但尚未填写利益冲突 (Competing Interests) 声明`
        : `AI 使用声明已由 ${state.aiDeclaration.confirmedByName} 确认（${
            state.aiDeclaration.choice === "no_ai_used"
              ? "作者确认全程未使用 AI"
              : `已披露 ${state.externalAiTools.length} 项外部工具/辅助范围`
          }）`,
    remediation:
      "请补登记所有外部 AI 工具（如 ChatGPT、Claude、Grammarly），核对利益冲突声明，并由作者本人签字确认 AI 使用声明。",
  });

  // 5. Cover Letter (投稿附信)
  const coverLetterFile = findStandaloneFile(/(?:^|\/)cover[-_ ]?letter\.(?:tex|md|txt|docx|pdf)$/i);
  const coverReq: SubmissionMaterialCheckItem["requirement"] =
    journal?.category === "conference"
      ? "not_applicable"
      : journalId === "elsevier-media" ||
          journalId === "elsevier-pr" ||
          stage === "revision" ||
          articleType === "resubmission"
        ? "required"
        : "recommended";
  items.push({
    itemId: "cover_letter",
    title: "投稿附信 (Cover Letter)",
    requirement: coverReq,
    deliveryForm: "standalone_file",
    expectedSearchDir: "./",
    expectedFilePattern: "cover_letter.{tex,md,txt,docx,pdf}",
    detectedLocation: coverLetterFile,
    status:
      coverReq === "not_applicable"
        ? "not_applicable"
        : coverLetterFile
          ? "ready"
          : coverReq === "required"
            ? "missing_standalone_file"
            : "optional_missing",
    basis: {
      ...baseBasis,
      note:
        coverReq === "required"
          ? `${journal?.shortName || journalId} 当前阶段要求提交独立 Cover Letter 说明核心贡献、未一稿多投及合规声明`
          : "期刊初投建议准备 Cover Letter 概述研究意义与推荐/回避审稿人",
    },
    detail:
      coverReq === "not_applicable"
        ? "会议投稿无需 Cover Letter"
        : coverLetterFile
          ? `已定位独立附信文件: ${coverLetterFile.file}`
          : "论文根目录 (./) 未找到 cover_letter.{tex,md,txt,docx,pdf}",
    remediation: "请在论文根目录创建 cover_letter.md 或 cover_letter.tex。",
  });

  // 6. Highlights (独立亮点文件)
  const highlightsFile = findStandaloneFile(/(?:^|\/)highlights?\.(?:txt|md|tex|docx)$/i);
  const hlReq: SubmissionMaterialCheckItem["requirement"] =
    journalId === "elsevier-media" || journalId === "elsevier-pr" ? "required" : "not_applicable";
  items.push({
    itemId: "highlights",
    title: "研究亮点独立文件 (Highlights)",
    requirement: hlReq,
    deliveryForm: "standalone_file",
    expectedSearchDir: "./",
    expectedFilePattern: "highlights.{txt,md,tex}",
    detectedLocation: highlightsFile,
    status:
      hlReq === "not_applicable" ? "not_applicable" : highlightsFile ? "ready" : "missing_standalone_file",
    basis: {
      ...baseBasis,
      note: "Elsevier (MedIA / Pattern Recognition) 要求单独上传 Highlights 文件（3–5 条，每条含空格 ≤ 85 字符）",
    },
    detail:
      hlReq === "not_applicable"
        ? "当前目标刊会不要求单独的 Highlights 文件"
        : highlightsFile
          ? `已定位独立亮点文件: ${highlightsFile.file}`
          : "论文根目录 (./) 缺少必填独立文件 highlights.{txt,md,tex}",
    remediation: "请在论文根目录创建 highlights.txt（3–5 条核心发现，每条含空格不超过 85 字符）。",
  });

  // 7. Statement of Significance (MedIA 研究意义说明)
  const sigFile = findStandaloneFile(
    /(?:^|\/)(?:significance|statement[-_ ]of[-_ ]significance)\.(?:md|tex|txt|docx|pdf)$/i,
  );
  const sigReq: SubmissionMaterialCheckItem["requirement"] =
    journalId === "elsevier-media" ? "required" : "not_applicable";
  items.push({
    itemId: "significance_statement",
    title: "研究意义逐问说明文件 (Statement of Significance)",
    requirement: sigReq,
    deliveryForm: "standalone_file",
    expectedSearchDir: "./",
    expectedFilePattern: "significance.{md,tex,txt}",
    detectedLocation: sigFile,
    status: sigReq === "not_applicable" ? "not_applicable" : sigFile ? "ready" : "missing_standalone_file",
    basis: {
      ...baseBasis,
      note: "MedIA 要求提供 Statement of Significance 逐问说明研究问题、主要贡献与既有工作差异",
    },
    detail:
      sigReq === "not_applicable"
        ? "当前目标不要求单独的 Statement of Significance 文件"
        : sigFile
          ? `已定位独立研究意义文件: ${sigFile.file}`
          : "论文根目录 (./) 缺少必填独立文件 significance.{md,tex,txt}",
    remediation: "请在论文根目录创建 significance.md 或 statement_of_significance.tex。",
  });

  // 8. Graphical Abstract (图形摘要)
  const gaFile = findStandaloneFile(/(?:^|\/)graphical[-_ ]?abstract\.(?:pdf|png|jpe?g|svg|ai|eps|tif?f)$/i);
  const gaReq: SubmissionMaterialCheckItem["requirement"] =
    journalId === "elsevier-media"
      ? "required"
      : journalId === "elsevier-pr"
        ? "recommended"
        : "not_applicable";
  items.push({
    itemId: "graphical_abstract",
    title: "独立图形摘要文件 (Graphical Abstract)",
    requirement: gaReq,
    deliveryForm: "standalone_file",
    expectedSearchDir: "./",
    expectedFilePattern: "graphical_abstract.{pdf,png,svg,eps,jpg}",
    detectedLocation: gaFile,
    status:
      gaReq === "not_applicable"
        ? "not_applicable"
        : gaFile
          ? "ready"
          : gaReq === "required"
            ? "missing_standalone_file"
            : "optional_missing",
    basis: {
      ...baseBasis,
      note: "MedIA 要求单独提交高分辨率 Graphical Abstract 汇总技术路线与主要发现",
    },
    detail:
      gaReq === "not_applicable"
        ? "当前目标不要求 Graphical Abstract"
        : gaFile
          ? `已定位独立图形摘要: ${gaFile.file}`
          : "论文根目录 (./) 缺少独立文件 graphical_abstract.{pdf,png,svg,eps,jpg}",
    remediation: "请将图形摘要导出至论文根目录 graphical_abstract.pdf 或 graphical_abstract.png。",
  });

  // 9. Reporting Checklist (报告清单: NeurIPS Checklist / Nature Reporting Summary / CLAIM / TRIPOD+AI)
  const checklistFile = findStandaloneFile(
    /(?:^|\/)(?:reporting[-_ ]?(?:checklist|summary)|claim[-_ ]?checklist|tripod[-_ ]?checklist|paper[-_ ]?checklist)\.(?:pdf|md|tex|txt|docx)$/i,
  );
  const checklistInTex = findInManuscript(
    /\\(?:sub)*section\*?\s*\{[^}]*(?:NeurIPS\s+Paper\s+Checklist|Paper\s+Checklist|Reproducibility\s+Checklist)[^}]*\}/i,
  );
  const clReq: SubmissionMaterialCheckItem["requirement"] =
    journalId === "neurips" || (journalId === "nature-comms" && stage !== "initial")
      ? "required"
      : "recommended";
  const clDelivery: SubmissionMaterialCheckItem["deliveryForm"] =
    journalId === "nature-comms" && stage !== "initial" ? "standalone_file" : "in_manuscript_or_portal";
  items.push({
    itemId: "reporting_checklist",
    title: "研究报告与可复现性清单 (Reporting / Paper Checklist)",
    requirement: clReq,
    deliveryForm: clDelivery,
    expectedSearchDir: clDelivery === "standalone_file" ? "./" : undefined,
    expectedFilePattern:
      clDelivery === "standalone_file"
        ? "reporting_summary.{pdf,md,docx}"
        : "reporting_checklist.{md,pdf,tex}",
    detectedLocation: checklistFile ?? checklistInTex,
    status:
      checklistFile || (clDelivery !== "standalone_file" && checklistInTex)
        ? "ready"
        : clReq === "required"
          ? clDelivery === "standalone_file"
            ? "missing_standalone_file"
            : "incomplete"
          : "optional_missing",
    basis: {
      ...baseBasis,
      note:
        journalId === "neurips"
          ? "NeurIPS 要求在论文末尾附完整的 NeurIPS Paper Checklist"
          : journalId === "nature-comms"
            ? "Nature Portfolio 返修与送审要求提交填妥的 Reporting Summary 独立文件"
            : "医学影像/AI 研究建议对照 CLAIM、TRIPOD+AI 或会议可复现清单逐项核查",
    },
    detail: checklistFile
      ? `已定位独立报告清单文件: ${checklistFile.file}`
      : checklistInTex
        ? `已在主稿 ${checklistInTex.file}:L${checklistInTex.line} 检测到 Checklist 章节`
        : "尚未检测到独立报告清单文件或稿内 Checklist 节",
    remediation:
      clDelivery === "standalone_file"
        ? "请在论文根目录准备 reporting_summary.pdf 或 reporting_checklist.md。"
        : "请在稿末补充 Paper Checklist 或在根目录放置 reporting_checklist.md。",
  });

  const missingRequiredFiles = items
    .filter((i) => i.requirement === "required" && i.status === "missing_standalone_file")
    .map((i) => ({
      itemId: i.itemId,
      title: i.title,
      expectedSearchDir: i.expectedSearchDir || "./",
      expectedFilePattern: i.expectedFilePattern || "",
    }));

  const pendingHumanConfirmations: string[] = [];
  if (state.allAuthorsApproved.status !== "confirmed_by_author") {
    pendingHumanConfirmations.push("全体作者知情并同意投稿（须由通讯作者人工确认，不可凭日志代填）");
  }
  if (!state.aiDeclaration.confirmedByAuthor || state.aiDeclaration.choice === "unselected") {
    pendingHumanConfirmations.push("AI 工具使用与核实声明（须补齐外部工具记录后由作者本人确认）");
  }

  const suggestedAiDisclosureDraft =
    state.aiDeclaration.statementText.trim() ||
    composeSuggestedAiDisclosureDraft({
      journal,
      choice: state.aiDeclaration.choice,
      confirmedByAuthor: state.aiDeclaration.confirmedByAuthor,
      externalAiTools: state.externalAiTools,
      observedLocalAiHints,
    });

  const allRequiredReady =
    items.filter((i) => i.requirement === "required").every((i) => i.status === "ready") &&
    pendingHumanConfirmations.length === 0;

  return {
    checkedAt: Date.now(),
    venueId: journalId,
    venueName: journal?.name || journalId,
    shortName: journal?.shortName || journalId,
    edition: journal?.edition,
    stage,
    articleType,
    state,
    observedLocalAiHints,
    localLogCannotProveNoAiWarning:
      "安全准则：本工作台日志仅反映当前会话的本地操作，绝不能凭日志为空自动填写“未使用 AI”或“所有作者同意”。若使用了网页版 ChatGPT/Claude/Grammarly 等外部工具，请在下方补登记并由作者本人确认最终声明。",
    suggestedAiDisclosureDraft,
    items,
    missingRequiredFiles,
    pendingHumanConfirmations,
    allRequiredReady,
  };
}
