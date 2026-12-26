import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  AppError,
  type Edit,
  fileVersion,
  publish,
  revertPublication,
  acquireFileLocks,
  resolveUnder,
  singleName,
  versionOf,
  type UploadFile,
  uploadData,
} from "../lib/files.js";
import { maskTex, trialCompile } from "./paperTree.js";
import { omitPackage, parseExistingManuscriptStructure, setBibStyle } from "./manuscript.js";
export { parseExistingManuscriptStructure };
import {
  getJournalById,
  JournalProfile,
  listJournalsCatalog,
  PLUGIN_TEMPLATES_DIR,
  PLUGIN_ROOT_DIR,
  loadPaperProjectConfig,
  getPaperLocalConfigPath,
  planLocalExclusions,
  planPaperProjectSave,
  PAPER_BINDINGS_FILE,
} from "./configManager.js";
import { commitPaperVersion, gitPublicationBase } from "./gitVersion.js";

const execFileAsync = promisify(execFile);

export interface TemplateStatusInfo {
  journalId: string;
  journalName: string;
  shortName: string;
  texClass: string;
  bibStyle: string;
  classInstalledInTexSystem: boolean;
  bibStyleAvailable: boolean;
  systemClassPath?: string;
  cachedInPluginTemplates: boolean;
  pluginTemplateDir: string;
  customAuxFiles: string[];
}

const kpseCache = new Map<string, string>();

async function kpsewhichLookup(fileName: string): Promise<string> {
  if (!fileName) return "";
  if (kpseCache.has(fileName)) return kpseCache.get(fileName)!;
  try {
    const { stdout } = await execFileAsync("kpsewhich", [fileName], {
      timeout: 6_000,
      windowsHide: true,
    });
    const resolved = stdout.trim();
    kpseCache.set(fileName, resolved);
    return resolved;
  } catch {
    kpseCache.set(fileName, "");
    return "";
  }
}

/**
 * Generates a clean, compile-verified reference skeleton `.tex` for a journal inside
 * `~/.paper-assistant/templates/<journal-id>/template_skeleton.tex`.
 */
export function buildJournalLatexDocument(params: {
  journal: JournalProfile;
  title: string;
  authorRaw: string;
  authors?: string[];
  institutions?: string[];
  emails?: string[];
  authorEmails?: string[][];
  keywords?: string;
  abstractText: string;
  bodyLatex: string;
  bibFiles: string[];
  preservedUserMacros?: string[];
}): string {
  const { journal, title, authorRaw, abstractText, bodyLatex, bibFiles } = params;
  const optPart = journal.texClassOptions ? `[${journal.texClassOptions}]` : "";
  const lines: string[] = [];

  lines.push(`% Paper Assistant — Target Venue Template: ${journal.name}`);
  lines.push(`\\documentclass${optPart}{${journal.texClass}}`);

  // Add venue packages while avoiding known macro clashes (e.g., acmart forbids amssymb!)
  const isAcm = journal.texClass === "acmart";
  for (const pkg of journal.extraPackages) {
    if (isAcm && /\bamssymb\b/.test(pkg)) continue;
    if (pkg === "geometry" && journal.id === "nature-comms") {
      lines.push("\\usepackage[margin=1in]{geometry}");
    } else {
      lines.push(`\\usepackage{${pkg}}`);
    }
  }

  // Conference layout geometry approximations when using standard article class
  if (
    journal.texClass === "article" &&
    journal.columns === 2 &&
    !journal.extraPackages.includes("geometry")
  ) {
    lines.push("\\usepackage[top=0.85in,bottom=1in,left=0.72in,right=0.72in,columnsep=0.31in]{geometry}");
  } else if (
    journal.texClass === "article" &&
    (journal.id === "neurips" || journal.id === "iclr") &&
    !journal.extraPackages.includes("geometry")
  ) {
    lines.push("\\usepackage[textwidth=5.5in,textheight=9in]{geometry}");
  }

  if (params.preservedUserMacros && params.preservedUserMacros.length > 0) {
    lines.push("");
    lines.push("% --- Preserved Paper Macros & Highlight Definitions ---");
    for (const m of params.preservedUserMacros) {
      lines.push(isAcm ? omitPackage(m, "amssymb") : m);
    }
  }

  lines.push("");

  const authors = params.authors ?? [authorRaw];
  const institutions = params.institutions ?? [];
  const emails = params.emails ?? [];
  function appendAuthors(emailCommand: string) {
    authors.forEach((name, index) => {
      lines.push("\\author{" + name + "}");
      for (const email of params.authorEmails?.[index] ?? (index === authors.length - 1 ? emails : []))
        lines.push("\\" + emailCommand + "{" + email + "}");
    });
  }
  const names = authors.join(", ");
  const address = [...institutions, ...emails].join(", ");
  const keywords = params.keywords ?? "";
  const abstract = abstractText ? ["\\begin{abstract}", abstractText, "\\end{abstract}"] : [];
  const titleLine = "\\title{" + title + "}";
  const authorLine = "\\author{" + names + "}";
  const keywordLine = "\\noindent\\textbf{Keywords: }" + keywords + "\\par";
  lines.push("\\begin{document}");
  if (journal.texClass === "elsarticle") {
    lines.push("\\begin{frontmatter}", titleLine);
    appendAuthors("ead");
    for (const institution of institutions) lines.push("\\address{" + institution + "}");
    lines.push(...abstract);
    if (keywords) lines.push("\\begin{keyword}", keywords, "\\end{keyword}");
    lines.push("\\end{frontmatter}");
  } else if (isAcm) {
    lines.push("\\settopmatter{printacmref=false}", titleLine);
    appendAuthors("email");
    for (const institution of institutions)
      lines.push(
        "\\affiliation{" +
          (institution.includes("\\institution{") ? institution : "\\institution{" + institution + "}") +
          "}",
      );
    lines.push(...abstract);
    if (keywords) lines.push("\\keywords{" + keywords + "}");
    lines.push("\\maketitle");
  } else {
    lines.push(titleLine, authorLine);
    if (journal.texClass === "llncs") lines.push("\\institute{" + address + "}");
    lines.push("\\maketitle");
    if (address && journal.texClass !== "llncs")
      lines.push("\\begin{center}\\small " + address + "\\end{center}");
    lines.push(...abstract);
    if (keywords) lines.push(keywordLine);
  }
  lines.push("", bodyLatex.trim());

  // Ensure bibliography block if paper has .bib files and bodyLatex doesn't already include \bibliography
  if (bibFiles.length > 0 && !/\\(?:bibliography|printbibliography)\b/.test(maskTex(bodyLatex))) {
    const bibStems = bibFiles.map((b) => b.replace(/\.bib$/i, ""));
    lines.push("");
    lines.push(`\\bibliographystyle{${journal.bibStyle}}`);
    lines.push(`\\bibliography{${bibStems.join(",")}}`);
  }

  lines.push("\\end{document}");
  lines.push("");
  return lines.join("\n");
}

