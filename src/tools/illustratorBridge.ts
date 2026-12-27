import { AsyncLocalStorage } from "node:async_hooks";
import { acquireFileLocks, AppError, dataRoot, resolveUnder, sameFile } from "../lib/files.js";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const session = new AsyncLocalStorage<{ expected?: string }>();
let tail = Promise.resolve();
export async function serialIllustrator<T>(operation: () => Promise<T>): Promise<T> {
  if (session.getStore()) return operation();
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    const unlock = acquireFileLocks([path.join(dataRoot, "illustrator-com")]);
    try {
      return await session.run({}, operation);
    } finally {
      unlock();
    }
  } finally {
    release();
  }
}
export function boundIllustrator<T>(expected: string, operation: () => Promise<T>) {
  return serialIllustrator(() => session.run({ expected: path.resolve(expected) }, operation));
}
export function documentGuard(expected: string) {
  const literal = JSON.stringify(expected.replace(/\\/g, "/"));
  return (
    "if (!app.documents.length || String(app.activeDocument.fullName.fsName).toLowerCase() !== String(new File(" +
    literal +
    ").fsName).toLowerCase()) throw new Error('The active Illustrator document changed.');\n"
  );
}
export function assertDocument(doc: IllustratorDocumentSummary, expected: string) {
  if (!doc.hasDocument || !doc.fullPath || !sameFile(doc.fullPath, expected))
    throw new AppError(409, "Illustrator 活动文档已变化，请重新选择图稿");
}

export type JournalFigurePresetId =
  "nature-single" | "nature-double" | "ieee-single" | "ieee-double" | "cvpr-double" | "custom";

export interface JournalFigurePreset {
  id: JournalFigurePresetId;
  label: string;
  widthMm: number;
  heightMm: number;
  recommendedFont: string;
  recommendedPt: number;
}

export const JOURNAL_FIGURE_PRESETS: Record<JournalFigurePresetId, JournalFigurePreset> = {
  "nature-single": {
    id: "nature-single",
    label: "Nature / Science 单栏 (88 × 66 mm)",
    widthMm: 88,
    heightMm: 66,
    recommendedFont: "ArialMT",
    recommendedPt: 7,
  },
  "nature-double": {
    id: "nature-double",
    label: "Nature / Science 双栏通栏 (180 × 105 mm)",
    widthMm: 180,
    heightMm: 105,
    recommendedFont: "ArialMT",
    recommendedPt: 8,
  },
  "ieee-single": {
    id: "ieee-single",
    label: "IEEE 单栏 (88.9 × 64 mm)",
    widthMm: 88.9,
    heightMm: 64,
    recommendedFont: "ArialMT",
    recommendedPt: 8,
  },
  "ieee-double": {
    id: "ieee-double",
    label: "IEEE 双栏通栏 (181.9 × 105 mm)",
    widthMm: 181.9,
    heightMm: 105,
    recommendedFont: "ArialMT",
    recommendedPt: 8,
  },
  "cvpr-double": {
    id: "cvpr-double",
    label: "CVPR / NeurIPS / ICML 双栏架构图 (174 × 92 mm)",
    widthMm: 174,
    heightMm: 92,
    recommendedFont: "ArialMT",
    recommendedPt: 8.5,
  },
  custom: {
    id: "custom",
    label: "自定义画板尺寸 (mm)",
    widthMm: 160,
    heightMm: 95,
    recommendedFont: "ArialMT",
    recommendedPt: 8,
  },
};

export const ACADEMIC_COLOR_PALETTES: Record<
  string,
  { label: string; fills: string[]; strokes: string[]; text: string }
> = {
  "okabe-ito": {
    label: "Okabe-Ito 色盲友好科研标准色",
    fills: ["#E6F2FA", "#FCEEE3", "#E6F5F0", "#FDF6E2", "#EAF0F8", "#F9EAE3", "#F5EBF3"],
    strokes: ["#0072B2", "#D55E00", "#009E73", "#E69F00", "#56B4E9", "#CC79A7", "#334155"],
    text: "#1E293B",
  },
  "nature-slate": {
    label: "Nature 清冷蓝灰高对比学术色",
    fills: ["#EEF4FF", "#ECFDF5", "#FFF7ED", "#F5F3FF", "#FEF2F2", "#F1F5F9"],
    strokes: ["#3B6FE8", "#0D9488", "#EA580C", "#7C3AED", "#DC2626", "#475569"],
    text: "#0F172A",
  },
  "ieee-classic": {
    label: "IEEE 经典沉稳蓝紫工程配色",
    fills: ["#EBF3FA", "#F2F4F8", "#EBF7F2", "#FFF4E8", "#F3EFFA"],
    strokes: ["#1D4ED8", "#334155", "#047857", "#C2410C", "#6D28D9"],
    text: "#111827",
  },
};

export interface IllustratorDocumentSummary {
  hasDocument: boolean;
  name?: string;
  fullPath?: string;
  saved?: boolean;
  widthPt?: number;
  heightPt?: number;
  widthMm?: number;
  heightMm?: number;
  artboardCount?: number;
  activeArtboard?: number;
  layerNames?: string[];
  pathItemCount?: number;
  filledPathCount?: number;
  strokedPathCount?: number;
  preservedColorbarCount?: number;
  recolorCandidates?: string[];
  groupItemCount?: number;
  textFrameCount?: number;
  fontsUsed?: string[];
  sampleTexts?: Array<{
    index: number;
    content: string;
    font: string;
    sizePt: number;
    xMm: number;
    yMm: number;
  }>;
}

export interface IllustratorStatusInfo {
  installed: boolean;
  running: boolean;
  exePath: string;
  version?: string;
  activeDoc?: IllustratorDocumentSummary;
}

/**
 * Embedded ES3-compatible Academic Vector SDK (`PA`) injected into every ExtendScript execution.
 * Converts intuitive top-left `(xPt, yPt)` coordinates into Illustrator's Y-up artboard coordinate space,
 * eliminating 95% of LLM ExtendScript coordinate & ES3 JSON serialization pitfalls!
 */
