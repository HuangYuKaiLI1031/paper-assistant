import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseBibEntries } from "../lib/citations.js";
import { AppError, resolveUnder, withFileLocks, writeJson } from "../lib/files.js";
import { loadPaperProjectConfig } from "./configManager.js";
import { dependencyGraph, entryFor, isManuscript, maskTex, walkFiles } from "./paperTree.js";

export type ChineseBibStandardVersion = "GBT7714-2015" | "GBT7714-2025";
export type ChineseProfilePresetId =
  "cn-journal-gbt7714-2025" | "cn-journal-gbt7714-2015" | "cn-thesis-master" | "cn-thesis-phd";

export interface ChineseRuleOverride {
  ruleKey: string;
  chosenSource: "journal_or_national" | "institution" | "custom";
  effectiveValue: string;
  reason: string;
  decidedAt: number;
}

export interface ChineseInstitutionRuleSet {
  institutionName: string;
  sourceNote: string;
  bibStandardVersion?: ChineseBibStandardVersion;
  abstractZhMaxChars?: number;
  abstractEnMaxWords?: number;
  requireToc?: boolean;
  requireBilingualCaptions?: boolean;
  templateClassName?: string;
}

export interface StoredChineseProjectProfile {
  schemaVersion: 1;
  updatedAt: number;
  presetId: ChineseProfilePresetId;
  /** Strictly preserved per project — never auto-migrated from 2015 to 2025 without user opt-in! */
  bibStandardVersion: ChineseBibStandardVersion;
  requireBilingualAbstract: boolean;
  requireBilingualCaptions: boolean;
  requireToc: boolean;
  institutionOverlay?: ChineseInstitutionRuleSet | null;
  overrides: Record<string, ChineseRuleOverride>;
}

export interface ChineseRuleConflict {
  ruleKey: string;
  label: string;
  journalOrNationalSource: string;
  journalOrNationalValue: string;
  institutionSource: string;
  institutionValue: string;
  resolvedByOverride: ChineseRuleOverride | null;
}

export interface ChineseManuscriptAuditReport {
  checkedAt: number;
  profile: StoredChineseProjectProfile;
  presetName: string;
  presetSources: Array<{ standard: string; url: string; effectiveNote: string }>;
  ruleConflicts: ChineseRuleConflict[];
  bilingualAbstract: {
    zhAbstractChars: number;
    enAbstractWords: number;
    zhKeywords: string[];
    enKeywords: string[];
    issues: string[];
  };
  authorTraceability: {
    chineseAuthors: Array<{ name: string; file: string; line: number }>;
    englishOrPinyinAuthors: Array<{ name: string; file: string; line: number }>;
    issues: string[];
  };
  punctuationFindings: Array<{
    file: string;
    line: number;
    kind: "ascii_punct_in_zh" | "fullwidth_punct_in_en";
    snippet: string;
    suggestion: string;
  }>;
  captionsAndToc: {
    hasTableOfContents: boolean;
    totalCaptions: number;
    bilingualCaptionCount: number;
    issues: string[];
  };
  bibliographyAudit: {
    configuredVersion: ChineseBibStandardVersion;
    detectedStyles: string[];
    chineseBibEntries: Array<{
      bibFile: string;
      line: number;
      citeKey: string;
      title: string;
      author: string;
      year: string;
    }>;
    issues: string[];
  };
}

interface PresetSpec {
  id: ChineseProfilePresetId;
  name: string;
  defaultBibVersion: ChineseBibStandardVersion;
  abstractZhMaxChars: number;
  abstractEnMaxWords: number;
  requireBilingualAbstract: boolean;
  requireBilingualCaptions: boolean;
  requireToc: boolean;
  sourceLabel: string;
}

