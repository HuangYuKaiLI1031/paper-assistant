import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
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
const {
  inspectXlsxWorkbook,
  runWorkbookAnalysisPipeline,
  restoreWorkbookAnalysisFromBackup,
  exportWorkbookSheetToCsv,
} = await import("./dist/ui/workbookAnalysis.js");
const {
  discoverResearchScripts,
  saveScriptLink,
  previewScriptExecutionScope,
  executeLinkedScriptAndCompare,
  restoreScriptLineageFromBackup,
  evaluateScriptLineageStaleness,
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
const { runSubmissionPreflight } = await import("./dist/ui/submissionPreflight.js");
const { generateReproduciblePlot } = await import("./dist/ui/reproduciblePlots.js");
const { listAcademicGuides, matchSectionGuideCard } = await import("./dist/ui/academicGuides.js");
const {
  IDEATION_STAGE_METAS,
  loadPaperIdeationState,
  savePaperIdeationState,
  parseIdeationAgentReply,
  runOfflineIdeationCoachTurn,
  exportIdeationOutlineFile,
  scaffoldLatexFromIdeation,
} = await import("./dist/ui/paperIdeation.js");
const {
  detectChineseInputKind,
  verifyCrossLingualAcademicFacts,
  buildChineseAcademicTransformPrompt,
  buildOfflineChineseTransformFallback,
  discoverDraftTargets,
  insertBridgedDraft,
  hasUncommentedChineseInLatex,
} = await import("./dist/ui/chineseDraftBridge.js");
const { applyChanges, undoBatchChanges } = await import("./dist/ui/routes/edits.js");
const {
  listPaperBackups,
  previewPaperBackupFile,
  restoreFromPaperBackup,
  prunePaperBackups,
  auditWorkspacePools,
} = await import("./dist/ui/backupManager.js");
const {
  bindingFor,
  loadStore,
  upsertWorkspace,
  toggleWorkspaceBoundSession,
  getWorkspaceSnapshot,
  saveWorkspaceSnapshot,
} = await import("./dist/ui/store.js");
const { initPaperGitRepo, commitPaperVersion, restorePaperFromGitRevision, unstagePaperGitChanges } =
  await import("./dist/ui/gitVersion.js");
const { wrapReplacementInHighlightMacro } = await import("./dist/ui/revisionHighlight.js");
const { maskTex } = await import("./dist/ui/paperTree.js");
const { buildBibtexEntry } = await import("./dist/lib/citations.js");
const { extractJsonObjectFromLlm } = await import("./dist/lib/jsonExtract.js");
const { fileVersion } = await import("./dist/lib/files.js");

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

// =========================================================================
// V0.4 Bugfix Regressions (>500-row XLSX, Proof Minus Regex, Chinese Overrides, Unbound Preflight, Plot CLI/CJK, Checklist Escape)
// =========================================================================
await check(
  "BUGFIX-REGRESSIONS-V04",
  "超过 500 行 XLSX 分析完整保留全量行、校样检出等号/括号后负号丢失、中文配置覆盖项生效、未绑定期刊预检不误报 IEEEtran、制图脚本 Windows 直接运行与非 ASCII 提示、检查表导出安全转义",
  async () => {
    // 1. >500-row XLSX full cohort retention in runWorkbookAnalysisPipeline
    const xlsxRoot = dir("xlsx-620-rows");
    const rowXml = [
      '<row r="1"><c r="A1" t="inlineStr"><is><t>SubjectID</t></is></c><c r="B1" t="inlineStr"><is><t>Score</t></is></c></row>',
    ];
    for (let i = 1; i <= 620; i++) {
      const r = i + 1;
      rowXml.push(
        `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>SUBJ-${String(i).padStart(4, "0")}</t></is></c><c r="B${r}"><v>${(0.5 + (i % 40) * 0.01).toFixed(2)}</v></c></row>`,
      );
    }
    const bigXlsx = buildZipBuffer({
      "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="FullCohort" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml.join("")}</sheetData></worksheet>`,
    });
    fs.writeFileSync(path.join(xlsxRoot, "big.xlsx"), bigXlsx);
    const bigPreview = inspectXlsxWorkbook({ paperDir: xlsxRoot, fileRelPath: "big.xlsx", previewLimit: 50 });
    assert.equal(bigPreview.totalDataRows, 620);
    assert.equal(bigPreview.rows.length, 50);
    const bigAnalysis = runWorkbookAnalysisPipeline({
      paperDir: xlsxRoot,
      fileRelPath: "big.xlsx",
      steps: [{ kind: "convert_unit", column: "Score", fromUnit: "ratio", toUnit: "%", factor: 100 }],
      saveRecipe: false,
    });
    assert.equal(bigAnalysis.analysis.auditTrail[0].beforeRowCount, 620);
    assert.equal(bigAnalysis.analysis.outputRowCount, 620);

    // 2. Proof check catches dropped minus after '=', '[', ':' AND after plain-text/PDF '95%'
    const proofDir = dir("proof-minus-regex");
    write(proofDir, "acc.txt", "Delta=-0.42 mm; 95% CI [-1.25, -0.08]; slope:-3.5 dB.");
    write(proofDir, "prf.txt", "Delta=0.42 mm; 95% CI [1.25, 0.08]; slope:3.5 dB.");
    const prfRep = await compareAcceptedVsProof({
      paperDir: proofDir,
      accepted: { fileRelPath: "acc.txt" },
      proof: { fileRelPath: "prf.txt" },
    });
    assert(prfRep.summary.droppedMinusSignCount >= 4);

    // 3. Chinese manuscript overrides & institutionOverlay honored during audit
    const zhDir = dir("zh-overrides");
    write(
      zhDir,
      "main.tex",
      [
        "\\documentclass{ctexart}",
        "\\begin{document}",
        "\\begin{abstract}",
        "这是一段故意超过三十个汉字上限的中文摘要测试文本，用于验证用户在中文稿件配置中自定义覆盖的摘要字数阈值与目录要求在审计时真正生效。",
        "\\end{abstract}",
        "\\textbf{关键词}：深度学习；医学影像；不确定性校准",
        "\\section{引言}",
        "正文内容。",
        "\\end{document}",
      ].join("\n"),
    );
    saveChineseProjectProfile({
      paperDir: zhDir,
      presetId: "cn-journal-gbt7714-2015",
      institutionOverlay: {
        institutionName: "清华大学研究生院",
        abstractZhMaxChars: 45,
        requireToc: true,
      },
      setOverride: {
        ruleKey: "abstractZhMaxChars",
        chosenSource: "custom",
        effectiveValue: "30",
        reason: "测试自定义覆盖上限",
      },
    });
    const zhRep = inspectChineseManuscript({ paperDir: zhDir, entryTex: "main.tex" });
    assert(zhRep.bilingualAbstract.issues.some((i) => i.includes("30 字")));
    assert(zhRep.captionsAndToc.issues.some((i) => i.includes("\\tableofcontents")));

    // 4. Unbound paper preflight uses Neutral "general" profile instead of failing on IEEEtran
    const unboundDir = dir("unbound-preflight");
    write(
      unboundDir,
      "main.tex",
      [
        "\\documentclass[11pt]{article}",
        "\\begin{document}",
        "\\begin{abstract}A clean general manuscript abstract with clear scope.\\end{abstract}",
        "\\section{Introduction}Body text.",
        "\\end{document}",
      ].join("\n"),
    );
    const pf = await runSubmissionPreflight({ paperDir: unboundDir, entryTex: "main.tex" });
    assert.equal(pf.venueId, "general");
    assert.equal(pf.hardRequirements.filter((r) => r.status === "fail").length, 0);

    // 5. Reproducible plot CJK warning & executable .plot.mjs CLI script on Windows
    const plotDir = dir("plot-cli-cjk");
    write(plotDir, "data.csv", "Epoch,PSNR\n10,28.4\n20,31.2\n");
    const plotOut = generateReproduciblePlot({
      paperDir: plotDir,
      plotType: "line",
      figureBaseName: "cjk_warn_test",
      title: "实验对比 Baseline",
      xLabel: "Epoch",
      yLabel: "PSNR (dB)",
      fileRelPath: "data.csv",
      xCol: "Epoch",
      yCol: "PSNR",
    });
    assert(plotOut.warnings.some((w) => w.includes("非 ASCII")));
    const scriptAbs = path.join(plotDir, plotOut.scriptRelPath);
    fs.unlinkSync(path.join(plotDir, plotOut.svgRelPath));
    execFileSync(process.execPath, [scriptAbs], { cwd: process.cwd(), stdio: "pipe", windowsHide: true });
    assert(fs.existsSync(path.join(plotDir, plotOut.svgRelPath)));

    // 6. Study checklist LaTeX escaping of \, ~, ^
    const clDir = dir("checklist-escape");
    saveStudyChecklistItem({
      paperDir: clDir,
      checklistId: "neurips-ml",
      itemNumber: "NeurIPS-1",
      status: "has_evidence",
      locationSection: "Section 3 (\\ref{sec:method})",
      rationale: "95% CI ~0.02 at lr=10^-4",
    });
    const clExp = exportStudyChecklistReport({ paperDir: clDir, checklistId: "neurips-ml" });
    assert(clExp.latexTable.includes("\\textbackslash{}"));
    assert(clExp.latexTable.includes("\\textasciitilde{}"));
    assert(clExp.latexTable.includes("\\textasciicircum{}"));
  },
);

// =========================================================================
// V0.4 Multi-Turn Paper Ideation & Lightweight Academic Micro-Guides
// =========================================================================
await check(
  "IDEATION-GUIDES-V04",
  "轻量学术写作与绘图锦囊按章节匹配，多轮论文构思首次读取零落盘、支持 5 步苏格拉底状态推进、大纲导出与带冲突保护的模块化 LaTeX 骨架生成",
  async () => {
    const allGuides = listAcademicGuides();
    assert.equal(allGuides.length, 11);
    assert.equal(listAcademicGuides("section").length, 7);
    assert.equal(listAcademicGuides("figure").length, 4);
    assert.equal(matchSectionGuideCard("sections/related_work.tex").id, "sec-related-work");
    assert.equal(matchSectionGuideCard("Abstract").id, "sec-abstract");
    assert.equal(matchSectionGuideCard("Experiments and Ablation").id, "sec-results");
    assert.equal(IDEATION_STAGE_METAS.length, 5);

    const idDir = dir("paper-ideation-e2e");
    // Read-only load MUST NOT create .paper-assistant directory on disk
    const initial = loadPaperIdeationState(idDir);
    assert.equal(initial.stage, 1);
    assert.equal(fs.existsSync(path.join(idDir, ".paper-assistant")), false);

    // Turn 1 via offline structured coach
    const turn1 = runOfflineIdeationCoachTurn({
      state: initial,
      userMessage:
        "低剂量 CT 重建中现有扩散模型在罕见病灶区域容易产生幻觉伪影，我们有 1,200 例临床配对数据与 4 张 4090。",
      targetStage: 1,
    });
    const afterT1 = savePaperIdeationState({
      paperDir: idDir,
      stage: turn1.nextStage,
      language: "en",
      blueprintPatch: turn1.blueprintPatch,
      appendMessages: [
        {
          id: "u-1",
          role: "user",
          text: "低剂量 CT 重建中现有扩散模型在罕见病灶区域容易产生幻觉伪影",
          stage: 1,
          createdAt: Date.now(),
        },
        {
          id: "a-1",
          role: "assistant",
          text: turn1.replyMarkdown,
          stage: turn1.nextStage,
          source: "offline_coach",
          suggestedReplies: turn1.suggestedReplies,
          createdAt: Date.now(),
        },
      ],
    });
    assert.equal(afterT1.stage, 2);
    assert(afterT1.blueprint.candidateDirections.length >= 2);

    // Turn 2..5 structured mentor JSON extraction & persistence
    const rawMentorReply = [
      "```json",
      JSON.stringify({
        replyMarkdown:
          "我们已经锁定了非常锋利的 **Bit-Flip**：前人默认先验分布各向同性，而我们通过物理投影残差门控翻转这一假设。\n\n1. 你的物理残差门控是否在零额外训练参数下也可单独剥离验证？",
        nextStage: 5,
        suggestedReplies: ["确认该大纲并准备导出模块化 LaTeX 骨架"],
        blueprintPatch: {
          selectedDirection: "Physics-Residual Gated Diffusion for Hallucination-Free Low-Dose CT",
          priorAssumption: "Prior diffusion reconstructors assume spatially uniform score confidence.",
          bitFlip: "Gate reverse-diffusion steps by forward Radon projection residual consistency.",
          onePing:
            "Radon-residual gating suppresses hallucinated lesions without sacrificing low-dose denoising.",
          titleCandidates: [
            "Physics-Residual Gated Diffusion Suppresses Hallucinations in Low-Dose CT",
            "Calibrating Score Diffusion via Radon Consistency for Low-Dose CT Reconstruction",
          ],
          selectedTitle: "Physics-Residual Gated Diffusion Suppresses Hallucinations in Low-Dose CT",
          contributions: [
            {
              claim: "Formulate a parameter-light Radon residual gate that bounds score hallucination.",
              verification: "Theoretical bound and matched-backbone ablation on rare-lesion phantom.",
              sectionRef: "sec:method",
            },
            {
              claim: "Validate hallucination suppression across multi-center low-dose CT cohorts.",
              verification: "Lesion false-positive rate and ROI RMSE across two external scanners.",
              sectionRef: "sec:experiments",
            },
          ],
          decisiveAblation:
            "Compare uniform diffusion vs Radon-gated diffusion under identical UNet parameters and NFE=50.",
          backboneFigures: [
            {
              kind: "figure",
              label: "fig:teaser",
              visualType: "Failure-mode vs Ours ROI zoom teaser",
              takeaway: "Radon gating eliminates false-positive lesion artifacts at quarter dose.",
              status: "planned",
            },
            {
              kind: "table",
              label: "tab:main",
              visualType: "Booktabs multi-cohort comparison table",
              takeaway: "Consistent false-positive reduction under matched NFE budget.",
              status: "planned",
            },
          ],
          outlineSections: [
            {
              title: "Introduction",
              file: "sections/introduction.tex",
              label: "sec:intro",
              moves: [
                { role: "context", gist: "Low-dose CT clinical adoption bottleneck" },
                { role: "gap", gist: "Why isotropic score priors hallucinate under photon starvation" },
                {
                  role: "claim",
                  gist: "Radon-gated diffusion and forward-referenced contributions",
                  anchorRef: "fig:teaser",
                },
              ],
            },
            {
              title: "Methodology",
              file: "sections/method.tex",
              label: "sec:method",
              moves: [
                { role: "context", gist: "Physical intuition before mathematical notation" },
                { role: "claim", gist: "Projection residual gate formulation" },
              ],
            },
            {
              title: "Experiments",
              file: "sections/experiments.tex",
              label: "sec:experiments",
              moves: [
                {
                  role: "evidence",
                  gist: "Main table and matched-budget ablation findings",
                  anchorRef: "tab:main",
                },
                { role: "limitation", gist: "Scope boundary under extreme metal artifacts" },
              ],
            },
          ],
        },
      }),
      "```",
    ].join("\n");

    const parsedMentor = parseIdeationAgentReply(rawMentorReply, 2);
    assert(parsedMentor.replyMarkdown.includes("Bit-Flip"));
    savePaperIdeationState({
      paperDir: idDir,
      stage: parsedMentor.nextStage,
      language: "en",
      blueprintPatch: parsedMentor.blueprintPatch,
      appendMessages: [
        {
          id: "u-2",
          role: "user",
          text: "选择方向 A，用 Radon 投影残差门控翻转各向同性噪声假设。",
          stage: 2,
          createdAt: Date.now(),
        },
        {
          id: "a-2",
          role: "assistant",
          text: parsedMentor.replyMarkdown,
          stage: parsedMentor.nextStage,
          source: "agent",
          modelLabel: "Codex",
          suggestedReplies: parsedMentor.suggestedReplies,
          createdAt: Date.now(),
        },
      ],
    });
    const reloaded = loadPaperIdeationState(idDir);
    assert.equal(reloaded.stage, 5);
    assert.equal(reloaded.blueprint.contributions.length, 2);
    assert.equal(reloaded.blueprint.backboneFigures.length, 2);

    // Export Markdown outline
    const mdOut = exportIdeationOutlineFile({ paperDir: idDir, writeRootCopy: true });
    assert(fs.existsSync(path.join(idDir, "IDEATION_OUTLINE.md")));
    assert(mdOut.markdown.includes("Radon-residual gating"));
    assert(mdOut.markdown.includes("fig:teaser"));

    // Preview scaffold writes nothing
    const previewScaf = scaffoldLatexFromIdeation({ paperDir: idDir, previewOnly: true });
    assert.equal(previewScaf.previewOnly, true);
    assert(previewScaf.files.some((f) => f.relPath === "main.tex"));
    assert.equal(fs.existsSync(path.join(idDir, "main.tex")), false);

    // Actual scaffold writes modular files with honest placeholders
    const writtenScaf = scaffoldLatexFromIdeation({ paperDir: idDir, previewOnly: false });
    assert.equal(writtenScaf.previewOnly, false);
    assert(fs.existsSync(path.join(idDir, "main.tex")));
    assert(fs.existsSync(path.join(idDir, "sections/method.tex")));
    const mainTex = fs.readFileSync(path.join(idDir, "main.tex"), "utf8");
    assert(mainTex.includes("Physics-Residual Gated Diffusion"));
    assert(mainTex.includes("\\input{sections/method}"));

    // Conflict protection when overwriteExisting=false, backup when overwriteExisting=true
    assert.throws(
      () => scaffoldLatexFromIdeation({ paperDir: idDir, previewOnly: false, overwriteExisting: false }),
      (e) => e?.status === 409,
    );
    const overwrittenScaf = scaffoldLatexFromIdeation({
      paperDir: idDir,
      previewOnly: false,
      overwriteExisting: true,
    });
    assert(typeof overwrittenScaf.backupId === "string" && overwrittenScaf.backupId.length > 0);
  },
);

// =========================================================================
// V0.4 Windows Launcher Upgrade Restart & Concurrent Double-Click Race Guard
// =========================================================================
await check(
  "LAUNCHER-RACE-UPGRADE-V04",
  "启动器支持自动平滑关闭旧版空闲服务并升级重启，且连续并发双击启动遇到端口竞争时均正常复用返回工作台地址",
  async () => {
    const getFreePort = () =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          const p = typeof addr === "object" && addr ? addr.port : 0;
          srv.close((err) => (err ? reject(err) : resolve(p)));
        });
      });
    const testPort = await getFreePort();
    const staleChild = spawn(
      process.execPath,
      [
        "-e",
        `const http = require("node:http");
         http.createServer((req, res) => {
           if (req.url === "/health") {
             res.writeHead(200, { "Content-Type": "application/json" });
             res.end(JSON.stringify({ service: "paper-assistant", version: 2, buildId: "old-v03-build", idle: true, pid: process.pid }));
           } else { res.writeHead(404); res.end(); }
         }).listen(${testPort}, "127.0.0.1", () => console.log("READY"));`,
      ],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    await new Promise((resolve) => {
      staleChild.stdout.on("data", (d) => {
        if (String(d).includes("READY")) resolve(null);
      });
    });

    const runLauncherOnce = () =>
      new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          ["scripts/launch-ui.mjs", "--no-open", "--port", String(testPort)],
          { windowsHide: true, timeout: 35000 },
          (err, stdout, stderr) =>
            err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout.trim()),
        );
      });

    let spawnedPid = 0;
    try {
      // 1. Auto-upgrade from old buildId server on Windows without 400ms loopback timeout failure
      const upgradedUrl = await runLauncherOnce();
      assert.equal(upgradedUrl, `http://127.0.0.1:${testPort}`);
      const health1 = await (await fetch(`http://127.0.0.1:${testPort}/health`)).json();
      assert.notEqual(health1.buildId, "old-v03-build");
      spawnedPid = health1.pid;
      try {
        process.kill(spawnedPid);
      } catch {}
      spawnedPid = 0;
      await new Promise((r) => setTimeout(r, 250));

      // 2. Simultaneous double-click race: both concurrent launches must succeed and return the same URL
      const [raceUrlA, raceUrlB] = await Promise.all([runLauncherOnce(), runLauncherOnce()]);
      assert.equal(raceUrlA, `http://127.0.0.1:${testPort}`);
      assert.equal(raceUrlB, `http://127.0.0.1:${testPort}`);
      const health2 = await (await fetch(`http://127.0.0.1:${testPort}/health`)).json();
      spawnedPid = health2.pid;
    } finally {
      try {
        staleChild.kill();
      } catch {}
      if (spawnedPid > 0) {
        try {
          process.kill(spawnedPid);
        } catch {}
      }
    }
  },
);

