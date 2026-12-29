import { AppError } from "../../lib/files.js";
import {
  inspectChineseManuscript,
  saveChineseProjectProfile,
  type ChineseBibStandardVersion,
  type ChineseInstitutionRuleSet,
  type ChineseProfilePresetId,
} from "../chineseManuscriptConfig.js";
import {
  exportCollaboratorReviewPacket,
  getCollaboratorReviewOverview,
  importCollaboratorAnnotations,
  type CollaboratorReviewReturnPayload,
} from "../collaboratorReview.js";
import { readRequestBody, sendJson } from "../httpBoundary.js";
import {
  compareAcceptedVsProof,
  createReadOnlyResearchArchive,
  verifyResearchArchiveIntegrity,
} from "../proofAndArchive.js";
import {
  discoverResearchScripts,
  evaluateScriptLineageStaleness,
  executeLinkedScriptAndCompare,
  loadScriptLineageStore,
  previewScriptExecutionScope,
  saveScriptLink,
} from "../scriptLineage.js";
import {
  exportStudyChecklistReport,
  getStudyChecklistState,
  saveStudyChecklistItem,
  type ChecklistItemStatus,
  type StudyChecklistId,
} from "../studyChecklists.js";
import { compareSubmissionVenues, listComparableVenues } from "../venueComparison.js";
import {
  exportWorkbookSheetToCsv,
  inspectXlsxWorkbook,
  loadWorkbookAnalysisLog,
  runWorkbookAnalysisPipeline,
  type WorkbookColumnType,
  type WorkbookTransformStep,
} from "../workbookAnalysis.js";
import {
  compareExternalReferencesWithPaper,
  fetchZoteroLocalLibrary,
  importSelectedExternalReferences,
  parseBibtexCandidates,
  parseCslJsonCandidates,
  type ExternalRefCandidate,
} from "../zoteroBridge.js";
import { type SubmissionArticleType, type SubmissionStage } from "../configManager.js";
import { type RouteContext } from "./context.js";

