import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  AppError,
  type Edit,
  fileVersion,
  publish,
  resolveUnder,
  singleName,
  versionOf,
} from "../lib/files.js";
import { texText } from "../lib/citations.js";
import { MAX_TABULAR_FILE_BYTES } from "./academicTools.js";
import {
  DEFAULT_MISSING_CODES,
  inspectDatasetWithDictionary,
  loadSavedDatasetDictionary,
  parseStructuredTabularWithLines,
} from "./dataDictionary.js";
import {
  loadDataBindings,
  saveDataBindings,
  upsertTrackedFigureBinding,
  type BoundDatasetSource,
  type TrackedFigureBinding,
} from "./dataTraceability.js";
import { walkFiles } from "./paperTree.js";
import { undoBatchChanges } from "./routes/edits.js";

export type ReproduciblePlotType = "scatter" | "paired_dot_line" | "line" | "interval";

export const OKABE_ITO_SERIES_PALETTE = [
  "#0072B2",
  "#D55E00",
  "#009E73",
  "#CC79A7",
  "#E69F00",
  "#56B4E9",
  "#334155",
];

export interface ReproduciblePlotSpec {
  schemaVersion: 1;
  figureBaseName: string;
  subDir: string;
  plotType: ReproduciblePlotType;
  source?: BoundDatasetSource;
  xCol: string;
  yCol: string;
  groupCol?: string;
  pairCol?: string;
  errCol?: string;
  lowCol?: string;
  highCol?: string;
  title?: string;
  xLabel?: string;
  yLabel?: string;
  caption: string;
  label: string;
  uncertaintyNote?: string;
  widthPt: number;
  heightPt: number;
  lockedSeriesColors?: Record<string, string>;
}

interface ParsedMetricValue {
  center: number;
  low?: number;
  high?: number;
  hasInlineSpread: boolean;
  unit: string;
}

type PlotPrimitive =
  | {
      kind: "rect";
      x: number;
      y: number;
      w: number;
      h: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
    }
  | {
      kind: "line";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      stroke: string;
      strokeWidth?: number;
      dashed?: boolean;
      opacity?: number;
    }
  | {
      kind: "polyline";
      points: Array<{ x: number; y: number }>;
      stroke: string;
      strokeWidth?: number;
    }
  | {
      kind: "circle";
      cx: number;
      cy: number;
      r: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
    }
  | {
      kind: "text";
      x: number;
      y: number;
      text: string;
      fontSize: number;
      bold?: boolean;
      color?: string;
      anchor?: "start" | "middle" | "end";
      rotateDeg?: number;
    };

const INLINE_SPREAD_RE =
  /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*)(?:\s*(?:±|\+\/-)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*([%a-zµμ°/²³]*))?(?:\s*[\[(]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*(?:,|–|-|\.\.)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*[\])]\s*([%a-zµμ°/²³]*))?$/i;

function isCellMissing(raw: string, customCodes: string[]): boolean {
  const t = raw.trim();
  if (!t) return true;
  const low = t.toLowerCase();
  return customCodes.some((c) => c.trim().toLowerCase() === low);
}

function parsePlotMetricCell(raw: string): ParsedMetricValue | null {
  const txt = raw.trim();
  if (!txt) return null;
  const m = txt.match(INLINE_SPREAD_RE);
  if (!m) return null;
  const center = Number(m[1]);
  if (!Number.isFinite(center)) return null;
  const unit = (m[2] || m[4] || m[7] || "").trim();
  if (m[3] !== undefined) {
    const spread = Math.abs(Number(m[3]));
    if (!Number.isFinite(spread)) return null;
    return {
      center,
      low: center - spread,
      high: center + spread,
      hasInlineSpread: true,
      unit,
    };
  }
  if (m[5] !== undefined && m[6] !== undefined) {
    const lo = Number(m[5]);
    const hi = Number(m[6]);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    return {
      center,
      low: Math.min(lo, hi),
      high: Math.max(lo, hi),
      hasInlineSpread: true,
      unit,
    };
  }
  return {
    center,
    hasInlineSpread: false,
    unit,
  };
}

function hexToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  const full =
    clean.length === 3
      ? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
      : clean.padEnd(6, "0").slice(0, 6);
  const num = Number.parseInt(full, 16);
  if (!Number.isFinite(num)) return [0.2, 0.25, 0.33];
  return [((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255];
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Compact geometric sans-serif vector stroke glyphs on a 0..8 X by 0..10 Y baseline grid
// Guarantees 100% font-embedded / outline-safe PDF 1.4 inclusion across pdflatex, xelatex & lualatex without Fontconfig dependencies.
const VECTOR_GLYPH_STROKES: Record<string, Array<Array<[number, number]>>> = {
  "0": [
    [
      [2, 0],
      [6, 0],
      [7.5, 2],
      [7.5, 8],
      [6, 10],
      [2, 10],
      [0.5, 8],
      [0.5, 2],
      [2, 0],
    ],
  ],
  "1": [
    [
      [2, 8],
      [4.2, 10],
      [4.2, 0],
    ],
    [
      [1.8, 0],
      [6.6, 0],
    ],
  ],
  "2": [
    [
      [1, 8],
      [2.5, 10],
      [6, 10],
      [7.5, 8.2],
      [7.5, 6.5],
      [0.8, 0],
      [7.6, 0],
    ],
  ],
  "3": [
    [
      [1, 8.5],
      [2.5, 10],
      [6, 10],
      [7.4, 8.3],
      [6, 5.4],
      [3, 5.4],
    ],
    [
      [6, 5.4],
      [7.6, 3.3],
      [7.6, 1.7],
      [6, 0],
      [2.2, 0],
      [0.8, 1.5],
    ],
  ],
  "4": [
    [
      [5.8, 0],
      [5.8, 10],
      [0.6, 3.2],
      [7.8, 3.2],
    ],
  ],
  "5": [
    [
      [7.2, 10],
      [1.4, 10],
      [1, 5.6],
      [5.8, 5.6],
      [7.4, 3.8],
      [7.4, 1.8],
      [5.8, 0],
      [2, 0],
      [0.8, 1.4],
    ],
  ],
  "6": [
    [
      [6.8, 8.8],
      [5.4, 10],
      [2.4, 10],
      [0.8, 7.6],
      [0.8, 2],
      [2.4, 0],
      [5.8, 0],
      [7.4, 2],
      [7.4, 4.2],
      [5.8, 5.8],
      [2.2, 5.8],
      [0.8, 4.2],
    ],
  ],
  "7": [
    [
      [0.8, 10],
      [7.6, 10],
      [3, 0],
    ],
  ],
  "8": [
    [
      [2.4, 5.4],
      [1, 6.8],
      [1, 8.6],
      [2.4, 10],
      [5.6, 10],
      [7, 8.6],
      [7, 6.8],
      [5.6, 5.4],
      [2.4, 5.4],
      [0.8, 3.6],
      [0.8, 1.6],
      [2.4, 0],
      [5.6, 0],
      [7.2, 1.6],
      [7.2, 3.6],
      [5.6, 5.4],
    ],
  ],
  "9": [
    [
      [7.2, 5.8],
      [5.8, 4.2],
      [2.2, 4.2],
      [0.8, 5.8],
      [0.8, 8],
      [2.2, 10],
      [5.8, 10],
      [7.2, 8],
      [7.2, 2.2],
      [5.4, 0],
      [2.4, 0],
      [1.2, 1.2],
    ],
  ],
  A: [
    [
      [0.5, 0],
      [4, 10],
      [7.5, 0],
    ],
    [
      [1.8, 3.5],
      [6.2, 3.5],
    ],
  ],
  B: [
    [
      [1, 0],
      [1, 10],
      [5.6, 10],
      [7, 8.6],
      [7, 6.6],
      [5.6, 5.2],
      [1, 5.2],
    ],
    [
      [5.6, 5.2],
      [7.2, 3.8],
      [7.2, 1.4],
      [5.6, 0],
      [1, 0],
    ],
  ],
  C: [
    [
      [7.2, 8.2],
      [5.8, 10],
      [2.4, 10],
      [0.8, 8],
      [0.8, 2],
      [2.4, 0],
      [5.8, 0],
      [7.2, 1.8],
    ],
  ],
  D: [
    [
      [1, 0],
      [1, 10],
      [5.2, 10],
      [7.2, 7.8],
      [7.2, 2.2],
      [5.2, 0],
      [1, 0],
    ],
  ],
  E: [
    [
      [7, 10],
      [1, 10],
      [1, 0],
      [7, 0],
    ],
    [
      [1, 5.2],
      [5.6, 5.2],
    ],
  ],
  F: [
    [
      [7, 10],
      [1, 10],
      [1, 0],
    ],
    [
      [1, 5.2],
      [5.6, 5.2],
    ],
  ],
  G: [
    [
      [7.2, 8.2],
      [5.8, 10],
      [2.4, 10],
      [0.8, 8],
      [0.8, 2],
      [2.4, 0],
      [6, 0],
      [7.4, 1.8],
      [7.4, 4.6],
      [4.6, 4.6],
    ],
  ],
  H: [
    [
      [1, 0],
      [1, 10],
    ],
    [
      [7, 0],
      [7, 10],
    ],
    [
      [1, 5.2],
      [7, 5.2],
    ],
  ],
  I: [
    [
      [2, 10],
      [6, 10],
    ],
    [
      [4, 10],
      [4, 0],
    ],
    [
      [2, 0],
      [6, 0],
    ],
  ],
  J: [
    [
      [6.4, 10],
      [6.4, 2],
      [4.8, 0],
      [2.2, 0],
      [1, 1.8],
    ],
  ],
  K: [
    [
      [1, 0],
      [1, 10],
    ],
    [
      [7, 10],
      [1, 4.8],
    ],
    [
      [3.2, 6.6],
      [7.2, 0],
    ],
  ],
  L: [
    [
      [1, 10],
      [1, 0],
      [7, 0],
    ],
  ],
  M: [
    [
      [0.8, 0],
      [0.8, 10],
      [4, 3.2],
      [7.2, 10],
      [7.2, 0],
    ],
  ],
  N: [
    [
      [1, 0],
      [1, 10],
      [7, 0],
      [7, 10],
    ],
  ],
  O: [
    [
      [2.4, 0],
      [5.6, 0],
      [7.4, 2.2],
      [7.4, 7.8],
      [5.6, 10],
      [2.4, 10],
      [0.6, 7.8],
      [0.6, 2.2],
      [2.4, 0],
    ],
  ],
  P: [
    [
      [1, 0],
      [1, 10],
      [5.8, 10],
      [7.2, 8.4],
      [7.2, 6.4],
      [5.8, 4.8],
      [1, 4.8],
    ],
  ],
  Q: [
    [
      [2.4, 0],
      [5.6, 0],
      [7.4, 2.2],
      [7.4, 7.8],
      [5.6, 10],
      [2.4, 10],
      [0.6, 7.8],
      [0.6, 2.2],
      [2.4, 0],
    ],
    [
      [5, 2.4],
      [7.8, -0.6],
    ],
  ],
  R: [
    [
      [1, 0],
      [1, 10],
      [5.8, 10],
      [7.2, 8.4],
      [7.2, 6.4],
      [5.8, 4.8],
      [1, 4.8],
    ],
    [
      [4.6, 4.8],
      [7.2, 0],
    ],
  ],
  S: [
    [
      [7, 8.4],
      [5.6, 10],
      [2.4, 10],
      [1, 8.6],
      [1, 6.8],
      [2.4, 5.6],
      [5.6, 4.6],
      [7.2, 3.2],
      [7.2, 1.6],
      [5.6, 0],
      [2.2, 0],
      [0.8, 1.6],
    ],
  ],
  T: [
    [
      [0.6, 10],
      [7.4, 10],
    ],
    [
      [4, 10],
      [4, 0],
    ],
  ],
  U: [
    [
      [1, 10],
      [1, 2.2],
      [2.6, 0],
      [5.4, 0],
      [7, 2.2],
      [7, 10],
    ],
  ],
  V: [
    [
      [0.6, 10],
      [4, 0],
      [7.4, 10],
    ],
  ],
  W: [
    [
      [0.4, 10],
      [2, 0],
      [4, 6.5],
      [6, 0],
      [7.6, 10],
    ],
  ],
  X: [
    [
      [0.8, 10],
      [7.2, 0],
    ],
    [
      [7.2, 10],
      [0.8, 0],
    ],
  ],
  Y: [
    [
      [0.8, 10],
      [4, 5],
      [7.2, 10],
    ],
    [
      [4, 5],
      [4, 0],
    ],
  ],
  Z: [
    [
      [0.8, 10],
      [7.2, 10],
      [0.8, 0],
      [7.2, 0],
    ],
  ],
  ".": [
    [
      [3.6, 0],
      [4.4, 0],
      [4.4, 0.9],
      [3.6, 0.9],
      [3.6, 0],
    ],
  ],
  ",": [
    [
      [4.2, 1],
      [3.8, 1],
      [4.2, 0],
      [3.2, -1.6],
    ],
  ],
  ":": [
    [
      [3.6, 5.6],
      [4.4, 5.6],
      [4.4, 6.4],
      [3.6, 6.4],
      [3.6, 5.6],
    ],
    [
      [3.6, 0.2],
      [4.4, 0.2],
      [4.4, 1],
      [3.6, 1],
      [3.6, 0.2],
    ],
  ],
  "-": [
    [
      [1.6, 4.8],
      [6.4, 4.8],
    ],
  ],
  "+": [
    [
      [1.4, 4.8],
      [6.6, 4.8],
    ],
    [
      [4, 2.2],
      [4, 7.4],
    ],
  ],
  "=": [
    [
      [1.4, 6.2],
      [6.6, 6.2],
    ],
    [
      [1.4, 3.4],
      [6.6, 3.4],
    ],
  ],
  "/": [
    [
      [1.2, -0.5],
      [6.8, 10.2],
    ],
  ],
  "(": [
    [
      [5.4, 10.4],
      [3.2, 7.6],
      [2.6, 4.6],
      [3.2, 1.6],
      [5.4, -1.2],
    ],
  ],
  ")": [
    [
      [2.6, 10.4],
      [4.8, 7.6],
      [5.4, 4.6],
      [4.8, 1.6],
      [2.6, -1.2],
    ],
  ],
  "[": [
    [
      [5.6, 10.4],
      [2.8, 10.4],
      [2.8, -1.2],
      [5.6, -1.2],
    ],
  ],
  "]": [
    [
      [2.4, 10.4],
      [5.2, 10.4],
      [5.2, -1.2],
      [2.4, -1.2],
    ],
  ],
  "%": [
    [
      [1.2, 0],
      [6.8, 10],
    ],
    [
      [1.4, 8.8],
      [2.8, 8.8],
      [2.8, 7.2],
      [1.4, 7.2],
      [1.4, 8.8],
    ],
    [
      [5.2, 2.8],
      [6.6, 2.8],
      [6.6, 1.2],
      [5.2, 1.2],
      [5.2, 2.8],
    ],
  ],
  _: [
    [
      [0.4, -1],
      [7.6, -1],
    ],
  ],
  "±": [
    [
      [1.4, 6.2],
      [6.6, 6.2],
    ],
    [
      [4, 3.8],
      [4, 8.6],
    ],
    [
      [1.4, 1.4],
      [6.6, 1.4],
    ],
  ],
  "↑": [
    [
      [4, 0],
      [4, 10],
    ],
    [
      [1.6, 7.2],
      [4, 10],
      [6.4, 7.2],
    ],
  ],
  "↓": [
    [
      [4, 10],
      [4, 0],
    ],
    [
      [1.6, 2.8],
      [4, 0],
      [6.4, 2.8],
    ],
  ],
};

function emitVectorOutlinedTextPdfOps(
  ops: string[],
  p: Extract<PlotPrimitive, { kind: "text" }>,
  pdfY: (y: number) => number,
): void {
  const [tr, tg, tb] = hexToRgb01(p.color || "#0f172a");
  const normalized = p.text.replace(/—|–/g, "-").replace(/µ|μ/g, "u");
  const scale = p.fontSize / 13.5;
  const strokeW = Math.max(0.45, (p.bold ? 1.35 : 0.95) * scale);
  const advanceOf = (ch: string) => {
    if (ch === " ") return 4.6 * scale;
    if (".,:;!'|()[]".includes(ch)) return 5.2 * scale;
    const isLower = ch >= "a" && ch <= "z";
    return (isLower ? 7.6 : 9.2) * scale;
  };
  let totalW = 0;
  for (const ch of normalized) totalW += advanceOf(ch);
  const shift = p.anchor === "middle" ? -totalW / 2 : p.anchor === "end" ? -totalW : 0;
  const baseX = p.x;
  const baseY = pdfY(p.y);
  const rot = p.rotateDeg === -90;

  ops.push("[] 0 d", `${tr.toFixed(3)} ${tg.toFixed(3)} ${tb.toFixed(3)} RG`, `${strokeW.toFixed(2)} w`);

  let cursor = shift;
  for (const ch of normalized) {
    const adv = advanceOf(ch);
    if (ch === " ") {
      cursor += adv;
      continue;
    }
    const isLower = ch >= "a" && ch <= "z";
    const glyphKey = isLower ? ch.toUpperCase() : ch;
    const strokes = VECTOR_GLYPH_STROKES[glyphKey] ?? [
      [
        [1.2, 0.5],
        [6.8, 0.5],
        [6.8, 9],
        [1.2, 9],
        [1.2, 0.5],
      ],
    ];
    const gxScale = (isLower ? 0.78 : 1) * scale;
    const gyScale = (isLower ? 0.72 : 1) * scale;

    for (const poly of strokes) {
      if (poly.length < 2) continue;
      for (let i = 0; i < poly.length; i++) {
        const lx = cursor + poly[i][0] * gxScale;
        const ly = poly[i][1] * gyScale;
        const wx = rot ? baseX - ly : baseX + lx;
        const wy = rot ? baseY + lx : baseY + ly;
        ops.push(`${wx.toFixed(2)} ${wy.toFixed(2)} ${i === 0 ? "m" : "l"}`);
      }
      ops.push("S");
    }
    cursor += adv;
  }
}

function estimateWinAnsiWidthPt(text: string, fontSize: number): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ("il.,:;|!' ".includes(ch)) units += 0.28;
    else if ("mwMW@%".includes(ch)) units += 0.78;
    else if (ch >= "A" && ch <= "Z") units += 0.64;
    else if (ch.charCodeAt(0) > 127) units += 0.65;
    else units += 0.53;
  }
  return units * fontSize;
}