export const EXTENDSCRIPT_ACADEMIC_SDK_PRELUDE = `
$.encoding = "UTF-8";

function paEscapeStr(s) {
  return String(s)
    .replace(/\\\\/g, "\\\\\\\\")
    .replace(/"/g, '\\\\"')
    .replace(/\\r/g, "\\\\r")
    .replace(/\\n/g, "\\\\n")
    .replace(/\\t/g, "\\\\t")
    .replace(/[\\x00-\\x1f]/g, function(c) {
      return "\\\\u00" + ("0" + c.charCodeAt(0).toString(16)).slice(-2);
    });
}

function paJsonStringify(val) {
  if (val === null || val === undefined) return "null";
  var t = typeof val;
  if (t === "number") return isFinite(val) ? String(val) : "null";
  if (t === "boolean") return val ? "true" : "false";
  if (t === "string") return '"' + paEscapeStr(val) + '"';
  if (val instanceof Array) {
    var arr = [];
    for (var i = 0; i < val.length; i++) arr.push(paJsonStringify(val[i]));
    return "[" + arr.join(",") + "]";
  }
  if (t === "object") {
    var props = [];
    for (var k in val) {
      if (val.hasOwnProperty(k) && val[k] !== undefined && typeof val[k] !== "function") {
        props.push('"' + paEscapeStr(k) + '":' + paJsonStringify(val[k]));
      }
    }
    return "{" + props.join(",") + "}";
  }
  return '""';
}

var PA = {
  PT_PER_MM: 2.83464567,
  mm: function(v) { return Number(v) * 2.83464567; },
  toMm: function(pt) { return Math.round((Number(pt) / 2.83464567) * 100) / 100; },

  // A Paper Assistant arrow is a group containing one shaft and one filled triangle.
  arrowhead: function(item) {
    var group = item.parent;
    if (!item.stroked || item.closed || item.pathPoints.length !== 2 ||
        group.typename !== "GroupItem" || group.pageItems.length !== 2 || group.pathItems.length !== 2) return null;
    for (var k = 0; k < 2; k++) {
      var p = group.pathItems[k];
      if (p.closed && p.filled && !p.stroked && p.pathPoints.length === 3 &&
          p.editable && !p.hidden && !p.locked && !p.guides && !p.clipping) {
        var end = item.pathPoints[1].anchor, b = p.geometricBounds;
        if (end[0] >= b[0]-0.1 && end[0] <= b[2]+0.1 && end[1] <= b[1]+0.1 && end[1] >= b[3]-0.1) return p;
      }
    }
    return null;
  },

  // A document collection can expose descendants even when a parent is protected.
  editable: function(item) {
    for (var n = 0; item && n < 64; n++, item = item.parent) {
      var type = item.typename;
      if (type === "Document") return true;
      if (item.locked || item.opacity === 0) return false;
      if (type === "Layer") {
        if (!item.visible) return false;
      } else {
        if (item.hidden || !item.editable) return false;
        if (type === "GroupItem" && item.clipped) return false;
        if (type === "PathItem" && (item.guides || item.clipping)) return false;
        // Reflowing a threaded story can change unselected frames.
        if ((type === "TextFrame" || type === "TextFrameItem") && item.story && item.story.textFrames && item.story.textFrames.length > 1)
          return false;
      }
    }
    return false;
  },

  // Only translate whole groups whose contents can all move together, without
  // unlocking anything, expanding appearances, releasing masks or ungrouping.
  movable: function(item, depth) {
    if (depth > 48 || !PA.editable(item)) return false;
    var type = item.typename;
    var children = type === "GroupItem" ? item.pageItems : (type === "CompoundPathItem" ? item.pathItems : null);
    if (!children) return type === "PathItem" || type === "TextFrame" || type === "TextFrameItem" ||
      type === "SymbolItem" || (type === "RasterItem" && item.embedded);
    if (!children.length) return false;
    for (var i = 0; i < children.length; i++) {
      if (!PA.movable(children[i], depth + 1)) return false;
    }
    return true;
  },

  itemInfo: function(item, ab) {
    var groups = [], layers = [];
    for (var parent = item.parent; parent && parent.typename !== "Document"; parent = parent.parent) {
      if (parent.typename === "GroupItem") groups.unshift(String(parent.name || "(未命名组)").slice(0, 100));
      if (parent.typename === "Layer") layers.unshift(String(parent.name || "(未命名图层)").slice(0, 100));
    }
    return {
      name: String(item.name || "").slice(0, 120),
      groupPath: groups.join(" / "), layerPath: layers.join(" / "),
      xPt: Math.round((item.left - ab.left) * 10) / 10,
      yPt: Math.round((ab.top - item.top) * 10) / 10,
      wPt: Math.round(item.width * 10) / 10, hPt: Math.round(item.height * 10) / 10
    };
  },

  // Indices alone cannot distinguish a different object at the same position.
  checkItem: function(item, expected) {
    if (!item || !PA.editable(item)) throw new Error("对象已隐藏、锁定或受蒙版保护，请重新圈选");
    if (!expected) return;
    var actual = PA.itemInfo(item, PA.ab());
    for (var k in actual) {
      if (actual.hasOwnProperty(k) && actual[k] !== expected[k])
        throw new Error("对象的位置、大小或分组已变化，请重新圈选");
    }
  },

  replaceText: function(index, geometry, original, text) {
    var frame = PA.doc().textFrames[index];
    PA.checkItem(frame, geometry);
    if (String(frame.contents) !== original) throw new Error("原文字已变化，请重新圈选");
    frame.contents = text;
  },

  stylePath: function(index, geometry, opts) {
    var p = PA.doc().pathItems[index];
    if (!p || !PA.editable(p)) throw new Error("圈选路径已变化，请重新选择");
    var compound = p.parent.typename === "CompoundPathItem";
    var target = compound ? p.parent : p;
    PA.checkItem(target, geometry);
    if (compound !== geometry.compound ||
        (compound && (target.pathItems.length !== geometry.parts || !PA.movable(target, 0))) ||
        p.pathPoints.length !== geometry.points || Boolean(p.closed) !== geometry.closed ||
        Boolean(p.stroked) !== geometry.stroked || Boolean(p.filled) !== geometry.filled)
      throw new Error("圈选路径的结构已变化，请重新圈选");
    var head = PA.arrowhead(p);
    if (Boolean(head) !== geometry.arrowhead) throw new Error("箭头分组已变化，请重新圈选");
    // Illustrator shares appearance attributes across all subpaths of a compound path.
    if (opts.fillHex) p.fillColor = PA.hex(opts.fillHex);
    if (opts.strokeHex) {
      p.strokeColor = PA.hex(opts.strokeHex);
      if (head) head.fillColor = PA.hex(opts.strokeHex);
    }
    if (opts.dashed !== undefined) {
      p.strokeDashes = opts.dashed ? [4, 2] : [];
      p.strokeDashOffset = 0;
    }
  },

  // A scratch master must retain the same external artwork after saveAs.
  linkedFiles: function(doc) {
    var links = [];
    function add(item) {
      var file;
      try { file = item.file; } catch (_e) {}
      if (!file || !file.exists || !file.fsName)
        throw new Error("图稿包含丢失的外部链接，请在 Illustrator 中重新链接或嵌入图片后再试");
      links.push(String(file.fsName));
    }
    var placed = doc.placedItems, raster = doc.rasterItems;
    for (var i = 0; i < placed.length; i++) add(placed[i]);
    for (var j = 0; j < raster.length; j++) if (!raster[j].embedded) add(raster[j]);
    return links.sort();
  },

  groupToMove: function(index, geometry) {
    var group = PA.doc().groupItems[index];
    PA.checkItem(group, geometry);
    if (!PA.movable(group, 0) || group.pageItems.length !== geometry.itemCount)
      throw new Error("组内对象已变化或受保护，请核对后重新圈选");
    return group;
  },

  moveGroup: function(group, dx, dy) {
    var ab = PA.ab(), b = group.visibleBounds;
    if (b[0]+dx < ab.left || b[1]-dy > ab.top || b[2]+dx > ab.right || b[3]-dy < ab.bottom)
      throw new Error("移动后图组将超出画板，请减小移动距离");
    group.translate(dx, -dy);
  },

  doc: function() {
    if (app.documents.length === 0) {
      throw new Error("当前 Illustrator 没有打开的文档，请先新建或打开画板。");
    }
    return app.activeDocument;
  },

  ab: function(docRef) {
    var d = docRef || PA.doc();
    var idx = d.artboards.getActiveArtboardIndex();
    var r = d.artboards[idx].artboardRect; // [left, top, right, bottom] in Y-up coords
    return {
      left: r[0],
      top: r[1],
      right: r[2],
      bottom: r[3],
      width: r[2] - r[0],
      height: r[1] - r[3]
    };
  },

  // Top-left (x, y) in points relative to active artboard -> Illustrator [ax, ay]
  ptX: function(x, docRef) { return PA.ab(docRef).left + Number(x); },
  ptY: function(y, docRef) { return PA.ab(docRef).top - Number(y); },

  hex: function(hexStr) {
    var h = String(hexStr || "#000000").replace(/^#/, "");
    if (h.length === 3) {
      h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
    }
    var num = parseInt(h, 16);
    if (isNaN(num)) num = 0;
    var c = new RGBColor();
    c.red = (num >> 16) & 255;
    c.green = (num >> 8) & 255;
    c.blue = num & 255;
    return c;
  },

  findFont: function(preferredName, bold) {
    var candidates = [];
    if (preferredName) candidates.push(preferredName);
    if (bold) {
      candidates.push("Arial-BoldMT", "Helvetica-Bold", "Calibri-Bold", "TimesNewRomanPS-BoldMT");
    } else {
      candidates.push("ArialMT", "Helvetica", "Calibri", "TimesNewRomanPSMT");
    }
    for (var i = 0; i < candidates.length; i++) {
      try {
        var tf = app.textFonts.getByName(candidates[i]);
        if (tf) return tf;
      } catch (e) {}
    }
    return app.textFonts.length > 0 ? app.textFonts[0] : null;
  },

  ensureLayer: function(name, docRef) {
    var d = docRef || PA.doc();
    for (var i = 0; i < d.layers.length; i++) {
      if (d.layers[i].name === name) {
        if (!PA.editable(d.layers[i])) throw new Error("目标图层已锁定或隐藏，请使用其他图层");
        return d.layers[i];
      }
    }
    var lyr = d.layers.add();
    lyr.name = name;
    return lyr;
  },

  clearLayer: function(name, docRef) {
    var lyr = PA.ensureLayer(name, docRef);
    while (lyr.pageItems.length > 0) {
      lyr.pageItems[0].remove();
    }
    return lyr;
  },

  // Draw rounded or sharp rectangle at top-left (x, y) in points, with optional centered text label grouped together!
  box: function(x, y, w, h, opts) {
    opts = opts || {};
    var d = PA.doc();
    var target = opts.parent || (opts.layer ? PA.ensureLayer(opts.layer, d) : d.activeLayer);
    var grp = opts.label ? target.groupItems.add() : null;
    var container = grp || target;

    var top = PA.ptY(y, d);
    var left = PA.ptX(x, d);
    var rad = opts.radius !== undefined ? Number(opts.radius) : 5;
    var rect = rad > 0
      ? container.pathItems.roundedRectangle(top, left, Number(w), Number(h), rad, rad)
      : container.pathItems.rectangle(top, left, Number(w), Number(h));

    if (opts.fillHex === "none" || opts.filled === false) {
      rect.filled = false;
    } else {
      rect.filled = true;
      rect.fillColor = PA.hex(opts.fillHex || "#EEF4FF");
    }

    if (opts.strokeHex === "none" || opts.stroked === false) {
      rect.stroked = false;
    } else {
      rect.stroked = true;
      rect.strokeColor = PA.hex(opts.strokeHex || "#3B82F6");
      rect.strokeWidth = opts.strokeWidth !== undefined ? Number(opts.strokeWidth) : 1.0;
    }

    if (opts.dashed) {
      rect.strokeDashes = [3, 2.5];
    }
    if (opts.opacity !== undefined) {
      rect.opacity = Number(opts.opacity);
    }

    if (opts.label) {
      var tf = container.textFrames.add();
      tf.contents = String(opts.label);
      var fSize = opts.fontSize !== undefined ? Number(opts.fontSize) : 8.5;
      var fontObj = PA.findFont(opts.fontName, Boolean(opts.bold));
      var tr = tf.textRange;
      tr.characterAttributes.size = fSize;
      if (fontObj) tr.characterAttributes.textFont = fontObj;
      tr.characterAttributes.fillColor = PA.hex(opts.textHex || "#0F172A");
      for (var p = 0; p < tf.paragraphs.length; p++) {
        tf.paragraphs[p].paragraphAttributes.justification = Justification.CENTER;
      }
      // Center text frame inside rectangle geometric bounds
      var tw = tf.width;
      var th = tf.height;
      tf.left = left + (Number(w) - tw) / 2;
      tf.top = top - (Number(h) - th) / 2;
      if (opts.name) grp.name = String(opts.name);
      return grp;
    }
    if (opts.name) rect.name = String(opts.name);
    return rect;
  },

  // Draw crisp vector connector line + filled triangular arrowhead from (x1, y1) to (x2, y2) in top-left pt coords
  arrow: function(x1, y1, x2, y2, opts) {
    opts = opts || {};
    var d = PA.doc();
    var target = opts.parent || (opts.layer ? PA.ensureLayer(opts.layer, d) : d.activeLayer);
    var grp = target.groupItems.add();
    if (opts.name) grp.name = String(opts.name);

    var ax1 = PA.ptX(x1, d), ay1 = PA.ptY(y1, d);
    var ax2 = PA.ptX(x2, d), ay2 = PA.ptY(y2, d);
    var col = PA.hex(opts.strokeHex || "#475569");
    var sw = opts.strokeWidth !== undefined ? Number(opts.strokeWidth) : 1.1;
    var headLen = opts.headSize !== undefined ? Number(opts.headSize) : (4.2 + sw * 1.2);
    var headHalfW = headLen * 0.52;

    var dx = ax2 - ax1;
    var dy = ay2 - ay1;
    var len = Math.sqrt(dx * dx + dy * dy);
    var ux = len > 0.001 ? (dx / len) : 1;
    var uy = len > 0.001 ? (dy / len) : 0;

    // Shorten shaft slightly so stroke never pokes through arrowhead tip
    var endLineX = opts.noHead ? ax2 : (ax2 - ux * (headLen * 0.7));
    var endLineY = opts.noHead ? ay2 : (ay2 - uy * (headLen * 0.7));

    var line = grp.pathItems.add();
    line.setEntirePath([[ax1, ay1], [endLineX, endLineY]]);
    line.filled = false;
    line.stroked = true;
    line.strokeColor = col;
    line.strokeWidth = sw;
    if (opts.dashed) line.strokeDashes = [3, 2.5];

    if (!opts.noHead) {
      var bx = ax2 - ux * headLen;
      var by = ay2 - uy * headLen;
      var px = -uy;
      var py = ux;
      var head = grp.pathItems.add();
      head.setEntirePath([
        [ax2, ay2],
        [bx + px * headHalfW, by + py * headHalfW],
        [bx - px * headHalfW, by - py * headHalfW]
      ]);
      head.closed = true;
      head.filled = true;
      head.fillColor = col;
      head.stroked = false;
    }

    if (opts.label) {
      var midX = (Number(x1) + Number(x2)) / 2;
      var midY = (Number(y1) + Number(y2)) / 2 - 8;
      PA.text(midX, midY, opts.label, {
        parent: grp,
        fontSize: opts.fontSize || 7.5,
        hex: opts.textHex || "#475569",
        align: "center"
      });
    }
    return grp;
  },

  // Place point text at top-left (x, y) in points relative to active artboard
  text: function(x, y, content, opts) {
    opts = opts || {};
    var d = PA.doc();
    var target = opts.parent || (opts.layer ? PA.ensureLayer(opts.layer, d) : d.activeLayer);
    var tf = target.textFrames.add();
    tf.contents = String(content);
    var fSize = opts.fontSize !== undefined ? Number(opts.fontSize) : 8.5;
    var fontObj = PA.findFont(opts.fontName, Boolean(opts.bold));
    var tr = tf.textRange;
    tr.characterAttributes.size = fSize;
    if (fontObj) tr.characterAttributes.textFont = fontObj;
    tr.characterAttributes.fillColor = PA.hex(opts.hex || "#0F172A");

    var just = Justification.LEFT;
    if (opts.align === "center") just = Justification.CENTER;
    else if (opts.align === "right") just = Justification.RIGHT;
    for (var p = 0; p < tf.paragraphs.length; p++) {
      tf.paragraphs[p].paragraphAttributes.justification = just;
    }

    var ax = PA.ptX(x, d);
    var ay = PA.ptY(y, d);
    if (opts.align === "center") tf.left = ax - tf.width / 2;
    else if (opts.align === "right") tf.left = ax - tf.width;
    else tf.left = ax;
    tf.top = ay;
    return tf;
  },

  panelLabel: function(x, y, tagText) {
    return PA.text(x, y, tagText, { bold: true, fontSize: 9.5, hex: "#0F172A" });
  }
};
`;