/**
 * Inspects and prepares a journal's LaTeX template directory inside `~/.paper-assistant/templates/<journalId>/`.
 */
export async function prepareJournalTemplateInPluginDir(journalId: string): Promise<TemplateStatusInfo> {
  const journal = getJournalById(journalId);
  if (!journal) {
    throw new Error(`未找到目标期刊定义: ${journalId}`);
  }

  const tplDir = resolveUnder(PLUGIN_TEMPLATES_DIR, singleName(journal.id));
  mkdirSync(tplDir, { recursive: true });

  const [clsPath, stylePath] = await Promise.all([
    kpsewhichLookup(journal.texClass + ".cls"),
    kpsewhichLookup(journal.bibStyle + ".bst"),
  ]);
  const skeletonFile = resolveUnder(tplDir, "template_skeleton.tex");
  const legacy = resolveUnder(PLUGIN_ROOT_DIR, "templates/" + journal.id);
  if (existsSync(legacy))
    for (const name of readdirSync(legacy)) {
      if (!/\.(cls|sty|bst|clo|def)$/i.test(name)) continue;
      const dest = resolveUnder(tplDir, name);
      if (!existsSync(dest)) writeFileSync(dest, readFileSync(resolveUnder(legacy, name)), { flag: "wx" });
    }

  if (!existsSync(skeletonFile)) {
    const sampleDoc = buildJournalLatexDocument({
      journal,
      title: `Sample Manuscript Title for ${journal.shortName}`,
      authorRaw: "First Author, Second Author",
      abstractText: `This is a standardized ${journal.shortName} abstract skeleton automatically prepared by Paper Assistant.`,
      bodyLatex:
        "\\section{Introduction}\nIntroduce the research background and motivation here.\n\n\\section{Methodology}\nDescribe the proposed framework here.\n\n\\section{Experiments}\nReport quantitative and qualitative results here.\n\n\\section{Conclusion}\nSummarize the main findings.",
      bibFiles: [],
    });
    writeFileSync(skeletonFile, sampleDoc, { flag: "wx" });
    if (!existsSync(resolveUnder(tplDir, "README.md")))
      writeFileSync(
        resolveUnder(tplDir, "README.md"),
        [
          `# ${journal.name} — LaTeX Template Asset`,
          `- **Journal ID**: \`${journal.id}\``,
          `- **Document Class**: \`\\documentclass[${journal.texClassOptions}]{${journal.texClass}}\``,
          `- **BibTeX Style**: \`${journal.bibStyle}\``,
          `- **Columns**: ${journal.columns === 2 ? "双栏 (Two-column)" : "单栏 (Single-column)"}`,
          `- **Figure Width**: 单栏 ${journal.figureSpec.singleColMm} mm / 通栏 ${journal.figureSpec.doubleColMm} mm`,
          journal.templateSourceUrl ? `- **Official Source**: ${journal.templateSourceUrl}` : "",
        ]
          .filter(Boolean)
          .join("\n") + "\n",
        "utf8",
      );
  }

  const auxFiles = readdirSync(tplDir).filter((f) => /\.(cls|sty|bst|clo|def)$/i.test(f));

  return {
    journalId: journal.id,
    journalName: journal.name,
    shortName: journal.shortName,
    texClass: journal.texClass,
    bibStyle: journal.bibStyle,
    classInstalledInTexSystem:
      Boolean(clsPath) || auxFiles.some((f) => f.toLowerCase() === `${journal.texClass.toLowerCase()}.cls`),
    systemClassPath: clsPath || undefined,
    bibStyleAvailable: Boolean(stylePath) || auxFiles.includes(journal.bibStyle + ".bst"),
    cachedInPluginTemplates: existsSync(skeletonFile),
    pluginTemplateDir: tplDir,
    customAuxFiles: auxFiles,
  };
}

