import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { fileVersion, versionOf } from "../../dist/lib/files.js";
import { figureOperations } from "../../dist/tools/figureOperations.js";
import {
  boundIllustrator,
  executeIllustratorExtendScript,
  exportActiveArtboardPreviewPng,
  inspectIllustratorActiveDocument,
  inspectIllustratorRegionHits,
  isIllustratorProcessRunning,
  serialIllustrator,
} from "../../dist/tools/illustratorBridge.js";

// Keep only a digest of the original tab inventory. No user content or filenames in test reports.
async function inventory() {
  const status = await serialIllustrator(() =>
    executeIllustratorExtendScript(`
    var rows=[];
    for (var i=0;i<app.documents.length;i++){
      var d=app.documents[i], f="";
      try {f=d.fullName.fsName;} catch(_e){}
      rows.push([d.name,f,d.saved,d.artboards.length,d.layers.length,d.pathItems.length,d.textFrames.length,d.groupItems.length]);
    }
    return {version:app.version,rows:rows,active:rows.length?app.activeDocument.name:""};
  `),
  );
  return { version: status.version, hash: versionOf(JSON.stringify(status)) };
}
function png(buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const width = buffer.readUInt32BE(16),
    height = buffer.readUInt32BE(20);
  assert.ok(width > 200 && height > 150 && buffer.length > 3000);
  return { width, height };
}
export async function run(ctx) {
  const { paper, call, api, raw, pass, sessionId } = ctx;
  assert.ok(
    process.platform === "win32" && (await isIllustratorProcessRunning()),
    "Open Illustrator before the live test",
  );
  const joint = sessionId && ctx.citation;
  const replacement = joint ? "arXiv " + joint.arxivId : "Input sample";
  if (joint) {
    assert.equal(joint.arxivId, "1512.03385");
    assert.match(joint.citeKey, /^[a-z0-9]+$/i);
    const file = path.join(paper, "main.tex");
    const source = fs.readFileSync(file, "utf8");
    assert.ok(source.includes("Paper Assistant integration validation."));
    const cited =
      "The diagram identifies the preprint in \\cite{" +
      joint.citeKey +
      "}.\n\\bibliographystyle{plain}\n\\bibliography{import}\n";
    fs.writeFileSync(file, source.replace("\\end{document}", cited + "\\end{document}"));
  }
  const original = await inventory();
  const rel = "art/验证 图稿.ai";
  const target = path.join(paper, rel);
  assert.ok(!fs.existsSync(target));
  const source = await call("illustrator_create_figure", {
    saveAiPath: target,
    preset: "nature-single",
    subPanelsCols: 2,
  });
  assert.ok(source.doc.fullPath === target && source.doc.saved);
  const sourceVersion = fileVersion(target);
  const checkTarget = async () => {
    const current = await boundIllustrator(target, inspectIllustratorActiveDocument);
    assert.ok(sourceVersion && fileVersion(target) === sourceVersion && current.saved);
    assert.ok(JSON.stringify(current) === JSON.stringify(source.doc), "The test document changed");
  };
  const closeTarget = async () => {
    await checkTarget();
    await boundIllustrator(target, () =>
      executeIllustratorExtendScript(
        "if(!PA.doc().saved)throw new Error('Unsaved document'); PA.doc().close(SaveOptions.DONOTSAVECHANGES);",
      ),
    );
  };
  let open = true;
  try {
    await checkTarget();
    assert.ok(source.doc.widthMm === 88 && source.doc.heightMm === 66 && source.doc.textFrameCount === 4);
    pass("AI-CREATE", {
      version: original.version,
      ...png(fs.readFileSync(source.previewPngPath)),
      saved: true,
    });
    await assert.rejects(call("illustrator_create_figure", { saveAiPath: target }), /未占用/);
    await assert.rejects(call("illustrator_run_jsx", { jsxCode: "return 1;" }), /不支持交互确认/);
    pass("AI-GUARDS", { overwriteDenied: true, unapprovedScriptDenied: true });
    await closeTarget();
    open = false;
    const reopened = await call("illustrator_open_file", { filePath: target });
    open = true;
    assert.equal(reopened.doc.fullPath, target);
    await checkTarget();
    const status = await api("illustrator/status?preview=1");
    assert.ok(status.hasPreview && status.status.activeDoc.fullPath === target);
    const artboard = png(Buffer.from(await (await raw("illustrator/preview-image")).arrayBuffer()));
    await checkTarget();
    pass("AI-REOPEN", { ...artboard, saved: true });
    if (sessionId) {
      const capture = await api("illustrator/window-capture", {});
      assert.ok(capture.captured);
      const shot = await raw("illustrator/preview-image?source=window");
      pass("ORCA-WINDOW", png(Buffer.from(await shot.arrayBuffer())));
    }
    const ann = {
      id: "test",
      shape: "rect",
      index: 1,
      xPct: 12,
      yPct: 42,
      wPct: 28,
      hPct: 18,
      note:
        'Only replace the exact text "Subfigure (a)" with "' +
        replacement +
        '" using one replaceText operation. Leave all other text and positions unchanged.',
    };
    const [hit] = await boundIllustrator(target, () => inspectIllustratorRegionHits([ann]));
    assert.deepEqual(
      hit.hitTexts.map((t) => t.contents),
      ["Subfigure (a)"],
    );
    assert.equal(hit.hitPaths.length, 1);
    pass("AI-REGION", { texts: hit.hitTexts.length, paths: hit.hitPaths.length });
    const style = await call("illustrator_harmonize_style", {
      fontFamily: "ArialMT",
      minPt: 8,
      maxPt: 10,
      paletteId: "okabe-ito",
    });
    assert.ok(style.requiresUserApproval && !fs.existsSync(path.join(path.dirname(target), style.aiRelPath)));
    const sizes = style.doc.sampleTexts.map((t) => t.sizePt);
    assert.ok(sizes.length === 4 && sizes.every((n) => n >= 8 && n <= 10));
    assert.deepEqual(style.doc.fontsUsed, ["ArialMT"]);
    png(fs.readFileSync(style.previewPngPath));
    await assert.rejects(
      call("illustrator_harmonize_style", { publishPreviewId: style.previewId, approved: false }),
      /检查预览/,
    );
    await checkTarget();
    pass("AI-STYLE", { sizes, originalIntact: true });
    const params = {
      paperDir: paper,
      figureBaseName: "fixture",
      caption: "Test diagram.",
      label: "fig:fixture",
    };
    const exportPreview = await call("illustrator_export_latex", params);
    assert.ok(
      exportPreview.requiresUserApproval && exportPreview.latexSnippet.includes("{figures/fixture.pdf}"),
    );
    assert.ok(!fs.existsSync(path.join(paper, exportPreview.pdfRelPath)));
    pass("AI-MCP-EXPORT", png(fs.readFileSync(exportPreview.previewPngPath)));

    const plan = sessionId
      ? await api("figure/apply-annotations", {
          sessionId,
          figurePath: rel,
          mode: "illustrator",
          annotations: [ann],
        })
      : await api("illustrator/export-latex", { figureBaseName: "验证_图稿-revised" });
    assert.ok(plan.source === target && plan.sourceVersion === sourceVersion && !plan.advanced);
    if (sessionId) {
      // Only accept the exact built-in operation for this synthetic fixture.
      const expected = figureOperations(
        {
          summary: "test",
          operations: [
            {
              type: "replaceText",
              index: hit.hitTexts[0].textFrameIndex,
              original: "Subfigure (a)",
              text: replacement,
            },
          ],
        },
        [hit],
      );
      assert.equal(plan.jsxCode, expected.jsxCode);
      pass("ORCA-AI-PLAN", { exactChange: true });
    } else assert.ok(!plan.jsxCode);
    await api("illustrator/preview", { id: plan.planId, approved: false }, 400);
    const preview = await api("illustrator/preview", { id: plan.planId, approved: true });
    const proof = await raw("illustrator/preview-image?previewId=" + preview.previewId);
    const image = Buffer.from(await proof.arrayBuffer());
    const dimensions = png(image);
    assert.ok(image.equals(fs.readFileSync(preview.previewPngPath)));
    assert.equal(preview.pdfRelPath, "figures/验证_图稿-revised.pdf");
    assert.equal(preview.doc.textFrameCount, 4);
    const expectedLabels = [sessionId ? replacement : "Subfigure (a)", "Subfigure (b)", "(a)", "(b)"];
    assert.deepEqual(preview.doc.sampleTexts.map((t) => t.content).sort(), expectedLabels.toSorted());
    pass("AI-PROOF", { ...dimensions, labels: 4 });
    const tex = path.join(paper, "main.tex");
    const body = {
      id: preview.previewId,
      insertIntoTex: true,
      targetTexFile: "main.tex",
      version: fileVersion(tex),
      engine: "xelatex",
      autoGitCommit: false,
    };
    await api("illustrator/publish", { ...body, approved: false }, 400);
    assert.ok(!fs.existsSync(path.join(paper, preview.pdfRelPath)));
    await checkTarget();
    const result = await api("illustrator/publish", { ...body, approved: true });
    assert.ok(result.compileSuccess && result.insertedTex && result.compiledPdf === "main.pdf");
    await api("illustrator/publish", { ...body, approved: true }, 409);
    assert.ok(fs.readFileSync(path.join(paper, result.pngRelPath)).equals(image));
    assert.ok(fs.statSync(path.join(paper, result.aiRelPath)).size > 10000);
    assert.ok(fs.readFileSync(tex, "utf8").includes(result.latexSnippet));
    for (const file of [result.pdfRelPath, result.compiledPdf]) {
      const text = execFileSync("pdftotext", [path.join(paper, file), "-"], {
        encoding: "utf8",
        timeout: 20000,
        windowsHide: true,
      }).replace(/\s+/g, " ");
      assert.ok(expectedLabels.every((label) => text.includes(label)));
      assert.ok(!text.includes("\uFFFD"));
      if (file === result.compiledPdf) {
        assert.ok(text.includes("Figure overview."));
        if (joint) {
          assert.match(text, /Deep residual learning for image recognition/i);
          assert.match(text, /preprint in \[1\]/);
          pass("COMBINED-CITATION", {
            arxivId: joint.arxivId,
            renderedReference: true,
            figureMatchesId: true,
          });
        }
      }
    }
    await checkTarget();
    const master = path.join(paper, result.aiRelPath);
    assert.equal(master, path.join(paper, "figures", "验证_图稿-revised.ai"));
    const reopenedMaster = await call("illustrator_open_file", { filePath: master });
    assert.ok(reopenedMaster.doc.fullPath === master && reopenedMaster.doc.saved && result.doc.saved);
    try {
      assert.deepEqual(
        reopenedMaster.doc.sampleTexts.map((t) => t.content).sort(),
        expectedLabels.toSorted(),
      );
      pass("AI-EDITABLE", { reopened: true, editableTextFrames: reopenedMaster.doc.textFrameCount });
    } finally {
      await boundIllustrator(master, () =>
        executeIllustratorExtendScript(
          "if(!PA.doc().saved)throw new Error('Unsaved document'); PA.doc().close(SaveOptions.DONOTSAVECHANGES);",
        ),
      );
    }
    if (ctx.browserEnv) await checkAnnotations(ctx);
    pass("AI-PUBLISH-TEX", {
      outputs: ["ai", "pdf", "png", "tex", "main.pdf"],
      originalIntact: true,
      replayHttpStatus: 409,
    });
  } finally {
    if (open) await closeTarget();
    const after = await inventory();
    assert.equal(after.hash, original.hash);
    pass("AI-RESTORE", { inventoryUnchanged: true });
  }
}

