import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  AppError,
  type Edit,
  fileVersion,
  publish,
  resolveUnder,
  sameFile,
  versionOf,
} from "../lib/files.js";
import {
  assertDocument,
  describeFigureOutput,
  boundIllustrator,
  executeIllustratorExtendScript,
  exportIllustratorFigureForLatex,
  inspectIllustratorActiveDocument,
  inspectIllustratorFileCopy,
  type IllustratorRegion,
  openFigureInIllustrator,
  serialIllustrator,
  type IllustratorDocumentSummary,
} from "./illustratorBridge.js";
import { validateScript } from "./figureOperations.js";

export interface FigureTarget {
  file: string;
  version: string;
  doc: IllustratorDocumentSummary;
  // Set only for disk-backed annotations. Studio and MCP operations stay bound to the live document.
  sourceRoot?: string;
  originals?: FigureOriginals;
}
interface FigureOriginals {
  paths: [string, string, string];
  versions: (string | null)[];
}
interface Action {
  summary: string;
  jsxCode?: string;
  advanced?: boolean;
  run?: () => Promise<unknown>;
}
interface Destination {
  paperDir: string;
  figureBaseName?: string;
  subDir?: string;
  caption?: string;
  label?: string;
  doubleColumn?: boolean;
}
interface Plan {
  owner: string;
  target: FigureTarget;
  action: Action;
  dest: Destination;
  expires: number;
}
type Output = Awaited<ReturnType<typeof exportIllustratorFigureForLatex>>;
interface Preview extends Plan {
  directory: string;
  output: Output;
  proof: Output;
  versions: string[];
  doc: IllustratorDocumentSummary;
}
const plans = new Map<string, Plan>(),
  previews = new Map<string, Preview>();
const lifetime = 10 * 60 * 1000;
function dispose(directory: string) {
  if (
    path.dirname(directory) === realpathSync(os.tmpdir()) &&
    path.basename(directory).startsWith("pa-proof-") &&
    existsSync(directory) &&
    realpathSync(directory) === directory
  )
    rmSync(directory, { recursive: true, force: true, maxRetries: 2 });
}
function expire(id: string) {
  setTimeout(() => {
    plans.delete(id);
    const prior = previews.get(id);
    if (prior) {
      previews.delete(id);
      try {
        dispose(prior.directory);
      } catch {
        /* A preview may still be open outside the app. */
      }
    }
  }, lifetime).unref();
}
function owned<T extends Plan>(items: Map<string, T>, owner: string, id: string, consume = false) {
  const plan = items.get(id);
  if (!plan || plan.owner !== owner || plan.expires < Date.now())
    throw new AppError(409, "预览已过期或与工作区不匹配，请重新生成");
  if (consume) items.delete(id);
  return plan;
}
export function pinFigure(
  paperDir: string,
  doc: IllustratorDocumentSummary,
  expected?: string,
): FigureTarget {
  if (!doc.hasDocument) throw new AppError(409, "Illustrator 没有打开图稿，请先在论文目录中选择一个矢量文件");
  if (!doc.fullPath) throw new AppError(409, "当前画板还没有文件路径，请在 Illustrator 中另存到论文目录");
  if (!doc.saved) throw new AppError(409, "当前画板有未保存的修改，请在 Illustrator 中保存后重试");
  const file = resolveUnder(paperDir, path.relative(paperDir, doc.fullPath));
  if (!/\.(ai|pdf|svg|eps)$/i.test(file) || !existsSync(file) || !statSync(file).isFile())
    throw new AppError(400, "请选择已保存的矢量图稿");
  if (expected) assertDocument(doc, expected);
  return { file, version: fileVersion(file)!, doc: structuredClone(doc) };
}

