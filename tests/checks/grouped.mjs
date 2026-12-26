import { save, log } from "./common.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { EXTENDSCRIPT_ACADEMIC_SDK_PRELUDE, regionHitsJsx } from "./dist/tools/illustratorBridge.js";
import { figureOperations, planGroupedEdit, validateScript } from "./dist/tools/figureOperations.js";

// Execute the actual ES3 hit test and edit scripts on an in-memory Illustrator DOM.
// The active artboard has a nonzero origin and positive Y points upward.
const pin = (xPct, yPct, wPct, hPct, shape = "rect") => ({ xPct, yPct, wPct, hPct, shape });
const whole = pin(8, 18, 34, 24),
  inside = pin(18, 33, 3, 3);
function fixture() {
  const doc = { typename: "Document", artboards: [{ artboardRect: [10, 110, 110, 10] }] };
  doc.artboards.getActiveArtboardIndex = () => 0;
  const layer = { typename: "Layer", name: "Results", parent: doc, visible: true };
  const item = (typename, parent, name, left, top, width, height) => ({
    typename,
    parent,
    name,
    editable: true,
    left,
    top,
    width,
    height,
    visibleBounds: [left, top, left + width, top - height],
  });
  const outer = item("GroupItem", layer, "Panel A", 15, 105, 90, 90);
  const inner = item("GroupItem", outer, "Legend", 20, 90, 30, 20);
  const anchors = (...a) => a.map((anchor) => ({ anchor, leftDirection: anchor, rightDirection: anchor }));
  const path = {
    ...item("PathItem", inner, "Box", 20, 90, 30, 20),
    pathPoints: anchors([20, 90], [50, 90], [50, 70], [20, 70]),
    filled: true,
    stroked: false,
    closed: true,
  };
  const frame = { ...item("TextFrame", inner, "Title", 24, 85, 16, 5), contents: "A" };
  const other = { ...item("TextFrame", outer, "Outside", 64, 85, 16, 5), contents: "A" };
  const shifts = [];
  inner.translate = (dx, dy) => shifts.push([dx, dy]);
  inner.pageItems = [frame, path];
  inner.pathItems = [path];
  outer.pageItems = [inner, other];
  doc.groupItems = [outer, inner];
  doc.pathItems = [path];
  doc.textFrames = [other, frame];
  const ctx = vm.createContext({
    $: {},
    app: { documents: [doc], activeDocument: doc },
    RGBColor: function () {},
  });
  const run = (code) => vm.runInContext(validateScript(code), ctx);
  run(EXTENDSCRIPT_ACADEMIC_SDK_PRELUDE);
  function hit(...pins) {
    const body = regionHitsJsx(pins.map((r, i) => ({ ...r, index: i + 1 })));
    return JSON.parse(run("paJsonStringify((function(){" + body + "})())"));
  }
  return { doc, layer, outer, inner, path, frame, other, hit, shifts, anchors, run };
}

async function check(id, title, fn) {
  await test(title, () => {
    fn(fixture());
    log(id, { title, pass: true });
  });
}
await check(
  "GRP1",
  "组内对象保留图层和完整组路径，修改先于整组移动",
  ({ hit, frame, other, shifts, path, run }) => {
    const [r] = hit(whole);
    assert.deepEqual(
      r.hitPaths.map((p) => [p.pathItemIndex, p.layerPath, p.groupPath]),
      [[0, "Results", "Panel A / Legend"]],
    );
    assert.deepEqual(
      r.hitGroups.map((g) => [g.groupItemIndex, g.name, g.itemCount]),
      [[1, "Legend", 2]],
    );
    assert.deepEqual(
      r.hitTexts.map((t) => t.textFrameIndex),
      [1],
    );
    const plan = figureOperations(
      {
        summary: "edit",
        operations: [
          { type: "moveGroup", index: 1, dx: 2, dy: 5 },
          { type: "replaceText", index: 1, original: "A", text: "B" },
          { type: "stylePath", index: 0, fillHex: "#0080FF" },
        ],
      },
      [r],
    );
    assert.ok(plan.jsxCode.indexOf("PA.replaceText") < plan.jsxCode.indexOf("PA.moveGroup"));
    run(plan.jsxCode);
    assert.deepEqual({ ...path.fillColor }, { red: 0, green: 128, blue: 255 });
    assert.deepEqual(shifts, [[2, -5]]);
    assert.equal(frame.contents, "B");
    assert.equal(other.contents, "A");
  },
);

await check("GRP2", "需完整圈选图组，移动尊重画板边界及毫米单位", ({ hit, shifts, path, run }) => {
  const [part, round, full] = hit(inside, { ...whole, shape: "ellipse" }, whole);
  for (const r of [part, round]) {
    assert.equal(r.hitGroups.length, 0);
    assert.throws(() => planGroupedEdit("整组右移5pt", [], [r]), /完整圈选/);
  }
  run(planGroupedEdit("#1填充改为紫色", [], [part]).jsxCode);
  assert.deepEqual({ ...path.fillColor }, { red: 128, green: 0, blue: 128 });
  assert.throws(() => run(planGroupedEdit("#3整组右移500pt", [], [full]).jsxCode), /超出画板/);
  run(planGroupedEdit("整组上移1毫米", [], [full]).jsxCode);
  assert.deepEqual(shifts, [[0, 72 / 25.4]]);
  assert.equal(planGroupedEdit("让图组更漂亮", [], [full]), undefined);
  assert.equal(planGroupedEdit("整组右移5pt", [{ note: "文字也要修改" }], [full]), undefined);
});