let cachedIllustratorExe: string | null = null;

export async function resolveIllustratorExePath(): Promise<string> {
  if (cachedIllustratorExe !== null) return cachedIllustratorExe;
  if (process.platform !== "win32") {
    cachedIllustratorExe = "";
    return "";
  }
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $clsid = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Classes\\Illustrator.Application\\CLSID' -ErrorAction SilentlyContinue).'(default)'; if ($clsid) { $raw = (Get-ItemProperty "HKLM:\\SOFTWARE\\Classes\\CLSID\\$clsid\\LocalServer32" -ErrorAction SilentlyContinue).'(default)'; if ($raw) { $clean = $raw -replace '\\s*/Automation.*$','' -replace '^"','' -replace '"$',''; Write-Output $clean } }`,
      ],
      { timeout: 6_000, windowsHide: true, encoding: "utf8" },
    );
    const candidate = stdout.trim();
    if (candidate && existsSync(candidate)) {
      cachedIllustratorExe = candidate;
      return candidate;
    }
  } catch {
    // ignore
  }
  cachedIllustratorExe = "";
  return "";
}

export async function isIllustratorProcessRunning(): Promise<boolean> {
  if (process.platform !== "win32") return false;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Write-Output ([bool](Get-Process -Name 'Illustrator' -ErrorAction SilentlyContinue))",
      ],
      { timeout: 5_000, windowsHide: true },
    );
    return /^true$/i.test(stdout.trim());
  } catch {
    return false;
  }
}

/**
 * Executes an ExtendScript body inside Adobe Illustrator via Windows COM (`Illustrator.Application`).
 * - Pre-injects the ES3-safe `PA` Academic Vector SDK + `paJsonStringify`.
 * - Writes UTF-8 BOM `.jsx` and reads UTF-8 `.json` result file directly from ExtendScript `File` I/O,
 *   100% immune to Windows console GBK/UTF-8 codepage mangling!
 * - Suppresses modal font/profile warning popups during execution (`DONTDISPLAYALERTS`).
 */