// Capture the full set at the time of inspection, before an Agent turn. A missing
// export is also a version: a new file appearing afterwards must never be replaced.
export function originalFiles(root: string, file: string): FigureOriginals | undefined {
  if (!/\.ai$/i.test(file)) return;
  try {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    resolveUnder(root, rel);
    const { dir, name } = path.posix.parse(rel);
    const matched = new Map<string, string>();
    for (const entry of readdirSync(path.dirname(file))) {
      const { name: stem, ext } = path.parse(entry);
      if (stem.toLowerCase() !== name.toLowerCase()) continue;
      const suffix = ext.toLowerCase();
      if (![".tex", ".ai", ".png", ".pdf"].includes(suffix)) continue;
      // A same-stem PDF can be a manuscript or part of a separate TeX build.
      if (suffix === ".tex" || matched.has(suffix)) return;
      matched.set(suffix, path.posix.join(dir, entry));
    }
    if (!matched.has(".ai")) return;
    const paths: FigureOriginals["paths"] = [
      rel,
      matched.get(".pdf") ?? path.posix.join(dir, name + ".pdf"),
      matched.get(".png") ?? path.posix.join(dir, name + ".png"),
    ];
    const versions = paths.map((p) => {
      const abs = resolveUnder(root, p);
      if (existsSync(abs)) {
        const stat = statSync(abs);
        if (!stat.isFile() || stat.nlink > 1 || stat.size > 256 * 1024 ** 2)
          throw new AppError(409, "无法安全覆盖该图稿");
      }
      return fileVersion(abs);
    });
    return { paths, versions };
  } catch {
    // A protected or unreadable sibling must not prevent a normal Save As.
    return;
  }
}

export function inspectSavedFigure(
  paperDir: string,
  source: string,
  regions: IllustratorRegion[],
  expectedVersion?: string,
  useSavedVersion?: string,
) {
  return serialIllustrator(async () => {
    const file = resolveUnder(paperDir, path.relative(paperDir, source));
    if (!/\.(ai|pdf|svg|eps)$/i.test(file))
      throw new AppError(422, "请在图片所在目录放入同名的 AI、SVG、EPS 或矢量 PDF 源文件，再重新打开批注");
    const version = fileVersion(file);
    if (
      !version ||
      (expectedVersion && version !== expectedVersion) ||
      (useSavedVersion && version !== useSavedVersion)
    )
      throw new AppError(409, "矢量源文件已变化，请重新打开插图并核对圈选位置");
    // Choosing a saved version while the user has unsaved edits is copy-only.
    const originals = useSavedVersion ? undefined : originalFiles(paperDir, file);
    const directory = mkdtempSync(path.join(realpathSync(os.tmpdir()), "pa-proof-"));
    const copy = path.join(directory, "inspect" + path.extname(file));
    try {
      copyFileSync(file, copy);
      if (fileVersion(copy) !== version) throw new AppError(409, "读取图稿时文件已变化，请重新打开插图");
      const result = await inspectIllustratorFileCopy(file, copy, regions, useSavedVersion === version);
      if (result.unsaved) {
        const name = path.relative(paperDir, file).replace(/\\/g, "/");
        throw new AppError(409, name + " 在 Illustrator 中有未保存的修改。", {
          code: "FIGURE_UNSAVED",
          sourceVersion: version,
        });
      }
      assertDocument(result.doc, copy);
      const doc = { ...result.doc, name: path.basename(file), fullPath: file };
      const target: FigureTarget = { file, version, doc, sourceRoot: paperDir, originals };
      await verifyFigure(target);
      return { target, docSummary: doc, hitReports: result.hitReports };
    } finally {
      dispose(directory);
    }
  });
}

