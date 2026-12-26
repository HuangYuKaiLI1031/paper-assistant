import { parse } from "acorn";
import { z } from "zod";
import { AppError } from "../lib/files.js";
import type { IllustratorRegionHitReport } from "./illustratorBridge.js";

const point = z.number().min(0).max(20000);
const label = z.string().max(1000);
const layer = z.string().min(1).max(120).default("Paper Edits");
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
const size = z.number().min(1).max(144).default(9);
const at = { x: point, y: point, layer };
const style = z
  .strictObject({
    type: z.literal("stylePath"),
    index: z.number().int().nonnegative(),
    strokeHex: color.optional(),
    fillHex: color.optional(),
    dashed: z.boolean().optional(),
  })
  .refine((s) => s.fillHex !== undefined || s.strokeHex !== undefined || s.dashed !== undefined);
const offset = z.number().min(-20000).max(20000);
const move = z
  .strictObject({
    type: z.literal("moveGroup"),
    index: z.number().int().nonnegative(),
    dx: offset,
    dy: offset,
  })
  .refine((m) => m.dx !== 0 || m.dy !== 0);
const op = z.discriminatedUnion("type", [
  style,
  move,
  z.strictObject({ type: z.literal("text"), ...at, text: label, hex: color.optional(), fontSize: size }),
  z.strictObject({
    type: z.literal("box"),
    ...at,
    w: point.positive(),
    h: point.positive(),
    label,
    fillHex: color.optional(),
    strokeHex: color.optional(),
    fontSize: size,
  }),
  z.strictObject({ type: z.literal("arrow"), ...at, x2: point, y2: point, strokeHex: color.optional() }),
  z.strictObject({
    type: z.literal("replaceText"),
    index: z.number().int().nonnegative(),
    original: label.min(1),
    text: label,
  }),
]);
const figureSchema = z.strictObject({ summary: z.string().min(1), operations: z.array(op).max(200) });
const literal = (value: unknown) =>
  JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

export function validateScript(code: string) {
  if (!code.trim() || code.length > 128000) throw new AppError(422, "脚本为空或过长");
  try {
    parse(code, { ecmaVersion: 3, allowReturnOutsideFunction: true });
  } catch {
    throw new AppError(422, "脚本不符合 ExtendScript ES3 语法，请重新生成");
  }
  return code;
}

export function figureOperations(obj: unknown, regions: IllustratorRegionHitReport[] = []) {
  const checked = figureSchema.safeParse(obj);
  if (!checked.success || (!regions.length && !checked.data.operations.length))
    throw new AppError(502, "绘图操作格式无效，未执行任何脚本");
  const { summary, operations } = checked.data;
  if (!operations.length)
    throw new AppError(422, "未能可靠定位可编辑对象。请缩小圈选范围、注明图组名称或核对图层是否锁定");
  const paths = new Map(regions.flatMap((r) => r.hitPaths.map((p) => [p.pathItemIndex, p] as const)));
  const frames = new Map(
    regions.flatMap((r) => (r.hitTexts || []).map((t) => [t.textFrameIndex, t] as const)),
  );
  const groups = new Map(
    regions.flatMap((r) => (r.hitGroups || []).map((g) => [g.groupItemIndex, g] as const)),
  );
  const changed = new Set<string>();
  const preflight: string[] = [];
  const moves: IllustratorRegionHitReport["hitGroups"] = [];
  const contains = (a: (typeof moves)[number], b: (typeof moves)[number]) =>
    a.xPt <= b.xPt + 0.1 &&
    a.yPt <= b.yPt + 0.1 &&
    a.xPt + a.wPt >= b.xPt + b.wPt - 0.1 &&
    a.yPt + a.hPt >= b.yPt + b.hPt - 0.1;
  const order = { stylePath: 0, replaceText: 1, moveGroup: 2, box: 3, text: 3, arrow: 3 };
  // Capture groups first and finish all index-based edits before inserting new items.
  const edits = operations
    .sort((a, b) => order[a.type] - order[b.type])
    .map((item) => {
      if ("index" in item) {
        const key = item.type + ":" + item.index;
        if (changed.has(key)) throw new AppError(422, "修改方案中存在重复对象，请合并同一对象的修改要求");
        changed.add(key);
      }
      switch (item.type) {
        case "moveGroup": {
          const hit = groups.get(item.index);
          if (!hit) throw new AppError(422, "请完整圈选一个可移动图组，并检查组内是否有锁定、隐藏或蒙版对象");
          if (moves.some((g) => contains(hit, g) || contains(g, hit)))
            throw new AppError(422, "图组互相包含，请选择一个层级，避免重复移动");
          moves.push(hit);
          const key = "paGroup" + item.index;
          preflight.push("var " + key + " = PA.groupToMove(" + item.index + "," + literal(hit) + ");");
          return "PA.moveGroup(" + key + "," + item.dx + "," + item.dy + ");";
        }
        case "stylePath": {
          const hit = paths.get(item.index);
          if (
            !hit ||
            ((item.strokeHex || item.dashed !== undefined) && !hit.stroked) ||
            (item.fillHex && !hit.filled)
          )
            throw new AppError(422, "请只修改圈选路径已有的填色或描边。复合路径需要完整圈选");
          return (
            "PA.stylePath(" +
            item.index +
            "," +
            literal(hit) +
            "," +
            literal({ strokeHex: item.strokeHex, fillHex: item.fillHex, dashed: item.dashed }) +
            ");"
          );
        }
        case "text":
          return (
            "PA.text(" +
            [
              item.x,
              item.y,
              literal(item.text),
              literal({ layer: item.layer, fontSize: item.fontSize, hex: item.hex }),
            ].join(",") +
            ");"
          );
        case "box":
          return (
            "PA.box(" +
            [
              item.x,
              item.y,
              item.w,
              item.h,
              literal({
                layer: item.layer,
                label: item.label,
                fontSize: item.fontSize,
                fillHex: item.fillHex,
                strokeHex: item.strokeHex,
              }),
            ].join(",") +
            ");"
          );
        case "arrow":
          return (
            "PA.arrow(" +
            [
              item.x,
              item.y,
              item.x2,
              item.y2,
              literal({ layer: item.layer, strokeHex: item.strokeHex }),
            ].join(",") +
            ");"
          );
        case "replaceText": {
          const hit = frames.get(item.index);
          if (regions.length && (!hit || hit.contents !== item.original))
            throw new AppError(422, "只能替换圈选区域内匹配原文的可编辑文本框，请核对原文和圈选位置");
          return (
            "PA.replaceText(" +
            item.index +
            "," +
            literal(hit || null) +
            "," +
            literal(item.original) +
            "," +
            literal(item.text) +
            ");"
          );
        }
      }
    });
  return { summary, jsxCode: validateScript([...preflight, ...edits].join("\n")) };
}

