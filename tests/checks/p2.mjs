import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { dir, log, save, write } from "./common.mjs";

const {
  fetchZoteroLocalLibrary,
  parseBibtexCandidates,
  parseCslJsonCandidates,
  compareExternalReferencesWithPaper,
  importSelectedExternalReferences,
} = await import("./dist/ui/zoteroBridge.js");
const { inspectXlsxWorkbook, runWorkbookAnalysisPipeline, restoreWorkbookAnalysisFromBackup } =
  await import("./dist/ui/workbookAnalysis.js");
const {
  discoverResearchScripts,
  saveScriptLink,
  previewScriptExecutionScope,
  executeLinkedScriptAndCompare,
  restoreScriptLineageFromBackup,
} = await import("./dist/ui/scriptLineage.js");
const {
  getStudyChecklistState,
  saveStudyChecklistItem,
  exportStudyChecklistReport,
  restoreStudyChecklistsFromBackup,
} = await import("./dist/ui/studyChecklists.js");
const {
  exportCollaboratorReviewPacket,
  importCollaboratorAnnotations,
  getCollaboratorReviewOverview,
  restoreCollaboratorReviewsFromBackup,
} = await import("./dist/ui/collaboratorReview.js");
const {
  loadChineseProjectProfile,
  saveChineseProjectProfile,
  inspectChineseManuscript,
  restoreChineseProfileFromBackup,
} = await import("./dist/ui/chineseManuscriptConfig.js");
const { compareSubmissionVenues } = await import("./dist/ui/venueComparison.js");
const { compareAcceptedVsProof, createReadOnlyResearchArchive, verifyResearchArchiveIntegrity } =
  await import("./dist/ui/proofAndArchive.js");

async function check(id, title, fn) {
  try {
    await fn();
    log(id, { title, pass: true });
  } catch (err) {
    log(id, { title, pass: false, error: err instanceof Error ? err.message : String(err) });
  }
}