export async function executeIllustratorExtendScript<T = Record<string, unknown>>(
  jsxBody: string,
  options?: { timeoutMs?: number },
): Promise<T> {
  if (process.platform !== "win32") {
    throw new Error("Adobe Illustrator COM 直控目前仅支持 Windows 平台。");
  }
  const exePath = await resolveIllustratorExePath();
  if (!exePath) {
    throw new Error("未在本机注册表检测到 Adobe Illustrator (Illustrator.Application)。");
  }

  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpDir = path.join(os.tmpdir(), "pa-illustrator-bridge");
  mkdirSync(tmpDir, { recursive: true });
  const jsxFile = path.join(tmpDir, `script-${runId}.jsx`);
  const outFile = path.join(tmpDir, `result-${runId}.json`);
  const escapedOutPath = outFile.replace(/\\/g, "/");

  const expected = session.getStore()?.expected;
  if (expected) jsxBody = documentGuard(expected) + jsxBody;
  const wrappedJsx =
    "\uFEFF" +
    EXTENDSCRIPT_ACADEMIC_SDK_PRELUDE +
    `
(function() {
  var __prevInteraction = null;
  try {
    __prevInteraction = app.userInteractionLevel;
    app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
  } catch (_e0) {}

  var __payload;
  try {
    var __userFn = function() {
${jsxBody}
    };
    var __ret = __userFn();
    __payload = { ok: true, data: (__ret === undefined ? {} : __ret) };
  } catch (__err) {
    __payload = {
      ok: false,
      error: String(__err && __err.message ? __err.message : __err),
      line: (__err && __err.line) ? Number(__err.line) : undefined
    };
  } finally {
    try {
      if (__prevInteraction !== null) app.userInteractionLevel = __prevInteraction;
    } catch (_e1) {}
  }

  var __f = new File("${escapedOutPath}");
  __f.encoding = "UTF-8";
  __f.open("w");
  __f.write(paJsonStringify(__payload));
  __f.close();
  return "OK";
})();
`;

  writeFileSync(jsxFile, wrappedJsx, "utf8");

  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$ai = $null
try {
  $ai = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Illustrator.Application')
} catch {}

if (-not $ai) {
  $exe = '${exePath.replace(/'/g, "''")}'
  if (-not (Get-Process -Name 'Illustrator' -ErrorAction SilentlyContinue)) {
    $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "\`"$exe\`"" }
  }
  for ($w = 0; $w -lt 90; $w++) {
    Start-Sleep -Milliseconds 1000
    try {
      $ai = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Illustrator.Application')
      if ($ai) { break }
    } catch {}
  }
}

if (-not $ai) {
  throw '启动或连接 Adobe Illustrator COM 实例超时，请确认 Illustrator 可正常打开。'
}
$null = $ai.DoJavaScriptFile('${jsxFile.replace(/'/g, "''")}')
Write-Output 'DONE'
`;

  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      timeout: options?.timeoutMs ?? 130_000,
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024,
    });

    if (!existsSync(outFile)) {
      throw new Error("Illustrator 脚本已执行，但未返回结果文件。");
    }
    const rawJson = readFileSync(outFile, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawJson) as { ok: boolean; data?: T; error?: string; line?: number };
    if (!parsed.ok) {
      throw new Error(
        `Illustrator ExtendScript 执行报错${parsed.line ? ` (Line ${parsed.line})` : ""}: ${
          parsed.error || "Unknown error"
        }`,
      );
    }
    return parsed.data as T;
  } finally {
    try {
      if (existsSync(jsxFile)) unlinkSync(jsxFile);
    } catch {}
    try {
      if (existsSync(outFile)) unlinkSync(outFile);
    } catch {}
  }
}

const documentSummaryJsx = `
    if (app.documents.length === 0) {
      return { hasDocument: false };
    }
    var d = app.activeDocument;
    var ab = PA.ab(d);
    var layerNames = [];
    for (var i = 0; i < d.layers.length; i++) {
      layerNames.push(d.layers[i].name);
    }
    var fontMap = {};
    var fontsUsed = [];
    var sampleTexts = [];
    for (var t = 0; t < d.textFrames.length; t++) {
      var tf = d.textFrames[t];
      var fName = "";
      var fSize = 0;
      try {
        fName = tf.textRange.characterAttributes.textFont.name;
        fSize = Math.round(tf.textRange.characterAttributes.size * 10) / 10;
      } catch (_ef) {}
      if (fName && !fontMap[fName]) {
        fontMap[fName] = true;
        fontsUsed.push(fName);
      }
      if (sampleTexts.length < 30) {
        sampleTexts.push({
          index: t,
          content: String(tf.contents || "").slice(0, 80),
          font: fName,
          sizePt: fSize,
          xMm: PA.toMm(tf.left - ab.left),
          yMm: PA.toMm(ab.top - tf.top)
        });
      }
    }
    var fullPath = "";
    try { fullPath = d.fullName.fsName; } catch (_ep) {}
    var filledPathCount = 0;
    var strokedPathCount = 0;
    var preservedColorbarCount = 0;
    var recolorCandidates = [];
    for (var p = 0; p < d.pathItems.length; p++) {
      var pi = d.pathItems[p];
      if (pi.locked || pi.hidden || pi.guides || pi.clipping) continue;
      var pName = String(pi.name || "");
      var fType = "";
      try { fType = pi.filled && pi.fillColor ? String(pi.fillColor.typename || "") : ""; } catch (_ec) {}
      if (fType === "GradientColor" || fType === "PatternColor" || /colorbar|colourbar|color[-_\\s]*scale|heatmap|色标/i.test(pName)) {
        preservedColorbarCount++;
        continue;
      }
      if (pi.filled) filledPathCount++;
      if (pi.stroked) strokedPathCount++;
      if ((pi.filled || pi.stroked) && recolorCandidates.length < 40) {
        var kind = pi.filled && pi.stroked ? "填充+描边" : (pi.filled ? "填充" : "描边");
        recolorCandidates.push("#" + p + " " + (pName || "路径") + " (" + kind + ")");
      }
    }

    return {
      hasDocument: true,
      name: d.name,
      fullPath: fullPath,
      saved: Boolean(d.saved),
      widthPt: Math.round(ab.width * 100) / 100,
      heightPt: Math.round(ab.height * 100) / 100,
      widthMm: PA.toMm(ab.width),
      heightMm: PA.toMm(ab.height),
      artboardCount: d.artboards.length,
      activeArtboard: d.artboards.getActiveArtboardIndex(),
      layerNames: layerNames,
      pathItemCount: d.pathItems.length,
      filledPathCount: filledPathCount,
      strokedPathCount: strokedPathCount,
      preservedColorbarCount: preservedColorbarCount,
      recolorCandidates: recolorCandidates,
      groupItemCount: d.groupItems.length,
      textFrameCount: d.textFrames.length,
      fontsUsed: fontsUsed,
      sampleTexts: sampleTexts
    };
  `;

export async function inspectIllustratorActiveDocument(): Promise<IllustratorDocumentSummary> {
  return executeIllustratorExtendScript<IllustratorDocumentSummary>(documentSummaryJsx);
}

/**
 * Checks Adobe Illustrator installation & live document status.
 * When `launchIfClosed` is false (default), it NEVER cold-launches Illustrator just to check status!
 */
export async function getIllustratorStatus(launchIfClosed = false): Promise<IllustratorStatusInfo> {
  const exePath = await resolveIllustratorExePath();
  if (!exePath) {
    return { installed: false, running: false, exePath: "" };
  }
  const running = await isIllustratorProcessRunning();
  if (!running && !launchIfClosed) {
    return { installed: true, running: false, exePath };
  }
  try {
    const activeDoc = await inspectIllustratorActiveDocument();
    return {
      installed: true,
      running: true,
      exePath,
      activeDoc,
    };
  } catch {
    return { installed: true, running, exePath };
  }
}

/**
 * Exports a fast high-DPI PNG preview of the active artboard into a cache or figures path
 * so the Paper Assistant Workbench can display live previews immediately after every script change!
 */