export const CHINESE_PRESETS: Record<ChineseProfilePresetId, PresetSpec> = {
  "cn-journal-gbt7714-2025": {
    id: "cn-journal-gbt7714-2025",
    name: "中文期刊（GB/T 7713.2—2022 + GB/T 7714—2025）",
    defaultBibVersion: "GBT7714-2025",
    abstractZhMaxChars: 400,
    abstractEnMaxWords: 350,
    requireBilingualAbstract: true,
    requireBilingualCaptions: true,
    requireToc: false,
    sourceLabel: "国家标准 GB/T 7713.2—2022 & GB/T 7714—2025（2026-07-01 实施）",
  },
  "cn-journal-gbt7714-2015": {
    id: "cn-journal-gbt7714-2015",
    name: "中文期刊（GB/T 7714—2015 经典版）",
    defaultBibVersion: "GBT7714-2015",
    abstractZhMaxChars: 400,
    abstractEnMaxWords: 350,
    requireBilingualAbstract: true,
    requireBilingualCaptions: false,
    requireToc: false,
    sourceLabel: "国家标准 GB/T 7714—2015",
  },
  "cn-thesis-master": {
    id: "cn-thesis-master",
    name: "中文硕士学位论文通用配置",
    defaultBibVersion: "GBT7714-2015",
    abstractZhMaxChars: 1000,
    abstractEnMaxWords: 800,
    requireBilingualAbstract: true,
    requireBilingualCaptions: false,
    requireToc: true,
    sourceLabel: "GB/T 7713.1 学位论文编写规则（通用基线）",
  },
  "cn-thesis-phd": {
    id: "cn-thesis-phd",
    name: "中文博士学位论文通用配置",
    defaultBibVersion: "GBT7714-2025",
    abstractZhMaxChars: 2000,
    abstractEnMaxWords: 1500,
    requireBilingualAbstract: true,
    requireBilingualCaptions: true,
    requireToc: true,
    sourceLabel: "GB/T 7713.1 学位论文编写规则 + GB/T 7714—2025",
  },
};

function profilePath(paperDir: string): string {
  return resolveUnder(paperDir, ".paper-assistant/chinese-profile.json", true);
}

export function loadChineseProjectProfile(paperDir: string): StoredChineseProjectProfile {
  const fp = profilePath(paperDir);
  if (!existsSync(fp)) {
    // Default new profile preserves conservative GB/T 7714-2015 preference until user explicitly opts into 2025
    return {
      schemaVersion: 1,
      updatedAt: 0,
      presetId: "cn-journal-gbt7714-2015",
      bibStandardVersion: "GBT7714-2015",
      requireBilingualAbstract: true,
      requireBilingualCaptions: false,
      requireToc: false,
      institutionOverlay: null,
      overrides: {},
    };
  }
  const parsed = JSON.parse(readFileSync(fp, "utf8"));
  const presetId: ChineseProfilePresetId =
    parsed?.presetId && parsed.presetId in CHINESE_PRESETS ? parsed.presetId : "cn-journal-gbt7714-2015";
  return {
    schemaVersion: 1,
    updatedAt: typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0,
    presetId,
    // Strictly preserve previously saved bibStandardVersion without auto-migration!
    bibStandardVersion: parsed?.bibStandardVersion === "GBT7714-2025" ? "GBT7714-2025" : "GBT7714-2015",
    requireBilingualAbstract: parsed?.requireBilingualAbstract !== false,
    requireBilingualCaptions: Boolean(parsed?.requireBilingualCaptions),
    requireToc: Boolean(parsed?.requireToc),
    institutionOverlay: parsed?.institutionOverlay ?? null,
    overrides: parsed?.overrides && typeof parsed.overrides === "object" ? parsed.overrides : {},
  };
}

export function restoreChineseProfileFromBackup(paperDir: string): {
  ok: true;
  profile: StoredChineseProjectProfile;
} {
  const fp = profilePath(paperDir);
  const bak = fp + ".bak";
  return withFileLocks([fp], () => {
    if (!existsSync(bak)) throw new AppError(404, "未找到中文配置备份 (.bak)");
    const parsed = JSON.parse(readFileSync(bak, "utf8"));
    writeJson(fp, parsed);
    return { ok: true, profile: loadChineseProjectProfile(paperDir) };
  });
}