// Minimal valid ZIP writer (DEFLATE) to synthesize real .xlsx/.xlsm workbooks with zero external packages
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
function buildZipBuffer(fileMap) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(fileMap)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    const comp = deflateRawSync(data);
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);

    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // DEFLATE
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);
    localParts.push(lh, comp);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    cdParts.push(cd);
    offset += lh.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 8);
  eocd.writeUInt16LE(Object.keys(fileMap).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// =========================================================================
// C01: Zotero Read-Only Local API & BibTeX / CSL-JSON Import Diff
// =========================================================================
await check(
  "ZOTERO-C01",
  "Zotero 本地只读连接支持收藏夹/附件/笔记，断连时给出 BibTeX/CSL-JSON 文件导入回退；预印本、正式版与同标题不同文献绝不被错误合并，不改用户文献库",
  async () => {
    const root = dir("zotero-c01");
    write(
      root,
      "references.bib",
      [
        "@misc{chen2024preprint,",
        "  title={Neural MRI Reconstruction},",
        "  author={Alice Chen and Bob Wu},",
        "  year={2024},",
        "  eprint={2401.12345},",
        "  archivePrefix={arXiv},",
        "}",
        "@article{smith2023shared,",
        "  title={Unified Clinical Segmentation},",
        "  author={John Smith},",
        "  year={2023},",
        "  journal={IEEE TMI},",
        "  doi={10.1000/smith.2023},",
        "}",
        "",
      ].join("\n"),
    );

    const methodsSeen = [];
    const srv = http.createServer((req, res) => {
      methodsSeen.push(req.method);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url?.includes("/collections")) {
        res.end(
          JSON.stringify([{ key: "COL1", data: { key: "COL1", name: "MRI Papers" }, meta: { numItems: 1 } }]),
        );
        return;
      }
      res.end(
        JSON.stringify([
          {
            key: "ITEM1",
            data: {
              key: "ITEM1",
              itemType: "journalArticle",
              title: "Neural MRI Reconstruction",
              creators: [{ firstName: "Alice", lastName: "Chen" }],
              date: "2025-02-01",
              publicationTitle: "Medical Image Analysis",
              DOI: "10.1016/j.media.2025.001",
              collections: ["COL1"],
            },
          },
          {
            key: "ATT1",
            data: {
              itemType: "attachment",
              parentItem: "ITEM1",
              title: "FullText.pdf",
              contentType: "application/pdf",
            },
          },
          {
            key: "NOTE1",
            data: { itemType: "note", parentItem: "ITEM1", note: "<p>Table 2 reports 0.94 Dice.</p>" },
          },
        ]),
      );
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;

    const live = await fetchZoteroLocalLibrary({ baseUrl: `http://127.0.0.1:${port}` });
    assert.equal(live.connected, true);
    assert.equal(live.readOnly, true);
    assert(
      methodsSeen.every((m) => m === "GET"),
      "Zotero API must be strictly GET-only",
    );
    assert.equal(live.collections.length, 1);
    assert.equal(live.items[0].attachments.length, 1);
    assert(live.items[0].notes[0].includes("0.94 Dice"));

    // Close Zotero server -> must cleanly suggest offline file fallback
    await new Promise((r) => srv.close(r));
    const offline = await fetchZoteroLocalLibrary({ baseUrl: `http://127.0.0.1:${port}` });
    assert.equal(offline.connected, false);
    assert.equal(offline.fallbackSuggested, true);
    assert.deepEqual(offline.fallbackFormats, ["bibtex", "csl-json"]);

    // Offline CSL-JSON + BibTeX comparison: preprint vs published pair, same-title different paper, exact dup, and new item
    const csl = parseCslJsonCandidates(
      JSON.stringify([
        {
          id: "chen2025media",
          type: "article-journal",
          title: "Neural MRI Reconstruction",
          author: [{ given: "Alice", family: "Chen" }],
          issued: { "date-parts": [[2025]] },
          "container-title": "Medical Image Analysis",
          DOI: "10.1016/j.media.2025.001",
        },
        {
          id: "lee2025diff",
          type: "article-journal",
          title: "Unified Clinical Segmentation",
          author: [{ given: "Wei", family: "Lee" }],
          issued: { "date-parts": [[2025]] },
          "container-title": "CVPR",
          DOI: "10.1000/lee.2025.different",
        },
        {
          id: "brandnew2026",
          type: "article-journal",
          title: "Trustworthy Calibration for Radiology",
          author: [{ given: "Mina", family: "Patel" }],
          issued: { "date-parts": [[2026]] },
          "container-title": "Nature Communications",
          DOI: "10.1038/s41467-026-00001",
        },
      ]),
    );
    const bibDup = parseBibtexCandidates(
      "@article{dupSmith,title={Unified Clinical Segmentation},author={John Smith},year={2023},journal={IEEE TMI},doi={10.1000/smith.2023}}",
    );

    const cmp = compareExternalReferencesWithPaper({ paperDir: root, candidates: [...csl, ...bibDup] });
    assert.equal(cmp.summary.preprintPublishedPairCount, 1);
    assert.equal(cmp.summary.sameTitleDifferentPaperCount, 1);
    assert.equal(cmp.summary.exactDuplicateCount, 1);
    assert.equal(cmp.summary.newCount, 1);
    assert.equal(cmp.rows.find((r) => r.candidate.citeKey === "chen2025media")?.canMerge, false);
    assert.equal(cmp.rows.find((r) => r.candidate.citeKey === "lee2025diff")?.canMerge, false);

    // Preview does not write disk; import writes selected items safely; stale version rejected
    const beforeRaw = fs.readFileSync(path.join(root, "references.bib"), "utf8");
    const preview = importSelectedExternalReferences({
      paperDir: root,
      candidates: csl,
      selectedExternalIds: ["csl:brandnew2026"],
      previewOnly: true,
    });
    assert.equal(fs.readFileSync(path.join(root, "references.bib"), "utf8"), beforeRaw);
    assert(preview.previewBibAppend.includes("Trustworthy Calibration"));

    const imported = importSelectedExternalReferences({
      paperDir: root,
      candidates: [...csl, ...bibDup],
      selectedExternalIds: ["csl:brandnew2026", "bib:dupSmith"],
      ifBibVersion: cmp.targetBibVersion,
    });
    assert.deepEqual(imported.addedKeys, ["brandnew2026"]);
    assert.equal(imported.skippedDuplicates.length, 1);
    assert.throws(
      () =>
        importSelectedExternalReferences({
          paperDir: root,
          candidates: csl,
          selectedExternalIds: ["csl:chen2025media"],
          ifBibVersion: "stale-ver",
        }),
      (e) => e?.status === 409,
    );
  },
);

// =========================================================================
// C02: Zero-Macro XLSX Workbook Import & Reproducible Analysis Pipeline
// =========================================================================
await check(
  "XLSX-C02",
  "无宏只读解析 XLSX/XLSM：识别工作表、长 ID、日期、缺失、合并单元格、公式与缓存值、隐藏行及分批预览，原文件零修改且不执行宏",
  async () => {
    const root = dir("xlsx-c02");
    const xlsxBuf = buildZipBuffer({
      "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets>
            <sheet name="Cohort" sheetId="1" r:id="rId1"/>
            <sheet name="Summary" sheetId="2" r:id="rId2"/>
          </sheets>
        </workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
          <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
        </Relationships>`,
      "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>PatientID</t></si>
          <si><t>ScanDate</t></si>
          <si><t>Dice</t></si>
          <si><t>FormulaSum</t></si>
          <si><t>Notes</t></si>
          <si><t>000123456789012345</t></si>
          <si><t>NA</t></si>
          <si><t>GroupHeader</t></si>
          <si><t>Metric</t></si>
          <si><t>Value</t></si>
        </sst>`,
      "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="2">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
          </cellXfs>
        </styleSheet>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1">
              <c r="A1" t="s"><v>0</v></c>
              <c r="B1" t="s"><v>1</v></c>
              <c r="C1" t="s"><v>2</v></c>
              <c r="D1" t="s"><v>3</v></c>
              <c r="E1" t="s"><v>4</v></c>
            </row>
            <row r="2">
              <c r="A2" t="s"><v>5</v></c>
              <c r="B2" s="1"><v>45658</v></c>
              <c r="C2"><v>0.91</v></c>
              <c r="D2"><f>SUM(C2:C3)</f><v>1.85</v></c>
              <c r="E2" t="s"><v>7</v></c>
            </row>
            <row r="3">
              <c r="A3"><v>1234567890123450</v></c>
              <c r="B3" s="1"><v>45659</v></c>
              <c r="C3"><v>0.94</v></c>
              <c r="D3"><f>AVERAGE(C2:C3)</f></c>
              <c r="E3" t="s"><v>6</v></c>
            </row>
            <row r="4">
              <c r="A4" t="s"><v>5</v></c>
              <c r="B4" s="1"><v>45660</v></c>
              <c r="C4"><v>0.92</v></c>
              <c r="D4"><v>0.92</v></c>
            </row>
            <row r="5" hidden="1">
              <c r="A5" t="s"><v>5</v></c>
              <c r="B5" s="1"><v>45661</v></c>
              <c r="C5"><v>0.12</v></c>
              <c r="D5"><v>0.12</v></c>
            </row>
          </sheetData>
          <mergeCells count="1"><mergeCell ref="E2:E2"/></mergeCells>
        </worksheet>`,
      "xl/worksheets/sheet2.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"><c r="A1" t="s"><v>8</v></c><c r="B1" t="s"><v>9</v></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>0.925</v></c></row>
          </sheetData>
        </worksheet>`,
      "xl/vbaProject.bin": Buffer.from("FAKE_VBA_MACRO_BYTES_NEVER_EXECUTED"),
    });
    const rel = "data/clinical_cohort.xlsm";
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    fs.writeFileSync(path.join(root, rel), xlsxBuf);
    const origHash = createHash("sha256").update(xlsxBuf).digest("hex");

    const rep = inspectXlsxWorkbook({ paperDir: root, fileRelPath: rel, previewOffset: 0, previewLimit: 2 });
    assert.equal(rep.hasMacros, true);
    assert.equal(rep.macrosExecuted, false);
    assert.equal(rep.sheets.length, 2);
    assert.equal(rep.totalDataRows, 4);
    assert.equal(rep.rows.length, 2);
    assert.equal(rep.hasMore, true);
    assert.equal(rep.rows[0].cells.PatientID, "000123456789012345");
    assert.equal(rep.rows[0].cells.ScanDate, "2025-01-01");
    assert.deepEqual(rep.hiddenRows, [5]);
    assert.equal(rep.mergedCells.length, 1);
    assert.equal(rep.formulaCells.length, 2);
    assert.equal(rep.formulaCells.find((f) => f.ref === "D2")?.hasCachedValue, true);
    assert.equal(rep.formulaCells.find((f) => f.ref === "D3")?.hasCachedValue, false);
    assert(rep.longIdFindings.some((w) => w.ref === "A3" && w.precisionRisk === true));
    assert(rep.missingCells.some((m) => m.ref === "E3"));

    // Sheet 2 selection
    const rep2 = inspectXlsxWorkbook({ paperDir: root, fileRelPath: rel, sheetName: "Summary" });
    assert.equal(rep2.selectedSheet, "Summary");
    assert.equal(rep2.rows[0].cells.Value, "0.925");

    // Non-destructive analysis pipeline & persistence + backup restore
    const ran = runWorkbookAnalysisPipeline({
      paperDir: root,
      fileRelPath: rel,
      steps: [
        { kind: "exclude_hidden_rows" },
        { kind: "convert_unit", column: "Dice", fromUnit: "ratio", toUnit: "%", factor: 100 },
        { kind: "deduplicate", keyColumns: ["PatientID"] },
      ],
      saveRecipe: true,
    });
    assert.equal(ran.analysis.outputRowCount, 2);
    assert.equal(ran.analysis.previewRows[0].cells.Dice, "91");
    assert.equal(ran.analysis.auditTrail.length, 3);
    // Original workbook MUST be byte-identical
    assert.equal(
      createHash("sha256")
        .update(fs.readFileSync(path.join(root, rel)))
        .digest("hex"),
      origHash,
    );
    // Write second version to create .bak then verify restore
    runWorkbookAnalysisPipeline({
      paperDir: root,
      fileRelPath: rel,
      steps: [{ kind: "exclude_hidden_rows" }],
      saveRecipe: true,
    });
    const restored = restoreWorkbookAnalysisFromBackup(root);
    assert.equal(restored.records.length, 1);
  },
);

// =========================================================================
// C03: Data/Plot Script Lineage, Scope Preview & Reproducible Comparison
// =========================================================================
await check(
  "SCRIPT-LINK-C03",
  "Python 脚本发现不自动执行、外部读写先展示范围、按指定种子重建相同数据结果且可解释 CSV 与图像差异",
  async () => {
    const root = dir("script-c03");
    write(root, "data/in.csv", "Method,AUC\nA,0.88\nB,0.91\n");
    write(
      root,
      "scripts/make_artifacts.py",
      [
        "import os, struct, zlib, csv",
        "seed = int(os.environ.get('PA_SEED', '42'))",
        "rows = list(csv.DictReader(open('data/in.csv', encoding='utf-8')))",
        "os.makedirs('out', exist_ok=True)",
        "with open('out/summary.csv', 'w', encoding='utf-8', newline='') as f:",
        "    w = csv.writer(f); w.writerow(['Method','AUC','Seed'])",
        "    for r in rows: w.writerow([r['Method'], r['AUC'], seed])",
        "# Write minimal valid 1-color PNG whose width depends on first AUC row",
        "width = 16 if float(rows[0]['AUC']) < 0.90 else 24",
        "height = 12",
        "def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)",
        "ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)",
        "raw = b''.join(b'\\x00' + bytes([seed % 250, 120, 200]) * width for _ in range(height))",
        "png = b'\\x89PNG\\r\\n\\x1a\\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')",
        "open('out/fig.png', 'wb').write(png)",
      ].join("\n"),
    );
    write(root, "scripts/external_warn.py", "open('../outside.txt', 'w').write('x')\n");

    // 1. Discovery NEVER auto-executes any code
    const discovered = discoverResearchScripts(root);
    assert.equal(discovered.length, 2);
    assert(discovered.every((d) => d.autoExecuted === false));
    assert.equal(fs.existsSync(path.join(root, "out/summary.csv")), false);
    assert.equal(discovered.find((d) => d.relPath.includes("external_warn"))?.hasExternalPathCue, true);

    const saved = saveScriptLink({
      paperDir: root,
      label: "Main Metrics & Figure",
      scriptRelPath: "scripts/make_artifacts.py",
      inputFiles: ["data/in.csv"],
      outputFiles: ["out/summary.csv", "out/fig.png"],
      linkedLabels: ["tab:main", "fig:auc"],
      randomSeed: "42",
    });
    const savedExt = saveScriptLink({
      paperDir: root,
      label: "External Scope Test",
      scriptRelPath: "scripts/external_warn.py",
      outputFiles: [],
    });

    // 2. Scope preview flags external write path before execution
    const extPreview = await previewScriptExecutionScope({ paperDir: root, linkId: savedExt.linkId });
    assert.equal(extPreview.requiresExplicitConfirmation, true);
    assert(extPreview.externalPathWarnings.length >= 1);

    // 3. Running without explicitUserConfirm=true is rejected
    await assert.rejects(
      () =>
        executeLinkedScriptAndCompare({
          paperDir: root,
          linkId: saved.linkId,
          explicitUserConfirm: false,
        }),
      (e) => e?.status === 400,
    );

    // 4. First confirmed run + reproducible second run -> identical SHA-256!
    const run1 = await executeLinkedScriptAndCompare({
      paperDir: root,
      linkId: saved.linkId,
      explicitUserConfirm: true,
    });
    assert.equal(run1.run.exitCode, 0);
    assert.equal(run1.run.seed, "42");
    assert(run1.run.runtimeVersion.toLowerCase().includes("python"));

    const run2 = await executeLinkedScriptAndCompare({
      paperDir: root,
      linkId: saved.linkId,
      explicitUserConfirm: true,
    });
    assert(run2.run.comparisons.every((c) => c.status === "identical"));

    // 5. Modify input data -> run 3 explains both CSV numeric diff AND PNG image dimension diff!
    write(root, "data/in.csv", "Method,AUC\nA,0.95\nB,0.91\n");
    const run3 = await executeLinkedScriptAndCompare({
      paperDir: root,
      linkId: saved.linkId,
      explicitUserConfirm: true,
    });
    const csvDiff = run3.run.comparisons.find((c) => c.relPath === "out/summary.csv");
    const pngDiff = run3.run.comparisons.find((c) => c.relPath === "out/fig.png");
    assert.equal(csvDiff?.status, "numeric_or_text_diff");
    assert(csvDiff?.explanation.includes("0.95"));
    assert.equal(pngDiff?.status, "image_changed");
    assert(pngDiff?.explanation.includes("16×12") && pngDiff?.explanation.includes("24×12"));

    // Backup restore
    const bak = restoreScriptLineageFromBackup(root);
    assert(bak.store.links.length >= 1);
  },
);

// =========================================================================
// C04: Study-Type Specific Checklists (CLAIM 2024 / NeurIPS / TRIPOD / PRISMA / STROBE)
// =========================================================================
await check(
  "CHECKLIST-C04",
  "一种研究仅加载适用条目，每条支持有证据/需补充/不适用并强制写理由或位置，支持导出原版条目编号与位置",
  async () => {
    const root = dir("checklist-c04");
    const st = getStudyChecklistState({ paperDir: root, checklistId: "claim-2024" });
    assert(st.items.length >= 15);
    assert(st.items.every((i) => i.itemNumber.startsWith("CLAIM-")));

    // Reject foreign item from PRISMA inside CLAIM checklist
    assert.throws(
      () =>
        saveStudyChecklistItem({
          paperDir: root,
          checklistId: "claim-2024",
          itemNumber: "PRISMA-1",
          status: "has_evidence",
          locationFile: "main.tex",
        }),
      (e) => e?.status === 400,
    );
    // Reject not_applicable without rationale & has_evidence without location
    assert.throws(
      () =>
        saveStudyChecklistItem({
          paperDir: root,
          checklistId: "claim-2024",
          itemNumber: "CLAIM-42",
          status: "not_applicable",
          rationale: "",
        }),
      (e) => e?.status === 400,
    );
    assert.throws(
      () =>
        saveStudyChecklistItem({
          paperDir: root,
          checklistId: "claim-2024",
          itemNumber: "CLAIM-7",
          status: "has_evidence",
        }),
      (e) => e?.status === 400,
    );

    const s1 = saveStudyChecklistItem({
      paperDir: root,
      checklistId: "claim-2024",
      itemNumber: "CLAIM-7",
      status: "has_evidence",
      locationFile: "main.tex",
      locationSection: "Section 2.1 Data",
      locationLine: 42,
      rationale: "已写明伦理豁免编号与回顾性医院来源",
    });
    saveStudyChecklistItem({
      paperDir: root,
      checklistId: "claim-2024",
      ifUpdatedAt: s1.state.updatedAt,
      itemNumber: "CLAIM-32",
      status: "needs_addition",
      rationale: "尚缺外部医院测试队列分析，待补实验",
    });
    saveStudyChecklistItem({
      paperDir: root,
      checklistId: "claim-2024",
      itemNumber: "CLAIM-42",
      status: "not_applicable",
      rationale: "非前瞻性临床试验，不涉及临床试验注册号",
    });

    const exp = exportStudyChecklistReport({ paperDir: root, checklistId: "claim-2024" });
    assert(exp.markdown.includes("CLAIM-7") && exp.markdown.includes("main.tex:L42"));
    assert(exp.markdown.includes("CLAIM-32") && exp.markdown.includes("CLAIM-42"));
    assert(exp.latexTable.includes("CLAIM-7") && exp.latexTable.includes("\\toprule"));

    const bak = restoreStudyChecklistsFromBackup(root);
    assert.equal(bak.store.activeChecklistId, "claim-2024");
  },
);

// =========================================================================
// C05: Offline Collaborator Review Packet & Multi-Reviewer Round-Trip
// =========================================================================
await check(
  "COLLAB-C05",
  "导出离线只读审阅包，两位评阅人同句意见不互相覆盖且重复导入去重，稿件变更时标出冲突并保留公式与引文原锚点",
  async () => {
    const root = dir("collab-c05");
    const targetSentence =
      "Our model achieves significant improvement ($p < 0.05$) over prior work \\cite{smith2025}.";
    write(
      root,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\section{Results}",
        targetSentence,
        "\\end{document}",
        "",
      ].join("\n"),
    );

    const exported = exportCollaboratorReviewPacket({ paperDir: root });
    assert(fs.existsSync(path.join(root, exported.htmlRel)));
    assert(fs.existsSync(path.join(root, exported.manifestRel)));
    const anchor = exported.packet.anchors.find((a) => a.originalLatex.includes("smith2025"));
    assert(anchor, "Sentence anchor with formula and citation must exist");
    assert.deepEqual(anchor.protectedFormulas, ["$p < 0.05$"]);
    assert.deepEqual(anchor.protectedCitations, ["\\cite{smith2025}"]);

    // Two reviewers comment on the EXACT SAME sentence anchor -> zero overwrite!
    const impA = importCollaboratorAnnotations({
      paperDir: root,
      payload: {
        packetId: exported.packet.packetId,
        reviewerName: "Prof. Advisor",
        reviewerRole: "advisor",
        comments: [
          {
            anchorId: anchor.anchorId,
            commentText: "请说明统计检验具体名称（如 Wilcoxon）。",
            suggestedReplacement: "Our model achieves significant improvement ($p < 0.05$).", // intentionally drops \cite!
          },
        ],
      },
    });
    assert.equal(impA.addedCount, 1);
    assert(impA.evaluated[0].factGuardWarnings.some((w) => w.includes("\\cite{smith2025}")));

    const impB = importCollaboratorAnnotations({
      paperDir: root,
      payload: {
        packetId: exported.packet.packetId,
        reviewerName: "Dr. Coauthor",
        reviewerRole: "coauthor",
        comments: [
          {
            anchorId: anchor.anchorId,
            commentText: "建议同时写明效应量差值。",
          },
        ],
      },
    });
    assert.equal(impB.addedCount, 1);

    // Re-import Reviewer A's exact packet -> deduplicated cleanly!
    const impADup = importCollaboratorAnnotations({
      paperDir: root,
      payload: {
        packetId: exported.packet.packetId,
        reviewerName: "Prof. Advisor",
        reviewerRole: "advisor",
        comments: [
          {
            anchorId: anchor.anchorId,
            commentText: "请说明统计检验具体名称（如 Wilcoxon）。",
            suggestedReplacement: "Our model achieves significant improvement ($p < 0.05$).",
          },
        ],
      },
    });
    assert.equal(impADup.addedCount, 0);
    assert.equal(impADup.deduplicatedCount, 1);

    const beforeEdit = getCollaboratorReviewOverview(root);
    assert.equal(beforeEdit.summary.totalComments, 2);
    assert.equal(beforeEdit.summary.multiReviewerAnchors, 1);
    assert.equal(beforeEdit.summary.conflictCount, 0);

    // Edit manuscript on disk -> conflict flagged while original formula & citation anchors preserved!
    write(
      root,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\section{Results}",
        "Revised paragraph text completely rewritten.",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    const afterEdit = getCollaboratorReviewOverview(root);
    assert.equal(afterEdit.summary.conflictCount, 2);
    assert(afterEdit.comments.every((c) => c.conflictStatus === "manuscript_changed_anchor_missing"));
    assert(afterEdit.comments.every((c) => c.preservedFormulas.includes("$p < 0.05$")));
    assert(afterEdit.comments.every((c) => c.preservedCitations.includes("\\cite{smith2025}")));

    const bak = restoreCollaboratorReviewsFromBackup(root);
    assert.equal(bak.store.comments.length, 2);
  },
);

// =========================================================================
// C06: Chinese Journal & Thesis Config (GB/T 7714-2015 vs 2025, Conflicts & Overrides)
// =========================================================================
await check(
  "ZH-THESIS-C06",
  "中文期刊与学位论文配置保留已有项目版本偏好不强迁，回查中文姓名与参考文献条目，标出院校/期刊冲突来源并支持带理由覆盖",
  async () => {
    const root = dir("zh-c06");
    write(
      root,
      "main.tex",
      [
        "\\documentclass{ctexart}",
        "\\author{张三, 李四}",
        "\\eauthor{San Zhang, Si Li}",
        "\\begin{document}",
        "\\begin{abstract}本文提出一种医学影像分割方法，取得了较高精度。\\end{abstract}",
        "\\begin{eabstract}This paper proposes a medical image segmentation method with high accuracy.\\end{eabstract}",
        "\\ckeywords{医学影像; 图像分割}",
        "\\ekeywords{Medical Imaging; Image Segmentation}",
        "\\section{引言}",
        "本文实验在多中心数据集上验证,结果保持稳定。",
        "\\bibliographystyle{gbt7714-2015}",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    write(
      root,
      "refs.bib",
      "@article{wang2024zh,\n  title={深度学习医学影像分割综述},\n  author={王五},\n  year={2024},\n  journal={计算机学报}\n}\n",
    );

    // 1. Save explicit GBT7714-2015 preference; switching preset without explicit bibStandardVersion MUST preserve 2015!
    const saved1 = saveChineseProjectProfile({
      paperDir: root,
      presetId: "cn-journal-gbt7714-2015",
      bibStandardVersion: "GBT7714-2015",
    });
    saveChineseProjectProfile({
      paperDir: root,
      ifUpdatedAt: saved1.profile.updatedAt,
      presetId: "cn-journal-gbt7714-2025",
    });
    assert.equal(loadChineseProjectProfile(root).bibStandardVersion, "GBT7714-2015");

    // 2. Attach university thesis overlay conflicting with 2025 national standard -> conflict surfaces both sources!
    saveChineseProjectProfile({
      paperDir: root,
      institutionOverlay: {
        institutionName: "示例大学研究生院",
        sourceNote: "2026 年学位论文撰写规范第 4.2 节",
        bibStandardVersion: "GBT7714-2015",
        abstractZhMaxChars: 800,
        requireToc: true,
      },
      requireToc: true,
    });
    const audit1 = inspectChineseManuscript({ paperDir: root });
    assert(
      audit1.ruleConflicts.some(
        (c) => c.ruleKey === "bibStandardVersion" && c.institutionSource.includes("示例大学"),
      ),
    );
    assert.equal(audit1.authorTraceability.chineseAuthors.length, 2);
    assert.equal(audit1.bibliographyAudit.chineseBibEntries[0]?.citeKey, "wang2024zh");
    assert(audit1.punctuationFindings.some((p) => p.kind === "ascii_punct_in_zh"));
    assert(audit1.captionsAndToc.issues.some((i) => i.includes("\\tableofcontents")));

    // 3. Override requires non-empty reason; saving with reason resolves conflict & .bak restore works
    assert.throws(
      () =>
        saveChineseProjectProfile({
          paperDir: root,
          setOverride: {
            ruleKey: "bibStandardVersion",
            chosenSource: "institution",
            effectiveValue: "GBT7714-2015",
            reason: "   ",
          },
        }),
      (e) => e?.status === 400,
    );
    saveChineseProjectProfile({
      paperDir: root,
      setOverride: {
        ruleKey: "bibStandardVersion",
        chosenSource: "institution",
        effectiveValue: "GBT7714-2015",
        reason: "研究生院明确要求本届学位论文继续沿用 GB/T 7714—2015",
      },
    });
    const audit2 = inspectChineseManuscript({ paperDir: root });
    assert.equal(
      audit2.ruleConflicts.find((c) => c.ruleKey === "bibStandardVersion")?.resolvedByOverride?.chosenSource,
      "institution",
    );
    const bak = restoreChineseProfileFromBackup(root);
    assert.equal(bak.profile.presetId, "cn-journal-gbt7714-2025");
  },
);

// =========================================================================
// C07: Multi-Venue Selection & Transfer Comparison (Zero Unverified Guessing)
// =========================================================================
await check(
  "VENUE-COMPARE-C07",
  "同一论文对比两个目标刊会，列出新增材料、需重排插图与需重核声明，无依据绝不猜测录用率、费用或审稿周期",
  async () => {
    const root = dir("venue-cmp-c07");
    write(
      root,
      "main.tex",
      [
        "\\documentclass[journal]{IEEEtran}",
        "\\title{Robust Cardiac MRI Segmentation}",
        "\\author{Alice Chen}",
        "\\begin{document}",
        "\\begin{figure*}",
        "\\caption{Overview}",
        "\\end{figure*}",
        "\\end{document}",
        "",
      ].join("\n"),
    );

    const cmp = await compareSubmissionVenues({
      paperDir: root,
      venueIds: ["ieee-tmi", "elsevier-media"],
      stage: "initial",
    });
    assert.equal(cmp.venues.length, 2);
    assert.equal(cmp.transferDiffs.length, 1);
    // Strict honesty: never guess acceptance rate or turnaround time!
    for (const v of cmp.venues) {
      assert.equal(v.acceptanceRateEstimate, null);
      assert.equal(v.reviewTurnaroundEstimate, null);
      assert(v.unverifiedMetricsNotice.includes("不猜测"));
    }
    const diff = cmp.transferDiffs[0];
    assert(diff.newlyRequiredMaterials.some((m) => /Significance|Highlights|Graphical/i.test(m)));
    assert(diff.reviewModelShift.includes("双盲"));
    assert(diff.figuresNeedingRelayout.some((f) => f.includes("1000 dpi")));
  },
);

// =========================================================================
// C08: Publisher Proof Check & Read-Only Research Archive
// =========================================================================
await check(
  "PROOF-ARCHIVE-C08",
  "校样核查检出负号丢失、图例换位、作者顺序变化与资助号变化并列为待确认，生成更正清单与只读 SHA-256 归档，绝不自动对外回复",
  async () => {
    const root = dir("proof-c08");
    const acceptedText = [
      "Authors: Alice Chen, Bob Wu, Carol Li",
      "The mean shift was -0.12 mm and bias was −5 dB (p < 0.05).",
      "Figure 2 legend: solid blue: Ours; dashed red: Baseline.",
      "Funding: Supported by NSFC 62171234. Code at https://github.com/example/cardiac-seg.",
    ].join("\n");
    const proofText = [
      "Authors: Bob Wu, Alice Chen, Carol Li",
      "The mean shift was 0.12 mm and bias was 5 dB (p > 0.05).",
      "Figure 2 legend: solid blue: Baseline; dashed red: Ours.",
      "Funding: Supported by NSFC 62171239. Code at https://github.com/example/cardiac-broken.",
    ].join("\n");
    write(root, "accepted.txt", acceptedText);
    write(root, "proof.txt", proofText);

    const report = await compareAcceptedVsProof({
      paperDir: root,
      accepted: { fileRelPath: "accepted.txt" },
      proof: { fileRelPath: "proof.txt" },
    });
    assert.equal(report.autoReplyToPublisher, false);
    assert(report.summary.droppedMinusSignCount >= 2);
    assert(report.summary.legendSwapCount >= 2);
    assert.equal(report.summary.authorOrderCount, 1);
    assert(
      report.findings.every((f) => f.status === "pending_confirmation" && f.requiresConfirmation === true),
    );
    assert(report.findings.some((f) => f.category === "formula_or_symbol"));
    assert(report.findings.some((f) => f.category === "affiliation_or_funding"));
    assert(report.findings.some((f) => f.category === "citation_or_link"));
    assert(report.correctionListMarkdown.includes("绝不"));

    // Create read-only research archive & verify SHA-256 integrity (including tamper detection!)
    const archived = createReadOnlyResearchArchive({
      paperDir: root,
      venueName: "IEEE TMI",
      manuscriptId: "TMI-2026-0891",
      finalDoi: "10.1109/TMI.2026.9999999",
      finalCitation: "A. Chen, B. Wu, C. Li, IEEE TMI, 2026.",
      submissionReceiptNote: "Accepted on 2026-12-20",
      publicDataUrl: "https://zenodo.org/record/123456",
      publicCodeUrl: "https://github.com/example/cardiac-seg",
      license: "MIT",
      includeFiles: [
        { relPath: "accepted.txt", role: "accepted_manuscript" },
        { relPath: "proof.txt", role: "publisher_proof" },
      ],
      correctionListMarkdown: report.correctionListMarkdown,
    });
    assert.equal(archived.manifest.readOnlyArchive, true);
    assert.equal(archived.manifest.autoSubmitted, false);
    assert.equal(archived.manifest.artifacts.length, 3);

    const verifyOk = verifyResearchArchiveIntegrity({
      paperDir: root,
      archiveDirRel: archived.archiveDirRel,
    });
    assert.equal(verifyOk.valid, true);
    assert.equal(verifyOk.checkedCount, 3);

    // Tampering with an archived file MUST be detected
    const tamperedFile = path.join(root, archived.archiveDirRel, "files/accepted.txt");
    fs.chmodSync(tamperedFile, 0o644);
    fs.writeFileSync(tamperedFile, "TAMPERED");
    const verifyBad = verifyResearchArchiveIntegrity({
      paperDir: root,
      archiveDirRel: archived.archiveDirRel,
    });
    assert.equal(verifyBad.valid, false);
    assert.equal(verifyBad.mismatches.length, 1);
  },
);

save("p2-results");