export async function listAllTemplatesStatus(): Promise<TemplateStatusInfo[]> {
  const catalog = listJournalsCatalog();
  const out: TemplateStatusInfo[] = [];
  for (const j of catalog) {
    const tplDir = resolveUnder(PLUGIN_TEMPLATES_DIR, singleName(j.id));
    const [clsPath, stylePath] = await Promise.all([
      kpsewhichLookup(j.texClass + ".cls"),
      kpsewhichLookup(j.bibStyle + ".bst"),
    ]);
    const auxFiles = existsSync(tplDir)
      ? readdirSync(tplDir).filter((f) => /\.(cls|sty|bst|clo|def)$/i.test(f))
      : [];
    out.push({
      journalId: j.id,
      journalName: j.name,
      shortName: j.shortName,
      texClass: j.texClass,
      bibStyle: j.bibStyle,
      classInstalledInTexSystem:
        Boolean(clsPath) || auxFiles.some((f) => f.toLowerCase() === `${j.texClass.toLowerCase()}.cls`),
      systemClassPath: clsPath || undefined,
      bibStyleAvailable: Boolean(stylePath) || auxFiles.includes(j.bibStyle + ".bst"),
      cachedInPluginTemplates: existsSync(path.join(tplDir, "template_skeleton.tex")),
      pluginTemplateDir: tplDir,
      customAuxFiles: auxFiles,
    });
  }
  return out;
}

/**
 * Allows uploading custom `.cls` / `.sty` / `.bst` / `.tex` files directly into
 * `~/.paper-assistant/templates/<journalId>/` so custom journal style files are reusable across all papers!
 */
export function saveUploadedTemplateFiles(journalId: string, files: UploadFile[]): string[] {
  if (!getJournalById(journalId)) throw new AppError(400, "请选择已配置的期刊");
  const tplDir = resolveUnder(PLUGIN_TEMPLATES_DIR, singleName(journalId));
  const saved = files.map((f) => singleName(f.name));
  if (saved.some((f) => !/\.(?:cls|sty|bst|clo|def|tex)$/i.test(f)))
    throw new AppError(415, "模板文件类型不受支持");
  publish(
    files.map((f, i) => ({
      file: resolveUnder(tplDir, saved[i]),
      before: null,
      data: uploadData(f),
    })),
    "上传期刊模板",
  );
  kpseCache.clear();
  return saved;
}

