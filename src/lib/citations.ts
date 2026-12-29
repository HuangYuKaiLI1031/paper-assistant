import { versionOf } from "./files.js";

const escapeMap: Record<string, string> = {
  "&": "\\&",
  "%": "\\%",
  "#": "\\#",
  _: "\\_",
  "{": "\\{",
  "}": "\\}",
  $: "\\$",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
  "\\": "\\textbackslash{}",
};
function stripHtmlForBib(raw: string): string {
  return raw
    .replace(/<\/?(?:i|em|b|strong|sub|sup|scp|span|small|p|br)\b[^>]*>/gi, "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ");
}

export function texText(text: string) {
  return stripHtmlForBib(text).replace(
    /\$(?:\\.|[^$\\\n])+\$|\\['`"^~=.Hckrdbuvt]\{?[A-Za-z]\}?|\{\\['`"^~=.Hckrdbuvt]\s*[A-Za-z]\}|[&%#_{}$~^\\]/g,
    (part) => escapeMap[part] ?? part,
  );
}

/** Wrap 2+ char uppercase/digit acronyms (e.g. {3D}, {U-Net}, {MRI}, {COVID-19}) so BibTeX styles don't lowercase them. */
function protectBibTitleCase(escapedTitle: string): string {
  const parts = escapedTitle.split(/(\$(?:\\.|[^$\\\n])+\$)/g);
  return parts
    .map((seg, idx) =>
      idx % 2 === 1
        ? seg
        : seg.replace(
            /\b(?=[A-Za-z0-9-]*(?:[A-Z][A-Za-z0-9-]*[A-Z]|[0-9][A-Za-z0-9-]*[A-Z]|[A-Z][A-Za-z0-9-]*[0-9]))([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\b/g,
            "{$1}",
          ),
    )
    .join("");
}
export function normalizeTitle(title: string) {
  return title
    .replace(/\\(?:[Hckrdbuvt](?:\s+\{?|\{)|['`"^~=.]\s*\{?)(\p{Letter})\}?/gu, "$1")
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLocaleLowerCase()
    .replace(/[^\p{Letter}\p{Number}]+/gu, "");
}
export function doiId(doi?: string) {
  return (doi ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "")
    .replace(/\\([_&#%])/g, "$1");
}

export function buildBibtexEntry(item: {
  title: string;
  authors: string;
  year: number;
  venue: string;
  doi?: string;
  arxivId?: string;
  authorNames?: string[];
  volume?: string;
  number?: string;
  pages?: string;
}) {
  const names =
    item.authorNames ??
    (/\s+and\s+/i.test(item.authors)
      ? item.authors
          .split(/\s+and\s+/i)
          .map((s) => s.trim())
          .filter(Boolean)
      : item.authors.split(/,\s*/).filter(Boolean));
  const firstAuthor = (names[0] ?? "").trim();
  const surnameRaw = firstAuthor.includes(",")
    ? firstAuthor.split(",")[0].trim()
    : (firstAuthor.split(/\s+/).pop() ?? "");
  const surname = surnameRaw.toLowerCase().replace(/[^a-z]/g, "") || "paper";
  const word = item.title.toLowerCase().match(/[a-z]{4,}/)?.[0] ?? "ref";
  const key =
    surname +
    (item.year || "") +
    word +
    versionOf(doiId(item.doi) || item.arxivId || normalizeTitle(item.title) + item.authors).slice(0, 7);
  const conf = /conference|proceedings|\b(?:cvpr|iccv|eccv|neurips|icml|iclr|miccai|aaai)\b/i.test(
    item.venue,
  );
  const kind = item.arxivId || !item.venue ? "misc" : conf ? "inproceedings" : "article";
  const values: Record<string, string> = {
    title: protectBibTitleCase(texText(item.title)),
    author: names.map(texText).join(" and "),
    year: item.year ? String(item.year) : "",
    [conf ? "booktitle" : "journal"]: item.arxivId ? "" : texText(item.venue),
    volume: item.volume ? texText(item.volume) : "",
    number: item.number ? texText(item.number) : "",
    pages: item.pages ? texText(item.pages) : "",
    doi: doiId(item.doi),
    eprint: item.arxivId || "",
    archivePrefix: item.arxivId ? "arXiv" : "",
    url: item.arxivId ? "https://arxiv.org/abs/" + item.arxivId : "",
  };
  return [
    "@" + kind + "{" + key + ",",
    ...Object.entries(values)
      .filter(([, v]) => !!v)
      .map(([k, v]) => "  " + k + "={" + v + "},"),
    "}",
  ].join("\n");
}

function splitFields(raw: string) {
  const parts: string[] = [];
  let depth = 0,
    start = 0,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === '"' && !depth) quoted = !quoted;
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (ch === "," && !depth && !quoted) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

export function parseBibEntries(text: string) {
  const heads = [...text.matchAll(/^[ \t]*@([\w-]+)\s*([{(])/gm)];
  return heads.flatMap((m, idx) => {
    const entryType = m[1].toLowerCase();
    if (["comment", "string", "preamble"].includes(entryType)) return [];
    const from = m.index! + m[0].length,
      limit = heads[idx + 1]?.index ?? text.length;
    let depth = 0,
      quoted = false,
      i = from;
    const close = m[2] === "{" ? "}" : ")";
    for (; i < limit; i++) {
      const c = text[i];
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === '"' && !depth) quoted = !quoted;
      if (c === close && !depth && !quoted) break;
      if (c === "{") depth++;
      if (c === "}") depth--;
    }
    const rawBlock = text.slice(m.index, Math.min(limit, i + 1));
    const [label, ...parts] = splitFields(text.slice(from, i));
    const fields: Record<string, string> = Object.create(null);
    const rawFields: Record<string, string> = Object.create(null);
    let invalid = i >= limit || !label.trim();
    for (const part of parts) {
      if (!part.trim()) continue;
      const kv = part.match(/^\s*([\w-]+)\s*=\s*([\s\S]+?)\s*$/);
      if (!kv) {
        invalid = true;
        continue;
      }
      const key = kv[1].toLowerCase();
      if (key in fields) invalid = true;
      rawFields[key] = kv[2];
      fields[key] = kv[2].replace(/^\{([\s\S]*)\}$|^"([\s\S]*)"$/, "$1$2").trim();
    }
    return [
      {
        key: label.trim(),
        entryType,
        rawBlock,
        rawFields,
        fields,
        title: fields.title || "",
        author: fields.author || "",
        year: fields.year || "",
        venue: fields.journal || fields.booktitle || fields.archiveprefix || "",
        doi: doiId(fields.doi),
        arxiv: fields.eprint || fields.url?.match(/arxiv\.org\/abs\/([^/?#]+)/)?.[1] || "",
        invalid,
      },
    ];
  });
}