export async function p2Route({ req, res, url, active, signal }: RouteContext) {
  // === C01: Zotero Local Read-Only & BibTeX/CSL-JSON Diff ===
  if (req.method === "POST" && url.pathname === "/api/p2/zotero/fetch") {
    const body = await readRequestBody(req);
    const fetched = await fetchZoteroLocalLibrary({
      baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
      collectionKey: typeof body.collectionKey === "string" ? body.collectionKey : undefined,
      limit: typeof body.limit === "number" ? body.limit : undefined,
      signal,
    });
    const comparison =
      fetched.connected && fetched.items.length
        ? compareExternalReferencesWithPaper({
            paperDir: active.paperDir,
            candidates: fetched.items,
            targetBibRel: typeof body.targetBibRel === "string" ? body.targetBibRel : undefined,
          })
        : null;
    sendJson(res, 200, { ok: true, zotero: fetched, comparison });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/zotero/compare") {
    const body = await readRequestBody(req);
    let candidates: ExternalRefCandidate[] = [];
    if (body.format === "bibtex" && typeof body.rawText === "string") {
      candidates = parseBibtexCandidates(body.rawText);
    } else if (body.format === "csl-json" && typeof body.rawText === "string") {
      candidates = parseCslJsonCandidates(body.rawText);
    } else if (Array.isArray(body.candidates)) {
      candidates = body.candidates as ExternalRefCandidate[];
    } else {
      throw new AppError(400, "请提供 BibTeX、CSL-JSON 文本或文献候选列表");
    }
    const comparison = compareExternalReferencesWithPaper({
      paperDir: active.paperDir,
      candidates,
      targetBibRel: typeof body.targetBibRel === "string" ? body.targetBibRel : undefined,
    });
    sendJson(res, 200, { ok: true, comparison });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/zotero/import") {
    const body = await readRequestBody(req);
    const result = importSelectedExternalReferences({
      paperDir: active.paperDir,
      targetBibRel: typeof body.targetBibRel === "string" ? body.targetBibRel : undefined,
      candidates: (body.candidates as ExternalRefCandidate[]) || [],
      selectedExternalIds: Array.isArray(body.selectedExternalIds)
        ? body.selectedExternalIds.map(String)
        : [],
      ifBibVersion: typeof body.ifBibVersion === "string" ? body.ifBibVersion : undefined,
      previewOnly: Boolean(body.previewOnly),
    });
    sendJson(res, 200, result);
    return;
  }

  // === C02: Zero-Macro XLSX Workbook Import & Analysis ===
  if (req.method === "POST" && url.pathname === "/api/p2/workbook/inspect") {
    const body = await readRequestBody(req);
    const report = inspectXlsxWorkbook({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      scope: body.scope === "code" ? "code" : "paper",
      fileRelPath: String(body.fileRelPath ?? ""),
      sheetName: typeof body.sheetName === "string" && body.sheetName ? body.sheetName : undefined,
      headerRow: typeof body.headerRow === "number" ? body.headerRow : undefined,
      columnTypeOverrides: (body.columnTypeOverrides as Record<string, WorkbookColumnType>) || undefined,
      previewOffset: typeof body.previewOffset === "number" ? body.previewOffset : undefined,
      previewLimit: typeof body.previewLimit === "number" ? body.previewLimit : undefined,
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/workbook/analyze") {
    const body = await readRequestBody(req);
    const result = runWorkbookAnalysisPipeline({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      scope: body.scope === "code" ? "code" : "paper",
      fileRelPath: String(body.fileRelPath ?? ""),
      sheetName: typeof body.sheetName === "string" && body.sheetName ? body.sheetName : undefined,
      headerRow: typeof body.headerRow === "number" ? body.headerRow : undefined,
      columnTypeOverrides: (body.columnTypeOverrides as Record<string, WorkbookColumnType>) || undefined,
      steps: (body.steps as WorkbookTransformStep[]) || [],
      saveRecipe: Boolean(body.saveRecipe),
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/workbook/export-csv") {
    const body = await readRequestBody(req);
    const exported = exportWorkbookSheetToCsv({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      scope: body.scope === "code" ? "code" : "paper",
      fileRelPath: String(body.fileRelPath ?? ""),
      sheetName: typeof body.sheetName === "string" && body.sheetName ? body.sheetName : undefined,
      headerRow: typeof body.headerRow === "number" ? body.headerRow : undefined,
      columnTypeOverrides: (body.columnTypeOverrides as Record<string, WorkbookColumnType>) || undefined,
      steps: Array.isArray(body.steps) ? (body.steps as WorkbookTransformStep[]) : undefined,
      targetCsvRelPath:
        typeof body.targetCsvRelPath === "string" && body.targetCsvRelPath
          ? body.targetCsvRelPath
          : undefined,
      overwrite: body.overwrite === true,
    });
    sendJson(res, 200, exported);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/p2/workbook/log") {
    sendJson(res, 200, { ok: true, ...loadWorkbookAnalysisLog(active.paperDir) });
    return;
  }

  // === C03: Data/Plot Script Lineage ===
  if (req.method === "GET" && url.pathname === "/api/p2/scripts/overview") {
    const discovered = discoverResearchScripts(active.paperDir, active.codeDir);
    const store = loadScriptLineageStore(active.paperDir);
    const staleness = evaluateScriptLineageStaleness(active.paperDir, active.codeDir);
    sendJson(res, 200, { ok: true, discovered, store, staleness });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/scripts/save") {
    const body = await readRequestBody(req);
    const result = saveScriptLink({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      linkId: typeof body.linkId === "string" ? body.linkId : undefined,
      label: String(body.label ?? ""),
      scriptRelPath: String(body.scriptRelPath ?? ""),
      scriptScope: body.scriptScope === "code" ? "code" : "paper",
      workingDirScope: body.workingDirScope === "code" ? "code" : "paper",
      inputFiles: Array.isArray(body.inputFiles) ? body.inputFiles.map(String) : [],
      outputFiles: Array.isArray(body.outputFiles) ? body.outputFiles.map(String) : [],
      linkedLabels: Array.isArray(body.linkedLabels) ? body.linkedLabels.map(String) : [],
      randomSeed: typeof body.randomSeed === "string" ? body.randomSeed : "",
      deleteLinkId: typeof body.deleteLinkId === "string" ? body.deleteLinkId : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/scripts/preview") {
    const body = await readRequestBody(req);
    const preview = await previewScriptExecutionScope({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      linkId: String(body.linkId ?? ""),
    });
    sendJson(res, 200, { ok: true, preview });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/scripts/run") {
    const body = await readRequestBody(req);
    const result = await executeLinkedScriptAndCompare({
      paperDir: active.paperDir,
      codeDir: active.codeDir,
      linkId: String(body.linkId ?? ""),
      explicitUserConfirm: body.explicitUserConfirm === true,
      seedOverride: typeof body.seedOverride === "string" ? body.seedOverride : undefined,
      signal,
    });
    sendJson(res, 200, result);
    return;
  }

  // === C04: Study-Type Specific Checklists ===
  if (req.method === "POST" && url.pathname === "/api/p2/checklist/state") {
    const body = await readRequestBody(req);
    const state = getStudyChecklistState({
      paperDir: active.paperDir,
      checklistId:
        typeof body.checklistId === "string" && body.checklistId
          ? (body.checklistId as StudyChecklistId)
          : undefined,
    });
    sendJson(res, 200, { ok: true, state });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/checklist/save") {
    const body = await readRequestBody(req);
    const result = saveStudyChecklistItem({
      paperDir: active.paperDir,
      checklistId: String(body.checklistId ?? "") as StudyChecklistId,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      setActiveOnly: Boolean(body.setActiveOnly),
      itemNumber: typeof body.itemNumber === "string" ? body.itemNumber : undefined,
      status: typeof body.status === "string" ? (body.status as ChecklistItemStatus) : undefined,
      locationFile: typeof body.locationFile === "string" ? body.locationFile : undefined,
      locationSection: typeof body.locationSection === "string" ? body.locationSection : undefined,
      locationLine: typeof body.locationLine === "number" ? body.locationLine : null,
      locationPage: typeof body.locationPage === "number" ? body.locationPage : null,
      evidenceQuote: typeof body.evidenceQuote === "string" ? body.evidenceQuote : undefined,
      rationale: typeof body.rationale === "string" ? body.rationale : undefined,
      confirmedBy: typeof body.confirmedBy === "string" ? body.confirmedBy : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/checklist/export") {
    const body = await readRequestBody(req);
    const exported = exportStudyChecklistReport({
      paperDir: active.paperDir,
      checklistId: String(body.checklistId ?? "") as StudyChecklistId,
    });
    sendJson(res, 200, { ok: true, exported });
    return;
  }

  // === C05: Offline Collaborator Review Packet ===
  if (req.method === "GET" && url.pathname === "/api/p2/collab/overview") {
    sendJson(res, 200, { ok: true, overview: getCollaboratorReviewOverview(active.paperDir) });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/collab/export") {
    const body = await readRequestBody(req);
    const result = exportCollaboratorReviewPacket({
      paperDir: active.paperDir,
      entryTex: typeof body.entryTex === "string" ? body.entryTex : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/collab/import") {
    const body = await readRequestBody(req);
    let payload: CollaboratorReviewReturnPayload;
    if (typeof body.rawJson === "string") {
      try {
        payload = JSON.parse(body.rawJson) as CollaboratorReviewReturnPayload;
      } catch {
        throw new AppError(400, "合作者批注 JSON 格式无效");
      }
    } else {
      payload = body.payload as CollaboratorReviewReturnPayload;
    }
    const result = importCollaboratorAnnotations({
      paperDir: active.paperDir,
      payload,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  // === C06: Chinese Journal & Thesis Configuration ===
  if (req.method === "POST" && url.pathname === "/api/p2/chinese/inspect") {
    const body = await readRequestBody(req);
    const report = inspectChineseManuscript({
      paperDir: active.paperDir,
      entryTex: typeof body.entryTex === "string" ? body.entryTex : undefined,
      unsavedBuffers: (body.unsavedBuffers as Record<string, string>) || undefined,
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/chinese/save") {
    const body = await readRequestBody(req);
    const result = saveChineseProjectProfile({
      paperDir: active.paperDir,
      ifUpdatedAt: typeof body.ifUpdatedAt === "number" ? body.ifUpdatedAt : undefined,
      presetId: typeof body.presetId === "string" ? (body.presetId as ChineseProfilePresetId) : undefined,
      bibStandardVersion:
        typeof body.bibStandardVersion === "string"
          ? (body.bibStandardVersion as ChineseBibStandardVersion)
          : undefined,
      requireBilingualAbstract:
        typeof body.requireBilingualAbstract === "boolean" ? body.requireBilingualAbstract : undefined,
      requireBilingualCaptions:
        typeof body.requireBilingualCaptions === "boolean" ? body.requireBilingualCaptions : undefined,
      requireToc: typeof body.requireToc === "boolean" ? body.requireToc : undefined,
      institutionOverlay:
        body.institutionOverlay === null
          ? null
          : body.institutionOverlay && typeof body.institutionOverlay === "object"
            ? (body.institutionOverlay as ChineseInstitutionRuleSet)
            : undefined,
      setOverride:
        body.setOverride && typeof body.setOverride === "object"
          ? (body.setOverride as {
              ruleKey: string;
              chosenSource: "journal_or_national" | "institution" | "custom";
              effectiveValue: string;
              reason: string;
            })
          : undefined,
      clearOverrideKey: typeof body.clearOverrideKey === "string" ? body.clearOverrideKey : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  // === C07: Multi-Venue Selection & Transfer Comparison ===
  if (req.method === "GET" && url.pathname === "/api/p2/venues/list") {
    sendJson(res, 200, { ok: true, venues: listComparableVenues() });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/venues/compare") {
    const body = await readRequestBody(req);
    const report = await compareSubmissionVenues({
      paperDir: active.paperDir,
      venueIds: Array.isArray(body.venueIds) ? body.venueIds.map(String) : [],
      stage: typeof body.stage === "string" ? (body.stage as SubmissionStage) : undefined,
      articleType:
        typeof body.articleType === "string" ? (body.articleType as SubmissionArticleType) : undefined,
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  // === C08: Proof Check & Read-Only Research Archive ===
  if (req.method === "POST" && url.pathname === "/api/p2/proof/compare") {
    const body = await readRequestBody(req);
    const report = await compareAcceptedVsProof({
      paperDir: active.paperDir,
      accepted: (body.accepted as { fileRelPath?: string; rawText?: string; label?: string }) || {},
      proof: (body.proof as { fileRelPath?: string; rawText?: string; label?: string }) || {},
    });
    sendJson(res, 200, { ok: true, report });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/archive/create") {
    const body = await readRequestBody(req);
    const result = createReadOnlyResearchArchive({
      paperDir: active.paperDir,
      venueName: String(body.venueName ?? ""),
      manuscriptId: typeof body.manuscriptId === "string" ? body.manuscriptId : undefined,
      finalDoi: typeof body.finalDoi === "string" ? body.finalDoi : undefined,
      finalCitation: typeof body.finalCitation === "string" ? body.finalCitation : undefined,
      submissionReceiptNote:
        typeof body.submissionReceiptNote === "string" ? body.submissionReceiptNote : undefined,
      publicDataUrl: typeof body.publicDataUrl === "string" ? body.publicDataUrl : undefined,
      publicCodeUrl: typeof body.publicCodeUrl === "string" ? body.publicCodeUrl : undefined,
      license: typeof body.license === "string" ? body.license : undefined,
      includeFiles: Array.isArray(body.includeFiles)
        ? (body.includeFiles as Array<{ relPath: string; role: string }>)
        : [],
      correctionListMarkdown:
        typeof body.correctionListMarkdown === "string" ? body.correctionListMarkdown : undefined,
    });
    sendJson(res, 200, result);
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/p2/archive/verify") {
    const body = await readRequestBody(req);
    const result = verifyResearchArchiveIntegrity({
      paperDir: active.paperDir,
      archiveDirRel: String(body.archiveDirRel ?? ""),
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  throw new AppError(404, "未知的 P2 扩展接口");
}