export function saveChineseProjectProfile(params: {
  paperDir: string;
  ifUpdatedAt?: number;
  presetId?: ChineseProfilePresetId;
  bibStandardVersion?: ChineseBibStandardVersion;
  requireBilingualAbstract?: boolean;
  requireBilingualCaptions?: boolean;
  requireToc?: boolean;
  institutionOverlay?: ChineseInstitutionRuleSet | null;
  setOverride?: {
    ruleKey: string;
    chosenSource: "journal_or_national" | "institution" | "custom";
    effectiveValue: string;
    reason: string;
  };
  clearOverrideKey?: string;
}): { ok: true; profile: StoredChineseProjectProfile } {
  const fp = profilePath(params.paperDir);
  return withFileLocks([fp], () => {
    const current = loadChineseProjectProfile(params.paperDir);
    if (params.ifUpdatedAt !== undefined && current.updatedAt !== params.ifUpdatedAt) {
      throw new AppError(409, "中文期刊/学位论文配置已被其他操作更新，请刷新后重试");
    }

    const next = structuredClone(current);
    if (params.presetId) {
      if (!(params.presetId in CHINESE_PRESETS))
        throw new AppError(400, `未知中文配置预设: ${params.presetId}`);
      const preset = CHINESE_PRESETS[params.presetId];
      next.presetId = params.presetId;
      // Only initialize bib version when project had no saved version yet OR user explicitly passed bibStandardVersion
      if (current.updatedAt === 0 && !params.bibStandardVersion) {
        next.bibStandardVersion = preset.defaultBibVersion;
      }
      if (params.requireBilingualAbstract === undefined) {
        next.requireBilingualAbstract = preset.requireBilingualAbstract;
      }
      if (params.requireBilingualCaptions === undefined) {
        next.requireBilingualCaptions = preset.requireBilingualCaptions;
      }
      if (params.requireToc === undefined) {
        next.requireToc = preset.requireToc;
      }
    }

    if (params.bibStandardVersion !== undefined) next.bibStandardVersion = params.bibStandardVersion;
    if (params.requireBilingualAbstract !== undefined)
      next.requireBilingualAbstract = params.requireBilingualAbstract;
    if (params.requireBilingualCaptions !== undefined)
      next.requireBilingualCaptions = params.requireBilingualCaptions;
    if (params.requireToc !== undefined) next.requireToc = params.requireToc;
    if (params.institutionOverlay !== undefined) next.institutionOverlay = params.institutionOverlay;

    if (params.setOverride) {
      const ov = params.setOverride;
      if (!ov.ruleKey.trim()) throw new AppError(400, "覆盖规则键 (ruleKey) 不能为空");
      if (!ov.reason.trim()) throw new AppError(400, "覆盖院校与期刊规则冲突时必须填写覆盖原因");
      next.overrides[ov.ruleKey.trim()] = {
        ruleKey: ov.ruleKey.trim(),
        chosenSource: ov.chosenSource,
        effectiveValue: ov.effectiveValue.trim(),
        reason: ov.reason.trim(),
        decidedAt: Date.now(),
      };
    }
    if (params.clearOverrideKey) {
      delete next.overrides[params.clearOverrideKey];
    }

    next.updatedAt = Math.max(Date.now(), current.updatedAt + 1);
    writeJson(fp, next);
    return { ok: true, profile: next };
  });
}