function computeNiceTicks(
  minVal: number,
  maxVal: number,
  targetCount = 5,
): {
  axisMin: number;
  axisMax: number;
  ticks: number[];
} {
  let lo = minVal;
  let hi = maxVal;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return { axisMin: 0, axisMax: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  }
  if (Math.abs(hi - lo) < 1e-12) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.1;
    lo -= pad;
    hi += pad;
  } else {
    const pad = (hi - lo) * 0.06;
    lo -= pad;
    hi += pad;
  }
  const rawStep = (hi - lo) / Math.max(2, targetCount - 1);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const residual = rawStep / mag;
  const niceMult = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10;
  const step = niceMult * mag;
  const axisMin = Math.floor(lo / step) * step;
  const axisMax = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let t = axisMin; t <= axisMax + step * 0.001 && ticks.length < 16; t += step) {
    ticks.push(Number(t.toPrecision(10)));
  }
  return { axisMin, axisMax, ticks };
}

function formatTickValue(v: number): string {
  if (Math.abs(v) < 1e-12) return "0";
  if (Math.abs(v) >= 10000 || (Math.abs(v) > 0 && Math.abs(v) < 0.001)) {
    return v.toExponential(1);
  }
  return Number(v.toFixed(4)).toString();
}

function renderPrimitivesToSvg(widthPt: number, heightPt: number, primitives: PlotPrimitive[]): string {
  const lines: string[] = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${widthPt}pt" height="${heightPt}pt" viewBox="0 0 ${widthPt} ${heightPt}">`,
    `  <style>text { font-family: Arial, Helvetica, sans-serif; }</style>`,
  ];
  for (const p of primitives) {
    if (p.kind === "rect") {
      lines.push(
        `  <rect x="${p.x.toFixed(2)}" y="${p.y.toFixed(2)}" width="${p.w.toFixed(2)}" height="${p.h.toFixed(2)}" fill="${p.fill || "none"}" stroke="${p.stroke || "none"}" stroke-width="${(p.strokeWidth ?? 1).toFixed(2)}" />`,
      );
    } else if (p.kind === "line") {
      const dash = p.dashed ? ` stroke-dasharray="3,3"` : "";
      const op = p.opacity !== undefined ? ` stroke-opacity="${p.opacity.toFixed(2)}"` : "";
      lines.push(
        `  <line x1="${p.x1.toFixed(2)}" y1="${p.y1.toFixed(2)}" x2="${p.x2.toFixed(2)}" y2="${p.y2.toFixed(2)}" stroke="${p.stroke}" stroke-width="${(p.strokeWidth ?? 1).toFixed(2)}"${dash}${op} />`,
      );
    } else if (p.kind === "polyline") {
      const pts = p.points.map((pt) => `${pt.x.toFixed(2)},${pt.y.toFixed(2)}`).join(" ");
      lines.push(
        `  <polyline fill="none" points="${pts}" stroke="${p.stroke}" stroke-width="${(p.strokeWidth ?? 1.5).toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" />`,
      );
    } else if (p.kind === "circle") {
      lines.push(
        `  <circle cx="${p.cx.toFixed(2)}" cy="${p.cy.toFixed(2)}" r="${p.r.toFixed(2)}" fill="${p.fill || "none"}" stroke="${p.stroke || "none"}" stroke-width="${(p.strokeWidth ?? 1.2).toFixed(2)}" />`,
      );
    } else if (p.kind === "text") {
      const anchor = p.anchor || "start";
      const weight = p.bold ? ` font-weight="700"` : "";
      const rot = p.rotateDeg
        ? ` transform="rotate(${p.rotateDeg} ${p.x.toFixed(2)} ${p.y.toFixed(2)})"`
        : "";
      lines.push(
        `  <text x="${p.x.toFixed(2)}" y="${p.y.toFixed(2)}" font-size="${p.fontSize}" fill="${p.color || "#0f172a"}" text-anchor="${anchor}"${weight}${rot}>${escapeXml(p.text)}</text>`,
      );
    }
  }
  lines.push(`</svg>`, "");
  return lines.join("\n");
}