export async function exportActiveArtboardPreviewPng(
  targetPngAbsPath?: string,
  scalePercent = 300,
): Promise<{ pngPath: string; docName: string }> {
  const outPng =
    targetPngAbsPath || path.join(os.tmpdir(), "pa-illustrator-bridge", `live-preview-${Date.now()}.png`);
  mkdirSync(path.dirname(outPng), { recursive: true });
  const escapedPng = outPng.replace(/\\/g, "/");

  return executeIllustratorExtendScript<{ pngPath: string; docName: string }>(`
    var d = PA.doc();
    var outFile = new File("${escapedPng}");
    // Illustrator 30 marks saved documents dirty after exportFile(PNG24).
    // imageCapture renders the selected artboard without changing its saved state.
    var opts = new ImageCaptureOptions();
    opts.antiAliasing = true;
    opts.transparency = false;
    opts.resolution = ${(72 * Math.max(100, Math.min(600, Math.round(scalePercent)))) / 100};
    d.imageCapture(outFile, d.artboards[d.artboards.getActiveArtboardIndex()].artboardRect, opts);
    if(!outFile.exists || !outFile.length) throw new Error("Illustrator did not create the preview PNG");
    return { pngPath: outFile.fsName, docName: d.name };
  `);
}

export async function openFigureInIllustrator(
  absFilePath: string,
  withPreview = true,
): Promise<{
  doc: IllustratorDocumentSummary;
  previewPngPath: string;
}> {
  const resolved = path.resolve(absFilePath);
  if (!/\.(ai|pdf|eps|svg|png|jpe?g)$/i.test(resolved)) throw new AppError(400, "不支持的插图格式");
  if (!existsSync(resolved)) {
    throw new Error(`找不到要打开的插图文件: ${resolved}`);
  }
  const escaped = resolved.replace(/\\/g, "/");
  await executeIllustratorExtendScript(`
    var f = new File("${escaped}");
    app.open(f);
    return { opened: f.fsName };
  `);
  const doc = await boundIllustrator(resolved, () => inspectIllustratorActiveDocument());
  assertDocument(doc, resolved);
  if (!withPreview) return { doc, previewPngPath: "" };
  const prev = await boundIllustrator(resolved, () => exportActiveArtboardPreviewPng());
  return { doc, previewPngPath: prev.pngPath };
}

export async function createPublicationArtboardInIllustrator(params: {
  saveAiAbsPath: string;
  presetId?: JournalFigurePresetId;
  widthMm?: number;
  heightMm?: number;
  subPanelsCols?: number; // e.g. 2 or 3 to pre-place (a), (b), (c) guide frames
}): Promise<{
  doc: IllustratorDocumentSummary;
  aiFilePath: string;
  previewPngPath: string;
}> {
  const preset =
    JOURNAL_FIGURE_PRESETS[params.presetId || "cvpr-double"] || JOURNAL_FIGURE_PRESETS["cvpr-double"];
  const wMm = params.widthMm && params.widthMm > 10 ? params.widthMm : preset.widthMm;
  const hMm = params.heightMm && params.heightMm > 10 ? params.heightMm : preset.heightMm;
  const cols = Math.max(0, Math.min(6, Math.round(params.subPanelsCols ?? 0)));

  if (!/\.ai$/i.test(params.saveAiAbsPath) || existsSync(params.saveAiAbsPath))
    throw new AppError(409, "画板必须使用未占用的 .ai 文件名");
  if (![wMm, hMm, cols].every(Number.isFinite) || Math.max(wMm, hMm) > 1500)
    throw new AppError(400, "画板尺寸无效");
  mkdirSync(path.dirname(params.saveAiAbsPath), { recursive: true });
  const escapedAi = path.resolve(params.saveAiAbsPath).replace(/\\/g, "/");

  await executeIllustratorExtendScript(`
    var wPt = PA.mm(${wMm});
    var hPt = PA.mm(${hMm});
    var preset = new DocumentPreset();
    preset.width = wPt;
    preset.height = hPt;
    preset.colorMode = DocumentColorSpace.RGB;
    preset.units = RulerUnits.Millimeters;

    var d = app.documents.addDocument(DocumentColorSpace.RGB, preset);
    d.layers[0].name = "Main_Figure";

    if (${cols} > 1) {
      var guideLyr = PA.ensureLayer("Subpanel_Layout", d);
      var margin = PA.mm(4);
      var gap = PA.mm(4.5);
      var usableW = wPt - margin * 2 - gap * (${cols} - 1);
      var cellW = usableW / ${cols};
      var cellH = hPt - margin * 2 - PA.mm(5);
      var letters = ["(a)", "(b)", "(c)", "(d)", "(e)", "(f)"];
      for (var c = 0; c < ${cols}; c++) {
        var cx = margin + c * (cellW + gap);
        PA.panelLabel(cx, margin - 1, letters[c]);
        PA.box(cx, margin + PA.mm(4.2), cellW, cellH, {
          layer: "Subpanel_Layout",
          fillHex: "#F8FAFC",
          strokeHex: "#CBD5E1",
          strokeWidth: 0.75,
          dashed: true,
          radius: 4,
          label: "Subfigure " + letters[c],
          fontSize: ${preset.recommendedPt},
          textHex: "#64748B"
        });
      }
    }

    var saveFile = new File("${escapedAi}");
    var aiOpts = new IllustratorSaveOptions();
    aiOpts.pdfCompatible = true;
    aiOpts.embedICCProfile = true;
    if(saveFile.exists)throw new Error("Destination already exists");
    d.saveAs(saveFile, aiOpts);
    return { savedTo: saveFile.fsName };
  `);

  const doc = await inspectIllustratorActiveDocument();
  assertDocument(doc, params.saveAiAbsPath);
  const prev = await boundIllustrator(params.saveAiAbsPath, () => exportActiveArtboardPreviewPng());
  return {
    doc,
    aiFilePath: path.resolve(params.saveAiAbsPath),
    previewPngPath: prev.pngPath,
  };
}

/**
 * Batch-unifies all fonts, font size bounds, and academic color palette on the active Illustrator document!
 */