function detectRuleConflicts(profile: StoredChineseProjectProfile): ChineseRuleConflict[] {
  const preset = CHINESE_PRESETS[profile.presetId];
  const inst = profile.institutionOverlay;
  if (!inst) return [];
  const instLabel = `${inst.institutionName}（${inst.sourceNote || "院校研究生院模板要求"}）`;
  const conflicts: ChineseRuleConflict[] = [];

  if (inst.bibStandardVersion && inst.bibStandardVersion !== preset.defaultBibVersion) {
    conflicts.push({
      ruleKey: "bibStandardVersion",
      label: "参考文献著录标准版本",
      journalOrNationalSource: preset.sourceLabel,
      journalOrNationalValue: preset.defaultBibVersion,
      institutionSource: instLabel,
      institutionValue: inst.bibStandardVersion,
      resolvedByOverride: profile.overrides.bibStandardVersion ?? null,
    });
  }
  if (
    typeof inst.abstractZhMaxChars === "number" &&
    inst.abstractZhMaxChars > 0 &&
    inst.abstractZhMaxChars !== preset.abstractZhMaxChars
  ) {
    conflicts.push({
      ruleKey: "abstractZhMaxChars",
      label: "中文摘要字数上限",
      journalOrNationalSource: preset.sourceLabel,
      journalOrNationalValue: `${preset.abstractZhMaxChars} 字`,
      institutionSource: instLabel,
      institutionValue: `${inst.abstractZhMaxChars} 字`,
      resolvedByOverride: profile.overrides.abstractZhMaxChars ?? null,
    });
  }
  if (
    typeof inst.requireBilingualCaptions === "boolean" &&
    inst.requireBilingualCaptions !== preset.requireBilingualCaptions
  ) {
    conflicts.push({
      ruleKey: "requireBilingualCaptions",
      label: "中英双语图题/表题要求",
      journalOrNationalSource: preset.sourceLabel,
      journalOrNationalValue: preset.requireBilingualCaptions ? "要求中英双语" : "仅要求中文图题/表题",
      institutionSource: instLabel,
      institutionValue: inst.requireBilingualCaptions ? "要求中英双语" : "仅要求中文图题/表题",
      resolvedByOverride: profile.overrides.requireBilingualCaptions ?? null,
    });
  }
  if (typeof inst.requireToc === "boolean" && inst.requireToc !== preset.requireToc) {
    conflicts.push({
      ruleKey: "requireToc",
      label: "目录页要求 (\\tableofcontents)",
      journalOrNationalSource: preset.sourceLabel,
      journalOrNationalValue: preset.requireToc ? "必需目录" : "期刊稿不附目录",
      institutionSource: instLabel,
      institutionValue: inst.requireToc ? "必需目录" : "不要求目录",
      resolvedByOverride: profile.overrides.requireToc ?? null,
    });
  }
  return conflicts;
}

function extractMacroOrEnvBody(text: string, envNames: string[], cmdNames: string[]): string[] {
  const out: string[] = [];
  for (const env of envNames) {
    const re = new RegExp(`\\\\begin\\{${env}\\}([\\s\\S]*?)\\\\end\\{${env}\\}`, "g");
    for (const m of text.matchAll(re)) out.push(m[1].trim());
  }
  for (const cmd of cmdNames) {
    const re = new RegExp(`\\\\${cmd}\\s*\\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}`, "g");
    for (const m of text.matchAll(re)) out.push(m[1].trim());
  }
  return out;
}