await check("GRP3", "拒绝跨圈改字、改错属性、重复编辑或使用过期对象", ({ hit, inner, path, frame, run }) => {
  frame.contents = "图\x03例";
  const [r] = hit(whole);
  assert.equal(r.hitTexts[0].contents, frame.contents);
  const plan = (...operations) => figureOperations({ summary: "edit", operations }, [r]);
  const style = { type: "stylePath", index: 0, fillHex: "#000000" };
  assert.throws(() => plan(), /未能可靠定位/);
  const text = { type: "replaceText", index: 1, original: frame.contents, text: "B" };
  assert.throws(() => plan({ ...text, index: 0 }), /圈选/);
  assert.throws(() => plan({ ...text, original: "wrong" }), /原文/);
  assert.throws(() => plan({ ...style, dashed: true }), /描边/);
  assert.throws(() => plan(style, style), /重复/);
  assert.throws(() => plan({ type: "moveGroup", index: 0, dx: 2, dy: 1 }), /完整圈选/);
  frame.left++;
  assert.throws(() => run(plan(text).jsxCode), /位置/);
  inner.name = "Another legend";
  assert.throws(() => run(plan(style).jsxCode), /分组/);
  assert.equal(path.fillColor, undefined);
});

await check(
  "GRP4",
  "跳过隐藏、锁定、剪切蒙版、串接文本及受保护的子对象",
  ({ hit, layer, outer, inner, path, frame }) => {
    for (const [target, key, val] of [
      [layer, "visible", false],
      [outer, "locked", true],
      [inner, "clipped", true],
      [inner, "hidden", true],
    ]) {
      const initial = target[key];
      target[key] = val;
      const [r] = hit(whole);
      assert.equal(r.hitGroups.length + r.hitPaths.length + r.hitTexts.length, 0);
      target[key] = initial;
    }
    path.clipping = true;
    frame.story = { textFrames: [frame, {}] };
    const [r] = hit(whole);
    assert.equal(r.hitGroups.length + r.hitPaths.length + r.hitTexts.length, 0);
    path.clipping = false;
    frame.locked = true;
    frame.story = undefined;
    assert.equal(hit(whole)[0].hitGroups.length, 0);
  },
);

await check("GRP5", "复合路径只允许整件改色，子路径不重复计数", ({ hit, doc, inner, path, run }) => {
  const compound = { ...path, typename: "CompoundPathItem", name: "Ring" };
  path.parent = compound;
  const hole = { ...path, name: "Hole" };
  compound.pathItems = doc.pathItems = [path, hole];
  inner.pageItems = [compound];
  const [r, part] = hit(whole, inside);
  assert.equal(part.hitPaths.length, 0);
  assert.deepEqual(
    r.hitPaths.map((p) => [p.name, p.compound, p.parts]),
    [["Ring", true, 2]],
  );
  run(planGroupedEdit("#1填色改成蓝色", [], [r]).jsxCode);
  assert.equal(path.fillColor.blue, 255);
  hole.locked = true;
  assert.equal(hit(whole)[0].hitPaths.length, 0);
});

await check("GRP6", "曲线按贝塞尔轮廓命中，忽略仅与外接框相交的标注", ({ hit, anchors, path }) => {
  Object.assign(path, {
    closed: false,
    filled: false,
    stroked: true,
    strokeWidth: 1,
    pathPoints: anchors([10, 10], [110, 10]),
    visibleBounds: [10, 85, 110, 10],
  });
  path.pathPoints[0].rightDirection = [10, 110];
  path.pathPoints[1].leftDirection = [110, 110];
  const [onCurve, offCurve] = hit(pin(48, 23, 4, 4, "ellipse"), pin(48, 76, 4, 4));
  assert.equal(onCurve.hitPaths.length, 1);
  assert.equal(offCurve.hitPaths.length, 0);
  assert.throws(() => planGroupedEdit("填色改成蓝色", [], [onCurve]), /填色/);
});
await check("GRP7", "保留外部链接，跳过嵌入图像，拦截链接丢失的稿件", ({ doc, run }) => {
  doc.placedItems = [{ file: { fsName: "panel.png", exists: true } }];
  doc.rasterItems = [{ embedded: true }, { embedded: false, file: { fsName: "map.tif", exists: true } }];
  const links = () => [...run("PA.linkedFiles(PA.doc())")];
  assert.deepEqual(links(), ["map.tif", "panel.png"]);
  doc.placedItems[0].file.exists = false;
  assert.throws(links, /重新链接/);
  doc.placedItems = [];
  delete doc.rasterItems[1].file;
  assert.throws(links, /重新链接/);
});
save("grouped-results");