export async function harmonizeIllustratorAcademicStyle(params: {
  fontFamily?: string; // e.g. "ArialMT", "Helvetica", "TimesNewRomanPSMT"
  minPt?: number;
  maxPt?: number;
  paletteId?: string; // "none" | "okabe-ito" | "nature-slate" | "ieee-classic"
  lockedColors?: string[]; // e.g. ["#0066BB"] - preserve series sharing these original colors
  lockedSeriesNames?: string[]; // e.g. ["Ours", "Series A"] - lock series & matching legend/bar color
}): Promise<{
  updatedTextCount: number;
  recoloredShapeCount: number;
  recoloredFillCount?: number;
  recoloredStrokeCount?: number;
  preservedShapeCount?: number;
  lockedShapeCount?: number;
  affectedObjects?: string[];
  doc: IllustratorDocumentSummary;
  previewPngPath: string;
}> {
  const fontName = params.fontFamily || "ArialMT";
  const minPt = params.minPt ?? 7;
  const maxPt = params.maxPt ?? 10.5;
  if (!Number.isFinite(minPt) || !Number.isFinite(maxPt) || minPt <= 0 || minPt > maxPt || maxPt > 500)
    throw new AppError(400, "字号范围无效");
  const pal =
    params.paletteId && params.paletteId !== "none" ? ACADEMIC_COLOR_PALETTES[params.paletteId] : undefined;

  const palJson = pal ? JSON.stringify(pal) : "null";
  const lockedColorsJson = JSON.stringify(Array.isArray(params.lockedColors) ? params.lockedColors : []);
  const lockedNamesJson = JSON.stringify(
    Array.isArray(params.lockedSeriesNames) ? params.lockedSeriesNames : [],
  );

  const res = await executeIllustratorExtendScript<{
    updatedTextCount: number;
    recoloredShapeCount: number;
    recoloredFillCount: number;
    recoloredStrokeCount: number;
    preservedShapeCount: number;
    lockedShapeCount: number;
    affectedObjects: string[];
  }>(`
    var d = PA.doc();
    var targetFontRegular = PA.findFont(${JSON.stringify(fontName)}, false);
    var targetFontBold = PA.findFont(${JSON.stringify(fontName)}, true);
    var pal = ${palJson};
    var rawLockedColors = ${lockedColorsJson};
    var rawLockedNames = ${lockedNamesJson};

    function paParseColor(c) {
      if (!c) return { kind: "none", key: "" };
      if (typeof c === "string") {
        var h = c.replace(/^#/, "");
        if (h.length === 3) h = h.charAt(0) + h.charAt(0) + h.charAt(1) + h.charAt(1) + h.charAt(2) + h.charAt(2);
        if (/^[0-9a-fA-F]{6}$/.test(h)) {
          var n = parseInt(h, 16);
          var r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
          var hi = Math.max(r, Math.max(g, b)), lo = Math.min(r, Math.min(g, b));
          return { kind: (hi - lo) <= 14 ? "neutral" : "chromatic", key: "RGB:" + r + "," + g + "," + b };
        }
        return { kind: "chromatic", key: "STR:" + c.toUpperCase() };
      }
      var t = "";
      try { t = String(c.typename || ""); } catch (_et) {}
      if (t === "GradientColor" || t === "PatternColor") return { kind: "preserve", key: "__PRESERVE__" };
      if (c.red !== undefined && c.green !== undefined && c.blue !== undefined) {
        var rr = Math.round(c.red), gg = Math.round(c.green), bb = Math.round(c.blue);
        var rHi = Math.max(rr, Math.max(gg, bb)), rLo = Math.min(rr, Math.min(gg, bb));
        return { kind: (rHi - rLo) <= 14 ? "neutral" : "chromatic", key: "RGB:" + rr + "," + gg + "," + bb };
      }
      if (c.cyan !== undefined && c.magenta !== undefined && c.yellow !== undefined && c.black !== undefined) {
        var cc = Math.round(c.cyan), mm = Math.round(c.magenta), yy = Math.round(c.yellow), kk = Math.round(c.black);
        var cNeutral = Math.max(cc, Math.max(mm, yy)) - Math.min(cc, Math.min(mm, yy)) <= 6;
        return { kind: cNeutral ? "neutral" : "chromatic", key: "CMYK:" + cc + "," + mm + "," + yy + "," + kk };
      }
      if (c.gray !== undefined) {
        return { kind: "neutral", key: "GRAY:" + Math.round(c.gray) };
      }
      return { kind: "chromatic", key: "" };
    }

    var updatedTextCount = 0;
    for (var i = 0; i < d.textFrames.length; i++) {
      var tf = d.textFrames[i];
      if (tf.locked || tf.hidden) continue;
      var tr = tf.textRange;
      var curFontName = "";
      try { curFontName = tr.characterAttributes.textFont.name; } catch (_e) {}
      var wasBold = /bold|black|heavy|semibold/i.test(curFontName);
      var fToApply = wasBold ? (targetFontBold || targetFontRegular) : targetFontRegular;
      if (fToApply) tr.characterAttributes.textFont = fToApply;

      var curSz = tr.characterAttributes.size;
      if (curSz < ${minPt}) tr.characterAttributes.size = ${minPt};
      else if (curSz > ${maxPt}) tr.characterAttributes.size = ${maxPt};

      if (pal && pal.text) {
        tr.characterAttributes.fillColor = PA.hex(pal.text);
      }
      updatedTextCount++;
    }

    var recoloredShapeCount = 0;
    var recoloredFillCount = 0;
    var recoloredStrokeCount = 0;
    var preservedShapeCount = 0;
    var lockedShapeCount = 0;
    var affectedObjects = [];
    if (pal) {
      var lockedColorKeys = {};
      for (var lc = 0; lc < rawLockedColors.length; lc++) {
        var lInfo = paParseColor(String(rawLockedColors[lc] || ""));
        if (lInfo.key) lockedColorKeys[lInfo.key] = true;
      }
      if (rawLockedNames.length > 0) {
        for (var q = 0; q < d.pathItems.length; q++) {
          var qi = d.pathItems[q];
          if (qi.locked || qi.hidden || qi.guides || qi.clipping) continue;
          var qName = String(qi.name || "").toLowerCase();
          if (!qName) continue;
          var matchedLockName = false;
          for (var ln = 0; ln < rawLockedNames.length; ln++) {
            var needle = String(rawLockedNames[ln] || "").toLowerCase().replace(/^\\s+|\\s+$/g, "");
            if (needle && qName.indexOf(needle) >= 0) {
              matchedLockName = true;
              break;
            }
          }
          if (matchedLockName) {
            var qFill = qi.filled ? paParseColor(qi.fillColor) : { kind: "none", key: "" };
            var qStroke = qi.stroked ? paParseColor(qi.strokeColor) : { kind: "none", key: "" };
            if (qFill.kind === "chromatic" && qFill.key) lockedColorKeys[qFill.key] = true;
            if (qStroke.kind === "chromatic" && qStroke.key) lockedColorKeys[qStroke.key] = true;
          }
        }
      }

      var availFills = [];
      var availStrokes = [];
      for (var piIdx = 0; piIdx < pal.fills.length; piIdx++) {
        var pfKey = paParseColor(pal.fills[piIdx]).key;
        var psKey = paParseColor(pal.strokes[piIdx % pal.strokes.length]).key;
        if (lockedColorKeys[pfKey] || lockedColorKeys[psKey]) continue;
        availFills.push(pal.fills[piIdx]);
        availStrokes.push(pal.strokes[piIdx % pal.strokes.length]);
      }
      if (availFills.length === 0) {
        availFills = pal.fills;
        availStrokes = pal.strokes;
      }

      var colorIdx = 0;
      var slotMap = {};
      function slotFor(key) {
        if (key && slotMap.hasOwnProperty(key)) return slotMap[key];
        var s = colorIdx++;
        if (key) slotMap[key] = s;
        return s;
      }
      for (var p = 0; p < d.pathItems.length; p++) {
        var pi = d.pathItems[p];
        if (pi.locked || pi.hidden || pi.guides || pi.clipping) continue;
        var pName = String(pi.name || "");
        var fillInfo = pi.filled ? paParseColor(pi.fillColor) : { kind: "none", key: "" };
        var strokeInfo = pi.stroked ? paParseColor(pi.strokeColor) : { kind: "none", key: "" };
        if (
          fillInfo.kind === "preserve" ||
          strokeInfo.kind === "preserve" ||
          /colorbar|colourbar|color[-_\\s]*scale|heatmap|色标/i.test(pName)
        ) {
          preservedShapeCount++;
          continue;
        }
        if (
          (fillInfo.key && lockedColorKeys[fillInfo.key]) ||
          (strokeInfo.key && lockedColorKeys[strokeInfo.key])
        ) {
          preservedShapeCount++;
          lockedShapeCount++;
          continue;
        }
        if (pi.width < 9 && pi.height < 9 && pi.closed && !pi.stroked) {
          var nextHead = PA.hex("#334155");
          if (fillInfo.key !== "RGB:51,65,85") {
            pi.fillColor = nextHead;
            recoloredShapeCount++;
            recoloredFillCount++;
            if (affectedObjects.length < 40) affectedObjects.push("#" + p + " " + (pName || "箭头") + " (填充)");
          }
          continue;
        }
        if (pi.filled && pi.width > 12 && pi.height > 10) {
          var fSlot = slotFor(fillInfo.key || ("fill:" + p));
          pi.fillColor = PA.hex(availFills[fSlot % availFills.length]);
          recoloredFillCount++;
          if (pi.stroked) {
            pi.strokeColor = PA.hex(availStrokes[fSlot % availStrokes.length]);
            recoloredStrokeCount++;
          }
          recoloredShapeCount++;
          if (affectedObjects.length < 40) {
            affectedObjects.push("#" + p + " " + (pName || "图形") + (pi.stroked ? " (填充+描边)" : " (填充)"));
          }
        } else if (pi.stroked && !pi.filled) {
          if (strokeInfo.kind === "neutral") {
            if (strokeInfo.key !== "RGB:71,85,105") {
              pi.strokeColor = PA.hex("#475569");
              recoloredShapeCount++;
              recoloredStrokeCount++;
              if (affectedObjects.length < 40) affectedObjects.push("#" + p + " " + (pName || "中性轴线") + " (描边)");
            }
          } else {
            var sSlot = slotFor(strokeInfo.key || ("stroke:" + p));
            pi.strokeColor = PA.hex(availStrokes[sSlot % availStrokes.length]);
            recoloredShapeCount++;
            recoloredStrokeCount++;
            if (affectedObjects.length < 40) affectedObjects.push("#" + p + " " + (pName || "曲线/描边") + " (描边)");
          }
        }
      }
    }

    return {
      updatedTextCount: updatedTextCount,
      recoloredShapeCount: recoloredShapeCount,
      recoloredFillCount: recoloredFillCount,
      recoloredStrokeCount: recoloredStrokeCount,
      preservedShapeCount: preservedShapeCount,
      lockedShapeCount: lockedShapeCount,
      affectedObjects: affectedObjects
    };
  `);

  const doc = await inspectIllustratorActiveDocument();
  const prev = await exportActiveArtboardPreviewPng();
  return {
    ...res,
    doc,
    previewPngPath: prev.pngPath,
  };
}