const lineColors: Record<string, string> = {
  紫色: "#800080",
  红色: "#FF0000",
  蓝色: "#0000FF",
  绿色: "#008000",
  橙色: "#FFA500",
  黄色: "#FFFF00",
  黑色: "#000000",
  灰色: "#808080",
  白色: "#FFFFFF",
};

// Only handle fully understood requests locally. Mixed edits and free prose go to Orca.
function parseLineStyle(note: string) {
  const compact = note
    .normalize("NFKC")
    .replace(/\s/g, "")
    .replace(/[。.!]+$/, "");
  if (compact.length > 1500) return;
  const pins = /((?:#\d{1,3}(?![\da-fA-F])(?:和|与|及|、|,|&)?)+)?/;
  const subject = /(?:的)?(?:连线|连接线|箭头|线条)?(?:都|均|统一|一起)?/;
  const change = /(?:改成|改为|变为|设为|设置为|换成|调整为)?/;
  const color = /(#[a-fA-F\d]{6}|[紫红蓝绿黄橙黑灰白]色)?/;
  const syntax = [
    /^(?:请)?(?:把|将)?/,
    pins,
    subject,
    /(?:颜色|线条颜色|线色|描边颜色)?/,
    change,
    color,
    /(?:,|、|并|且)?(?:线型|线形|线条|线条样式)?/,
    change,
    /(实线|虚线)?$/,
  ];
  const match = new RegExp(syntax.map((part) => part.source).join("")).exec(compact);
  if (!match || (!match[2] && !match[3])) return;
  return {
    pins: Array.from((match[1] || "").matchAll(/#(\d+)/g), (m) => Number(m[1])),
    strokeHex: match[2] ? lineColors[match[2]] || match[2].toUpperCase() : undefined,
    dashed: match[3] ? match[3] === "虚线" : undefined,
  };
}

export function planLineStyle(
  note: string,
  annotations: Array<{ index?: number; note?: string }>,
  regions: IllustratorRegionHitReport[],
) {
  if (!regions.length || annotations.some((a) => a.note?.trim())) return;
  const request = parseLineStyle(note);
  if (!request) return;
  const { pins, strokeHex, dashed } = request;
  if (pins.some((pin) => !regions.some((r) => r.index === pin)))
    throw new AppError(422, "修改要求引用了不存在的圈选编号，请核对 # 编号");
  const selected = regions.filter((r) => !pins.length || pins.includes(r.index));
  const lines = new Map<number, z.infer<typeof style>>();
  let heads = 0;
  for (const region of selected) {
    if (region.truncated) throw new AppError(422, "圈选中对象过多，请缩小选区并圈住线身");
    const paths = region.hitPaths.filter((p) => p.stroked && !p.closed && !p.filled && !p.compound);
    if (!paths.length) {
      if (dashed === undefined) return;
      throw new AppError(
        422,
        "圈选 #" + region.index + " 没有命中可编辑连线。请圈选线身，避开文字和箭头尖端，或检查图层是否锁定。",
      );
    }
    if (paths.length > 1)
      throw new AppError(422, "圈选 #" + region.index + " 覆盖了多条连线，请缩小范围，每处只圈一条线");
    const path = paths[0];
    if (path.arrowhead && !lines.has(path.pathItemIndex)) heads++;
    lines.set(path.pathItemIndex, { type: "stylePath", index: path.pathItemIndex, strokeHex, dashed });
  }
  const ids = selected.map((r) => "#" + r.index).join("、");
  const description = [strokeHex, dashed === undefined ? undefined : dashed ? "虚线" : "实线"]
    .filter(Boolean)
    .join(" ");
  return figureOperations(
    {
      summary:
        "将 " +
        ids +
        " 命中的 " +
        lines.size +
        " 条连线改为 " +
        description +
        (strokeHex && heads ? "，同步调整 " + heads + " 个箭头尖端的颜色" : "") +
        "。其余图形保持不变。",
      operations: [...lines.values()],
    },
    regions,
  );
}

/** Handle only explicit, unambiguous fills and whole-group translations locally. */
export function planGroupedEdit(
  note: string,
  annotations: Array<{ index?: number; note?: string }>,
  regions: IllustratorRegionHitReport[],
) {
  if (!regions.length || annotations.some((a) => a.note?.trim())) return;
  const s = note
    .normalize("NFKC")
    .replace(/\s/g, "")
    .replace(/[。.!]+$/, "");
  const fill =
    /^(?:请)?(?:把|将)?(?:#(\d{1,3}))?的?(?:填充色?|填色|背景色)(?:改为|设为|改成|换成|为)?(#[\da-fA-F]{6}|[紫红蓝绿黄橙黑灰白]色)$/.exec(
      s,
    );
  const shift =
    /^(?:请)?(?:把|将)?(?:#(\d{1,3}))?的?(?:整组|图组|整个组|整个图组|组)(?:向|往)?([上下左右])移(?:动)?(\d+(?:\.\d+)?)(pt|mm|毫米|磅)$/i.exec(
      s,
    );
  const pin = (fill || shift)?.[1];
  if (!fill && !shift) return;
  if (!pin && regions.length > 1) return;
  const region = pin ? regions.find((r) => r.index === Number(pin)) : regions[0];
  if (!region) throw new AppError(422, "引用的圈选编号不存在，请核对 # 编号");
  if (region.truncated) throw new AppError(422, "圈选中对象过多，请缩小选区，或先按图层分开处理");
  if (fill) {
    const paths = region.hitPaths.filter((p) => p.filled);
    if (paths.length !== 1) throw new AppError(422, "请圈选一个已有填色的可编辑图形，复合路径需要完整圈选");
    const fillHex = lineColors[fill[2]] || fill[2].toUpperCase();
    return figureOperations(
      {
        summary: "将 #" + region.index + " 中的路径填色改为 " + fillHex + "，保留描边和分组。",
        operations: [{ type: "stylePath", index: paths[0].pathItemIndex, fillHex }],
      },
      regions,
    );
  }
  if (!shift) return;
  if (region.hitGroups.length !== 1)
    throw new AppError(422, "请完整圈选一个可移动图组。多个嵌套组请注明组名并先生成方案");
  const distance = Number(shift[3]) * (/mm|毫米/i.test(shift[4]) ? 72 / 25.4 : 1);
  const dir = shift[2],
    dx = dir === "左" ? -distance : dir === "右" ? distance : 0;
  const dy = dir === "上" ? -distance : dir === "下" ? distance : 0;
  const group = region.hitGroups[0];
  return figureOperations(
    {
      summary:
        "将 #" +
        region.index +
        " 中的图组" +
        (group.name ? "「" + group.name + "」" : "") +
        "向" +
        dir +
        "平移 " +
        shift[3] +
        " " +
        shift[4] +
        "，保留组内相对位置。",
      operations: [{ type: "moveGroup", index: group.groupItemIndex, dx, dy }],
    },
    regions,
  );
}