// Run the real two-pin browser flow with intentional unsaved changes on a disposable tab.
async function checkAnnotations(ctx) {
  const { paper, call, api, pass } = ctx;
  const source = path.join(paper, "figures", "arrows.ai");
  const image = path.join(paper, "figures", "arrows.png");
  const revised = path.join(paper, "figures", "arrows-revised.ai");
  for (const file of [source, image, revised]) assert.ok(!fs.existsSync(file));
  await call("illustrator_create_figure", { saveAiPath: source, preset: "nature-single" });
  const run = (file, jsx) => boundIllustrator(file, () => executeIllustratorExtendScript(jsx));
  const close = (file) => run(file, "PA.doc().close(SaveOptions.DONOTSAVECHANGES);");
  try {
    await run(
      source,
      `
      for(var i=1;i<=3;i++){
        PA.arrow(45,PA.ab().height*i/4,200,PA.ab().height*i/4,{strokeHex:"#334155",strokeWidth:1.3});
      }
      PA.doc().save();
    `,
    );
    await boundIllustrator(source, () => exportActiveArtboardPreviewPng(image));
    const saved = fileVersion(source);
    await run(source, 'PA.text(25,12,"Unsaved test note",{fontSize:9});');
    const dirty = await boundIllustrator(source, inspectIllustratorActiveDocument);
    assert.equal(dirty.saved, false);
    assert.equal(dirty.textFrameCount, 1);
    const input = {
      mode: "illustrator",
      figurePath: "figures/arrows.png",
      globalNote: "改为紫色",
      annotations: [],
    };
    const stale = await api("figure/apply-annotations", { ...input, useSavedVersion: "0".repeat(64) }, 409);
    assert.match(stale.error, /已变化/);
    for (const field of [{ imageVersion: "0".repeat(64) }, { sourcePath: "figures/other.ai" }]) {
      const invalid = await api("figure/apply-annotations", { ...input, ...field }, 409);
      assert.match(invalid.error, /已变化/);
    }
    const noSource = path.join(paper, "figures", "raster-only.png");
    fs.copyFileSync(image, noSource, fs.constants.COPYFILE_EXCL);
    const raster = await api(
      "figure/apply-annotations",
      { ...input, figurePath: "figures/raster-only.png" },
      422,
    );
    assert.match(raster.error, /同名/);
    pass("AI-FILE-BINDING", {
      stalePreviewRejected: true,
      sourceMismatchRejected: true,
      rasterOnlyRejected: true,
    });
    // Native artwork with an editable subgroup and a sibling outside the selection.
    const grouped = path.join(paper, "figures", "panels.ai");
    const groupedPng = path.join(paper, "figures", "panels.png");
    await call("illustrator_create_figure", { saveAiPath: grouped, preset: "nature-single" });
    try {
      await run(
        grouped,
        `
        var outer=PA.doc().groupItems.add(); outer.name="Outer";
        PA.box(40,48,70,36,{parent:outer,name:"Inner",label:"A",fillHex:"#DDFFBB",radius:0});
        PA.box(165,55,50,24,{parent:outer,name:"Sibling",fillHex:"#224466",radius:0});
        PA.doc().save();
      `,
      );
      await boundIllustrator(grouped, () => exportActiveArtboardPreviewPng(groupedPng));
      const old = await api("figure/context?path=figures%2Fpanels.png");
      assert.equal(old.overwritePaths.length, 3);
      const sibling = path.join(paper, "figures", "panels.pdf");
      fs.writeFileSync(sibling, "Protect concurrent edits", { flag: "wx" });
      const staleSibling = await api(
        "figure/apply-annotations",
        { ...input, figurePath: "figures/panels.png", overwriteVersion: old.overwriteVersion },
        409,
      );
      assert.match(staleSibling.error, /已变化/);
      assert.equal(fs.readFileSync(sibling, "utf8"), "Protect concurrent edits");
      const region = {
        id: "native",
        shape: "rect",
        index: 1,
        xPct: 11,
        yPct: 18,
        wPct: 41,
        hPct: 39,
        note: "",
      };
      const cropped = await api(
        "figure/apply-annotations",
        {
          ...input,
          figurePath: "figures/panels.png",
          annotations: [region],
          previewSize: [300, 100],
        },
        409,
      );
      assert.match(cropped.error, /比例/);
      const [nested] = await boundIllustrator(grouped, () => inspectIllustratorRegionHits([region]));
      assert.equal(nested.hitGroups.length, 1);
      assert.equal(nested.hitGroups[0].name, "Inner");
      assert.equal(nested.hitPaths.length, 1);
      if (ctx.sessionId) {
        const nestedPlan = await api("figure/apply-annotations", {
          sessionId: ctx.sessionId,
          mode: "illustrator",
          figurePath: "figures/panels.ai",
          annotations: [region],
          globalNote:
            "在 #1 中只移动名称为 Inner 的编组，整体向右平移 5 pt，垂直方向不动。仅输出一项 moveGroup 动作，不要改文字、颜色或其它对象。",
        });
        try {
          const expected = figureOperations(
            {
              summary: "test",
              operations: [{ type: "moveGroup", index: nested.hitGroups[0].groupItemIndex, dx: 5, dy: 0 }],
            },
            [nested],
          );
          assert.equal(nestedPlan.jsxCode, expected.jsxCode);
          pass("ORCA-NESTED-PLAN", { guardedMove: true, group: "Inner", dxPt: 5 });
        } finally {
          await api("illustrator/discard", { id: nestedPlan.planId });
        }
      }
      const script = fileURLToPath(new URL("./annotations.py", import.meta.url));
      const stdout = execFileSync("py", ["-3.13", "-X", "utf8", script, ctx.base, paper], {
        env: ctx.browserEnv,
        windowsHide: true,
        encoding: "utf8",
        timeout: 420000,
      });
      pass("CHROME-ANNOTATIONS", JSON.parse(stdout));
      const result = await run(
        grouped,
        `
      var d=PA.doc(),rows=[];
      for(var k=0;k<d.pathItems.length;k++){
        var p=d.pathItems[k], c=p.fillColor;
        rows.push({x:Math.round(p.left-PA.ab().left),rgb:[Math.round(c.red),Math.round(c.green),Math.round(c.blue)],parent:p.parent.name});
      }
      return {saved:d.saved,rows:rows,groups:d.groupItems.length,text:d.textFrames[0].contents};
    `,
      );
      assert.equal(result.saved, true);
      assert.equal(result.groups, 2);
      assert.equal(result.text, "A");
      assert.deepEqual(
        result.rows.sort((a, b) => a.x - b.x),
        [
          { x: 45, rgb: [128, 0, 128], parent: "Inner" },
          { x: 165, rgb: [34, 68, 102], parent: "Outer" },
        ],
      );
      pass("AI-NESTED-GROUPS", { movedPt: 5, recolored: 1, unchangedSibling: true, editableText: true });
    } finally {
      await close(grouped);
    }
    assert.equal(fileVersion(source), saved);
    assert.deepEqual(await boundIllustrator(source, inspectIllustratorActiveDocument), dirty);
    pass("AI-UNSAVED", { preservedEdits: true, sourceUnchanged: true, staleRejected: true });
    await call("illustrator_open_file", { filePath: revised });
    try {
      const result = await run(
        revised,
        `
        var d=PA.doc(),paths=[];
        for(var j=0;j<d.pathItems.length;j++){
          var p=d.pathItems[j]; if(!p.stroked) continue;
          var tip=PA.arrowhead(p),c=p.strokeColor,dash=p.strokeDashes;
          paths.push({y:Math.round(PA.ab().top-p.top),
            rgb:[Math.round(c.red),Math.round(c.green),Math.round(c.blue)],
            tip:tip?[Math.round(tip.fillColor.red),Math.round(tip.fillColor.green),Math.round(tip.fillColor.blue)]:[],
            dash:dash.length?[dash[0],dash[1]]:[]});
        }
        return {paths:paths,texts:d.textFrames.length,items:d.pathItems.length};
      `,
      );
      assert.equal(result.texts, 0);
      assert.equal(result.items, 6);
      assert.equal(result.paths.length, 3);
      for (const [index, p] of result.paths.sort((a, b) => a.y - b.y).entries()) {
        assert.deepEqual(p.rgb, index < 2 ? [128, 0, 128] : [51, 65, 85]);
        assert.deepEqual(p.tip, p.rgb);
        assert.deepEqual(p.dash, index < 2 ? [4, 2] : []);
      }
      pass("AI-PATH-STYLE", { purpleDashed: 2, unchanged: 1, arrowheads: 3 });
    } finally {
      await close(revised);
    }
  } finally {
    await close(source);
  }
}
