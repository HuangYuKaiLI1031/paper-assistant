import type { PdfPageLayout, PdfWordBox } from "./pdfInteractive.js";

type Line = {
  words: PdfWordBox[];
  block: number;
  x: number;
  right: number;
  y: number;
  h: number;
  column: number;
};

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(s: string) {
  return s
    .replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, key: string) => {
      if (entities[key]) return entities[key];
      const n = key.startsWith("#x") ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return n <= 0x10ffff ? String.fromCodePoint(n) : "�";
    })
    .replace(/[\uFB00-\uFB04]/g, (c) => c.normalize("NFKC"))
    .trim();
}
const round = (n: number) => Math.round(100 * n) / 100;
const han = /[\p{Script=Han}。！？；，、：]/u;

function wordsIn(body: string) {
  const words: PdfWordBox[] = [];
  const pattern =
    /<word\s+xMin="(-?[\d.]+)"\s+yMin="(-?[\d.]+)"\s+xMax="(-?[\d.]+)"\s+yMax="(-?[\d.]+)"[^>]*>([\s\S]*?)<\/word>/g;
  for (const [, left, top, right, bottom, raw] of body.matchAll(pattern)) {
    const text = decode(raw);
    if (!text) continue;
    // Poppler may emit a whole Chinese line as one word. Split CJK glyphs,
    // keeping decimal numbers and Latin references together.
    const pieces = han.test(text)
      ? text.match(/[。！？]+[”’」』）]*|[\p{Script=Han}；，、：]|[^\p{Script=Han}。！？；，、：]+/gu)!
      : [text];
    const advance = pieces.map((s) => Array.from(s).length * (han.test(s) ? 1 : 0.54));
    const scale = (+right - +left) / advance.reduce((a, b) => a + b, 0);
    let x = +left;
    for (const [i, piece] of pieces.entries()) {
      const width = advance[i] * scale;
      const t = piece.trim();
      if (t)
        words.push({
          x: round(x),
          y: round(+top),
          w: Math.max(1, round(width)),
          h: Math.max(1, round(+bottom - +top)),
          t,
          line: 0,
          sentence: 0,
          paragraph: 0,
          ...(i + 1 < pieces.length ? { join: "tight" as const } : {}),
          ...(/^\[(?:chong|parev)\][:：]$/i.test(text) ? { marginal: true as const } : {}),
        });
      x += width;
    }
  }
  return words;
}

function line(words: PdfWordBox[], block: number, column = 0): Line {
  const first = words[0],
    last = words[words.length - 1];
  let y = first.y,
    end = first.y + first.h;
  for (const w of words) {
    y = Math.min(y, w.y);
    end = Math.max(end, w.y + w.h);
  }
  return { words, block, column, x: first.x, right: last.x + last.w, y, h: end - y };
}

function pageLines(body: string) {
  const lines: Line[] = [];
  let block = 0;
  for (const match of body.matchAll(/<block\b[^>]*>|<line\b[^>]*>([\s\S]*?)<\/line>/g)) {
    if (match[1] === undefined) {
      block++;
      continue;
    }
    const words = wordsIn(match[1]);
    if (words.length) lines.push(line(words, block));
  }
  return lines;
}

function median(ns: number[]) {
  return ns.sort((a, b) => a - b)[ns.length >> 1] || 10;
}

// A tight pair of columns can arrive as a single block, even as one line.
// Find a persistent vertical gap near the page centre. Require long lines on
// both sides at similar heights to avoid splitting centred headings/indents.
function columnGap(lines: Line[], width: number, em: number) {
  let best = 0,
    at = 0;
  for (let step = -20; step <= 20; step++) {
    const x = width * (0.5 + step / 160);
    let a = 0,
      b = 0,
      cross = 0,
      near = 0,
      ay = Infinity,
      by = Infinity,
      az = -Infinity,
      bz = -Infinity;
    for (const l of lines) {
      if (l.right - l.x < width * 0.1) continue;
      let end = l.right,
        start = l.x;
      if (l.x < x && l.right > x) {
        const i = l.words.findIndex((w) => w.x >= x);
        if (i < 1) {
          cross++;
          continue;
        }
        end = l.words[i - 1].x + l.words[i - 1].w;
        start = l.words[i].x;
        if (end > x - em * 0.32 || start < x + em * 0.32 || start - end < em * 0.77) {
          cross++;
          continue;
        }
      }
      if (l.x < x && end - l.x > width * 0.1) {
        a++;
        ay = Math.min(ay, l.y);
        az = Math.max(az, l.y);
        if (x - end < 2 * em) near++;
      }
      if (l.right > x && l.right - start > width * 0.1) {
        b++;
        by = Math.min(by, l.y);
        bz = Math.max(bz, l.y);
        if (start - x < 2 * em) near++;
      }
    }
    if (Math.min(a, b) < 2 || Math.min(az, bz) < Math.max(ay, by) || cross > Math.min(a, b)) continue;
    const score = Math.min(a, b) * 4 + near - cross * 2 - Math.abs(step) * 0.1;
    if (score > best) {
      best = score;
      at = x;
    }
  }
  return at;
}