// =========================================================================
// V0.5 Chinese Markdown Outline/Draft -> Polish & Academic English LaTeX Bridge
// =========================================================================
await check(
  "ZH-DRAFT-BRIDGE-V05",
  "支持中文大纲/段落自动识别、跨语种科研事实守恒校验（防丢负号/防编造数值/防漏引文/防裸中文破坏 pdflatex）及大纲/中文下方/LaTeX章节三向插入与一键撤销",
  async () => {
    // 1. Outline vs Paragraph automatic classification
    assert.equal(
      detectChineseInputKind(
        "- **[背景铺垫]** 低剂量 CT 扩散重建容易产生伪影\n- **[核心主张]** 提出物理门控残差约束 $L_{gate}$",
      ),
      "outline",
    );
    assert.equal(
      detectChineseInputKind(
        "尽管现有扩散模型在全剂量图像合成中表现优异 \\cite{ho2020}，但在极低光子计数条件下往往会在解剖边界附近引入结构幻觉，导致诊断可靠性下降 -0.12。",
      ),
      "paragraph",
    );
    assert.equal(detectChineseInputKind("单行文本但显式指定大纲", "outline"), "outline");

    // 2. Cross-lingual scientific fact & LaTeX compile guard
    const srcZh =
      "在低剂量数据集上，我们的方法结合损失项 $L_{gate} = \\|\\Phi(x) - y\\|_2^2$ \\cite{ho2020}，如 \\ref{fig:overview} 所示，将伪影误差降低了 -0.12 并达到 94.5% 准确率，且无需额外配准参数。";
    const goodEn =
      "On the low-dose dataset, our method incorporates the loss $L_{gate} = \\|\\Phi(x) - y\\|_2^2$ \\cite{ho2020}, reducing artifact shift by -0.12 and achieving 94.5\\% accuracy as shown in Fig.~\\ref{fig:overview}, without extra registration parameters.";
    const okCheck = verifyCrossLingualAcademicFacts({
      sourceText: srcZh,
      candidateText: goodEn,
      action: "translate_en",
      inputKind: "paragraph",
    });
    assert.equal(okCheck.ok, true, `Expected clean fact check, got: ${okCheck.warnings.join("; ")}`);

    // Detect negative sign loss (-0.12 -> 0.12)
    const signLostCheck = verifyCrossLingualAcademicFacts({
      sourceText: srcZh,
      candidateText: goodEn.replace("-0.12", "0.12"),
      action: "translate_en",
      inputKind: "paragraph",
    });
    assert.equal(signLostCheck.ok, false);
    assert(signLostCheck.warnings.some((w) => w.includes("负号丢失")));

    // Detect hallucinated quantitative metric when outline had no numbers
    const hallucinatedCheck = verifyCrossLingualAcademicFacts({
      sourceText: "- [实验结果] 在公开基准上对比主流扩散基线并汇报定量提升",
      candidateText:
        "Experiments on public benchmarks demonstrate that our model achieves 97.8\\% Dice score over diffusion baselines.",
      action: "translate_en",
      inputKind: "outline",
    });
    assert.equal(hallucinatedCheck.ok, false);
    assert(hallucinatedCheck.warnings.some((w) => w.includes("未提供的定量数值")));

    // Detect bare Chinese leaked into English LaTeX & unbalanced braces
    const bareZhCheck = verifyCrossLingualAcademicFacts({
      sourceText: "采用物理门控残差机制抑制伪影。",
      candidateText: "We adopt a 物理门控 residual mechanism {to suppress artifacts.",
      action: "translate_en",
      inputKind: "paragraph",
    });
    assert.equal(bareZhCheck.ok, false);
    assert(Boolean(bareZhCheck.structuralError));
    assert(bareZhCheck.warnings.some((w) => w.includes("未注释中文")));

    // 2b. Assist Write (Prompt-driven expansion/rewrite) & Default vs Command-driven Chinese Polish
    const assistDir = dir("assist-write-v05");
    const assistPrompt = buildChineseAcademicTransformPrompt({
      paperDir: assistDir,
      action: "assist_write",
      text: "物理门控扩散先验可在极低光子数下保持解剖边缘清晰。",
      inputKind: "paragraph",
      userInstruction: "基于这句话扩写一段方法核心动机，对比无约束图像域扩散模型的局限性",
    });
    assert(assistPrompt.prompt.includes("【作者写作指令（最高优先级）】"));
    assert(assistPrompt.prompt.includes("基于这句话扩写一段方法核心动机"));

    const defaultPolishPrompt = buildChineseAcademicTransformPrompt({
      paperDir: assistDir,
      action: "polish_zh",
      text: "这个方法其实挺好用的，能把伪影去掉不少。",
      inputKind: "paragraph",
    });
    assert(defaultPolishPrompt.prompt.includes("默认直接润色模式"));

    const cmdPolishPrompt = buildChineseAcademicTransformPrompt({
      paperDir: assistDir,
      action: "polish_zh",
      text: "这个方法其实挺好用的，能把伪影去掉不少。",
      inputKind: "paragraph",
      userInstruction: "语气更克制客观，压缩到 25 字以内",
    });
    assert(cmdPolishPrompt.prompt.includes("【作者定制润色命令（最高优先级，必须严格执行）】"));
    assert(cmdPolishPrompt.prompt.includes("语气更克制客观"));

    const offlineAssist = buildOfflineChineseTransformFallback({
      sourceText: "物理门控扩散先验抑制伪影",
      action: "assist_write",
      inputKind: "paragraph",
      userInstruction: "扩写为方法动机段",
    });
    assert.equal(offlineAssist.options.length, 1);
    assert(offlineAssist.options[0].text.includes("[待补充实验数据]"));

    // Assist Write fact check allows metrics explicitly supplied in userInstruction, but flags unprompted invented metrics
    const authorizedAssistCheck = verifyCrossLingualAcademicFacts({
      sourceText: "我们在临床数据集上验证了门控模块。",
      userInstruction: "扩写时补充实测提升 +2.4 dB",
      candidateText: "我们在多中心临床队列上系统验证了物理门控模块，实测峰值信噪比提升 2.4 dB。",
      action: "assist_write",
      inputKind: "paragraph",
    });
    assert.equal(authorizedAssistCheck.ok, true);

    const unpromptedMetricAssistCheck = verifyCrossLingualAcademicFacts({
      sourceText: "我们在临床数据集上验证了门控模块。",
      userInstruction: "按 C-C-C 扩写一段实验设计动机",
      candidateText: "我们在临床数据集上验证了门控模块，取得了 98.7% 的准确率。",
      action: "assist_write",
      inputKind: "paragraph",
    });
    assert.equal(unpromptedMetricAssistCheck.ok, false);

    // 3. Three-Way Smart Target Discovery & Atomic Insertion + Rollback
    const bridgeDir = dir("zh-draft-bridge-v05");
    write(
      bridgeDir,
      "main.tex",
      [
        "\\documentclass[11pt]{article}",
        "\\begin{document}",
        "\\begin{abstract}",
        "Abstract text.",
        "\\end{abstract}",
        "\\input{sections/introduction}",
        "\\input{sections/method}",
        "\\end{document}",
      ].join("\n"),
    );
    write(
      bridgeDir,
      "sections/introduction.tex",
      "\\section{Introduction}\n\\label{sec:intro}\nExisting reconstruction pipelines face noise amplification.\n",
    );
    write(
      bridgeDir,
      "sections/method.tex",
      "\\section{Methodology}\n\\label{sec:method}\n\nWrite content here.\n",
    );
    const mdInit = [
      "# 论文构思与写作大纲",
      "",
      "## 五、逐节段落级写作大纲",
      "### `sections/introduction.tex` — Introduction (`\\label{sec:intro}`)",
      "- **[研究空缺]** 现有无约束扩散先验在极低剂量下容易产生解剖幻觉。",
      "",
      "### `sections/method.tex` — 方法设计 (`\\label{sec:method}`)",
      "我们提出投影域物理一致性门控机制，通过残差算子 $R(x)$ 抑制非物理高频纹理。",
      "",
    ].join("\n");
    write(bridgeDir, "IDEATION_OUTLINE.md", mdInit);

    const targets = discoverDraftTargets({
      paperDir: bridgeDir,
      selectedText: "我们提出投影域物理一致性门控机制，通过残差算子 $R(x)$ 抑制非物理高频纹理。",
      enclosingHeading: "### `sections/method.tex` — 方法设计 (`\\label{sec:method}`)",
      sourceFile: "IDEATION_OUTLINE.md",
    });
    assert.equal(targets.matchedLatexTarget.texFile, "sections/method.tex");
    assert.equal(targets.matchedLatexTarget.recommendedPlacement, "replace_placeholder");

    const enMethodLatex =
      "We propose a projection-domain physics-consistency gating mechanism that suppresses non-physical textures via the residual operator $R(x)$.";

    // Target A: Insert below selected Chinese in IDEATION_OUTLINE.md
    const insBelowMd = insertBridgedDraft({
      paperDir: bridgeDir,
      targetMode: "below_zh",
      content: enMethodLatex,
      contentLang: "en_latex",
      sourceText: "我们提出投影域物理一致性门控机制，通过残差算子 $R(x)$ 抑制非物理高频纹理。",
      sourceFile: "IDEATION_OUTLINE.md",
    });
    assert.equal(insBelowMd.targetFile, "IDEATION_OUTLINE.md");
    assert(insBelowMd.updatedContent.includes("> **[学术英文 LaTeX]**"));
    assert(insBelowMd.updatedContent.includes(enMethodLatex));
    assert(Boolean(insBelowMd.backupId));

    // Target B: Insert into outline section (e.g. from Chat bubble)
    const introSec = targets.outlineSections.find((s) => s.linkedTexFile === "sections/introduction.tex");
    assert(Boolean(introSec));
    const insOutline = insertBridgedDraft({
      paperDir: bridgeDir,
      targetMode: "outline",
      content: "在对话中进一步敲定的引言第三段中文贡献总结。",
      contentLang: "zh",
      outlineFile: "IDEATION_OUTLINE.md",
      outlineSectionId: introSec.id,
    });
    assert(insOutline.updatedContent.includes("在对话中进一步敲定的引言第三段中文贡献总结。"));

    // Target C: Insert into LaTeX corresponding section (replace_placeholder, then undo!)
    const origMethodDisk = fs.readFileSync(path.join(bridgeDir, "sections/method.tex"), "utf8");
    const insLatex = insertBridgedDraft({
      paperDir: bridgeDir,
      targetMode: "latex_target",
      content: enMethodLatex,
      contentLang: "en_latex",
      sourceText: "我们提出投影域物理一致性门控机制",
      targetTexFile: "sections/method.tex",
      targetSectionId: targets.matchedLatexTarget.sectionId,
      placementMode: "replace_placeholder",
      keepZhComment: true,
    });
    const afterMethodDisk = fs.readFileSync(path.join(bridgeDir, "sections/method.tex"), "utf8");
    assert(!afterMethodDisk.includes("Write content here."));
    assert(afterMethodDisk.includes("% [ZH] 我们提出投影域物理一致性门控机制"));
    assert(afterMethodDisk.includes(enMethodLatex));
    assert.equal(hasUncommentedChineseInLatex(afterMethodDisk), false);

    // Verify 1-click rollback restores exact original sections/method.tex
    const reverted = await undoBatchChanges(bridgeDir, insLatex.backupId);
    assert.equal(reverted.ok, true);
    assert.equal(fs.readFileSync(path.join(bridgeDir, "sections/method.tex"), "utf8"), origMethodDisk);

    // Target B2: Selecting temporary bare Chinese inside a .tex file auto-comments Chinese & inserts English below
    write(
      bridgeDir,
      "sections/temp_zh.tex",
      "\\section{Ablation}\n消融实验表明去除物理门控后伪影显著上升。\n",
    );
    const insBelowTex = insertBridgedDraft({
      paperDir: bridgeDir,
      targetMode: "below_zh",
      content: "Ablation studies indicate that removing physics gating markedly increases artifacts.",
      contentLang: "en_latex",
      sourceText: "消融实验表明去除物理门控后伪影显著上升。",
      sourceFile: "sections/temp_zh.tex",
    });
    assert(insBelowTex.updatedContent.includes("% [ZH] 消融实验表明去除物理门控后伪影显著上升。"));
    assert.equal(hasUncommentedChineseInLatex(insBelowTex.updatedContent), false);
  },
);

