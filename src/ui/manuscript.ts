import { AppError } from "../lib/files.js";
import { maskTex } from "./paperTree.js";

type Group = { name: string; value: string; start: number; end: number; raw: string; optional?: string };
function commands(source: string, names: string[]) {
  const mask = maskTex(source);
  const regex = new RegExp("\\\\(" + names.join("|") + ")\\*?\\s*(?:\\[([^\\]]*)\\]\\s*)?\\{", "g");
  const fields: Group[] = [];
  let m: RegExpExecArray | null;
  while ((m = regex.exec(mask)) !== null) {
    const from = regex.lastIndex;
    let depth = 1,
      i = from;
    for (; i < mask.length && depth > 0; i++) {
      if (mask[i] === "\\") {
        i++;
        continue;
      }
      if (mask[i] === "{") depth++;
      if (mask[i] === "}") depth--;
    }
    if (depth !== 0) throw new AppError(422, "命令参数不完整，已停止换刊 " + m[1]);
    fields.push({
      name: m[1],
      value: source.slice(from, i - 1).trim(),
      start: m.index,
      end: i,
      raw: source.slice(m.index, i),
      optional: m[2],
    });
    regex.lastIndex = i;
  }
  return fields;
}
function strip(source: string, fields: Group[]) {
  for (const f of [...fields].reverse()) source = source.slice(0, f.start) + source.slice(f.end);
  return source;
}
function extractEnvironment(source: string, names: string[]) {
  const mask = maskTex(source);
  const pattern = new RegExp("\\\\begin\\{(" + names.join("|") + ")\\}([\\s\\S]*?)\\\\end\\{\\1\\}", "g");
  const found = [...mask.matchAll(pattern)];
  if (found.length > 1) throw new AppError(422, "发现多个 " + names[0] + " 区域，请人工确认");
  const hit = found[0];
  if (!hit) return { rest: source, value: "" };
  const from = hit.index!,
    end = from + hit[0].length;
  return {
    rest: source.slice(0, from) + source.slice(end),
    value: source.slice(from + hit[1].length + 8, end - hit[1].length - 6).trim(),
  };
}

/** Keep the rest of a mixed package list and all neighbouring macros intact. */
export function omitPackage(preamble: string, omitted: string) {
  for (const field of commands(preamble, ["usepackage", "RequirePackage"]).reverse()) {
    const packages = field.value.split(",").map((name) => name.trim());
    if (!packages.includes(omitted)) continue;
    const rest = packages.filter((name) => name !== omitted);
    const replacement = rest.length
      ? field.raw.slice(0, field.raw.lastIndexOf("{") + 1) + rest.join(",") + "}"
      : "";
    preamble = preamble.slice(0, field.start) + replacement + preamble.slice(field.end);
  }
  return preamble;
}

/** A commented example or verbatim excerpt is never a live bibliography declaration. */
export function setBibStyle(body: string, style: string) {
  const fields = commands(body, ["bibliographystyle", "bibliography", "printbibliography"]);
  const styles = fields.filter((field) => field.name === "bibliographystyle");
  if (styles.length > 1) throw new AppError(422, "存在多个参考文献样式，请确认每个文献库的格式");
  const command = "\\bibliographystyle{" + style + "}";
  if (styles.length) return body.slice(0, styles[0].start) + command + body.slice(styles[0].end);
  const bib = fields.find((field) => field.name === "bibliography");
  if (!bib || /\\printbibliography\b/.test(maskTex(body))) return body;
  return body.slice(0, bib.start) + command + "\n" + body.slice(bib.start);
}

export function parseExistingManuscriptStructure(raw: string) {
  const source = raw.replace(/\r\n/g, "\n");
  const mask = maskTex(source);
  const begin = mask.indexOf("\\begin{document}"),
    end = mask.lastIndexOf("\\end{document}");
  if (begin < 0 || end < begin || mask.indexOf("\\begin{document}", begin + 1) >= 0)
    throw new AppError(422, "请选择结构完整的 LaTeX 主稿");
  let preamble = source.slice(0, begin);
  let body = source.slice(begin + 16, end);
  const after = source.slice(end + 14);
  const abs = extractEnvironment(body, ["abstract"]);
  const kw = extractEnvironment(abs.rest, ["keyword", "keywords", "IEEEkeywords"]);
  body = kw.rest;
  const fm = extractEnvironment(body, ["frontmatter"]);
  const fields = [
    "title",
    "author",
    "address",
    "affiliation",
    "affil",
    "institute",
    "email",
    "ead",
    "keywords",
    "date",
  ];
  let front = fm.value;
  body = fm.rest;
  if (!front) {
    const maketitle = maskTex(body).match(/\\maketitle\b/);
    if (maketitle) {
      front = body.slice(0, maketitle.index);
      body = body.slice(maketitle.index! + maketitle[0].length);
    }
  }
  const preFields = commands(preamble, ["documentclass", ...fields]);
  const frontFields = commands(front, fields);
  const all = [...preFields, ...frontFields];
  const values = (...keys: string[]) => all.filter((f) => keys.includes(f.name)).map((f) => f.value);
  if (values("documentclass").length !== 1 || values("title").length !== 1)
    throw new AppError(422, "无法唯一识别标题或文档类，请人工确认");
  const authors = values("author");
  const institutions = values("address", "affiliation", "affil", "institute");
  const emails = values("email", "ead");
  const authorEmails = authors.map(() => [] as string[]);
  let authorIndex = -1;
  for (const field of all) {
    if (field.name === "author") authorIndex++;
    if (field.name === "email" || field.name === "ead") {
      if (authorIndex < 0) throw new AppError(422, "无法确定邮箱对应的作者，请人工核对");
      authorEmails[authorIndex].push(field.value);
    }
  }
  const kwFields = values("keywords");
  const keywords = [kw.value, ...kwFields]
    .filter(Boolean)
    .join(", ")
    .replace(/\s*\\sep\b\s*/g, ", ");
  const extra = strip(front, frontFields).trim();
  if (extra && fm.value && maskTex(extra).trim())
    throw new AppError(422, "前置信息包含未识别的命令，请人工核对后再换刊");
  if (
    all.some((f) => f.optional && ["author", "affiliation", "address", "affil"].includes(f.name)) &&
    institutions.length > 1
  ) {
    throw new AppError(422, "多单位的作者对应关系需要人工确认，已保留原稿");
  }
  if (institutions.length > 1 && authors.length > 1)
    throw new AppError(422, "无法确定多位作者的单位关系，已保留原稿");
  preamble = strip(preamble, preFields);
  if (maskTex(preamble).includes("\\begin{abstract}"))
    throw new AppError(422, "前言区含自定义摘要排版，无法安全转换");
  const preservedUserMacros = [
    preamble.trim(),
    ...all.filter((f) => f.name === "date").map((f) => f.raw),
  ].filter(Boolean);
  const bibFiles = commands(body, ["bibliography"]).flatMap((f) => f.value.split(",").map((v) => v.trim()));
  return {
    title: values("title")[0],
    authorRaw: authors.join(", "),
    authors,
    institutions,
    emails,
    authorEmails,
    keywords,
    abstractText: abs.value,
    bodyLatex: [extra, body.trim()].filter(Boolean).join("\n"),
    bibFiles,
    preservedUserMacros,
    after,
    metadata: all.filter((f) => f.name !== "documentclass").map((f) => f.raw),
  };
}