function renderPrimitivesToVectorPdf(widthPt: number, heightPt: number, primitives: PlotPrimitive[]): Buffer {
  const ops: string[] = ["q", "1 J 1 j"];
  const pdfY = (y: number) => heightPt - y;

  for (const p of primitives) {
    if (p.kind === "rect") {
      const yBottom = pdfY(p.y + p.h);
      if (p.fill && p.fill !== "none" && p.stroke && p.stroke !== "none") {
        const [fr, fg, fb] = hexToRgb01(p.fill);
        const [sr, sg, sb] = hexToRgb01(p.stroke);
        ops.push(
          `${fr.toFixed(3)} ${fg.toFixed(3)} ${fb.toFixed(3)} rg`,
          `${sr.toFixed(3)} ${sg.toFixed(3)} ${sb.toFixed(3)} RG`,
          `${(p.strokeWidth ?? 1).toFixed(2)} w`,
          `${p.x.toFixed(2)} ${yBottom.toFixed(2)} ${p.w.toFixed(2)} ${p.h.toFixed(2)} re B`,
        );
      } else if (p.fill && p.fill !== "none") {
        const [fr, fg, fb] = hexToRgb01(p.fill);
        ops.push(
          `${fr.toFixed(3)} ${fg.toFixed(3)} ${fb.toFixed(3)} rg`,
          `${p.x.toFixed(2)} ${yBottom.toFixed(2)} ${p.w.toFixed(2)} ${p.h.toFixed(2)} re f`,
        );
      } else if (p.stroke && p.stroke !== "none") {
        const [sr, sg, sb] = hexToRgb01(p.stroke);
        ops.push(
          `${sr.toFixed(3)} ${sg.toFixed(3)} ${sb.toFixed(3)} RG`,
          `${(p.strokeWidth ?? 1).toFixed(2)} w`,
          `${p.x.toFixed(2)} ${yBottom.toFixed(2)} ${p.w.toFixed(2)} ${p.h.toFixed(2)} re S`,
        );
      }
    } else if (p.kind === "line") {
      const [sr, sg, sb] = hexToRgb01(p.stroke);
      ops.push(
        p.dashed ? "[3 3] 0 d" : "[] 0 d",
        `${sr.toFixed(3)} ${sg.toFixed(3)} ${sb.toFixed(3)} RG`,
        `${(p.strokeWidth ?? 1).toFixed(2)} w`,
        `${p.x1.toFixed(2)} ${pdfY(p.y1).toFixed(2)} m ${p.x2.toFixed(2)} ${pdfY(p.y2).toFixed(2)} l S`,
      );
    } else if (p.kind === "polyline" && p.points.length >= 2) {
      const [sr, sg, sb] = hexToRgb01(p.stroke);
      ops.push(
        "[] 0 d",
        `${sr.toFixed(3)} ${sg.toFixed(3)} ${sb.toFixed(3)} RG`,
        `${(p.strokeWidth ?? 1.5).toFixed(2)} w`,
        `${p.points[0].x.toFixed(2)} ${pdfY(p.points[0].y).toFixed(2)} m`,
        ...p.points.slice(1).map((pt) => `${pt.x.toFixed(2)} ${pdfY(pt.y).toFixed(2)} l`),
        "S",
      );
    } else if (p.kind === "circle") {
      const k = 0.55228475 * p.r;
      const cx = p.cx;
      const cy = pdfY(p.cy);
      const r = p.r;
      const hasFill = Boolean(p.fill && p.fill !== "none");
      const hasStroke = Boolean(p.stroke && p.stroke !== "none");
      if (!hasFill && !hasStroke) continue;
      ops.push("[] 0 d");
      if (hasFill) {
        const [fr, fg, fb] = hexToRgb01(p.fill!);
        ops.push(`${fr.toFixed(3)} ${fg.toFixed(3)} ${fb.toFixed(3)} rg`);
      }
      if (hasStroke) {
        const [sr, sg, sb] = hexToRgb01(p.stroke!);
        ops.push(
          `${sr.toFixed(3)} ${sg.toFixed(3)} ${sb.toFixed(3)} RG`,
          `${(p.strokeWidth ?? 1.2).toFixed(2)} w`,
        );
      }
      ops.push(
        `${(cx + r).toFixed(2)} ${cy.toFixed(2)} m`,
        `${(cx + r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx + k).toFixed(2)} ${(cy + r).toFixed(2)} ${cx.toFixed(2)} ${(cy + r).toFixed(2)} c`,
        `${(cx - k).toFixed(2)} ${(cy + r).toFixed(2)} ${(cx - r).toFixed(2)} ${(cy + k).toFixed(2)} ${(cx - r).toFixed(2)} ${cy.toFixed(2)} c`,
        `${(cx - r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx - k).toFixed(2)} ${(cy - r).toFixed(2)} ${cx.toFixed(2)} ${(cy - r).toFixed(2)} c`,
        `${(cx + k).toFixed(2)} ${(cy - r).toFixed(2)} ${(cx + r).toFixed(2)} ${(cy - k).toFixed(2)} ${(cx + r).toFixed(2)} ${cy.toFixed(2)} c`,
        hasFill && hasStroke ? "B" : hasFill ? "f" : "S",
      );
    } else if (p.kind === "text") {
      emitVectorOutlinedTextPdfOps(ops, p, pdfY);
    }
  }
  ops.push("Q");
  const contentStream = Buffer.from(ops.join("\n") + "\n", "latin1");

  const chunks: Buffer[] = [];
  let offset = 0;
  const pushAscii = (s: string) => {
    const b = Buffer.from(s, "latin1");
    chunks.push(b);
    offset += b.length;
  };
  const objOffsets: number[] = [0];

  pushAscii("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");

  const addObj = (id: number, body: string | Buffer) => {
    objOffsets[id] = offset;
    pushAscii(`${id} 0 obj\n`);
    if (typeof body === "string") {
      pushAscii(body);
    } else {
      chunks.push(body);
      offset += body.length;
    }
    pushAscii("\nendobj\n");
  };

  addObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  addObj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  addObj(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${widthPt} ${heightPt}] /Resources << >> /Contents 4 0 R >>`,
  );

  objOffsets[4] = offset;
  pushAscii(`4 0 obj\n<< /Length ${contentStream.length} >>\nstream\n`);
  chunks.push(contentStream);
  offset += contentStream.length;
  pushAscii("endstream\nendobj\n");

  const xrefOffset = offset;
  pushAscii("xref\n0 5\n0000000000 65535 f \n");
  for (let id = 1; id <= 4; id++) {
    pushAscii(String(objOffsets[id]).padStart(10, "0") + " 00000 n \n");
  }
  pushAscii(`trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

function buildStandalonePlotScript(specRelPath: string, spec: ReproduciblePlotSpec): string {
  return [
    "#!/usr/bin/env node",
    `// Reproducible scientific plot regeneration script (${spec.figureBaseName})`,
    `// Spec: ${specRelPath} | Plot type: ${spec.plotType}`,
    'import path from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    "",
    "const here = path.dirname(fileURLToPath(import.meta.url));",
    "const paperDir = path.resolve(here, " +
      JSON.stringify(path.posix.relative(spec.subDir || "figures", ".").replace(/\\/g, "/") || "..") +
      ");",
    `const specRelPath = ${JSON.stringify(specRelPath)};`,
    "",
    "export async function regenerate(appDistRoot) {",
    '  const modPath = path.resolve(appDistRoot || process.cwd(), "dist/ui/reproduciblePlots.js");',
    "  const { redrawSavedPlot } = await import(pathToFileURL(modPath).href);",
    "  return redrawSavedPlot({ paperDir, specRelPath });",
    "}",
    "",
    "if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {",
    "  regenerate(process.env.PAPER_ASSISTANT_ROOT).then((res) => {",
    '    console.log("Regenerated:", res.svgRelPath, res.pdfRelPath);',
    "  });",
    "}",
    "",
  ].join("\n");
}

function detectSummaryOnlyDataset(params: {
  headers: string[];
  rows: string[][];
  xIdx: number;
  yIdx: number;
  dictCols?: Record<string, { fieldType?: string }>;
}): { isSummaryOnly: boolean; reason?: string } {
  const xHeader = params.headers[params.xIdx] || "";
  const yHeader = params.headers[params.yIdx] || "";

  if (params.dictCols?.[yHeader]?.fieldType === "uncertainty") {
    return {
      isSummaryOnly: true,
      reason: `列 "${yHeader}" 在数据字典中为汇总误差字段 (uncertainty)`,
    };
  }

  // Check if any cell in yCol or xCol embeds ± or [low, high] summary spread
  for (const r of params.rows) {
    const yp = parsePlotMetricCell(r[params.yIdx] || "");
    const xp = parsePlotMetricCell(r[params.xIdx] || "");
    if (yp?.hasInlineSpread || xp?.hasInlineSpread) {
      return {
        isSummaryOnly: true,
        reason: `检测到单元格含汇总统计区间或 "±" 误差表示`,
      };
    }
  }

  // Check if headers declare summary aggregations (Mean/SD/SE/CI) with <= 1 row per method/category
  const summaryHeaderRe =
    /\b(?:mean|avg|average|median|std|sd|se|sem|ci95|95%?\s*ci|iqr)\b|均值|平均|标准差|标准误|中位数/i;
  const hasSummaryCol = params.headers.some((h) => summaryHeaderRe.test(h));
  const firstColVals = params.rows.map((r) => (r[0] || "").trim()).filter(Boolean);
  const allFirstUnique = firstColVals.length > 0 && new Set(firstColVals).size === params.rows.length;
  if (hasSummaryCol && allFirstUnique) {
    return {
      isSummaryOnly: true,
      reason: `表头包含汇总统计列且每组/方法仅有单行汇总数值（无逐样本原始观测行）`,
    };
  }
  if ((summaryHeaderRe.test(yHeader) || summaryHeaderRe.test(xHeader)) && allFirstUnique) {
    return {
      isSummaryOnly: true,
      reason: `指标列 "${yHeader}" 为汇总统计量且无逐样本原始观测行`,
    };
  }

  return { isSummaryOnly: false };
}

export function generateReproduciblePlot(params: {
  paperDir: string;
  codeDir?: string;
  scope?: "paper" | "code";
  fileRelPath?: string;
  rawDataText?: string;
  datasetKey?: string;
  expectedSourceVersion?: string;
  plotType: ReproduciblePlotType;
  figureBaseName?: string;
  subDir?: string;
  xCol?: string;
  yCol?: string;
  groupCol?: string;
  pairCol?: string;
  errCol?: string;
  lowCol?: string;
  highCol?: string;
  title?: string;
  xLabel?: string;
  yLabel?: string;
  caption?: string;
  label?: string;
  uncertaintyNote?: string;
  widthPt?: number;
  heightPt?: number;
  lockedSeriesColors?: Record<string, string>;
  previewOnly?: boolean;
  allowOverwrite?: boolean;
}) {
  if (params.fileRelPath && params.rawDataText?.trim()) {
    throw new AppError(400, "请只指定一种数据来源（数据文件或粘贴文本）");
  }

  let rawText = params.rawDataText ?? "";
  let boundSource: BoundDatasetSource | undefined;

  if (params.fileRelPath) {
    const scope = params.scope === "code" ? "code" : "paper";
    const base = scope === "code" ? params.codeDir : params.paperDir;
    if (!base || !existsSync(base)) {
      throw new AppError(404, "未找到关联代码目录或论文目录");
    }
    const abs = resolveUnder(base, params.fileRelPath);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new AppError(404, `未找到数据文件 ${params.fileRelPath}`);
    }
    if (statSync(abs).size > MAX_TABULAR_FILE_BYTES) {
      throw new AppError(413, "数据文件超过 4 MiB 上限");
    }
    const bytes = readFileSync(abs);
    rawText = bytes.toString("utf8");
    const sourceVersion = versionOf(bytes);
    if (params.expectedSourceVersion && params.expectedSourceVersion !== sourceVersion) {
      throw new AppError(409, "数据文件版本已更新，请重新核对后再生成图表");
    }
    const relNorm = params.fileRelPath.replace(/\\/g, "/");
    boundSource = {
      scope,
      fileRelPath: relNorm,
      sourceVersion,
      datasetKey: params.datasetKey?.trim() || `${scope}:${relNorm}`,
    };
  } else if (!rawText.trim()) {
    throw new AppError(400, "请提供数据文件或实验数据内容");
  }

  const datasetKey = boundSource?.datasetKey ?? (params.datasetKey?.trim() || "paste:plot");
  const parsed = parseStructuredTabularWithLines(rawText);
  const headers = parsed.headers;
  const rows = parsed.rows.map((r) => r.cells);
  if (rows.length < 2 && params.plotType !== "interval") {
    throw new AppError(422, "科研绘图至少需要 2 行数据记录");
  }

  const savedDict = loadSavedDatasetDictionary(params.paperDir, datasetKey);
  const dictInspection = inspectDatasetWithDictionary({
    paperDir: params.paperDir,
    codeDir: params.codeDir,
    scope: boundSource?.scope ?? "paper",
    fileRelPath: boundSource?.fileRelPath,
    rawDataText: boundSource ? undefined : rawText,
    datasetKey,
  });

  // Auto-resolve columns from explicit params or data dictionary roles
  const findRoleCol = (role: string) => dictInspection.columns.find((c) => c.role === role)?.name;
  const metricCols = dictInspection.columns
    .filter((c) => c.fieldType === "metric" || c.fieldType === "uncertainty")
    .map((c) => c.name);

  let groupCol = params.groupCol?.trim() || findRoleCol("group") || undefined;
  let pairCol = params.pairCol?.trim() || findRoleCol("pair_id") || undefined;
  let xCol = params.xCol?.trim() || "";
  let yCol = params.yCol?.trim() || "";

  if (params.plotType === "paired_dot_line") {
    if (!groupCol) groupCol = headers[1] && metricCols[0] !== headers[1] ? headers[1] : headers[0];
    if (!pairCol) pairCol = findRoleCol("pair_id") || headers[0];
    xCol = xCol || groupCol || headers[0];
    yCol = yCol || metricCols.find((m) => m !== xCol && m !== pairCol) || headers[headers.length - 1];
  } else if (params.plotType === "scatter") {
    xCol = xCol || metricCols[0] || headers[0];
    yCol = yCol || metricCols.find((m) => m !== xCol) || headers[Math.min(1, headers.length - 1)];
  } else {
    xCol = xCol || findRoleCol("row_label") || headers[0];
    yCol = yCol || metricCols.find((m) => m !== xCol) || headers[Math.min(1, headers.length - 1)];
  }

  const xIdx = headers.indexOf(xCol);
  const yIdx = headers.indexOf(yCol);
  if (xIdx < 0) throw new AppError(400, `未找到 X 轴列 "${xCol}"`);
  if (yIdx < 0) throw new AppError(400, `未找到 Y 轴列 "${yCol}"`);
  const groupIdx = groupCol ? headers.indexOf(groupCol) : -1;
  if (groupCol && groupIdx < 0) throw new AppError(400, `未找到分组列 "${groupCol}"`);
  const pairIdx = pairCol ? headers.indexOf(pairCol) : -1;
  if (pairCol && pairIdx < 0) throw new AppError(400, `未找到配对 ID 列 "${pairCol}"`);
  const errIdx = params.errCol ? headers.indexOf(params.errCol) : -1;
  if (params.errCol && errIdx < 0) throw new AppError(400, `未找到误差列 "${params.errCol}"`);
  const lowIdx = params.lowCol ? headers.indexOf(params.lowCol) : -1;
  const highIdx = params.highCol ? headers.indexOf(params.highCol) : -1;

  // Guard 1: Summary-only dataset MUST NOT fabricate raw scatter or paired points
  if (params.plotType === "scatter" || params.plotType === "paired_dot_line") {
    const sumCheck = detectSummaryOnlyDataset({
      headers,
      rows,
      xIdx,
      yIdx,
      dictCols: savedDict?.columns,
    });
    if (sumCheck.isSummaryOnly) {
      throw new AppError(
        422,
        `当前数据仅含汇总统计量（${sumCheck.reason}），禁止生成虚构原始散点；请改用「区间/误差图 (interval)」或导入逐样本原始观测记录`,
      );
    }
  }

  const missingCodesFor = (colIdx: number) =>
    savedDict?.columns?.[headers[colIdx]]?.missingCodes ?? DEFAULT_MISSING_CODES;

  const warnings: string[] = [];
  const widthPt = Math.min(720, Math.max(220, Math.round(params.widthPt ?? 360)));
  const heightPt = Math.min(560, Math.max(180, Math.round(params.heightPt ?? 250)));

  const padLeft = 58;
  const padRight = 24;
  const padTop = params.title ? 34 : 20;
  const padBottom = 46;
  const plotW = widthPt - padLeft - padRight;
  const plotH = heightPt - padTop - padBottom;

  const seriesColorMap = new Map<string, string>();
  const lockedSeriesColors: Record<string, string> = { ...(params.lockedSeriesColors ?? {}) };
  let paletteCursor = 0;
  const colorForSeries = (seriesName: string): string => {
    const key = seriesName || "Default";
    if (seriesColorMap.has(key)) return seriesColorMap.get(key)!;
    if (lockedSeriesColors[key]) {
      seriesColorMap.set(key, lockedSeriesColors[key]);
      return lockedSeriesColors[key];
    }
    const chosen = OKABE_ITO_SERIES_PALETTE[paletteCursor % OKABE_ITO_SERIES_PALETTE.length];
    paletteCursor++;
    seriesColorMap.set(key, chosen);
    lockedSeriesColors[key] = chosen;
    return chosen;
  };

  const primitives: PlotPrimitive[] = [
    { kind: "rect", x: 0, y: 0, w: widthPt, h: heightPt, fill: "#ffffff" },
  ];

  let pairingDiagnostics:
    | {
        completePairs: number;
        unpairedCount: number;
        incompletePairs: Array<{ pairId: string; presentGroups: string[]; missingGroups: string[] }>;
      }
    | undefined;

  let plottedCount = 0;
  const yColSpec = dictInspection.columns.find((c) => c.name === yCol);
  const yUnitSuffix = yColSpec?.unit ? ` (${yColSpec.unit})` : "";
  const xColSpec = dictInspection.columns.find((c) => c.name === xCol);
  const xUnitSuffix = xColSpec?.unit ? ` (${xColSpec.unit})` : "";

  if (params.plotType === "paired_dot_line") {
    if (pairIdx < 0 || groupIdx < 0 || pairIdx === groupIdx) {
      throw new AppError(
        422,
        "配对点线图需要指定不同的「配对样本 ID 列 (pairCol)」与「实验分组列 (groupCol)」，禁止从未配对汇总数生成连线",
      );
    }
    const groupsOrdered: string[] = [];
    const byPair = new Map<string, Map<string, number>>();
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      const pid = (r[pairIdx] || "").trim();
      const grp = (r[groupIdx] || "").trim();
      const rawY = r[yIdx] || "";
      if (!pid || !grp) continue;
      if (!groupsOrdered.includes(grp)) groupsOrdered.push(grp);
      if (isCellMissing(rawY, missingCodesFor(yIdx))) {
        if (!byPair.has(pid)) byPair.set(pid, new Map());
        continue;
      }
      const py = parsePlotMetricCell(rawY);
      if (!py) {
        warnings.push(`第 ${ri + 2} 行 "${rawY}" 无法解析为数值，已跳过`);
        continue;
      }
      if (!byPair.has(pid)) byPair.set(pid, new Map());
      byPair.get(pid)!.set(grp, py.center);
    }

    if (groupsOrdered.length < 2) {
      throw new AppError(422, "配对点线图至少需要 2 个不同的实验分组");
    }
    const allY: number[] = [];
    let completePairs = 0;
    let unpairedCount = 0;
    const incompletePairs: Array<{ pairId: string; presentGroups: string[]; missingGroups: string[] }> = [];

    for (const [pid, gmap] of byPair.entries()) {
      for (const v of gmap.values()) allY.push(v);
      const present = groupsOrdered.filter((g) => gmap.has(g));
      const missing = groupsOrdered.filter((g) => !gmap.has(g));
      if (missing.length === 0) {
        completePairs++;
      } else {
        unpairedCount += present.length;
        incompletePairs.push({ pairId: pid, presentGroups: present, missingGroups: missing });
      }
    }

    if (completePairs === 0) {
      throw new AppError(
        422,
        "未检测到任何跨分组的完整配对样本记录（仅含单次或汇总记录），禁止生成虚构配对点线图",
      );
    }
    if (incompletePairs.length > 0) {
      warnings.push(
        `检测到 ${incompletePairs.length} 组配对缺项（${incompletePairs
          .slice(0, 5)
          .map((g) => `${g.pairId} 缺少 ${g.missingGroups.join("/")}`)
          .join(
            "；",
          )}）：完整配对 n=${completePairs}，未配对观测 n=${unpairedCount}（未配对点以空心圆标示，未绘制虚构连线）`,
      );
    }
    pairingDiagnostics = { completePairs, unpairedCount, incompletePairs };

    const yAxis = computeNiceTicks(Math.min(...allY), Math.max(...allY));
    const mapY = (v: number) =>
      padTop + plotH - ((v - yAxis.axisMin) / (yAxis.axisMax - yAxis.axisMin)) * plotH;
    const mapGroupX = (gi: number) =>
      padLeft + (groupsOrdered.length === 1 ? plotW / 2 : ((gi + 0.5) / groupsOrdered.length) * plotW);

    // Draw grid + axes
    for (const tick of yAxis.ticks) {
      const ty = mapY(tick);
      primitives.push(
        {
          kind: "line",
          x1: padLeft,
          y1: ty,
          x2: padLeft + plotW,
          y2: ty,
          stroke: "#e2e8f0",
          strokeWidth: 0.7,
          dashed: true,
        },
        { kind: "line", x1: padLeft - 4, y1: ty, x2: padLeft, y2: ty, stroke: "#334155", strokeWidth: 1 },
        {
          kind: "text",
          x: padLeft - 7,
          y: ty + 3,
          text: formatTickValue(tick),
          fontSize: 8.5,
          anchor: "end",
          color: "#334155",
        },
      );
    }
    primitives.push(
      {
        kind: "line",
        x1: padLeft,
        y1: padTop,
        x2: padLeft,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
      {
        kind: "line",
        x1: padLeft,
        y1: padTop + plotH,
        x2: padLeft + plotW,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
    );

    groupsOrdered.forEach((grp, gi) => {
      const gx = mapGroupX(gi);
      colorForSeries(grp);
      primitives.push(
        {
          kind: "line",
          x1: gx,
          y1: padTop + plotH,
          x2: gx,
          y2: padTop + plotH + 4,
          stroke: "#334155",
          strokeWidth: 1,
        },
        {
          kind: "text",
          x: gx,
          y: padTop + plotH + 15,
          text: grp,
          fontSize: 9,
          anchor: "middle",
          color: "#0f172a",
        },
      );
    });

    // Draw connecting lines for complete pairs first
    for (const [, gmap] of byPair.entries()) {
      const isComplete = groupsOrdered.every((g) => gmap.has(g));
      if (!isComplete) continue;
      const pts = groupsOrdered.map((g, gi) => ({ x: mapGroupX(gi), y: mapY(gmap.get(g)!) }));
      primitives.push({ kind: "polyline", points: pts, stroke: "#94a3b8", strokeWidth: 1.1 });
    }

    // Draw dots (filled for complete pairs, hollow for unpaired observations)
    for (const [, gmap] of byPair.entries()) {
      const isComplete = groupsOrdered.every((g) => gmap.has(g));
      groupsOrdered.forEach((grp, gi) => {
        if (!gmap.has(grp)) return;
        const col = colorForSeries(grp);
        plottedCount++;
        primitives.push({
          kind: "circle",
          cx: mapGroupX(gi),
          cy: mapY(gmap.get(grp)!),
          r: 3.4,
          fill: isComplete ? col : "#ffffff",
          stroke: col,
          strokeWidth: 1.4,
        });
      });
    }
  } else if (params.plotType === "scatter") {
    const pts: Array<{ x: number; y: number; series: string }> = [];
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      const rawX = r[xIdx] || "";
      const rawY = r[yIdx] || "";
      if (isCellMissing(rawX, missingCodesFor(xIdx)) || isCellMissing(rawY, missingCodesFor(yIdx))) continue;
      const px = parsePlotMetricCell(rawX);
      const py = parsePlotMetricCell(rawY);
      if (!px || !py) {
        warnings.push(`第 ${ri + 2} 行包含非数值坐标 (${rawX}, ${rawY})，已跳过`);
        continue;
      }
      const series = groupIdx >= 0 ? (r[groupIdx] || "Series 1").trim() || "Series 1" : yCol;
      pts.push({ x: px.center, y: py.center, series });
    }
    if (pts.length < 2) {
      throw new AppError(422, "有效散点数量不足 2 个，请检查 X/Y 数值列");
    }
    plottedCount = pts.length;
    const xAxis = computeNiceTicks(Math.min(...pts.map((p) => p.x)), Math.max(...pts.map((p) => p.x)));
    const yAxis = computeNiceTicks(Math.min(...pts.map((p) => p.y)), Math.max(...pts.map((p) => p.y)));
    const mapX = (v: number) => padLeft + ((v - xAxis.axisMin) / (xAxis.axisMax - xAxis.axisMin)) * plotW;
    const mapY = (v: number) =>
      padTop + plotH - ((v - yAxis.axisMin) / (yAxis.axisMax - yAxis.axisMin)) * plotH;

    for (const tick of yAxis.ticks) {
      const ty = mapY(tick);
      primitives.push(
        {
          kind: "line",
          x1: padLeft,
          y1: ty,
          x2: padLeft + plotW,
          y2: ty,
          stroke: "#e2e8f0",
          strokeWidth: 0.7,
          dashed: true,
        },
        { kind: "line", x1: padLeft - 4, y1: ty, x2: padLeft, y2: ty, stroke: "#334155", strokeWidth: 1 },
        {
          kind: "text",
          x: padLeft - 7,
          y: ty + 3,
          text: formatTickValue(tick),
          fontSize: 8.5,
          anchor: "end",
          color: "#334155",
        },
      );
    }
    for (const tick of xAxis.ticks) {
      const tx = mapX(tick);
      primitives.push(
        { kind: "line", x1: tx, y1: padTop, x2: tx, y2: padTop + plotH, stroke: "#f1f5f9", strokeWidth: 0.7 },
        {
          kind: "line",
          x1: tx,
          y1: padTop + plotH,
          x2: tx,
          y2: padTop + plotH + 4,
          stroke: "#334155",
          strokeWidth: 1,
        },
        {
          kind: "text",
          x: tx,
          y: padTop + plotH + 15,
          text: formatTickValue(tick),
          fontSize: 8.5,
          anchor: "middle",
          color: "#334155",
        },
      );
    }
    primitives.push(
      {
        kind: "line",
        x1: padLeft,
        y1: padTop,
        x2: padLeft,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
      {
        kind: "line",
        x1: padLeft,
        y1: padTop + plotH,
        x2: padLeft + plotW,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
    );
    for (const pt of pts) {
      const col = colorForSeries(pt.series);
      primitives.push({
        kind: "circle",
        cx: mapX(pt.x),
        cy: mapY(pt.y),
        r: 3.3,
        fill: col,
        stroke: "#ffffff",
        strokeWidth: 0.7,
      });
    }
  } else {
    // "line" or "interval"
    interface SeriesPoint {
      xRaw: string;
      xNum: number | null;
      y: number;
      low?: number;
      high?: number;
      series: string;
    }
    const items: SeriesPoint[] = [];
    let hasAnyErrorBar = false;

    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri];
      const rawX = (r[xIdx] || "").trim();
      const rawY = r[yIdx] || "";
      if (!rawX || isCellMissing(rawY, missingCodesFor(yIdx))) continue;
      const py = parsePlotMetricCell(rawY);
      if (!py) {
        warnings.push(`第 ${ri + 2} 行 "${rawY}" 无法解析为数值，已跳过`);
        continue;
      }
      let low = py.low;
      let high = py.high;
      if (errIdx >= 0 && !isCellMissing(r[errIdx] || "", missingCodesFor(errIdx))) {
        const pe = parsePlotMetricCell(r[errIdx] || "");
        if (pe) {
          low = py.center - Math.abs(pe.center);
          high = py.center + Math.abs(pe.center);
        }
      }
      if (lowIdx >= 0 && highIdx >= 0) {
        const plo = parsePlotMetricCell(r[lowIdx] || "");
        const phi = parsePlotMetricCell(r[highIdx] || "");
        if (plo && phi) {
          low = Math.min(plo.center, phi.center);
          high = Math.max(plo.center, phi.center);
        }
      }
      if (low !== undefined && high !== undefined) hasAnyErrorBar = true;
      const px = parsePlotMetricCell(rawX);
      const series = groupIdx >= 0 ? (r[groupIdx] || yCol).trim() || yCol : yCol;
      items.push({
        xRaw: rawX,
        xNum: px && !px.hasInlineSpread && !/^[+-]?0\d+$/.test(rawX) ? px.center : null,
        y: py.center,
        low,
        high,
        series,
      });
    }

    if (!items.length) {
      throw new AppError(422, "没有可绘制的有效数值行");
    }
    plottedCount = items.length;

    if (
      params.plotType === "interval" &&
      hasAnyErrorBar &&
      (!yColSpec || yColSpec.uncertaintyKind === "none" || yColSpec.uncertaintyKind === "unspecified") &&
      !params.uncertaintyNote?.trim()
    ) {
      warnings.push("误差棒类型尚未确认，请在数据字典或图注中标明误差定义（如 Mean ± SD、SE 或 95% CI）");
    }

    const allNumericX = params.plotType === "line" && items.every((it) => it.xNum !== null);
    const yCandidates = items.flatMap((it) =>
      it.low !== undefined && it.high !== undefined ? [it.y, it.low, it.high] : [it.y],
    );
    const yAxis = computeNiceTicks(Math.min(...yCandidates), Math.max(...yCandidates));
    const mapY = (v: number) =>
      padTop + plotH - ((v - yAxis.axisMin) / (yAxis.axisMax - yAxis.axisMin)) * plotH;

    for (const tick of yAxis.ticks) {
      const ty = mapY(tick);
      primitives.push(
        {
          kind: "line",
          x1: padLeft,
          y1: ty,
          x2: padLeft + plotW,
          y2: ty,
          stroke: "#e2e8f0",
          strokeWidth: 0.7,
          dashed: true,
        },
        { kind: "line", x1: padLeft - 4, y1: ty, x2: padLeft, y2: ty, stroke: "#334155", strokeWidth: 1 },
        {
          kind: "text",
          x: padLeft - 7,
          y: ty + 3,
          text: formatTickValue(tick),
          fontSize: 8.5,
          anchor: "end",
          color: "#334155",
        },
      );
    }
    primitives.push(
      {
        kind: "line",
        x1: padLeft,
        y1: padTop,
        x2: padLeft,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
      {
        kind: "line",
        x1: padLeft,
        y1: padTop + plotH,
        x2: padLeft + plotW,
        y2: padTop + plotH,
        stroke: "#1e293b",
        strokeWidth: 1.1,
      },
    );

    const categories: string[] = [];
    for (const it of items) {
      if (!categories.includes(it.xRaw)) categories.push(it.xRaw);
    }

    let mapItemX: (it: SeriesPoint, sIdx: number, totalSeries: number) => number;
    if (allNumericX) {
      const xAxis = computeNiceTicks(
        Math.min(...items.map((it) => it.xNum!)),
        Math.max(...items.map((it) => it.xNum!)),
      );
      for (const tick of xAxis.ticks) {
        const tx = padLeft + ((tick - xAxis.axisMin) / (xAxis.axisMax - xAxis.axisMin)) * plotW;
        primitives.push(
          {
            kind: "line",
            x1: tx,
            y1: padTop + plotH,
            x2: tx,
            y2: padTop + plotH + 4,
            stroke: "#334155",
            strokeWidth: 1,
          },
          {
            kind: "text",
            x: tx,
            y: padTop + plotH + 15,
            text: formatTickValue(tick),
            fontSize: 8.5,
            anchor: "middle",
            color: "#334155",
          },
        );
      }
      mapItemX = (it) => padLeft + ((it.xNum! - xAxis.axisMin) / (xAxis.axisMax - xAxis.axisMin)) * plotW;
    } else {
      categories.forEach((cat, ci) => {
        const cx = padLeft + ((ci + 0.5) / categories.length) * plotW;
        primitives.push(
          {
            kind: "line",
            x1: cx,
            y1: padTop + plotH,
            x2: cx,
            y2: padTop + plotH + 4,
            stroke: "#334155",
            strokeWidth: 1,
          },
          {
            kind: "text",
            x: cx,
            y: padTop + plotH + 15,
            text: cat.slice(0, 18),
            fontSize: 8.5,
            anchor: "middle",
            color: "#0f172a",
          },
        );
      });
      mapItemX = (it, sIdx, totalSeries) => {
        const ci = Math.max(0, categories.indexOf(it.xRaw));
        const base = padLeft + ((ci + 0.5) / categories.length) * plotW;
        if (totalSeries <= 1) return base;
        const step = Math.min(12, ((plotW / categories.length) * 0.5) / totalSeries);
        return base + (sIdx - (totalSeries - 1) / 2) * step;
      };
    }

    const seriesNames: string[] = [];
    for (const it of items) {
      if (!seriesNames.includes(it.series)) seriesNames.push(it.series);
    }

    seriesNames.forEach((sName, sIdx) => {
      const col = colorForSeries(sName);
      const sItems = items.filter((it) => it.series === sName);
      if (allNumericX) sItems.sort((a, b) => a.xNum! - b.xNum!);

      if (params.plotType === "line" && sItems.length >= 2) {
        primitives.push({
          kind: "polyline",
          points: sItems.map((it) => ({
            x: mapItemX(it, sIdx, seriesNames.length),
            y: mapY(it.y),
          })),
          stroke: col,
          strokeWidth: 1.7,
        });
      }

      for (const it of sItems) {
        const px = mapItemX(it, sIdx, seriesNames.length);
        const py = mapY(it.y);
        if (it.low !== undefined && it.high !== undefined) {
          const yLo = mapY(it.low);
          const yHi = mapY(it.high);
          primitives.push(
            { kind: "line", x1: px, y1: yHi, x2: px, y2: yLo, stroke: col, strokeWidth: 1.2 },
            { kind: "line", x1: px - 3.5, y1: yHi, x2: px + 3.5, y2: yHi, stroke: col, strokeWidth: 1.2 },
            { kind: "line", x1: px - 3.5, y1: yLo, x2: px + 3.5, y2: yLo, stroke: col, strokeWidth: 1.2 },
          );
        }
        primitives.push({
          kind: "circle",
          cx: px,
          cy: py,
          r: 3.3,
          fill: col,
          stroke: "#ffffff",
          strokeWidth: 0.8,
        });
      }
    });
  }

  // Axis Titles & Plot Title + Legend
  const xLabelStr = params.xLabel?.trim() || `${xCol}${xUnitSuffix}`;
  const yLabelStr = params.yLabel?.trim() || `${yCol}${yUnitSuffix}`;
  primitives.push(
    {
      kind: "text",
      x: padLeft + plotW / 2,
      y: heightPt - 10,
      text: xLabelStr,
      fontSize: 9.5,
      bold: true,
      anchor: "middle",
      color: "#0f172a",
    },
    {
      kind: "text",
      x: 15,
      y: padTop + plotH / 2,
      text: yLabelStr,
      fontSize: 9.5,
      bold: true,
      anchor: "middle",
      color: "#0f172a",
      rotateDeg: -90,
    },
  );
  if (params.title?.trim()) {
    primitives.push({
      kind: "text",
      x: padLeft + plotW / 2,
      y: 18,
      text: params.title.trim(),
      fontSize: 10.5,
      bold: true,
      anchor: "middle",
      color: "#0f172a",
    });
  }

  if (seriesColorMap.size > 1) {
    let lx = padLeft + 6;
    const ly = padTop + 10;
    for (const [sName, col] of seriesColorMap.entries()) {
      primitives.push(
        { kind: "circle", cx: lx + 4, cy: ly - 3, r: 3.2, fill: col, stroke: col, strokeWidth: 1 },
        { kind: "text", x: lx + 10, y: ly, text: sName, fontSize: 8.2, color: "#1e293b" },
      );
      lx += 18 + estimateWinAnsiWidthPt(sName, 8.2);
      if (lx > padLeft + plotW - 40) break;
    }
  }

  const cleanStem = singleName(
    (params.figureBaseName?.trim() || `${params.plotType}_${yCol}`)
      .replace(/\.(svg|pdf|png|json|mjs)$/i, "")
      .replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_") || "repro_plot",
  );
  const subDir = (params.subDir ?? "figures").trim().replace(/^[/\\]+|[/\\]+$/g, "") || "figures";
  const svgRelPath = `${subDir}/${cleanStem}.svg`;
  const pdfRelPath = `${subDir}/${cleanStem}.pdf`;
  const specRelPath = `${subDir}/${cleanStem}.plot.json`;
  const scriptRelPath = `${subDir}/${cleanStem}.plot.mjs`;

  const uncSuffix = params.uncertaintyNote?.trim()
    ? ` (${params.uncertaintyNote.trim()})`
    : yColSpec?.uncertaintyKind && !["none", "unspecified"].includes(yColSpec.uncertaintyKind)
      ? ` (error bars: ${yColSpec.uncertaintyKind.toUpperCase()})`
      : "";
  const captionText =
    params.caption?.trim() ||
    `${yLabelStr} vs. ${xLabelStr}${uncSuffix}${
      pairingDiagnostics ? ` (complete pairs n=${pairingDiagnostics.completePairs})` : ""
    }.`;
  const labelText = params.label?.trim() || `fig:${cleanStem.replace(/[^a-zA-Z0-9_:-]/g, "_")}`;

  const spec: ReproduciblePlotSpec = {
    schemaVersion: 1,
    figureBaseName: cleanStem,
    subDir,
    plotType: params.plotType,
    ...(boundSource ? { source: boundSource } : {}),
    xCol,
    yCol,
    ...(groupCol ? { groupCol } : {}),
    ...(pairCol ? { pairCol } : {}),
    ...(params.errCol ? { errCol: params.errCol } : {}),
    ...(params.lowCol ? { lowCol: params.lowCol } : {}),
    ...(params.highCol ? { highCol: params.highCol } : {}),
    ...(params.title?.trim() ? { title: params.title.trim() } : {}),
    xLabel: xLabelStr,
    yLabel: yLabelStr,
    caption: captionText,
    label: labelText,
    ...(params.uncertaintyNote?.trim() ? { uncertaintyNote: params.uncertaintyNote.trim() } : {}),
    widthPt,
    heightPt,
    lockedSeriesColors,
  };

  const unsupportedPdfGlyphs = new Set<string>();
  for (const p of primitives) {
    if (p.kind !== "text") continue;
    const normalized = p.text.replace(/—|–/g, "-").replace(/µ|μ/g, "u");
    for (const ch of normalized) {
      if (ch === " ") continue;
      const glyphKey = ch >= "a" && ch <= "z" ? ch.toUpperCase() : ch;
      if (!VECTOR_GLYPH_STROKES[glyphKey]) unsupportedPdfGlyphs.add(ch);
    }
  }
  if (unsupportedPdfGlyphs.size > 0) {
    const sample = [...unsupportedPdfGlyphs].slice(0, 6).join("、");
    warnings.push(
      `SVG 预览可正常显示全部字符，但零依赖矢量 PDF 轮廓字库暂不支持非 ASCII/中文/希腊字符（如 ${sample}，将在 .pdf 中显示为方框）；建议图内坐标轴与图例使用英文/ASCII 标签，在 LaTeX \\caption 中撰写中文说明。`,
    );
  }

  const svgContent = renderPrimitivesToSvg(widthPt, heightPt, primitives);
  const pdfBuffer = renderPrimitivesToVectorPdf(widthPt, heightPt, primitives);
  const specContent = JSON.stringify(spec, null, 2) + "\n";
  const scriptContent = buildStandalonePlotScript(specRelPath, spec);

  const latexSnippet = [
    "\\begin{figure}[t]",
    "  \\centering",
    `  \\includegraphics[width=0.85\\linewidth]{${pdfRelPath}}`,
    `  \\caption{${texText(captionText)}}`,
    `  \\label{${labelText}}`,
    "\\end{figure}",
  ].join("\n");

  const targetRels = [svgRelPath, pdfRelPath, specRelPath, scriptRelPath];
  const existingChanged = targetRels.filter((rel) => existsSync(resolveUnder(params.paperDir, rel)));

  // Check same-version consistency against any tracked tables on the same dataset
  const bindingsStore = loadDataBindings(params.paperDir);
  const sameDatasetTables = boundSource
    ? bindingsStore.tables.filter((t) => t.source.datasetKey === boundSource.datasetKey)
    : [];
  const sameSourceVersionTables = boundSource
    ? sameDatasetTables
        .filter((t) => t.source.sourceVersion === boundSource.sourceVersion)
        .map((t) => t.label)
    : [];
  const staleTablesOnSameDataset = boundSource
    ? sameDatasetTables
        .filter((t) => t.source.sourceVersion !== boundSource.sourceVersion)
        .map((t) => t.label)
    : [];

  if (params.previewOnly) {
    return {
      ok: true,
      previewOnly: true,
      plotType: params.plotType,
      plottedCount,
      svgContent,
      svgRelPath,
      pdfRelPath,
      specRelPath,
      scriptRelPath,
      latexSnippet,
      spec,
      warnings,
      pairingDiagnostics,
      existingFiles: existingChanged,
      sourceVersion: boundSource?.sourceVersion ?? null,
      sameVersionVerified: staleTablesOnSameDataset.length === 0,
      sameSourceVersionTables,
      staleTablesOnSameDataset,
    };
  }

  if (existingChanged.length > 0 && params.allowOverwrite !== true) {
    throw new AppError(
      409,
      `图稿文件 ${existingChanged.join("、")} 已存在，请确认覆盖（将自动备份旧版）或更换文件名`,
      { existingFiles: existingChanged },
    );
  }

  const payloads: Array<{ rel: string; data: string | Buffer }> = [
    { rel: svgRelPath, data: svgContent },
    { rel: pdfRelPath, data: pdfBuffer },
    { rel: specRelPath, data: specContent },
    { rel: scriptRelPath, data: scriptContent },
  ];
  const edits: Edit[] = payloads.map(({ rel, data }) => {
    const abs = resolveUnder(params.paperDir, rel);
    return {
      file: abs,
      before: existsSync(abs) ? fileVersion(abs) : null,
      data,
    };
  });

  const backupDir = publish(edits, `生成可复现科研图表 ${pdfRelPath}`, { paperDir: params.paperDir });
  const backupId = backupDir ? path.basename(backupDir) : undefined;

  let binding: TrackedFigureBinding | undefined;
  if (boundSource) {
    const plottedColumns = [
      xCol,
      yCol,
      ...(groupCol ? [groupCol] : []),
      ...(pairCol ? [pairCol] : []),
      ...(params.errCol ? [params.errCol] : []),
      ...(params.lowCol ? [params.lowCol] : []),
      ...(params.highCol ? [params.highCol] : []),
    ];
    binding = upsertTrackedFigureBinding(params.paperDir, {
      label: labelText,
      figureRelPath: svgRelPath,
      pdfRelPath,
      specRelPath,
      scriptRelPath,
      source: boundSource,
      plotType: params.plotType,
      plottedColumns: [...new Set(plottedColumns)],
      sourceRows: [headers, ...rows],
      caption: captionText,
      outputVersion: versionOf(pdfBuffer),
    });
  }

  return {
    ok: true,
    previewOnly: false,
    plotType: params.plotType,
    plottedCount,
    svgContent,
    svgRelPath,
    pdfRelPath,
    specRelPath,
    scriptRelPath,
    latexSnippet,
    spec,
    warnings,
    pairingDiagnostics,
    backupId,
    binding,
    sourceVersion: boundSource?.sourceVersion ?? null,
    sameVersionVerified: staleTablesOnSameDataset.length === 0,
    sameSourceVersionTables,
    staleTablesOnSameDataset,
  };
}

export function redrawSavedPlot(params: {
  paperDir: string;
  codeDir?: string;
  bindingId?: string;
  specRelPath?: string;
  overrideSpec?: Partial<ReproduciblePlotSpec>;
}) {
  const store = loadDataBindings(params.paperDir);
  let resolvedSpecRel = params.specRelPath?.replace(/\\/g, "/");
  let existingBinding: TrackedFigureBinding | undefined;
  if (params.bindingId) {
    existingBinding = store.figures.find(
      (f) =>
        f.id === params.bindingId || f.label === params.bindingId || f.figureRelPath === params.bindingId,
    );
    if (!existingBinding) {
      throw new AppError(404, "未找到对应的可复现图表绑定记录");
    }
    resolvedSpecRel = resolvedSpecRel || existingBinding.specRelPath;
  }
  if (!resolvedSpecRel) {
    throw new AppError(400, "缺少图表参数文件路径 specRelPath");
  }
  const specAbs = resolveUnder(params.paperDir, resolvedSpecRel);
  if (!existsSync(specAbs) || !statSync(specAbs).isFile()) {
    throw new AppError(404, `未找到图表参数文件 ${resolvedSpecRel}`);
  }
  let savedSpec: ReproduciblePlotSpec;
  try {
    savedSpec = JSON.parse(readFileSync(specAbs, "utf8")) as ReproduciblePlotSpec;
  } catch {
    throw new AppError(409, `图表参数文件 ${resolvedSpecRel} 格式已损坏`);
  }
  const merged: ReproduciblePlotSpec = {
    ...savedSpec,
    ...(params.overrideSpec ?? {}),
  };
  if (!merged.source?.fileRelPath) {
    throw new AppError(422, "该图表未绑定数据文件，无法自动从源文件重绘");
  }

  return generateReproduciblePlot({
    paperDir: params.paperDir,
    codeDir: params.codeDir,
    scope: merged.source.scope,
    fileRelPath: merged.source.fileRelPath,
    datasetKey: merged.source.datasetKey,
    plotType: merged.plotType,
    figureBaseName: merged.figureBaseName,
    subDir: merged.subDir,
    xCol: merged.xCol,
    yCol: merged.yCol,
    groupCol: merged.groupCol,
    pairCol: merged.pairCol,
    errCol: merged.errCol,
    lowCol: merged.lowCol,
    highCol: merged.highCol,
    title: merged.title,
    xLabel: merged.xLabel,
    yLabel: merged.yLabel,
    caption: merged.caption,
    label: merged.label,
    uncertaintyNote: merged.uncertaintyNote,
    widthPt: merged.widthPt,
    heightPt: merged.heightPt,
    lockedSeriesColors: merged.lockedSeriesColors,
    allowOverwrite: true,
  });
}

export function listSavedReproduciblePlots(paperDir: string, codeDir?: string) {
  const specFiles = walkFiles(paperDir).filter((f) => /\.plot\.json$/i.test(f));
  const store = loadDataBindings(paperDir);
  return specFiles.map((specRelPath) => {
    const abs = resolveUnder(paperDir, specRelPath);
    let spec: ReproduciblePlotSpec | null = null;
    try {
      spec = JSON.parse(readFileSync(abs, "utf8")) as ReproduciblePlotSpec;
    } catch {
      spec = null;
    }
    const binding = store.figures.find((f) => f.specRelPath === specRelPath);
    let currentSourceVersion: string | null = null;
    if (spec?.source?.fileRelPath) {
      const base = spec.source.scope === "code" ? codeDir : paperDir;
      if (base && existsSync(base)) {
        try {
          const srcAbs = resolveUnder(base, spec.source.fileRelPath);
          if (existsSync(srcAbs) && statSync(srcAbs).isFile()) {
            currentSourceVersion = fileVersion(srcAbs);
          }
        } catch {
          currentSourceVersion = null;
        }
      }
    }
    return {
      specRelPath,
      bindingId: binding?.id,
      figureBaseName: spec?.figureBaseName ?? path.posix.basename(specRelPath, ".plot.json"),
      plotType: spec?.plotType ?? "interval",
      label: spec?.label ?? "",
      caption: spec?.caption ?? "",
      svgRelPath: spec ? `${spec.subDir}/${spec.figureBaseName}.svg` : "",
      pdfRelPath: spec ? `${spec.subDir}/${spec.figureBaseName}.pdf` : "",
      source: spec?.source,
      isStale: Boolean(
        spec?.source?.sourceVersion &&
        currentSourceVersion &&
        spec.source.sourceVersion !== currentSourceVersion,
      ),
      spec,
    };
  });
}

export async function undoReproduciblePlotWrite(paperDir: string, backupId: string) {
  const restored = await undoBatchChanges(paperDir, backupId);
  try {
    const specFiles = restored.restoredFiles.filter((f) => /\.plot\.json$/i.test(f));
    if (specFiles.length) {
      for (const specRelPath of specFiles) {
        const specAbs = resolveUnder(paperDir, specRelPath);
        if (!existsSync(specAbs) || !statSync(specAbs).isFile()) {
          const store = loadDataBindings(paperDir);
          const nextFigs = store.figures.filter((f) => f.specRelPath !== specRelPath);
          if (nextFigs.length !== store.figures.length) {
            store.figures = nextFigs;
            saveDataBindings(paperDir, store);
          }
          continue;
        }
        const spec = JSON.parse(readFileSync(specAbs, "utf8")) as ReproduciblePlotSpec;
        if (spec?.source?.fileRelPath) {
          const pdfRelPath = `${spec.subDir}/${spec.figureBaseName}.pdf`;
          const svgRelPath = `${spec.subDir}/${spec.figureBaseName}.svg`;
          const pdfAbs = resolveUnder(paperDir, pdfRelPath);
          const outputVersion =
            existsSync(pdfAbs) && statSync(pdfAbs).isFile() ? (fileVersion(pdfAbs) ?? "") : "";
          const plottedColumns = [
            spec.xCol,
            spec.yCol,
            ...(spec.groupCol ? [spec.groupCol] : []),
            ...(spec.pairCol ? [spec.pairCol] : []),
            ...(spec.errCol ? [spec.errCol] : []),
            ...(spec.lowCol ? [spec.lowCol] : []),
            ...(spec.highCol ? [spec.highCol] : []),
          ].filter(Boolean);
          upsertTrackedFigureBinding(paperDir, {
            label: spec.label,
            figureRelPath: svgRelPath,
            pdfRelPath,
            specRelPath,
            source: spec.source,
            plotType: spec.plotType,
            plottedColumns: [...new Set(plottedColumns)],
            caption: spec.caption,
            outputVersion,
          });
        }
      }
    }
  } catch {
    // Non-fatal metadata sync after undo
  }
  return restored;
}