/**
 * Saves `.ai` master source + exports publication-ready vector `.pdf` and high-DPI `.png`
 * directly into the paper's `figures/` directory, returning ready-to-use LaTeX `\begin{figure}` code!
 */
export async function exportIllustratorFigureForLatex(params: {
  paperDir: string;
  scratch?: boolean; // The preview workflow closes the active PDF and publishes the untouched AI save.
  figureBaseName: string; // e.g. "framework" -> saves figures/framework.ai, figures/framework.pdf, figures/framework.png
  subDir?: string; // defaults to "figures"
  caption?: string;
  label?: string;
  doubleColumn?: boolean;
}): Promise<{
  aiRelPath: string;
  pdfRelPath: string;
  pngRelPath: string;
  latexSnippet: string;
  previewPngPath: string;
  linkedFiles?: string[];
}> {
  const cleanStem =
    params.figureBaseName
      .trim()
      .replace(/\.(ai|pdf|png|svg|eps)$/i, "")
      .replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_") || "figure_ai";
  const folderRel = (params.subDir ?? "figures").trim().replace(/^[/\\]+|[/\\]+$/g, "") || "figures";
  const outDirAbs = resolveUnder(params.paperDir, folderRel);
  mkdirSync(outDirAbs, { recursive: true });

  const aiAbs = path.join(outDirAbs, `${cleanStem}.ai`);
  const pdfAbs = path.join(outDirAbs, `${cleanStem}.pdf`);
  const pngAbs = path.join(outDirAbs, cleanStem + ".png");
  if ([aiAbs, pdfAbs, pngAbs].some((f) => existsSync(f)))
    throw new AppError(409, "已有同名插图文件，请改名后导出");

  const { linkedFiles } = await executeIllustratorExtendScript<{ linkedFiles: string[] }>(`
    var d = PA.doc(), linkedFiles = PA.linkedFiles(d);

    // Persist the editable master before any export-only PDF conversion.
    var aiFile = new File("${aiAbs.replace(/\\/g, "/")}");
    var aiOpts = new IllustratorSaveOptions();
    aiOpts.pdfCompatible = true;
    aiOpts.embedICCProfile = true;
    aiOpts.embedLinkedFiles = false;
    d.saveAs(aiFile, aiOpts);
    if (paJsonStringify(PA.linkedFiles(d)) !== paJsonStringify(linkedFiles))
      throw new Error("保存图稿时外部链接已变化，已停止导出");

    var pngFile = new File("${pngAbs.replace(/\\/g, "/")}");
    var pngOpts = new ExportOptionsPNG24();
    pngOpts.antiAliasing = true;
    pngOpts.transparency = false;
    pngOpts.artBoardClipping = true;
    pngOpts.horizontalScale = 350;
    pngOpts.verticalScale = 350;
    d.exportFile(pngFile, ExportType.PNG24, pngOpts);

    var pdfFile = new File("${pdfAbs.replace(/\\/g, "/")}");
    var pdfOpts = new PDFSaveOptions();
    pdfOpts.compatibility = PDFCompatibility.ACROBAT6;
    pdfOpts.preserveEditability = false;
    pdfOpts.artboardRange = String(d.artboards.getActiveArtboardIndex() + 1);
    d.saveAs(pdfFile, pdfOpts);
    ${params.scratch ? "" : "d.saveAs(aiFile, aiOpts);"}

    return { linkedFiles: linkedFiles };
  `);

  const output = describeFigureOutput({ ...params, figureBaseName: cleanStem, subDir: folderRel }, pngAbs);
  return params.scratch ? { ...output, linkedFiles } : output;
}

export function describeFigureOutput(
  params: {
    figureBaseName: string;
    subDir: string;
    caption?: string;
    label?: string;
    doubleColumn?: boolean;
  },
  pngAbs: string,
) {
  const { figureBaseName: cleanStem, subDir: folderRel } = params;
  const aiRelPath = `${folderRel}/${cleanStem}.ai`;
  const pdfRelPath = `${folderRel}/${cleanStem}.pdf`;
  const pngRelPath = `${folderRel}/${cleanStem}.png`;

  const envName = params.doubleColumn ? "figure*" : "figure";
  const widthExpr = params.doubleColumn ? "0.96\\textwidth" : "0.95\\linewidth";
  // A filename can contain characters not covered by the paper's text fonts.
  const capText =
    params.caption?.trim() ||
    (/^[A-Za-z0-9._-]+$/.test(cleanStem)
      ? `Overview of ${cleanStem.replace(/[_-]+/g, " ")}.`
      : "Figure overview.");
  const lblText = params.label?.trim() || `fig:${cleanStem}`;

  const latexSnippet = [
    `\\begin{${envName}}[t]`,
    `  \\centering`,
    `  \\includegraphics[width=${widthExpr}]{${pdfRelPath}}`,
    `  \\caption{${capText}}`,
    `  \\label{${lblText}}`,
    `\\end{${envName}}`,
  ].join("\n");

  return {
    aiRelPath,
    pdfRelPath,
    pngRelPath,
    latexSnippet,
    previewPngPath: pngAbs,
  };
}

/**
 * Reuses Orca's built-in `orca computer` desktop vision engine in background mode
 * to capture the live Adobe Illustrator window screenshot without reinventing screen capture!
 */