export async function verifyFigure(target: FigureTarget) {
  if (target.sourceRoot) {
    const file = resolveUnder(target.sourceRoot, path.relative(target.sourceRoot, target.file));
    if (file !== target.file || fileVersion(file) !== target.version)
      throw new AppError(409, "矢量源文件已变化，请重新打开插图并核对圈选位置");
    return;
  }
  const doc = await inspectIllustratorActiveDocument();
  assertDocument(doc, target.file);
  if (
    !doc.saved ||
    fileVersion(target.file) !== target.version ||
    JSON.stringify(doc) !== JSON.stringify(target.doc)
  ) {
    throw new AppError(409, "图稿内容、图层或活动画板已变化，请重新预览");
  }
}
export function planFigure(owner: string, target: FigureTarget, action: Action, dest: Destination) {
  if (action.jsxCode) validateScript(action.jsxCode);
  if (plans.size >= 100) throw new AppError(429, "待确认任务过多，请稍后重试");
  const planId = randomUUID();
  const expires = Date.now() + lifetime;
  const originals =
    target.sourceRoot &&
    path.relative(target.sourceRoot, dest.paperDir) === "" &&
    !action.advanced &&
    !action.run
      ? target.originals
      : undefined;
  plans.set(planId, {
    owner,
    target: structuredClone({ ...target, originals }),
    action: { ...action },
    dest: { ...dest },
    expires,
  });
  expire(planId);
  return {
    planId,
    expires,
    source: target.file,
    sourceVersion: target.version,
    fromSavedFile: Boolean(target.sourceRoot),
    overwritePaths: originals?.paths.slice(),
    summary: action.summary,
    jsxCode: action.jsxCode,
    advanced: !!action.advanced,
    requiresApproval: true,
  };
}
function destinations(dest: Destination, target: FigureTarget) {
  const requested = (dest.figureBaseName || path.parse(target.file).name + "-revised")
    .trim()
    .replace(/\.(?:ai|pdf|png)$/i, "")
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_");
  const folder = (dest.subDir ?? "figures").replace(/\\/g, "/");
  if (!requested || !folder || /[{}%#]/.test(folder)) throw new AppError(400, "导出名称无效");
  let base = requested;
  for (
    let i = 2;
    [".ai", ".pdf", ".png"].some((ext) => existsSync(resolveUnder(dest.paperDir, folder + "/" + base + ext)));
    i++
  ) {
    if (i > 1000) throw new AppError(409, "导出目录已含过多同名文件，请另起文件名");
    base = requested + "-" + i;
  }
  return { figureBaseName: base, subDir: folder };
}
const files = (out: Output) => [out.aiRelPath, out.pdfRelPath, out.pngRelPath];
function validateOutput(directory: string, out: Output) {
  return files(out).map((rel) => {
    const file = resolveUnder(directory, rel);
    if (!existsSync(file) || !statSync(file).size || statSync(file).size > 256 * 1024 ** 2)
      throw new AppError(422, "插图导出不完整或单个文件超过 256 MiB");
    return fileVersion(file)!;
  });
}

// Some manually composed figures place a same-stem image into the AI itself.
// Publishing over that link would replace an input with its own rendered output.
function validateLinks(proof: Output, paperDir: string, originals?: FigureOriginals) {
  let conflict = false;
  for (const link of proof.linkedFiles ?? []) {
    if (!path.isAbsolute(link) || !existsSync(link) || !statSync(link).isFile())
      throw new AppError(409, "图稿的链接文件已失效，请在 Illustrator 中检查链接并重新预览");
    if (originals?.paths.some((rel) => sameFile(link, resolveUnder(paperDir, rel)))) conflict = true;
  }
  return conflict;
}

export async function previewFigure(owner: string, planId: string, approved: boolean) {
  if (!approved) throw new AppError(400, "执行前请明确确认操作内容");
  const plan = owned(plans, owner, planId, true);
  const { target, action, dest } = plan;
  return serialIllustrator(async () => {
    await verifyFigure(target);
    const names = destinations(dest, target);
    const directory = mkdtempSync(path.join(realpathSync(os.tmpdir()), "pa-proof-"));
    const copy = path.join(directory, "input" + path.extname(target.file));
    // Illustrator can replace non-ASCII names with underscores during PDF saveAs.
    // Keep its scratch filenames stable and publish the chosen names through Node.
    const staging = { subDir: "render", figureBaseName: "proof" };
    let proof: Output | undefined, doc: IllustratorDocumentSummary | undefined;
    let opened = false;
    try {
      copyFileSync(target.file, copy);
      if (fileVersion(copy) !== target.version) throw new AppError(409, "图稿已变化");
      try {
        opened = true;
        const openCopy = () => openFigureInIllustrator(copy, false);
        const openedCopy = target.sourceRoot
          ? await openCopy()
          : await boundIllustrator(target.file, openCopy);
        assertDocument(openedCopy.doc, copy);
        if (
          JSON.stringify(openedCopy.doc.layerNames) !== JSON.stringify(target.doc.layerNames) ||
          openedCopy.doc.artboardCount !== target.doc.artboardCount ||
          openedCopy.doc.activeArtboard !== target.doc.activeArtboard ||
          openedCopy.doc.widthPt !== target.doc.widthPt ||
          openedCopy.doc.heightPt !== target.doc.heightPt
        )
          throw new AppError(409, "副本图层或画板与原图不一致");
        await boundIllustrator(copy, async () => {
          if (action.jsxCode) await executeIllustratorExtendScript(action.jsxCode);
          else if (action.run) await action.run();
          doc = await inspectIllustratorActiveDocument();
          assertDocument(doc, copy);
          if (
            !doc.layerNames?.length ||
            doc.widthPt !== target.doc.widthPt ||
            doc.heightPt !== target.doc.heightPt ||
            doc.artboardCount !== target.doc.artboardCount
          )
            throw new AppError(422, "图层或画板校验未通过，已停止导出");
          proof = await exportIllustratorFigureForLatex({ ...staging, paperDir: directory, scratch: true });
        });
      } finally {
        if (opened) {
          // Close only a document created in this private preview directory. Never close a user's active document.
          const active = await inspectIllustratorActiveDocument();
          const ours = [
            copy,
            ...[".ai", ".pdf"].map((ext) =>
              path.join(directory, staging.subDir, staging.figureBaseName + ext),
            ),
          ];
          const match = active.fullPath && ours.find((file) => sameFile(active.fullPath!, file));
          if (match)
            await boundIllustrator(match, () =>
              executeIllustratorExtendScript("PA.doc().close(SaveOptions.DONOTSAVECHANGES);"),
            );
        }
      }
      await verifyFigure(target);
      if (!proof || !doc) throw new AppError(422, "未返回完整的图稿预览");
      const versions = validateOutput(directory, proof);
      if (validateLinks(proof, dest.paperDir, target.originals)) target.originals = undefined;
      const output = describeFigureOutput({ ...dest, ...names }, proof.previewPngPath);
      const previewId = randomUUID(),
        expires = Date.now() + lifetime;
      previews.set(previewId, { ...plan, directory, output, proof, versions, doc, expires });
      expire(previewId);
      return {
        previewId,
        summary: action.summary,
        doc,
        expires,
        ...output,
        overwritePaths: target.originals?.paths.slice(),
      };
    } catch (e) {
      dispose(directory);
      throw e;
    }
  });
}
export function previewImage(owner: string, id: string) {
  const plan = owned(previews, owner, id);
  const file = resolveUnder(plan.directory, plan.proof.pngRelPath);
  if (fileVersion(file) !== plan.versions[2]) throw new AppError(409, "预览图已变化");
  return file;
}
export function discardFigure(owner: string, id: string) {
  if (plans.has(id)) owned(plans, owner, id, true);
  else if (previews.has(id)) dispose(owned(previews, owner, id, true).directory);
}

// The host must see exactly the same full path as Node, including filenames with
// spaces or Unicode. No basename-only fallback and no implicit URI decoding.
function hostPaths(paths: string[]) {
  const literal = JSON.stringify(paths.map((p) => p.replace(/\\/g, "/")))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `
    var paths = ${literal};
    function filename(item) {
      try { return String(item.fullName.fsName).replace(/\\\\/g, "/").toLowerCase(); }
      catch (e) { return ""; }
    }
  `;
}

async function prepareOverwrite(files: string[]) {
  const state = await executeIllustratorExtendScript<{
    status: "closed" | "reload" | "dirty" | "sibling";
    wasActive?: boolean;
  }>(`// pa-overwrite-preflight
    ${hostPaths(files)}
    var source = null, ai = paths[0].toLowerCase();
    for (var i = 0; i < app.documents.length; i++) {
      var item = app.documents[i], name = filename(item);
      if (name === paths[1].toLowerCase() || name === paths[2].toLowerCase())
        return { status: "sibling" };
      if (name === ai) {
        if (source || !item.saved) return { status: "dirty" };
        source = item;
      }
    }
    if (!source) return { status: "closed" };
    var wasActive = filename(app.activeDocument) === ai;
    if (filename(source) !== ai || !source.saved) return { status: "dirty" };
    source.close(SaveOptions.DONOTSAVECHANGES);
    return { status: "reload", wasActive: wasActive };
  `);
  if (state?.status === "closed" || state?.status === "reload") return state;
  if (state?.status === "sibling")
    throw new AppError(409, "同名 PDF 或 PNG 正在 Illustrator 中打开，请关闭后重试或另存副本", {
      canSaveCopy: true,
    });
  if (state?.status === "dirty")
    throw new AppError(409, "Illustrator 中原图有未保存的修改，请另存副本或保存原图并重新预览", {
      canSaveCopy: true,
    });
  throw new AppError(409, "无法确认 Illustrator 图稿状态，请另存副本");
}

async function reopenOriginal(file: string, wasActive: boolean) {
  const result = await executeIllustratorExtendScript<{ reopened: boolean }>(`// pa-overwrite-reload
    ${hostPaths([file])}
    var expected = paths[0].toLowerCase(), f = new File(paths[0]);
    if (!f.exists || String(f.fsName).replace(/\\\\/g, "/").toLowerCase() !== expected)
      return { reopened: false };
    for (var i = 0; i < app.documents.length; i++)
      if (filename(app.documents[i]) === expected) return { reopened: true };
    var prior = app.documents.length ? app.activeDocument : null;
    try { return { reopened: filename(app.open(f)) === expected }; }
    finally { if (prior && !${wasActive}) prior.activate(); }
  `);
  if (!result?.reopened) throw new Error("无法重新打开原图");
}

function overwriteOutput(plan: Preview, paths: FigureOriginals["paths"]) {
  const [aiRelPath, pdfRelPath, pngRelPath] = paths;
  const { dir, name } = path.posix.parse(aiRelPath);
  const out = describeFigureOutput(
    { ...plan.dest, subDir: dir || ".", figureBaseName: name },
    plan.proof.previewPngPath,
  );
  return {
    ...out,
    aiRelPath,
    pdfRelPath,
    pngRelPath,
    latexSnippet: out.latexSnippet.replace("{" + out.pdfRelPath + "}", () => "{" + pdfRelPath + "}"),
  };
}

export async function publishFigure(
  owner: string,
  id: string,
  approved: boolean,
  prepare?: (output: Output, edits: Edit[]) => Promise<void>,
  overwrite: boolean | "backup" = false,
) {
  if (!approved) throw new AppError(400, "请先检查预览并确认修改内容");
  if (typeof overwrite !== "boolean" && overwrite !== "backup") throw new AppError(400, "无效的保存选项");
  const plan = owned(previews, owner, id);
  const { dest, target, directory, doc, action, versions } = plan;
  const originals = overwrite ? target.originals : undefined;
  if (overwrite && (!originals || prepare)) throw new AppError(409, "此预览只能另存副本，无法覆盖原图");
  const output = originals ? overwriteOutput(plan, originals.paths) : plan.output;
  previews.delete(id);
  let keepPreview = !!overwrite;
  let refreshWarning: string | undefined;
  try {
    const edits: Edit[] = files(output).map((rel, i) => {
      const data = readFileSync(resolveUnder(directory, files(plan.proof)[i]));
      if (versionOf(data) !== versions[i]) throw new AppError(409, "图稿副本有变化");
      return { file: resolveUnder(dest.paperDir, rel), before: originals?.versions[i] ?? null, data };
    });
    await prepare?.(output, edits);
    const backupDir = await serialIllustrator(async () => {
      await verifyFigure(target);
      for (const [i, rel] of files(output).entries()) {
        if (edits[i]?.file !== resolveUnder(dest.paperDir, rel)) throw new AppError(409, "目标路径已变化");
      }
      if (!originals) {
        validateLinks(plan.proof, dest.paperDir);
        return publish(edits, "另存插图副本", { paperDir: dest.paperDir });
      }
      const verifySet = () => {
        if (validateLinks(plan.proof, dest.paperDir, originals))
          throw new AppError(409, "原图依赖同名导出文件，请另存副本");
        const current = originalFiles(dest.paperDir, target.file);
        if (
          !current ||
          current.versions[0] !== target.version ||
          JSON.stringify(current) !== JSON.stringify(originals)
        )
          throw new AppError(409, "原图或同名文件已变化，请重新打开插图并预览");
      };
      verifySet();
      const state = await prepareOverwrite(edits.map((edit) => edit.file));
      let written = false;
      try {
        verifySet();
        keepPreview = false;
        const dir = publish(
          edits,
          "覆盖插图及导出文件",
          overwrite === "backup" ? { paperDir: dest.paperDir } : false,
        );
        written = true;
        return dir;
      } finally {
        if (state.status === "reload") {
          try {
            const file = resolveUnder(dest.paperDir, output.aiRelPath);
            if (fileVersion(file) !== (written ? versions[0] : target.version)) throw new Error("图稿已变化");
            await reopenOriginal(file, !!state.wasActive);
          } catch {
            // A host refresh failure must never trigger a second disk commit.
            refreshWarning = "已保存到磁盘，请在 Illustrator 中手动重新打开原图";
          }
        }
      }
    });
    const previewPngPath = resolveUnder(dest.paperDir, output.pngRelPath);
    return {
      ...output,
      previewPngPath,
      doc: {
        ...doc,
        saved: true,
        fullPath: resolveUnder(dest.paperDir, output.aiRelPath),
        name: path.basename(output.aiRelPath),
      },
      backupDir,
      overwritten: !!overwrite,
      refreshWarning,
      summary: action.summary,
    };
  } finally {
    if (keepPreview && plan.expires > Date.now()) previews.set(id, plan);
    else dispose(directory);
  }
}