function orderedLines(lines: Line[], width: number) {
  const em = median(lines.map((l) => l.h));
  const gap = columnGap(lines, width, em);
  const ordered: Line[] = [],
    left: Line[] = [],
    right: Line[] = [];
  function flush() {
    for (const l of left) ordered.push(l);
    for (const l of right) ordered.push(l);
    left.length = right.length = 0;
  }
  const rows = lines.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
  for (const row of rows) {
    if (!gap) {
      ordered.push(row);
      continue;
    }
    if (row.right <= gap || row.x >= gap) {
      row.column = row.x < gap ? 1 : 2;
      (row.column === 1 ? left : right).push(row);
      continue;
    }
    const i = row.words.findIndex((w) => w.x >= gap);
    if (
      i > 0 &&
      row.words[i].x - row.words[i - 1].x - row.words[i - 1].w >= em * 0.77 &&
      row.words[i - 1].x + row.words[i - 1].w <= gap
    ) {
      left.push(line(row.words.slice(0, i), row.block, 1));
      right.push(line(row.words.slice(i), row.block, 2));
    } else {
      flush();
      ordered.push(row);
    }
  }
  flush();
  // Section numbers and inline superscripts can have separate Poppler boxes.
  const merged: Line[] = [];
  for (const row of ordered) {
    const last = merged.at(-1);
    if (
      last &&
      last.column === row.column &&
      Math.abs(last.y + last.h / 2 - row.y - row.h / 2) < em * 0.45 &&
      Math.max(last.x - row.right, row.x - last.right) <= 2 * em
    ) {
      merged[merged.length - 1] = line(
        last.words.concat(row.words).sort((a, b) => a.x - b.x),
        last.block,
        row.column,
      );
    } else merged.push(row);
  }
  return merged;
}

function edgeKey(l: Line, height: number) {
  if (l.y > height * 0.09 && l.y + l.h < height * 0.91) return "";
  return (
    Math.round((l.y / height) * 100) +
    " " +
    l.words
      .map((w) => w.t)
      .join(" ")
      .replace(/\d+/g, "#")
  );
}

