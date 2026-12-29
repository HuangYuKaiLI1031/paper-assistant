import type { PdfColumnMode, PdfPageLayout, PdfPageLayoutMeta, PdfWordBox } from "./pdfInteractive.js";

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

// Fallback column detector for sparse two-column pages (e.g., final page or
// a column holding only 1-2 short lines next to a normal column, or after \newpage).
function sparseColumnGap(lines: Line[], width: number, em: number, docPriorGap = 0) {
  const candidates: number[] = [];
  if (docPriorGap > width * 0.4 && docPriorGap < width * 0.6) candidates.push(docPriorGap);
  for (let step = -8; step <= 8; step++) {
    candidates.push(width * (0.5 + step / 160));
  }
  const minPieceWidth = Math.max(em * 1.4, width * 0.025);
  let bestScore = 0;
  let bestX = 0;
  for (const x of candidates) {
    let leftCount = 0;
    let rightCount = 0;
    let pureLeftCount = 0;
    let pureRightCount = 0;
    let maxLeftW = 0;
    let maxRightW = 0;
    let leftMinX = Infinity;
    let rightMinX = Infinity;
    let ay = Infinity;
    let az = -Infinity;
    let by = Infinity;
    let bz = -Infinity;
    const crossingYs: number[] = [];
    for (const l of lines) {
      const lw = l.right - l.x;
      if (lw < minPieceWidth) continue;
      if (l.right <= x - em * 0.25) {
        if (l.x < x * 0.85) {
          leftCount++;
          pureLeftCount++;
          maxLeftW = Math.max(maxLeftW, lw);
          leftMinX = Math.min(leftMinX, l.x);
          ay = Math.min(ay, l.y);
          az = Math.max(az, l.y + l.h);
        }
        continue;
      }
      if (l.x >= x + em * 0.25) {
        if (l.x < width * 0.86) {
          rightCount++;
          pureRightCount++;
          maxRightW = Math.max(maxRightW, lw);
          rightMinX = Math.min(rightMinX, l.x);
          by = Math.min(by, l.y);
          bz = Math.max(bz, l.y + l.h);
        }
        continue;
      }
      const idx = l.words.findIndex((w) => w.x >= x);
      // When Poppler merges two columns into a single <line>, require the gutter gap
      // to be genuinely wider than normal inter-word spaces on that same line.
      let intraGap = 0;
      let otherGaps: number[] = [];
      if (idx > 0) {
        intraGap = l.words[idx].x - (l.words[idx - 1].x + l.words[idx - 1].w);
        for (let k = 1; k < l.words.length; k++) {
          if (k === idx) continue;
          const g = l.words[k].x - (l.words[k - 1].x + l.words[k - 1].w);
          if (g > 0) otherGaps.push(g);
        }
      }
      const typicalWordGap = otherGaps.length ? median(otherGaps) : em * 0.35;
      if (
        idx > 0 &&
        l.words[idx - 1].x + l.words[idx - 1].w <= x - em * 0.32 &&
        l.words[idx].x >= x + em * 0.32 &&
        intraGap >= Math.max(em * 1.15, typicalWordGap * 1.9)
      ) {
        const endL = l.words[idx - 1].x + l.words[idx - 1].w;
        const startR = l.words[idx].x;
        if (endL - l.x >= minPieceWidth) {
          leftCount++;
          maxLeftW = Math.max(maxLeftW, endL - l.x);
          leftMinX = Math.min(leftMinX, l.x);
          ay = Math.min(ay, l.y);
          az = Math.max(az, l.y + l.h);
        }
        if (l.right - startR >= minPieceWidth) {
          rightCount++;
          maxRightW = Math.max(maxRightW, l.right - startR);
          rightMinX = Math.min(rightMinX, startR);
          by = Math.min(by, l.y);
          bz = Math.max(bz, l.y + l.h);
        }
      } else {
        crossingYs.push(l.y + l.h / 2);
      }
    }
    if (leftCount < 1 || rightCount < 1) continue;
    if (!docPriorGap && leftCount + rightCount < 3) continue;
    // Avoid hallucinating a sparse right column purely from a single split line on a single-column page
    if (!docPriorGap && pureLeftCount === 0 && pureRightCount === 0) continue;
    if (!docPriorGap && rightCount === 1 && pureRightCount === 0) continue;
    // Left column must start in the left margin area; right column must start near the center gutter (not a right-aligned equation tag)
    if (leftMinX > width * 0.3 || rightMinX > x + width * 0.16) continue;
    // At least one side must have real prose width, and the sparser side must either be wide enough or backed by document prior / >=2 lines
    const fullerW = Math.max(maxLeftW, maxRightW);
    const sparserW = Math.min(maxLeftW, maxRightW);
    if (fullerW < width * 0.18) continue;
    if (!docPriorGap && sparserW < width * 0.08 && Math.min(leftCount, rightCount) < 2) continue;
    // Columns must overlap vertically (or sit near the same top band)
    if (Math.min(az, bz) < Math.max(ay, by) - em * 4.5) continue;
    // No spanning single-column prose line inside the shared vertical band of the two columns
    const bandTop = Math.min(ay, by) + em * 0.5;
    const bandBot = Math.max(az, bz) - em * 0.5;
    const bandCross = crossingYs.filter((cy) => cy >= bandTop && cy <= bandBot).length;
    if (bandCross > 0) continue;
    const centerPenalty = Math.abs(x - (docPriorGap || width * 0.5)) / width;
    const score =
      Math.min(leftCount, rightCount) * 4 +
      Math.max(leftCount, rightCount) * 0.5 +
      (docPriorGap && Math.abs(x - docPriorGap) < width * 0.02 ? 3 : 0) -
      centerPenalty * 5;
    if (score > bestScore) {
      bestScore = score;
      bestX = x;
    }
  }
  return bestX;
}