export async function switchPaperToJournalTemplate(params: {
  paperDir: string;
  workspaceId: string;
  paperName?: string;
  codeDir?: string;
  entryTex: string;
  targetJournalId: string;
  mode?: "inplace" | "newfile";
  autoCompile?: boolean;
  engine?: "pdflatex" | "xelatex" | "lualatex";
  signal?: AbortSignal;
  preview?: boolean;
  planVersion?: string;
  allowDraftStyle?: boolean;
  activate?: boolean;
  affiliationCountry?: string;
}) {
  const root = path.resolve(params.paperDir);
  const entry = resolveUnder(root, params.entryTex);
  if (!/\.tex$/i.test(entry) || !existsSync(entry)) throw new AppError(404, "请先选择主稿");
  const raw = readFileSync(entry, "utf8");
  const sourceVersion = versionOf(raw);
  const parsed = parseExistingManuscriptStructure(raw);
  const tpl = await prepareJournalTemplateInPluginDir(params.targetJournalId);
  const journal = getJournalById(params.targetJournalId)!;
  const country = params.affiliationCountry?.trim();
  if (journal.texClass === "acmart" && parsed.institutions.some((x) => !x.includes("\\country{"))) {
    if (!country || /[\\{}%#$&_~^]/.test(country)) {
      const error = "ACM 要求填写单位所在国家或地区，请按真实单位信息补录";
      return { ok: false, error, needsCountry: true, compileSuccess: false, compileErrors: [error] };
    }
    parsed.institutions = parsed.institutions.map((v) =>
      v.includes("\\country{")
        ? v
        : (v.includes("\\institution{") ? v : "\\institution{" + v + "}") + "\\country{" + country + "}",
    );
  }
  const localStyle = resolveUnder(
    root,
    path.join(path.dirname(params.entryTex), singleName(journal.bibStyle) + ".bst"),
  );
  const missingStyle = parsed.bibFiles.length > 0 && !existsSync(localStyle) && !tpl.bibStyleAvailable;
  const draft = missingStyle && params.allowDraftStyle === true;
  const inplace = params.mode === "inplace" && !draft;
  const activate = !draft && (inplace || params.activate === true);
  const stem = params.entryTex.replace(/\.tex$/i, "") + "_" + journal.id + (draft ? "_draft" : "");
  let output = inplace ? params.entryTex : stem + ".tex";
  if (!inplace)
    for (
      let n = 2;
      existsSync(resolveUnder(root, output)) ||
      existsSync(resolveUnder(root, output.replace(/\.tex$/i, ".pdf")));
      n++
    )
      output = stem + "-" + n + ".tex";
  const pdfRel = output.replace(/\.tex$/i, ".pdf");
  const style = draft ? "plainnat" : journal.bibStyle;
  const bodyLatex = setBibStyle(parsed.bodyLatex, style);
  const doc = buildJournalLatexDocument({ ...parsed, journal: { ...journal, bibStyle: style }, bodyLatex });
  const annotated =
    (draft ? "% DRAFT ONLY - missing " + journal.bibStyle + ".bst; using plainnat for preview\n" : "") +
    doc +
    parsed.after.trimEnd();
  const data = raw.includes("\r\n") ? annotated.replace(/\n/g, "\r\n") : annotated;
  const outAbs = resolveUnder(root, output);
  const edits: Edit[] = [{ file: outAbs, before: inplace ? sourceVersion : null, data }];
  const copiedAuxFiles: string[] = [];
  for (const name of tpl.customAuxFiles) {
    const aux = readFileSync(resolveUnder(tpl.pluginTemplateDir, singleName(name)));
    const dest = resolveUnder(root, path.join(path.dirname(output), name));
    if (existsSync(dest)) {
      if (fileVersion(dest) !== versionOf(aux))
        throw new AppError(409, "工程内已有不同版本的模板文件，已停止 " + name);
      continue;
    }
    edits.push({ file: dest, before: null, data: aux });
    copiedAuxFiles.push(name);
  }
  const selected = [
    output,
    ...copiedAuxFiles.map((name) => path.posix.join(path.posix.dirname(output.replace(/\\/g, "/")), name)),
  ];
  const gitBase = activate ? await gitPublicationBase(root, selected) : undefined;
  const ignoreEdit = activate ? planLocalExclusions(root) : undefined;
  const cfgPath = getPaperLocalConfigPath(root);
  const cfgVersion = fileVersion(cfgPath);
  const pdfPath = resolveUnder(root, pdfRel);
  const beforePdf = fileVersion(pdfPath);
  const planVersion = versionOf(
    JSON.stringify([
      sourceVersion,
      cfgVersion,
      output,
      activate,
      params.engine,
      gitBase,
      ignoreEdit ? [ignoreEdit.before, versionOf(ignoreEdit.data!)] : null,
      edits.map((e) => versionOf(e.data!)),
      beforePdf,
    ]),
  );
  if (params.planVersion && params.planVersion !== planVersion)
    throw new AppError(409, "文件已变更，请重新预览换刊结果");
  const info = {
    targetJournal: journal,
    outputTexFile: output,
    copiedAuxFiles,
    planVersion,
    draft,
    activate,
    missingStyle: missingStyle ? journal.bibStyle + ".bst" : undefined,
    authors: parsed.authors,
    institutions: parsed.institutions,
    keywords: parsed.keywords,
    gitBackupHash: undefined as string | undefined,
  };
  if (missingStyle && !draft) {
    const error = "缺少参考文献样式 " + journal.bibStyle + ".bst，请上传所需模板或选择仅生成草稿";
    return { ...info, ok: false, compileSuccess: false, compileErrors: [error], error };
  }
  if (activate && !gitBase) {
    const error = "原地替换或切换主稿前请先初始化 Git，或仅生成候选副本。原稿与配置未修改";
    return { ...info, ok: false, error, compileSuccess: false, compileErrors: [error] };
  }
  if (params.preview) return { ...info, ok: true, preview: true, source: raw, candidate: data };
  if (activate && !params.planVersion) throw new AppError(400, "请先预览换刊结果");
  const result = await trialCompile(root, output, edits, params.engine, params.signal);
  params.signal?.throwIfAborted();
  if (
    !result.success ||
    !result.pdf ||
    result.warnings.some((w) => /undefined (?:references|citations)|Citation .*undefined/i.test(w))
  ) {
    const errors = result.errors.length ? result.errors : result.warnings;
    return {
      ...info,
      ok: false,
      compileSuccess: false,
      compileErrors: errors,
      error: "候选稿编译或引文检查失败，原稿未改动。" + errors.slice(0, 3).join("\n"),
    };
  }
  if (fileVersion(entry) !== sourceVersion) throw new AppError(409, "试编译期间原稿发生变化，请重新预览");
  edits.push({ file: pdfPath, before: beforePdf, data: result.pdf });
  if (activate) {
    const cfg = loadPaperProjectConfig(root, params.paperName);
    const updated = {
      ...cfg,
      mainTexFile: output,
      targetJournalId: journal.id,
      activeTemplateId: journal.id,
      updatedAt: Date.now(),
    };
    const configPlan = planPaperProjectSave(
      root,
      updated,
      { workspaceId: params.workspaceId, codeDir: params.codeDir },
      cfg.updatedAt,
      cfgVersion,
    );
    const exclusions = configPlan.edits.find((e) => path.basename(e.file) === ".gitignore");
    if (exclusions?.before !== ignoreEdit?.before)
      throw new AppError(409, "试编译期间忽略规则改变，请重新预览");
    edits.push(...configPlan.edits);
    if (gitBase !== (await gitPublicationBase(root, selected)))
      throw new AppError(409, "试编译期间 Git 版本改变，请重新预览");
    params.signal?.throwIfAborted();
  }
  const backupDir = publish(edits, "切换模板 " + journal.id, {
    paperDir: root,
    privateFiles: [PAPER_BINDINGS_FILE, PAPER_BINDINGS_FILE + ".bak"],
  });
  let warning: string | undefined;
  if (activate) {
    try {
      const unlock = acquireFileLocks(edits.map((e) => e.file));
      try {
        if (
          gitBase !== (await gitPublicationBase(root, selected)) ||
          edits.some((e) => fileVersion(e.file) !== versionOf(e.data!))
        )
          throw new AppError(409, "提交前版本已变化");
        const committed = await commitPaperVersion({
          paperDir: root,
          message: "切换至 " + journal.shortName,
          files: selected,
        });
        if (!committed.committed) warning = "Git 中的文稿内容没有变化，未重复创建提交。";
      } finally {
        unlock();
      }
    } catch (error) {
      const current = await gitPublicationBase(root).catch(() => undefined);
      const location = backupDir ? "。备份目录 " + backupDir : "";
      if (!current || current !== gitBase)
        throw new AppError(409, "换刊文件已写入，Git 状态发生变化，未自动撤回。请核对版本记录" + location, {
          backupDir,
        });
      try {
        revertPublication(edits, backupDir);
      } catch {
        throw new AppError(
          409,
          "Git 未记录换刊，文件已发生变化或暂时不可恢复。已停止覆盖，请核对文件" + location,
          { backupDir },
        );
      }
      throw new AppError(409, "Git 未记录换刊，已撤回本次文稿和配置变更。" + String(error), { backupDir });
    }
  }
  return {
    ...info,
    ok: true,
    compileSuccess: true,
    compiledPdf: pdfRel,
    backupDir,
    warning,
    compileErrors: [],
  };
}