export async function captureIllustratorViaOrcaComputer(orcaCliBin: string): Promise<{
  captured: boolean;
  screenshotPath?: string;
  windowTitle?: string;
}> {
  try {
    const { stdout } = await execFileAsync(
      orcaCliBin,
      [
        "computer",
        "get-app-state",
        "--app",
        "Illustrator",
        "--screenshot-max-edge",
        "1400",
        "--environment",
        "local",
        "--json",
      ],
      { timeout: 12_000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      ok?: boolean;
      result?: {
        snapshot?: { window?: { title?: string } };
        screenshot?: { path?: string };
      };
    };
    const shotPath = parsed.result?.screenshot?.path;
    if (parsed.ok && shotPath && existsSync(shotPath)) {
      return {
        captured: true,
        screenshotPath: shotPath,
        windowTitle: parsed.result?.snapshot?.window?.title,
      };
    }
    return { captured: false };
  } catch {
    return { captured: false };
  }
}

interface IllustratorItemInfo {
  name: string;
  groupPath: string;
  layerPath: string;
  xPt: number;
  yPt: number;
  wPt: number;
  hPt: number;
}

export interface IllustratorRegionHitReport {
  index: number;
  xMinPt: number;
  yMinPt: number;
  xMaxPt: number;
  yMaxPt: number;
  xMinMm: number;
  yMinMm: number;
  xMaxMm: number;
  yMaxMm: number;
  truncated: boolean;
  hitTexts: Array<IllustratorItemInfo & { textFrameIndex: number; contents: string; fontSize: number }>;
  hitGroups: Array<IllustratorItemInfo & { groupItemIndex: number; itemCount: number }>;
  hitPaths: Array<
    IllustratorItemInfo & {
      pathItemIndex: number;
      compound: boolean;
      parts: number;
      filled: boolean;
      stroked: boolean;
      closed: boolean;
      points: number;
      arrowhead: boolean;
    }
  >;
}

/**
 * Maps user-drawn percentage bounding boxes (`0..100%`) onto exact Illustrator artboard coordinates (`pt` & `mm`)
 * and returns all native `textFrames` and `pathItems` overlapping each circled region!
 */
export type IllustratorRegion = {
  index: number;
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  shape?: "rect" | "ellipse";
};
/** Pure script builder so the host code can also be exercised on simulated Illustrator documents. */
export function regionHitsJsx(regions: IllustratorRegion[]) {
  if (!regions.length) return "return [];";
  const regionsJson = JSON.stringify(regions);
  return `
    var d = PA.doc(), ab = PA.ab(d), regs = ${regionsJson}, out = [];
    function round(x) { return Math.round(x * 10) / 10; }

    for (var r = 0; r < regs.length; r++) {
      var rg = regs[r];
      var x1 = round(ab.width * rg.xPct / 100), y1 = round(ab.height * rg.yPct / 100);
      var x2 = round(ab.width * (rg.xPct + rg.wPct) / 100), y2 = round(ab.height * (rg.yPct + rg.hPct) / 100);
      out.push({
        index: rg.index,
        xMinPt: x1, yMinPt: y1, xMaxPt: x2, yMaxPt: y2,
        xMinMm: PA.toMm(x1), yMinMm: PA.toMm(y1), xMaxMm: PA.toMm(x2), yMaxMm: PA.toMm(y2),
        truncated: false, hitTexts: [], hitPaths: [], hitGroups: []
      });
    }

    // Require all corners for group moves and compounds with shared appearance.
    function intersects(bounds, region, ellipse, full) {
      var left = bounds[0] - ab.left, top = ab.top - bounds[1];
      var right = bounds[2] - ab.left, bottom = ab.top - bounds[3];
      var rx = (region.xMaxPt - region.xMinPt)/2, ry = (region.yMaxPt - region.yMinPt)/2;
      var cx = region.xMinPt + rx, cy = region.yMinPt + ry;
      var dx = full ? Math.max(cx-left, right-cx) : Math.max(left-cx, cx-right, 0);
      var dy = full ? Math.max(cy-top, bottom-cy) : Math.max(top-cy, cy-bottom, 0);
      if (dx > rx + 0.1 || dy > ry + 0.1) return false;
      return !ellipse || dx*dx/((rx+0.1)*(rx+0.1)) + dy*dy/((ry+0.1)*(ry+0.1)) <= 1;
    }

    // Collect the outline only for candidate paths. Approximate cubic Beziers
    // to a fraction of a point and reuse the resulting segments for all pins.
    function outline(item) {
      var points = item.pathPoints, count = points.length, result = [];
      if (!count) return result;
      var a = points[0], v = a.anchor;
      result.push(v);
      for (var i = 1; i < count + (item.closed ? 1 : 0); i++) {
        var b = points[i % count], w = b.anchor, u = a.rightDirection, t = b.leftDirection;
        if (u[0] !== v[0] || u[1] !== v[1] || t[0] !== w[0] || t[1] !== w[1]) {
          var bend = Math.max(Math.abs(v[0]-2*u[0]+t[0]), Math.abs(v[1]-2*u[1]+t[1]),
            Math.abs(u[0]-2*t[0]+w[0]), Math.abs(u[1]-2*t[1]+w[1]));
          var steps = Math.min(128, Math.ceil(Math.sqrt(4*bend)));
          for (var j = 1; j < steps; j++) {
            var z = j / steps, q = 1-z;
            result.push([q*q*q*v[0]+3*q*q*z*u[0]+3*q*z*z*t[0]+z*z*z*w[0],
                         q*q*q*v[1]+3*q*q*z*u[1]+3*q*z*z*t[1]+z*z*z*w[1]]);
          }
        }
        result.push(w);
        a = b; v = w;
      }
      if (item.filled && !item.closed) result.push(result[0]);
      return result;
    }

    // Test segments against the normalized rectangle/ellipse, and include an
    // interior pin only if the original object has a fill at its center.
    function touches(points, region, ellipse, pad, filled, evenodd) {
      var rx = (region.xMaxPt-region.xMinPt)/2, ry = (region.yMaxPt-region.yMinPt)/2;
      var cx = ab.left+region.xMinPt+rx, cy = ab.top-region.yMinPt-ry;
      rx += pad; ry += pad;
      var winding = 0;
      for (var i=1; i<points.length; i++) {
        var a = points[i-1], b = points[i], x = (a[0]-cx)/rx, y = (cy-a[1])/ry;
        var dx = (b[0]-a[0])/rx, dy = (a[1]-b[1])/ry;
        if (filled && ((y<=0 && y+dy>0) || (y>0 && y+dy<=0)) && x-y*dx/dy>0)
          winding += dy>0 ? 1 : -1;
        if (Math.min(x,x+dx)>1 || Math.max(x,x+dx)<-1 || Math.min(y,y+dy)>1 || Math.max(y,y+dy)<-1) continue;
        if (!ellipse) {
          if (Math.abs(x*dy-y*dx) <= Math.abs(dx)+Math.abs(dy)) return true;
        } else {
          var t = Math.max(0, Math.min(1, -(x*dx+y*dy)/(dx*dx+dy*dy || 1)));
          x += t*dx; y += t*dy;
          if (x*x + y*y <= 1) return true;
        }
      }
      return evenodd ? winding % 2 !== 0 : winding !== 0;
    }

    // Illustrator's document-level collections include nested artwork. Scan
    // each once rather than traversing thousands of DOM objects per pin.
    function collect(collection, key, limit) {
      var length = collection.length;
      for (var i = 0; i < length; i++) {
        var item = collection[i], target = item;
        var path = key === "hitPaths", group = key === "hitGroups";
        var compound = path && item.parent.typename === "CompoundPathItem";
        if (compound) {
          target = item.parent;
          var first = target.pathItems[0];
          if (first !== item && (!item.uuid || first.uuid !== item.uuid)) continue;
        }
        var bounds = target.visibleBounds, info = null, points = null, targets = [];
        for (var j = 0; j < out.length; j++) {
          var hit = out[j], ellipse = regs[j].shape === "ellipse";
          if (!intersects(bounds, hit, ellipse, group || compound)) continue;
          if (hit[key].length >= limit) { hit.truncated = true; continue; }
          targets.push(j);
        }
        if (!targets.length || !PA.editable(item)) continue;
        if ((compound || group) && !PA.movable(target, 0)) continue;
        if (path && !item.stroked && !item.filled) continue;
        for (var k = 0; k < targets.length; k++) {
          var n = targets[k], region = out[n];
          if (path && !compound) {
            if (!points) points = outline(item);
            if (!touches(points, region, regs[n].shape === "ellipse",
                item.stroked ? Math.max(1, item.strokeWidth/2) : 0.2, item.filled, item.evenodd)) continue;
          }
          if (!info) {
            info = PA.itemInfo(target, ab);
            if (group) {
              info.groupItemIndex = i;
              info.itemCount = item.pageItems.length;
            } else if (path) {
              info.pathItemIndex = i;
              info.compound = compound;
              info.parts = compound ? target.pathItems.length : 1;
              info.filled = Boolean(item.filled);
              info.stroked = Boolean(item.stroked);
              info.closed = Boolean(item.closed);
              info.points = item.pathPoints.length;
              info.arrowhead = Boolean(PA.arrowhead(item));
            } else {
              info.textFrameIndex = i;
              info.contents = String(item.contents || "").slice(0, 1000);
              info.fontSize = 0;
              try { info.fontSize = round(item.textRange.characterAttributes.size); } catch (_e) {}
            }
          }
          region[key].push(info);
        }
      }
    }
    collect(d.textFrames, "hitTexts", 32);
    collect(d.pathItems, "hitPaths", 64);
    collect(d.groupItems, "hitGroups", 24);
    return out;
  `;
}

export async function inspectIllustratorRegionHits(
  regions: IllustratorRegion[],
): Promise<IllustratorRegionHitReport[]> {
  if (!regions.length) return [];
  return executeIllustratorExtendScript<IllustratorRegionHitReport[]>(regionHitsJsx(regions));
}

/** Inspect the exact on-disk artwork pictured by a file annotation. Never activate, save or
 * close the user's source. The entire inspection runs in one host call, on a unique copy. */
export async function inspectIllustratorFileCopy(
  source: string,
  copy: string,
  regions: IllustratorRegion[],
  useSavedVersion: boolean,
) {
  const literal = (p: string) => JSON.stringify(p.replace(/\\/g, "/"));
  return executeIllustratorExtendScript<
    | { unsaved: true }
    | { unsaved: false; doc: IllustratorDocumentSummary; hitReports: IllustratorRegionHitReport[] }
  >(`
    var original = String(new File(${literal(source)}).fsName).toLowerCase();
    var scratch = new File(${literal(copy)});
    var scratchName = String(scratch.fsName).toLowerCase();
    for (var j = 0; j < app.documents.length; j++) {
      var existing = app.documents[j], filename = "";
      try { filename = String(existing.fullName.fsName).toLowerCase(); } catch (e) {}
      if (filename === scratchName) throw new Error("Preview copy is already open");
      if (filename === original && !existing.saved && !${useSavedVersion}) return { unsaved: true };
    }
    var fresh = app.open(scratch);
    if (!fresh || String(fresh.fullName.fsName).toLowerCase() !== scratchName)
      throw new Error("Cannot identify the temporary Illustrator document");
    try {
      ${documentGuard(copy)}
      var summary = (function() { ${documentSummaryJsx} })();
      var hits = (function() { ${regionHitsJsx(regions)} })();
      return { unsaved: false, doc: summary, hitReports: hits };
    } finally {
      if (String(fresh.fullName.fsName).toLowerCase() === scratchName)
        fresh.close(SaveOptions.DONOTSAVECHANGES);
    }
  `);
}