export function inspectChineseManuscript(params: {
  paperDir: string;
  entryTex?: string;
  unsavedBuffers?: Record<string, string>;
}): ChineseManuscriptAuditReport {
  const profile = loadChineseProjectProfile(params.paperDir);
  const preset = CHINESE_PRESETS[profile.presetId];
  const cfg = loadPaperProjectConfig(params.paperDir);
  const allFiles = walkFiles(params.paperDir);
  const texFiles = allFiles.filter(isManuscript);
  const bibFiles = allFiles.filter((f) => /\.bib$/i.test(f) && !/^(?:tmp|corpora|exports)\//i.test(f));

  const readFileText = (rel: string): string => {
    if (params.unsavedBuffers && rel in params.unsavedBuffers) return params.unsavedBuffers[rel];
    const abs = resolveUnder(params.paperDir, rel);
    return existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8") : "";
  };

  let orderedTex: string[] = [];
  if (texFiles.length) {
    try {
      const entry = entryFor(params.paperDir, params.entryTex, cfg.mainTexFile, texFiles);
      orderedTex = dependencyGraph(params.paperDir, entry, (abs) => {
        const rel = path.relative(params.paperDir, abs).replace(/\\/g, "/");
        return readFileText(rel);
      }).files;
    } catch {
      orderedTex = texFiles.slice(0, 10);
    }
  }

  let combined = "";
  const chineseAuthors: Array<{ name: string; file: string; line: number }> = [];
  const englishOrPinyinAuthors: Array<{ name: string; file: string; line: number }> = [];
  const punctuationFindings: ChineseManuscriptAuditReport["punctuationFindings"] = [];
  let hasTableOfContents = false;
  let totalCaptions = 0;
  let bilingualCaptionCount = 0;
  const detectedStyles = new Set<string>();

  for (const rel of orderedTex) {
    const raw = readFileText(rel).replace(/\r\n?/g, "\n");
    combined += "\n" + raw;
    const masked = maskTex(raw);
    const rawLines = raw.split("\n");
    const maskedLines = masked.split("\n");

    if (/\\tableofcontents\b/.test(masked)) hasTableOfContents = true;
    for (const m of masked.matchAll(/\\bibliographystyle\{([^}]+)\}/g)) detectedStyles.add(m[1].trim());
    for (const m of masked.matchAll(/\\usepackage\[([^\]]*gb7714[^\]]*)\]\{biblatex\}/gi)) {
      detectedStyles.add(`biblatex[${m[1].trim()}]`);
    }
    for (const m of masked.matchAll(/\\usepackage(?:\[[^\]]*\])?\{(gbt7714)\}/gi)) {
      detectedStyles.add(m[1].trim());
    }

    totalCaptions += (masked.match(/\\(?:caption|bicaption)\b/g) || []).length;
    bilingualCaptionCount += (masked.match(/\\(?:bicaption|ecaption|englishcaption)\b/g) || []).length;

    for (let i = 0; i < rawLines.length; i++) {
      const lineNo = i + 1;
      const line = rawLines[i];
      const mLine = maskedLines[i];

      // Author traceability (Chinese vs English/Pinyin)
      for (const am of mLine.matchAll(/\\(?:author|cauthor|eauthor|englishauthor)\s*\{([^{}]+)\}/g)) {
        const inner = am[1].replace(/\\and\b/g, ",").replace(/\\thanks\{[^{}]*\}/g, "");
        for (const token of inner.split(/[,，、;；]+/)) {
          const clean = token.replace(/\$[^$]*\$|\\[a-zA-Z]+\{?[^{}]*\}?/g, "").trim();
          if (!clean) continue;
          if (/[\u4e00-\u9fa5]{2,4}/.test(clean)) {
            chineseAuthors.push({ name: clean, file: rel, line: lineNo });
          } else if (/[A-Za-z]{2,}/.test(clean)) {
            englishOrPinyinAuthors.push({ name: clean, file: rel, line: lineNo });
          }
        }
      }

      // Punctuation check on stripped visible prose (skipping commands, math, comments)
      const visible = mLine
        .replace(/(?<!\\)%[^\n]*/g, "")
        .replace(/\$[^$]*\$/g, " ")
        .replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})?/g, " ");
      if (/[\u4e00-\u9fa5][,;?!](?=\s*[\u4e00-\u9fa5])/.test(visible) && punctuationFindings.length < 30) {
        punctuationFindings.push({
          file: rel,
          line: lineNo,
          kind: "ascii_punct_in_zh",
          snippet: line.trim().slice(0, 90),
          suggestion: "中文正文中混用了半角标点（, ; ? !），建议统一为全角中文标点（，；？！）",
        });
      }
      if (/[A-Za-z]{3,}[，。；：！？][A-Za-z]{2,}/.test(visible) && punctuationFindings.length < 30) {
        punctuationFindings.push({
          file: rel,
          line: lineNo,
          kind: "fullwidth_punct_in_en",
          snippet: line.trim().slice(0, 90),
          suggestion: "英文短语中混用了全角中文标点，建议统一为半角英文标点并保留标点后空格",
        });
      }
    }
  }

  // Bilingual abstract & keywords
  const zhAbsBlocks = extractMacroOrEnvBody(
    combined,
    ["abstract", "cabstract", "cnabstract"],
    ["cabstract", "cnabstract"],
  ).filter((b) => /[\u4e00-\u9fa5]/.test(b));
  const enAbsBlocks = extractMacroOrEnvBody(
    combined,
    ["eabstract", "enabstract", "englishabstract", "abstract"],
    ["eabstract", "enabstract"],
  ).filter((b) => !/[\u4e00-\u9fa5]{10,}/.test(b) && /[A-Za-z]{4,}/.test(b));

  const zhAbstractChars = zhAbsBlocks.join("").replace(/[^\u4e00-\u9fa5]/g, "").length;
  const enAbstractWords = (
    enAbsBlocks
      .join(" ")
      .replace(/\\[a-zA-Z]+/g, " ")
      .match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g) || []
  ).length;

  const parseKw = (blocks: string[]) =>
    blocks
      .flatMap((b) => b.split(/[;；,，、]+/))
      .map((s) => s.trim())
      .filter(Boolean);
  const zhKeywords = parseKw(
    extractMacroOrEnvBody(combined, [], ["ckeywords", "cnkeywords", "keywords"]).filter((b) =>
      /[\u4e00-\u9fa5]/.test(b),
    ),
  );
  const enKeywords = parseKw(
    extractMacroOrEnvBody(combined, [], ["ekeywords", "enkeywords", "englishkeywords", "keywords"]).filter(
      (b) => !/[\u4e00-\u9fa5]/.test(b) && /[A-Za-z]/.test(b),
    ),
  );

  const absIssues: string[] = [];
  if (profile.requireBilingualAbstract) {
    if (zhAbstractChars === 0) absIssues.push("未检测到中文摘要（\\begin{abstract} / \\begin{cabstract}）");
    if (enAbstractWords === 0) absIssues.push("未检测到英文摘要（\\begin{eabstract} / \\begin{enabstract}）");
    if (zhKeywords.length && enKeywords.length && zhKeywords.length !== enKeywords.length) {
      absIssues.push(
        `中英文关键词数量不一致（中文 ${zhKeywords.length} 个 vs 英文 ${enKeywords.length} 个）`,
      );
    }
  }
  const parseOverrideInt = (raw?: string): number | undefined => {
    if (!raw) return undefined;
    const m = raw.match(/\d+/);
    const n = m ? Number(m[0]) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const parseOverrideBool = (raw?: string): boolean | undefined => {
    if (!raw) return undefined;
    if (/^(?:true|1|yes|required|必选|需要|开启)$/i.test(raw.trim()) || /要求|必选|开启|双语|包含/.test(raw))
      return !/不要求|无需|关闭|免/.test(raw);
    if (/^(?:false|0|no|none|关闭|不要求|无需)$/i.test(raw.trim()) || /不要求|无需|关闭|免/.test(raw))
      return false;
    return undefined;
  };

  const effectiveMaxZh =
    parseOverrideInt(profile.overrides.abstractZhMaxChars?.effectiveValue) ??
    profile.institutionOverlay?.abstractZhMaxChars ??
    preset.abstractZhMaxChars;
  if (zhAbstractChars > effectiveMaxZh) {
    absIssues.push(`中文摘要约 ${zhAbstractChars} 字，超过当前参考上限 ${effectiveMaxZh} 字`);
  }

  const authorIssues: string[] = [];
  if (chineseAuthors.length > 0 && profile.requireBilingualAbstract && englishOrPinyinAuthors.length === 0) {
    authorIssues.push("已检测到中文作者署名，但未找到对应的英文/拼音作者署名（\\eauthor / \\englishauthor）");
  } else if (
    chineseAuthors.length > 0 &&
    englishOrPinyinAuthors.length > 0 &&
    chineseAuthors.length !== englishOrPinyinAuthors.length
  ) {
    authorIssues.push(
      `中英文作者人数不一致（中文 ${chineseAuthors.length} 人 vs 英文/拼音 ${englishOrPinyinAuthors.length} 人），请逐一回查排序`,
    );
  }

  const effectiveRequireToc =
    parseOverrideBool(profile.overrides.requireToc?.effectiveValue) ??
    profile.institutionOverlay?.requireToc ??
    profile.requireToc;
  const effectiveRequireBilingualCaptions =
    parseOverrideBool(profile.overrides.requireBilingualCaptions?.effectiveValue) ??
    profile.institutionOverlay?.requireBilingualCaptions ??
    profile.requireBilingualCaptions;

  const capIssues: string[] = [];
  if (effectiveRequireToc && !hasTableOfContents) {
    capIssues.push("当前学位论文配置要求目录页，但未检测到 \\tableofcontents");
  }
  if (effectiveRequireBilingualCaptions && totalCaptions > 0 && bilingualCaptionCount < totalCaptions) {
    capIssues.push(
      `当前配置要求中英双语图题/表题，共发现 ${totalCaptions} 处图/表标题，其中仅 ${bilingualCaptionCount} 处使用双语命令（\\bicaption / \\ecaption）`,
    );
  }

  // Bibliography entries traceability
  const chineseBibEntries: ChineseManuscriptAuditReport["bibliographyAudit"]["chineseBibEntries"] = [];
  for (const bf of bibFiles) {
    const rawBib = readFileText(bf).replace(/\r\n?/g, "\n");
    for (const e of parseBibEntries(rawBib)) {
      if (!/[\u4e00-\u9fa5]/.test(e.title + e.author + e.venue)) continue;
      const idx = rawBib.indexOf(e.rawBlock);
      const line = idx >= 0 ? rawBib.slice(0, idx).split("\n").length : 1;
      chineseBibEntries.push({
        bibFile: bf,
        line,
        citeKey: e.key,
        title: e.title,
        author: e.author,
        year: e.year,
      });
    }
  }

  const rawOverrideBibVer = profile.overrides.bibStandardVersion?.effectiveValue || "";
  const effectiveBibVer: ChineseBibStandardVersion = /2015/.test(rawOverrideBibVer)
    ? "GBT7714-2015"
    : /2025/.test(rawOverrideBibVer)
      ? "GBT7714-2025"
      : (profile.institutionOverlay?.bibStandardVersion ?? profile.bibStandardVersion);

  const bibIssues: string[] = [];
  if (effectiveBibVer === "GBT7714-2025" && [...detectedStyles].some((s) => /2015/i.test(s))) {
    bibIssues.push(
      `项目已选定 GB/T 7714—2025，但源稿仍加载 2015 版参考文献样式（${[...detectedStyles].join(", ")}），请核对期刊/院校是否已切至 2025 新标`,
    );
  }

  return {
    checkedAt: Date.now(),
    profile,
    presetName: preset.name,
    presetSources: [
      {
        standard: "GB/T 7713.2—2022（学术论文编写规则）",
        url: "https://openstd.samr.gov.cn/bzgk/std/std_list?p.p1=0&p.p2=GB%2FT7713.2-2022&p.p90=circulation_date&p.p91=desc",
        effectiveNote: "中文期刊与学术论文编排参考",
      },
      {
        standard: "GB/T 7714—2025（信息与文献 参考文献著录规则）",
        url: "https://openstd.samr.gov.cn/bzgk/std/std_list?p.p1=0&p.p2=GB%2FT+7714&p.p90=circulation_date&p.p91=desc",
        effectiveNote: "2026-07-01 实施；已有项目默认保留原版本偏好，不强制自动迁移",
      },
    ],
    ruleConflicts: detectRuleConflicts(profile),
    bilingualAbstract: {
      zhAbstractChars,
      enAbstractWords,
      zhKeywords,
      enKeywords,
      issues: absIssues,
    },
    authorTraceability: {
      chineseAuthors,
      englishOrPinyinAuthors,
      issues: authorIssues,
    },
    punctuationFindings,
    captionsAndToc: {
      hasTableOfContents,
      totalCaptions,
      bilingualCaptionCount,
      issues: capIssues,
    },
    bibliographyAudit: {
      configuredVersion: effectiveBibVer,
      detectedStyles: [...detectedStyles],
      chineseBibEntries,
      issues: bibIssues,
    },
  };
}