// =========================================================================
// V0.6 Paper <-> Codebase Linkage, File/Data Pools, Backup Center & Full-Asset Git
// =========================================================================
await check(
  "AUDIT-CODE-POOLS-BACKUP-GIT-V06",
  "论文与项目代码目录关联保留工作区会话与快照、跨目录脚本产物备份与过期追踪、XLSX 转数据池 CSV、文件重命名同步引文、备份中心差异恢复及 Git 图表/中文标签版本管理",
  async () => {
    const paperRoot = dir("v06-paper");
    const codeRootA = dir("v06-code-a");
    const codeRootB = dir("v06-code-b");

    write(
      paperRoot,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\usepackage{graphicx}",
        "\\graphicspath{{figures/}}",
        "\\begin{document}",
        "\\section{Results}",
        "\\includegraphics{res_plot}",
        "\\includegraphics{missing_fig}",
        "\\input{table/tab_main}",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    write(paperRoot, "figures/res_plot.svg", "<svg><text>V1-OLD</text></svg>\n");
    write(paperRoot, "figures/orphan_fig.png", "FAKE_PNG_V1");
    write(
      paperRoot,
      "table/tab_main.tex",
      "\\begin{tabular}{lc}\\hline Method & Dice \\\\\\hline Baseline & 0.81 \\\\\\hline\\end{tabular}\n",
    );
    write(paperRoot, "data/unused_metrics.csv", "Method,Dice\nBaseline,0.81\n");

    // 1. Linking/updating codeDir on same paperDir preserves workspace.id, boundSessionIds, mainTex & UI snapshot
    const store0 = loadStore(paperRoot);
    const up1 = upsertWorkspace(store0, {
      name: "V06 Study",
      paperDir: paperRoot,
      mainTex: "main.tex",
    });
    const wsId = up1.workspace.id;
    const toggled = toggleWorkspaceBoundSession(up1.data, wsId, "orca-sess-keep-1", true);
    saveWorkspaceSnapshot(wsId, { activeFile: "main.tex", activeScope: "paper" }, bindingFor(up1.workspace));

    const up2 = upsertWorkspace(toggled, {
      id: wsId,
      name: "V06 Study",
      paperDir: paperRoot,
      codeDir: codeRootA,
    });
    assert.equal(up2.workspace.id, wsId, "Linking codeDir must preserve workspace.id");
    assert.deepEqual(up2.workspace.boundSessionIds, ["orca-sess-keep-1"]);
    assert.equal(up2.workspace.mainTex, "main.tex");
    const migratedSnap = getWorkspaceSnapshot(wsId, bindingFor(up2.workspace));
    assert.equal(migratedSnap?.activeFile, "main.tex");

    const up3 = upsertWorkspace(up2.data, {
      id: wsId,
      name: "V06 Study",
      paperDir: paperRoot,
      codeDir: codeRootB,
    });
    assert.equal(up3.workspace.id, wsId, "Switching codeDir on same paperDir must preserve workspace.id");
    assert.equal(getWorkspaceSnapshot(wsId, bindingFor(up3.workspace))?.activeFile, "main.tex");

    // Switch back to codeRootA for realistic cross-repo experiment pipeline
    upsertWorkspace(up3.data, {
      id: wsId,
      name: "V06 Study",
      paperDir: paperRoot,
      codeDir: codeRootA,
    });

    // 2. Cross-scope Python script in codeDir writing directly to paperDir via PA_PAPER_DIR + pre-run backup + staleness
    write(codeRootA, "raw/exp.csv", "Method,Dice\nOurs,0.93\n");
    write(codeRootA, "outputs/unsynced_curve.svg", "<svg><text>CODE-ONLY</text></svg>\n");
    write(codeRootA, "outputs/orphan_fig.png", "UPDATED_FROM_CODE_REPO");
    write(
      codeRootA,
      "scripts/export_to_paper.py",
      [
        "import os, csv",
        "paper_dir = os.environ['PA_PAPER_DIR']",
        "code_dir = os.environ['PA_CODE_DIR']",
        "rows = list(csv.DictReader(open(os.path.join(code_dir, 'raw', 'exp.csv'), encoding='utf-8')))",
        "dice = rows[0]['Dice']",
        "os.makedirs(os.path.join(paper_dir, 'figures'), exist_ok=True)",
        "os.makedirs(os.path.join(paper_dir, 'data'), exist_ok=True)",
        "open(os.path.join(paper_dir, 'figures', 'res_plot.svg'), 'w', encoding='utf-8').write(f'<svg><text>DICE-{dice}</text></svg>\\n')",
        "open(os.path.join(paper_dir, 'data', 'synced_exp.csv'), 'w', encoding='utf-8').write(f'Method,Dice\\nOurs,{dice}\\n')",
        "open(os.path.join(code_dir, 'outputs', 'unsynced_curve.svg'), 'w', encoding='utf-8').write('<svg><text>CODE-ONLY</text></svg>\\n')",
      ].join("\n"),
    );

    const discCode = discoverResearchScripts(paperRoot, codeRootA);
    assert(discCode.some((s) => s.scope === "code" && s.relPath === "scripts/export_to_paper.py"));

    const crossLink = saveScriptLink({
      paperDir: paperRoot,
      codeDir: codeRootA,
      label: "CodeRepo -> Paper Figure & CSV",
      scriptScope: "code",
      workingDirScope: "code",
      scriptRelPath: "scripts/export_to_paper.py",
      inputFiles: ["code:raw/exp.csv"],
      outputFiles: [
        "paper:figures/res_plot.svg",
        "paper:data/synced_exp.csv",
        "code:outputs/unsynced_curve.svg",
      ],
      linkedLabels: ["fig:res_plot"],
      randomSeed: "7",
    });

    const crossRun = await executeLinkedScriptAndCompare({
      paperDir: paperRoot,
      codeDir: codeRootA,
      linkId: crossLink.linkId,
      explicitUserConfirm: true,
    });
    assert.equal(crossRun.run.exitCode, 0);
    assert(
      fs.readFileSync(path.join(paperRoot, "figures/res_plot.svg"), "utf8").includes("DICE-0.93"),
      "Script in codeDir should update paperDir figure via PA_PAPER_DIR",
    );
    // Pre-run overwrite of figures/res_plot.svg MUST be recorded in Backup Center!
    const backupsAfterScript = listPaperBackups(paperRoot);
    assert(
      backupsAfterScript.backups.some((b) => b.files.some((f) => f.relPath === "figures/res_plot.svg")),
      "Overwriting existing paper figure during script run must create a pre-run backup",
    );

    // Staleness check: fresh immediately after run, stale as soon as codeDir/raw/exp.csv changes
    const freshState = evaluateScriptLineageStaleness(paperRoot, codeRootA);
    assert.equal(freshState[crossLink.linkId]?.isStale, false);
    write(codeRootA, "raw/exp.csv", "Method,Dice\nOurs,0.95\n");
    const staleState = evaluateScriptLineageStaleness(paperRoot, codeRootA);
    assert.equal(staleState[crossLink.linkId]?.isStale, true);
    assert(staleState[crossLink.linkId]?.reasons.some((r) => r.includes("raw/exp.csv")));

    // 3. XLSX in codeDir inspection + exportWorkbookSheetToCsv into paperDir/data/*.csv
    const codeXlsxBuf = buildZipBuffer({
      "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <sheets><sheet name="Ablation" sheetId="1" r:id="rId1"/></sheets>
        </workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
        </Relationships>`,
      "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>Variant</t></si><si><t>PSNR</t></si><si><t>FullModel</t></si><si><t>HiddenDebug</t></si>
        </sst>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>34.8</v></c></row>
            <row r="3" hidden="1"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>12.0</v></c></row>
          </sheetData>
        </worksheet>`,
    });
    fs.mkdirSync(path.join(codeRootA, "results"), { recursive: true });
    fs.writeFileSync(path.join(codeRootA, "results/ablation.xlsx"), codeXlsxBuf);

    const codeWb = inspectXlsxWorkbook({
      paperDir: paperRoot,
      codeDir: codeRootA,
      scope: "code",
      fileRelPath: "results/ablation.xlsx",
    });
    assert.equal(codeWb.selectedSheet, "Ablation");
    assert.equal(codeWb.totalDataRows, 2);

    const csvExp1 = exportWorkbookSheetToCsv({
      paperDir: paperRoot,
      codeDir: codeRootA,
      scope: "code",
      fileRelPath: "results/ablation.xlsx",
      steps: [{ kind: "exclude_hidden_rows" }],
      targetCsvRelPath: "data/ablation_clean.csv",
    });
    assert.equal(csvExp1.csvRelPath, "data/ablation_clean.csv");
    assert.equal(csvExp1.rowCount, 1);
    assert(
      fs.readFileSync(path.join(paperRoot, "data/ablation_clean.csv"), "utf8").includes("FullModel,34.8"),
    );
    assert.throws(
      () =>
        exportWorkbookSheetToCsv({
          paperDir: paperRoot,
          codeDir: codeRootA,
          scope: "code",
          fileRelPath: "results/ablation.xlsx",
          targetCsvRelPath: "data/ablation_clean.csv",
          overwrite: false,
        }),
      (e) => e?.status === 409,
    );
    const csvExp2 = exportWorkbookSheetToCsv({
      paperDir: paperRoot,
      codeDir: codeRootA,
      scope: "code",
      fileRelPath: "results/ablation.xlsx",
      targetCsvRelPath: "data/ablation_clean.csv",
      overwrite: true,
    });
    assert.equal(csvExp2.rowCount, 2);
    assert(Boolean(csvExp2.backupId), "Overwriting exported CSV must record a backupId");

    // 4. Pool Audit (\graphicspath resolution, missing/unreferenced figures, codeDir unsynced candidates) & Backup Restore
    const poolAudit = auditWorkspacePools(paperRoot, codeRootA);
    assert(
      !poolAudit.missingFigures.some((m) => m.ref === "res_plot"),
      "\\graphicspath{{figures/}} should resolve \\includegraphics{res_plot} to figures/res_plot.svg",
    );
    assert(poolAudit.missingFigures.some((m) => m.ref === "missing_fig"));
    assert(poolAudit.unreferencedFigures.includes("figures/orphan_fig.png"));
    assert(poolAudit.codeSyncCandidates.some((c) => c.codeRelPath === "outputs/unsynced_curve.svg"));
    assert(poolAudit.codeSyncCandidates.some((c) => c.codeRelPath === "outputs/orphan_fig.png"));

    // Modify table/tab_main.tex twice via applyChanges, then preview & restore V1 via Backup Center even after V3 drift!
    const tabAbs = path.join(paperRoot, "table/tab_main.tex");
    const tabEdit1 = await applyChanges(
      paperRoot,
      {
        path: "table/tab_main.tex",
        originalLatex: "0.81",
        replacementLatex: "0.89",
        version: fileVersion(tabAbs),
        highlightChange: false,
        confirmAnchors: true,
      },
      false,
    );
    await applyChanges(
      paperRoot,
      {
        path: "table/tab_main.tex",
        originalLatex: "0.89",
        replacementLatex: "0.94",
        version: fileVersion(tabAbs),
        highlightChange: false,
        confirmAnchors: true,
      },
      false,
    );
    const tabBakId1 = path.basename(tabEdit1.backupDir);
    const prevTab = await previewPaperBackupFile(paperRoot, tabBakId1, "table/tab_main.tex");
    assert.equal(prevTab.kind, "text");
    assert.equal(prevTab.pool, "table");
    assert(prevTab.diffPreview.includes("0.81") && prevTab.diffPreview.includes("0.94"));

    const restoredTab = restoreFromPaperBackup(paperRoot, {
      backupId: tabBakId1,
      paths: ["table/tab_main.tex"],
    });
    assert.deepEqual(restoredTab.restoredFiles, ["table/tab_main.tex"]);
    assert.deepEqual(restoredTab.driftedFiles, ["table/tab_main.tex"]);
    assert(Boolean(restoredTab.safetyBackupId), "Backup restore must create a pre-restore safety backup");
    assert(fs.readFileSync(path.join(paperRoot, "table/tab_main.tex"), "utf8").includes("0.81"));

    const pruned = prunePaperBackups(paperRoot, { keepLatest: 50 });
    assert.equal(pruned.ok, true);

    // 5. Live HTTP check for /api/file/rename (TeX reference rewrite) & /api/file/sync-pool
    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close((err) => (err ? reject(err) : resolve(p)));
      });
    });
    const srvChild = spawn(
      process.execPath,
      ["dist/ui/server.js", "--port", String(freePort), "--dir", paperRoot],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    try {
      const baseUrl = `http://127.0.0.1:${freePort}`;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const h = await fetch(`${baseUrl}/health`);
          if (h.ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 120));
      }
      const html = await (await fetch(baseUrl)).text();
      const tok = html.match(/name="pa-token" content="([^"]+)"/)?.[1];
      assert(tok, "Workbench CSRF token must be present");
      const baseHeaders = { "Content-Type": "application/json", "x-pa-token": tok };
      const wsInit = await (await fetch(`${baseUrl}/api/workspaces`, { headers: baseHeaders })).json();
      const activeWs0 = wsInit.workspaces.find((w) => w.id === wsInit.activeId);
      const wsUp = await (
        await fetch(`${baseUrl}/api/workspaces/save`, {
          method: "POST",
          headers: {
            ...baseHeaders,
            "x-pa-workspace": activeWs0.id,
            "x-pa-binding": activeWs0.binding,
          },
          body: JSON.stringify({
            id: activeWs0.id,
            name: "HTTP V06",
            paperDir: paperRoot,
            codeDir: codeRootA,
          }),
        })
      ).json();
      const wsActive = wsUp.workspace;
      assert(wsActive?.id && wsActive?.binding, `Workspace save failed: ${JSON.stringify(wsUp)}`);
      const wsHeaders = { ...baseHeaders, "x-pa-workspace": wsActive.id, "x-pa-binding": wsActive.binding };

      // Sync outputs/unsynced_curve.svg from codeDir -> paperDir/figures/unsynced_curve.svg
      const syncRes = await fetch(`${baseUrl}/api/file/sync-pool`, {
        method: "POST",
        headers: wsHeaders,
        body: JSON.stringify({
          direction: "code_to_paper",
          sourcePath: "outputs/unsynced_curve.svg",
        }),
      });
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json();
      assert.equal(syncJson.targetPath, "figures/unsynced_curve.svg");
      assert(fs.existsSync(path.join(paperRoot, "figures/unsynced_curve.svg")));

      // Rename table/tab_main.tex -> table/tab_primary.tex and verify \input{table/tab_main} updates automatically!
      const renRes = await fetch(`${baseUrl}/api/file/rename`, {
        method: "POST",
        headers: wsHeaders,
        body: JSON.stringify({
          path: "table/tab_main.tex",
          newPath: "table/tab_primary.tex",
          scope: "paper",
          updateReferences: true,
        }),
      });
      assert.equal(renRes.status, 200);
      const renJson = await renRes.json();
      assert(renJson.updatedTexFiles.includes("main.tex"));
      assert(
        fs.readFileSync(path.join(paperRoot, "main.tex"), "utf8").includes("\\input{table/tab_primary}"),
        "Renaming table TeX file must rewrite \\input reference in main.tex",
      );
    } finally {
      try {
        srvChild.kill();
      } catch {}
    }

    // 6. Git Full-Asset Restore (includeAssets), Unicode/Chinese Tag, Code-Repo-Commit trailer & Unstage
    execFileSync("git", ["init"], { cwd: codeRootA, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "code@example.com"], { cwd: codeRootA, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Code Author"], { cwd: codeRootA, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: codeRootA, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "code baseline"], { cwd: codeRootA, stdio: "ignore" });
    const expectedCodeShort = execFileSync("git", ["rev-parse", "--short=10", "HEAD"], {
      cwd: codeRootA,
      encoding: "utf8",
    }).trim();

    await initPaperGitRepo(paperRoot);
    write(
      paperRoot,
      "main.tex",
      fs.readFileSync(path.join(paperRoot, "main.tex"), "utf8") + "% V1 submission ready\n",
    );
    const c1 = await commitPaperVersion({
      paperDir: paperRoot,
      codeDir: codeRootA,
      message: "Initial submission snapshot",
      tag: "一审投稿-v1",
    });
    assert.equal(c1.committed, true);
    const commitBody1 = execFileSync("git", ["log", "-1", "--format=%B", c1.hash], {
      cwd: paperRoot,
      encoding: "utf8",
    });
    assert(
      commitBody1.includes(`Code-Repo-Commit: ${expectedCodeShort}`),
      "Paper Git commit should record paired Code-Repo-Commit trailer",
    );
    const tagsList = execFileSync("git", ["tag", "--list"], { cwd: paperRoot, encoding: "utf8" });
    assert(tagsList.includes("一审投稿-v1"), "Chinese Git tag must be preserved");

    // Commit v2 modifying TeX + figure + CSV
    write(
      paperRoot,
      "main.tex",
      fs.readFileSync(path.join(paperRoot, "main.tex"), "utf8") + "% V2 comment\n",
    );
    write(paperRoot, "figures/res_plot.svg", "<svg><text>V2-UPDATED-FIG</text></svg>\n");
    write(paperRoot, "data/ablation_clean.csv", "Variant,PSNR\nV2Model,36.1\n");
    const c2 = await commitPaperVersion({
      paperDir: paperRoot,
      codeDir: codeRootA,
      message: "Second revision",
    });
    assert.equal(c2.committed, true);

    // Default restore (includeAssets omitted/false) restores ONLY .tex/.md/.bib (preserving GIT4 contract)
    await restorePaperFromGitRevision({ paperDir: paperRoot, revision: c1.hash });
    assert(!fs.readFileSync(path.join(paperRoot, "main.tex"), "utf8").includes("% V2 comment"));
    assert(
      fs.readFileSync(path.join(paperRoot, "figures/res_plot.svg"), "utf8").includes("V2-UPDATED-FIG"),
      "Default text-only Git restore must leave figures untouched",
    );

    // Full-asset restore (includeAssets: true) restores figures AND CSV data together with safety backup
    const fullRest = await restorePaperFromGitRevision({
      paperDir: paperRoot,
      revision: c1.hash,
      includeAssets: true,
    });
    assert(fullRest.restoredFiles.includes("figures/res_plot.svg"));
    assert(fullRest.restoredFiles.includes("data/ablation_clean.csv"));
    assert(fs.readFileSync(path.join(paperRoot, "figures/res_plot.svg"), "utf8").includes("DICE-0.93"));
    assert(
      fs.readFileSync(path.join(paperRoot, "data/ablation_clean.csv"), "utf8").includes("FullModel,34.8"),
    );

    // Pre-staged file lock cleared cleanly via unstagePaperGitChanges
    write(paperRoot, "table/tab_primary.tex", "% staged change\n");
    execFileSync("git", ["add", "table/tab_primary.tex"], { cwd: paperRoot, stdio: "ignore" });
    const unstaged = await unstagePaperGitChanges(paperRoot);
    assert.equal(unstaged.ok, true);
    const c3 = await commitPaperVersion({
      paperDir: paperRoot,
      message: "Commit after unstaging external index lock",
    });
    assert.equal(c3.committed, true);
  },
);