const endMark = /[.!?。！？][」』）\]\)}'"”’]*$/;
function endsSentence(t: string, next: string) {
  if (!endMark.test(t)) return false;
  if (!t.endsWith(".") || !next) return true;
  if (/^al\.$/i.test(t)) return /^\p{Lu}/u.test(next);
  if (
    /^(?:[(\[])?(?:figs?|tabs?|eqs?|refs?|secs?|nos?|vol|pp?|dr|mr|mrs|prof|vs|approx|dept|e\.g|i\.e|cf)\.$/i.test(
      t,
    )
  )
    return false;
  if (/^(?:\p{Lu}\.)+$/u.test(t) && /^\p{Lu}/u.test(next))
    return /^(?:This|These|Those|The|We|Another|Next|Our|However|Therefore|Thus|It|Results?)\b/.test(next);
  return true;
}

function startsParagraph(prev: Line, row: Line, pageBreak: boolean) {
  const previous = prev.words.at(-1)!.t,
    first = row.words[0].t;
  const em = Math.min(prev.h, row.h);
  const ended = endsSentence(previous, first);
  if (pageBreak || prev.column !== row.column) {
    if (ended || row.h > prev.h * 1.25 || prev.h > row.h * 1.25) return true;
    return !/^(?:\p{Ll}|\p{Script=Han}|[([])/u.test(first) && !/[–,\-]$/.test(previous);
  }
  if (row.y - prev.y - prev.h > em * 0.82) return true;
  if (
    prev.words.length === 1 &&
    /^(?:abstract|summary|introduction|results|discussion|methods|references|acknowledgements?)$/i.test(
      previous,
    )
  )
    return true;
  // TeX may put a short standalone heading and the opening sentence in
  // one Poppler block, with the same font, indent and line spacing.
  if (
    !ended &&
    prev.words.length === 1 &&
    prev.right - prev.x < em * 14 &&
    row.x >= prev.x - em * 0.25 &&
    /^\p{Lu}[\p{L}\p{N}]+$/u.test(previous) &&
    /^\p{Lu}/u.test(first)
  )
    return true;
  if (ended && (row.block !== prev.block || row.x - prev.x > em * 0.72)) return true;
  return (
    row.block !== prev.block &&
    (row.h > prev.h * 1.2 || prev.h > row.h * 1.2 || (prev.words.length < 4 && !/[,-]$/.test(previous)))
  );
}

function joinType(
  w: PdfWordBox,
  next: PdfWordBox,
  inLine: boolean,
  compounds: Set<string>,
): PdfWordBox["join"] {
  const t = w.t,
    s = next.t;
  if (!inLine && /\p{L}[-‐\u00ad]$/u.test(t) && /^\p{Ll}/u.test(s)) {
    const compound = (t + s).toLowerCase().replace(/[^\p{L}‐-]+/gu, "");
    return !t.endsWith("\u00ad") && (compounds.has(compound) || /-\p{L}+-/u.test(compound))
      ? "tight"
      : "dehyphenate";
  }
  if (/^[，。！？、：；,.!?;:)\]}”’]/.test(s) || /[({\[“‘]$/.test(t)) return "tight";
  if (/\p{Script=Han}$/u.test(t) && /^\p{Script=Han}/u.test(s)) return "tight";
  if (inLine && next.x - w.x - w.w < Math.min(w.h, next.h) * 0.07) return "tight";
  return undefined;
}

export function parsePdfPages(xml: string): PdfPageLayout[] {
  const pages: PdfPageLayout[] = [];
  const raw: Line[][] = [];
  const edges = new Map<string, Set<number>>();
  const compounds = new Set<string>();
  for (const [, width, height, body] of xml.matchAll(
    /<page\s+width="([\d.]+)"\s+height="([\d.]+)"[^>]*>([\s\S]*?)<\/page>/gi,
  )) {
    const page = pages.length + 1;
    pages.push({ page, width: +width, height: +height, words: [], fullText: "" });
    const lines = pageLines(body);
    raw.push(lines);
    for (const l of lines) {
      for (const w of l.words)
        if (/\p{L}[-‐]\p{L}/u.test(w.t)) compounds.add(w.t.toLowerCase().replace(/[^\p{L}‐-]+/gu, ""));
      const key = edgeKey(l, +height);
      if (key) {
        if (!edges.has(key)) edges.set(key, new Set());
        edges.get(key)!.add(page);
      }
    }
  }
  let prev: Line | undefined,
    last: PdfWordBox | undefined,
    lastPage = 0,
    sentence = 0,
    paragraph = 0;
  for (const [i, p] of pages.entries()) {
    const margins: Line[] = [],
      body: Line[] = [];
    for (const row of raw[i]) {
      const repeated = (edges.get(edgeKey(row, p.height))?.size ?? 0) > 1;
      const pageNumber =
        (row.y < p.height * 0.12 || row.y + row.h > p.height * 0.87) &&
        /^(?:page)?[–-]?(?:\d+|[ivxlcdm]+)(?:of\d+|\/\d+|[–-])?$/i.test(row.words.map((w) => w.t).join(""));
      if (
        (repeated || pageNumber) &&
        !raw[i].some(
          (other) =>
            other !== row &&
            Math.abs(other.y - row.y) < row.h * 0.6 &&
            Math.max(other.x - row.right, row.x - other.right) < row.h * 2,
        )
      ) {
        for (const w of row.words) w.marginal = true;
        margins.push(row);
      } else body.push(row);
    }
    const lines = [
      ...margins.filter((l) => l.y < p.height / 2),
      ...orderedLines(body, p.width),
      ...margins.filter((l) => l.y >= p.height / 2),
    ];
    for (const [n, row] of lines.entries()) {
      row.words[row.words.length - 1].eol = true;
      let newParagraph = !prev || lastPage + 1 < p.page || startsParagraph(prev, row, lastPage !== p.page);
      for (const w of row.words) {
        w.line = n + 1;
        p.words.push(w);
        if (w.marginal) continue;
        if (newParagraph) paragraph++;
        if (!last || newParagraph || endsSentence(last.t, w.t)) {
          sentence++;
          if (last && !newParagraph && /[。！？][」』）”’]*$/.test(last.t) && /^\p{Script=Han}/u.test(w.t))
            last.join = "tight";
        } else last.join ??= joinType(last, w, prev === row, compounds);
        w.paragraph = paragraph;
        w.sentence = sentence;
        last = w;
        prev = row;
        lastPage = p.page;
        newParagraph = false;
      }
    }
  }
  for (const p of pages)
    p.fullText = p.words
      .filter((w) => !w.marginal)
      .map((w) => wordText(w, w.eol ? "\n" : " "))
      .join("")
      .trim();
  return pages;
}

function wordText(w: PdfWordBox, space: string) {
  if (w.join === "dehyphenate") return w.t.slice(0, -1);
  return w.t + (w.join ? "" : space);
}
export function pdfSentences(pages: PdfPageLayout[]) {
  const result: { text: string; page: number; sentence: number }[] = [];
  for (const p of pages)
    for (const word of p.words) {
      if (word.marginal) continue;
      const last = result.at(-1);
      const text = wordText(word, " ");
      if (last?.sentence === word.sentence) last.text += text;
      else result.push({ text, page: p.page, sentence: word.sentence });
    }
  for (const item of result) item.text = item.text.trim();
  return result;
}