function orderedLines(
  lines: Line[],
  width: number,
  columnMode: PdfColumnMode = "auto",
  docPriorGap = 0,
): { lines: Line[]; layoutMeta: PdfPageLayoutMeta } {
  const em = median(lines.map((l) => l.h));
  let gap = 0;
  let gapSource: "none" | "strong" | "sparse" | "forced" = "none";

  if (columnMode === "single") {
    gap = 0;
    gapSource = "none";
  } else {
    const strong = columnGap(lines, width, em);
    if (strong) {
      gap = strong;
      gapSource = "strong";
    } else {
      const sparse = sparseColumnGap(lines, width, em, docPriorGap);
      if (sparse) {
        gap = sparse;
        gapSource = "sparse";
      } else if (columnMode === "two_column") {
        gap = docPriorGap || width * 0.5;
        gapSource = "forced";
      }
    }
  }

  const ordered: Line[] = [],
    left: Line[] = [],
    right: Line[] = [];
  let spanningCount = 0;
  let splitLineCount = 0;
  function flush() {
    for (const l of left) ordered.push(l);
    for (const l of right) ordered.push(l);
    left.length = right.length = 0;
  }
  const rows = [...lines].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x);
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
      splitLineCount++;
      left.push(line(row.words.slice(0, i), row.block, 1));
      right.push(line(row.words.slice(i), row.block, 2));
    } else {
      spanningCount++;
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

  let layoutKind: PdfPageLayoutMeta["layoutKind"] = "single_column";
  let confidence: PdfPageLayoutMeta["confidence"] = "high";
  let note: string | undefined;

  if (!gap) {
    layoutKind = "single_column";
    confidence = "high";
  } else if (gapSource === "sparse") {
    layoutKind = "sparse_two_column";
    confidence = "medium";
    note = "检测到稀疏双栏（单侧仅少量短行），已按左栏优先重排；如顺序与原版不符可切换单栏/双栏模式";
  } else if (gapSource === "forced") {
    layoutKind = "two_column";
    confidence = "low";
    note = "已按手动双栏优先重排，当前页未检测到明显中缝，请核对定位候选";
  } else if (spanningCount > 0) {
    layoutKind = "mixed_spanning";
    confidence = spanningCount > 6 && splitLineCount === 0 ? "medium" : "high";
    note = confidence === "medium" ? "包含跨栏图文/标题与双栏正文混排，建议定位时核对候选位置" : undefined;
  } else {
    layoutKind = "two_column";
    confidence = "high";
  }

  return {
    lines: merged,
    layoutMeta: {
      layoutKind,
      confidence,
      ...(gap ? { columnGap: round(gap) } : {}),
      ...(note ? { note } : {}),
    },
  };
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
    if (/[–,\-\u2010\u2011\u00ad]$/.test(previous)) return false;
    // Mid-sentence wrapped prose line continuing onto a capitalized proper noun (e.g. ImageNet, ResNet-50, Fig. 2)
    const midSentenceConnector =
      /^(?:the|a|an|in|on|at|by|for|with|from|to|of|into|onto|across|under|over|between|among|through|via|using|than|as|and|or|nor|but|vs|versus)$/i.test(
        previous,
      );
    const fullWrappedProse = prev.words.length >= 5 || prev.right - prev.x >= em * 15;
    if (midSentenceConnector || fullWrappedProse) return false;
    return !/^(?:\p{Ll}|\p{Script=Han}|[([])/u.test(first);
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
    (row.h > prev.h * 1.2 ||
      prev.h > row.h * 1.2 ||
      (prev.words.length < 4 && !/[,-\u2010\u2011]$/.test(previous)))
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
  if (!inLine && /[\p{L}\p{N}][-‐\u2010\u2011\u00ad]$/u.test(t)) {
    if (/^\p{Ll}/u.test(s)) {
      const compound = (t + s).toLowerCase().replace(/[^\p{L}‐\u2010\u2011-]+/gu, "");
      return !t.endsWith("\u00ad") && (compounds.has(compound) || /-\p{L}+-/u.test(compound))
        ? "tight"
        : "dehyphenate";
    }
    if (/^[\p{Lu}\p{N}]/u.test(s) && !t.endsWith("\u00ad")) {
      return "tight";
    }
  }
  if (/^[，。！？、：；,.!?;:)\]}”’]/.test(s) || /[({\[“‘]$/.test(t)) return "tight";
  if (/\p{Script=Han}$/u.test(t) && /^\p{Script=Han}/u.test(s)) return "tight";
  if (inLine && next.x - w.x - w.w < Math.min(w.h, next.h) * 0.07) return "tight";
  return undefined;
}

export function parsePdfPages(xml: string, options?: { columnMode?: PdfColumnMode }): PdfPageLayout[] {
  const columnMode: PdfColumnMode = options?.columnMode ?? "auto";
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

  // First pass: estimate document-wide column gutter prior from strong two-column pages
  const strongGaps: number[] = [];
  for (const [i, p] of pages.entries()) {
    const bodyOnly = raw[i].filter((row) => !((edges.get(edgeKey(row, p.height))?.size ?? 0) > 1));
    const em = median(bodyOnly.map((l) => l.h));
    const g = columnGap(bodyOnly, p.width, em);
    if (g > 0) strongGaps.push(g / Math.max(1, p.width));
  }
  const docPriorRatio = strongGaps.length ? median([...strongGaps]) : 0;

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
    const { lines: orderedBody, layoutMeta } = orderedLines(
      body,
      p.width,
      columnMode,
      docPriorRatio ? docPriorRatio * p.width : 0,
    );
    p.layoutMeta = layoutMeta;
    const lines = [
      ...margins.filter((l) => l.y < p.height / 2),
      ...orderedBody,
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