// =========================================================================
// V0.6 Core Safety & Accuracy Regressions (JSON LaTeX Escape, Comment-Transparent Edits, \parev, BibTeX, Ideation)
// =========================================================================
await check(
  "AUDIT-CORE-SAFETY-REGRESSIONS-V06",
  "LLM JSON 原始 LaTeX 反斜杠修复、行内注释透明跨度写回、\\parev 尾注释与超链接书签防护、BibTeX 缩写大小写保护及离线构思阶段递进",
  async () => {
    // 1. Balanced JSON extractor repairs raw LaTeX backslashes (\frac, \textbf, \beta_1) without corrupting \n or \"
    const rawLlm =
      'Here is the suggestion:\n```json\n{"summary":"Improve math clarity","replacement":"We define $\\beta_1 = \\frac{1}{N}$ in \\textbf{Eq.~1}\\nNext line."}\n```';
    const parsedJson = extractJsonObjectFromLlm(rawLlm);
    assert(parsedJson, "extractJsonObjectFromLlm must parse raw LaTeX backslashes inside JSON strings");
    assert(String(parsedJson.replacement).includes("\\beta_1 = \\frac{1}{N}"));
    assert(String(parsedJson.replacement).includes("\\textbf{Eq.~1}\nNext line."));

    // 2. maskTex preserves content after \% so commands like \input{sec_a} after 95\% are never blanked out
    const masked = maskTex("Accuracy reaches 95\\% on \\input{sec_a} % real comment \\input{sec_ignored}\n");
    assert(masked.includes("\\input{sec_a}"));
    assert(!masked.includes("sec_ignored"));

    // 3. Comment-transparent applyChanges matches across inline % comments while preserving the comment
    const editDir = dir("v06-comment-edit");
    write(
      editDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\begin{document}",
        "Our method reduces artifacts % reviewer todo: cite phantom study",
        "across all low-dose scans.",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    await applyChanges(
      editDir,
      {
        path: "main.tex",
        originalLatex: "Our method reduces artifacts\nacross all low-dose scans.",
        replacementLatex:
          "Our physics-gated model suppresses streak artifacts\nacross all low-dose CT scans.",
        version: fileVersion(path.join(editDir, "main.tex")),
        highlightChange: false,
      },
      false,
    );
    const afterCommentEdit = fs.readFileSync(path.join(editDir, "main.tex"), "utf8");
    assert(afterCommentEdit.includes("suppresses streak artifacts"));
    assert(
      afterCommentEdit.includes("% reviewer todo: cite phantom study"),
      "Comment-transparent edit must preserve inline author comments",
    );

    // 4. \parev highlight wrapper safety: inserts newline after trailing % comments, preserves nested-brace headings, skips outer floats
    const wrappedTrailingComment = wrapReplacementInHighlightMacro(
      "Improved PSNR by 1.8 dB. % note on test split",
      "1",
    );
    assert(
      wrappedTrailingComment.endsWith("\n}"),
      "Trailing % inside \\parev must be followed by newline before closing brace",
    );

    const wrappedHeading = wrapReplacementInHighlightMacro(
      "\\subsection{Adaptive $L_2$ {Gating}}\nAdaptive gating stabilizes edges.",
      "2",
    );
    assert(
      wrappedHeading.startsWith("\\subsection{Adaptive $L_2$ {Gating}}\n\\parev[R2]{"),
      "Nested-brace heading must remain intact outside \\parev body wrapper",
    );

    const outerFloat = "\\begin{table}[t]\n\\centering\n\\begin{tabular}{c}1\\end{tabular}\n\\end{table}";
    assert.equal(wrapReplacementInHighlightMacro(outerFloat, "1"), outerFloat);

    // 5. BibTeX acronym protection braces {3D}, {U-Net}, {MRI}, {COVID-19} without bracing ordinary Title-Case words
    const bib = buildBibtexEntry({
      title: "Unified 3D U-Net for Clinical COVID-19 Brain MRI Reconstruction",
      authors: "Alice Chen and Bob Wu",
      year: 2026,
      venue: "IEEE TMI",
      doi: "10.1109/tmi.2026.99999",
    });
    assert(
      bib.includes("{3D}") && bib.includes("{U-Net}") && bib.includes("{COVID-19}") && bib.includes("{MRI}"),
    );
    assert(bib.includes("Unified {3D}"), "Ordinary Title-Case word 'Unified' must not be needlessly braced");

    // 6. Offline Ideation Coach Turn 1 advances cleanly from Stage 1 -> Stage 2 (no off-by-one skip to Stage 3!)
    const idRoot = dir("v06-ideation-stage");
    const initState = loadPaperIdeationState(idRoot);
    assert.equal(initState.stage, 1);
    const turn1 = runOfflineIdeationCoachTurn({
      state: initState,
      userMessage: "研究低剂量 CT 投影域物理残差扩散重建，目标投稿 IEEE TMI。",
    });
    assert.equal(turn1.nextStage, 2, "Stage 1 turn must advance to Stage 2, never skip to Stage 3");
  },
);

save("p2-results");
