import { releaseUploads, uploadRoutes } from "./uploads.js";
import type { RouteContext } from "./routes/context.js";
import { assetsRoute } from "./routes/assets.js";
import { compilationRoute } from "./routes/compilation.js";
import { reviewRoute } from "./routes/review.js";
import { figuresRoute } from "./routes/figures.js";
import { settingsRoute } from "./routes/settings.js";
import { libraryRoute } from "./routes/library.js";
import { submissionRoute } from "./routes/submission.js";
import { p2Route } from "./routes/p2.js";
import { ideationRoute } from "./routes/ideation.js";
import { AppError } from "../lib/files.js";
import { filesRoute } from "./routes/files.js";
import {
  bindingFor,
  refreshStore,
  publicStore,
  deleteWorkspace,
  getActiveWorkspace,
  getWorkspaceSnapshot,
  loadStore,
  saveStore,
  saveWorkspaceSnapshot,
  toggleWorkspaceBoundSession,
  upsertWorkspace,
} from "./store.js";
import { validateEndpoint, sessionKey, workspaceFor, readRequestBody, sendJson } from "./httpBoundary.js";
import { scanTree, entryFor, dependencyGraph } from "./paperTree.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { getPaperGitOverview } from "./gitVersion.js";
import { assets, buildId, renderWorkbenchHtml } from "./html.js";
import {
  AgentRoutingPolicy,
  compactAndHandoffSession,
  getRolePoolOverview,
  launchNewAgentSession,
  listAgentModels,
  listEnrichedSessions,
  listInstalledAgents,
  loadRoutingPolicy,
  readAgentSession,
  resetRoleSessionPool,
  saveRoutingPolicy,
  sendToAgentSession,
} from "./orcaAgent.js";
import {
  getJournalById,
  loadGlobalSettings,
  loadPaperProjectConfig,
  TASK_ROLE_METAS,
} from "./configManager.js";
import { countOrStripAllRevisionHighlights } from "./revisionHighlight.js";
import { countCorpusItems } from "./referenceCorpus.js";
import { inspectEnvironmentCapabilities, populateStarterFilesInDir } from "./envCheck.js";
import { taskScheduler } from "./scheduler.js";
import { loadTokenMetrics, resetTokenMetrics, TaskTier } from "./tokenOptimizer.js";
import {
  auditWorkspacePools,
  listPaperBackups,
  previewPaperBackupFile,
  prunePaperBackups,
  restoreFromPaperBackup,
} from "./backupManager.js";

function parseArgs(): { dir: string; port: number } {
  const args = process.argv.slice(2);
  let dir = process.cwd();
  let port = 4321;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dir" && args[i + 1]) {
      dir = path.resolve(args[++i]);
    } else if (args[i] === "--port" && args[i + 1]) {
      port = Number(args[++i]) || 4321;
    }
  }
  return { dir, port };
}

const { dir: cliDir, port } = parseArgs();
let store = loadStore(cliDir);
const studios = new Map<string, { preview: string; window: string; source?: string }>();

if (process.argv.includes("--dir")) {
  const resolvedCli = path.resolve(cliDir);
  const found = store.workspaces.find((w) => path.resolve(w.paperDir) === resolvedCli);
  if (found) {
    store.activeId = found.id;
    saveStore(store);
  } else {
    store = upsertWorkspace(store, {
      name: path.basename(resolvedCli),
      paperDir: resolvedCli,
    }).data;
  }
}

const busy = new Map<string, number>();
const server = http.createServer(async (req, res) => {
  let busyId: string | undefined;
  try {
    const url = validateEndpoint(req, res);
    if (req.method === "GET" && url.pathname === "/health") {
      const hasActiveTask = taskScheduler
        .listTasks({ includeResult: false })
        .some((t) => ["queued", "running"].includes(t.status));
      const idle = !hasActiveTask && [...busy.values()].every((n) => n === 0);
      return sendJson(res, 200, {
        service: "paper-assistant",
        version: 2,
        buildId,
        idle,
        pid: process.pid,
      });
    }
    if (req.method === "GET" && url.pathname === "/favicon.ico") {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="9" fill="#078172"/><path d="M8 10v15l12-4V6z" fill="#fff" opacity=".58"/><path d="M12 7h12v17H12z" fill="#fff"/><path d="M15 11h6m-6 4h6m-6 4h3" stroke="#078172" stroke-width="1.6" stroke-linecap="round"/></svg>';
      res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
      return res.end(svg);
    }
    const asset = assets.get(url.pathname);
    if (req.method === "GET" && asset) {
      res.writeHead(200, { "Content-Type": asset.type });
      return res.end(asset.body);
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader(
        "Set-Cookie",
        "pa" + req.socket.localPort + "=" + sessionKey + "; Path=/; SameSite=Strict; HttpOnly",
      );
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      );
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(
        renderWorkbenchHtml().replace("<head>", '<head><meta name="pa-token" content="' + sessionKey + '">'),
      );
      return;
    }

    // Use the current registry even when another local server updated a binding.
    store = refreshStore(store);
    if (req.method === "GET" && url.pathname === "/api/workspaces") {
      const preferred = req.headers["x-pa-workspace"];
      const id = store.workspaces.find((w) => w.id === preferred)?.id ?? store.activeId;
      return sendJson(res, 200, publicStore(store, id));
    }
    if (req.method === "POST") {
      if (uploadRoutes.has(url.pathname)) workspaceFor(req, url, store);
      await readRequestBody(req);
      store = refreshStore(store);
    }
    const active = workspaceFor(req, url, store);
    const studio = studios.get(active.binding!) ?? { preview: "", window: "" };
    studios.set(active.binding!, studio);
    if (req.method === "POST" && !url.pathname.startsWith("/api/workspaces/")) {
      busy.set(active.id, (busy.get(active.id) ?? 0) + 1);
      busyId = active.id;
    }
    if (req.method === "GET" && url.pathname === "/api/system/self-check") {
      const report = await inspectEnvironmentCapabilities({
        paperDir: active.paperDir,
        checkOrca: () => listInstalledAgents(false),
      });
      return sendJson(res, 200, { ok: true, report });
    }
    if (req.method === "POST" && url.pathname === "/api/workspaces/create-starter") {
      const body = await readRequestBody(req);
      const lang = body.lang === "zh" ? "zh" : "en";
      const mode = body.mode === "current" ? "current" : "new_workspace";
      const created = populateStarterFilesInDir({
        lang,
        paperDir: mode === "current" ? active.paperDir : undefined,
        createDedicatedWorkspaceDir: mode === "new_workspace",
      });
      if (mode === "new_workspace") {
        const result = upsertWorkspace(store, {
          name: created.workspaceName,
          paperDir: created.paperDir,
          mainTex: "main.tex",
        });
        store = result.data;
        return sendJson(res, 200, {
          ok: true,
          ...created,
          store: publicStore(store),
          workspace: { ...result.workspace, binding: bindingFor(result.workspace) },
        });
      }
      return sendJson(res, 200, {
        ok: true,
        ...created,
        store: publicStore(store, active.id),
        workspace: active,
      });
    }
    if (req.method === "POST" && url.pathname === "/api/workspaces/select") {
      const body = await readRequestBody(req);
      if (body.previousWorkspaceId && body.previousWorkspaceId !== active.id)
        throw new AppError(409, "原工作区已发生变化");
      const ws = store.workspaces.find((w) => w.id === body.id);
      if (!ws) throw new AppError(404, "找不到目标工作区");
      if (body.targetBinding !== bindingFor(ws)) throw new AppError(409, "目标工作区已改绑，请刷新");
      if (body.previousSnapshot && typeof body.previousSnapshot === "object")
        saveWorkspaceSnapshot(active.id, body.previousSnapshot, active.binding);
      const snapshot = getWorkspaceSnapshot(ws.id, bindingFor(ws));
      const next = { ...store, activeId: ws.id };
      saveStore(next);
      store = next;
      return sendJson(res, 200, { ...publicStore(store), snapshot });
    }
    if (url.pathname === "/api/workspaces/snapshot") {
      if (req.method === "GET")
        return sendJson(res, 200, { ok: true, snapshot: getWorkspaceSnapshot(active.id, active.binding) });
      const body = await readRequestBody(req);
      if (body.workspaceId && body.workspaceId !== active.id)
        throw new AppError(409, "快照工作区与当前工作区不一致");
      const snapshot = saveWorkspaceSnapshot(
        active.id,
        (body.snapshot ?? body) as Record<string, unknown>,
        active.binding,
      );
      return sendJson(res, 200, { ok: true, snapshot });
    }
    if (
      req.method === "POST" &&
      (url.pathname === "/api/workspaces/save" || url.pathname === "/api/workspaces/delete")
    ) {
      const body = await readRequestBody(req);
      const id = String(body.id ?? "");
      const target = store.workspaces.find((w) => w.id === id);
      if (target && (body.targetBinding ?? (id === active.id ? active.binding : null)) !== bindingFor(target))
        throw new AppError(409, "目标工作区已重新绑定，请刷新");
      if (
        id &&
        (busy.get(id) ||
          taskScheduler.listTasks({ workspaceId: id }).some((t) => ["queued", "running"].includes(t.status)))
      ) {
        throw new AppError(409, "此工作区仍有操作在执行，暂时无法改绑或删除");
      }
      if (url.pathname.endsWith("/delete")) {
        if (!id || !store.workspaces.some((w) => w.id === id)) throw new AppError(404, "工作区不存在");
        store = deleteWorkspace(store, id);
        return sendJson(res, 200, publicStore(store, active.id === id ? store.activeId : active.id));
      }
      if (id && !store.workspaces.some((w) => w.id === id)) throw new AppError(409, "工作区已删除");
      const result = upsertWorkspace(store, {
        id: id || undefined,
        name: String(body.name ?? ""),
        paperDir: String(body.paperDir),
        codeDir: String(body.codeDir ?? ""),
        mainTex: String(body.mainTex ?? ""),
      });
      store = result.data;
      return sendJson(res, 200, {
        store: publicStore(store),
        workspace: { ...result.workspace, binding: bindingFor(result.workspace) },
      });
    }

    if (req.method === "GET" && url.pathname === "/api/scheduler/overview") {
      sendJson(res, 200, {
        ok: true,
        tasks: taskScheduler.listTasks({ includeResult: false }),
        metrics: loadTokenMetrics(),
        routingPolicy: loadRoutingPolicy(),
        rolePool: getRolePoolOverview(active.id),
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/tasks/detail") {
      const taskId = url.searchParams.get("id") ?? "";
      const found = taskScheduler.getTask(taskId);
      if (!found || found.workspaceId !== active.id) {
        sendJson(res, 404, { error: "Task not found" });
        return;
      }
      sendJson(res, 200, { ok: true, task: found });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/tasks/cancel") {
      const body = await readRequestBody(req);
      const taskId = String(body.taskId ?? "");
      const cancelled =
        taskScheduler.getTask(taskId)?.workspaceId === active.id && taskScheduler.cancelTask(taskId);
      sendJson(res, 200, { ok: true, cancelled });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/tasks/clear") {
      const removed = taskScheduler.clearFinishedTasks(active.id);
      sendJson(res, 200, { ok: true, removed });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/routing/save") {
      const body = await readRequestBody(req);
      const updated = saveRoutingPolicy(body as Partial<AgentRoutingPolicy>);
      sendJson(res, 200, { ok: true, routingPolicy: updated });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/metrics/reset") {
      const metrics = resetTokenMetrics();
      sendJson(res, 200, { ok: true, metrics });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/sessions/reset-pool") {
      const body = await readRequestBody(req);
      const tier =
        body.tier === "flash" || body.tier === "balanced" || body.tier === "deep"
          ? (body.tier as TaskTier)
          : undefined;
      const resReset = resetRoleSessionPool(active.id, tier);
      sendJson(res, 200, { ok: true, ...resReset, rolePool: getRolePoolOverview(active.id) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/sessions/bind") {
      const body = await readRequestBody(req);
      const wsId = active.id;
      const sessionId = String(body.sessionId ?? "").trim();
      const bind = body.bind !== false;
      store = toggleWorkspaceBoundSession(store, wsId, sessionId, bind);
      sendJson(res, 200, { ok: true, store: publicStore(store, active.id) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/sessions/compact-handoff") {
      const body = await readRequestBody(req);
      const sourceSessionId = String(body.sessionId ?? "").trim();
      const targetAgent = body.targetAgent ? String(body.targetAgent) : undefined;
      if (!sourceSessionId) {
        sendJson(res, 400, { error: "请先选择要压缩交接的会话" });
        return;
      }

      const { task, promise } = taskScheduler.enqueue({
        kind: "session-compact",
        title: "压缩长会话并交接至新会话",
        workspaceId: active.id,
        workspaceName: active.name,
        tier: "flash",
        runner: async ({ signal, updateMeta }) => {
          const handoff = await compactAndHandoffSession({
            sourceSessionId,
            targetAgent,
            workspaceName: active.name,
            paperDir: active.paperDir,
            signal,
          });
          store = toggleWorkspaceBoundSession(store, active.id, handoff.newSessionId, true);
          updateMeta({
            agent: handoff.agent,
            sessionId: handoff.newSessionId,
            savedTokens: handoff.savedTokensEstimate,
          });
          return handoff;
        },
      });

      const out = await promise;
      sendJson(res, 200, { ok: true, taskId: task.id, ...out });
      return;
    }

    // --- Active workspace info ---
    if (req.method === "GET" && url.pathname === "/api/info") {
      const paperTree = scanTree(active.paperDir, { explorer: true });
      const codeTree = scanTree(active.codeDir || "", { explorer: true });
      const { files: paperFiles, folders: paperFolders } = paperTree;
      const { files: codeFiles, folders: codeFolders } = codeTree;
      const texFiles = paperFiles.filter((f) => /\.tex$/i.test(f));
      const bibFiles = paperFiles.filter((f) => /\.bib$/i.test(f));
      const mdFiles = paperFiles.filter((f) => /\.md$/i.test(f));
      const pdfFiles = paperFiles.filter((f) => /\.pdf$/i.test(f));
      const assetFiles = paperFiles.filter((f) => !/\.(tex|bib|md|pdf)$/i.test(f));
      const gitOverview =
        url.searchParams.get("includeGit") === "0"
          ? undefined
          : await getPaperGitOverview(active.paperDir, 30).catch(() => null);
      const paperConfig = loadPaperProjectConfig(active.paperDir, active.name);
      const targetJournal = getJournalById(paperConfig.targetJournalId) || null;
      let entryTex = "",
        entryNotice = "",
        tracked: string[] = [];
      if (texFiles.length) {
        try {
          entryTex = entryFor(
            active.paperDir,
            undefined,
            paperConfig.mainTexFile || active.mainTex,
            texFiles,
          );
          const graph = dependencyGraph(active.paperDir, entryTex);
          tracked = graph.files;
          if (graph.missing.length) entryNotice = "存在未解析的主稿依赖 " + graph.missing.join("、");
        } catch (e) {
          entryNotice = e instanceof Error ? e.message : String(e);
        }
      }
      const highlightStats = countOrStripAllRevisionHighlights(active.paperDir, false, tracked);
      let corpusTotalCount: number | undefined,
        corpusNotice = "";
      try {
        corpusTotalCount = countCorpusItems(active.paperDir);
      } catch (e) {
        corpusNotice = e instanceof Error ? e.message : "参考库当前不可用";
      }
      sendJson(res, 200, {
        workspace: active,
        snapshot: getWorkspaceSnapshot(active.id, active.binding),
        entryTex,
        entryNotice,
        fileCounts: { paper: paperFiles.length, code: codeFiles.length },
        unreadable: paperTree.unreadable,
        unreadableCode: codeTree.unreadable,
        truncated: false,
        paperConfig,
        targetJournal,
        highlightSpanCount: highlightStats.totalSpans,
        corpusTotalCount,
        corpusNotice,
        gitOverview,
        activeTasks: taskScheduler.listTasks({ workspaceId: active.id, includeResult: false }).slice(0, 12),
        paperDirExists: existsSync(active.paperDir),
        codeDirExists: Boolean(active.codeDir && existsSync(active.codeDir)),
        paperFolders,
        codeFolders,
        texFiles,
        bibFiles,
        mdFiles,
        pdfFiles,
        assetFiles,
        codeFiles,
      });
      return;
    }

    if (/^\/api\/(file|folder)(?:\/|$)/.test(url.pathname)) {
      return await filesRoute(req, res, url, active);
    }
    if (req.method === "GET" && url.pathname === "/api/pools/audit") {
      return sendJson(res, 200, {
        ok: true,
        report: auditWorkspacePools(active.paperDir, active.codeDir),
      });
    }
    if (req.method === "GET" && url.pathname === "/api/backups/list") {
      const limit = Number(url.searchParams.get("limit") ?? 80);
      return sendJson(res, 200, {
        ok: true,
        ...listPaperBackups(active.paperDir, Number.isFinite(limit) ? limit : 80),
      });
    }
    if (req.method === "POST" && url.pathname === "/api/backups/preview") {
      const body = await readRequestBody(req);
      const preview = await previewPaperBackupFile(active.paperDir, String(body.backupId), String(body.path));
      return sendJson(res, 200, { ok: true, preview });
    }
    if (req.method === "POST" && url.pathname === "/api/backups/restore") {
      const body = await readRequestBody(req);
      const out = restoreFromPaperBackup(active.paperDir, {
        backupId: String(body.backupId),
        paths: Array.isArray(body.paths) ? body.paths.map(String) : undefined,
        preview: body.preview === true,
      });
      return sendJson(res, 200, out);
    }
    if (req.method === "POST" && url.pathname === "/api/backups/prune") {
      const body = await readRequestBody(req);
      const out = prunePaperBackups(active.paperDir, {
        keepLatest: typeof body.keepLatest === "number" ? body.keepLatest : undefined,
        onlyRoutineSaves: body.onlyRoutineSaves !== undefined ? Boolean(body.onlyRoutineSaves) : undefined,
      });
      return sendJson(res, 200, out);
    }

    const controller = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    const ctx: RouteContext = {
      req,
      res,
      url,
      active,
      studio,
      signal: controller.signal,
      bindSession: (id: string) => {
        store = toggleWorkspaceBoundSession(store, active.id, id, true);
      },
    };
    if (
      url.pathname.startsWith("/pdf/") ||
      url.pathname.startsWith("/api/pdf/") ||
      url.pathname === "/api/asset" ||
      url.pathname === "/api/corpora/pdf"
    )
      return await assetsRoute(ctx);
    if (
      url.pathname === "/api/compile" ||
      url.pathname === "/api/diff" ||
      url.pathname.startsWith("/api/git/")
    )
      return await compilationRoute(ctx);
    if (url.pathname.startsWith("/api/ai/")) return await reviewRoute(ctx);
    if (url.pathname.startsWith("/api/figure/") || url.pathname.startsWith("/api/illustrator/"))
      return await figuresRoute(ctx);
    if (
      url.pathname.startsWith("/api/config/") ||
      url.pathname.startsWith("/api/templates/") ||
      url.pathname.startsWith("/api/revision-highlight/")
    )
      return await settingsRoute(ctx);
    if (url.pathname.startsWith("/api/corpora/") || url.pathname.startsWith("/api/tools/"))
      return await libraryRoute(ctx);
    if (url.pathname.startsWith("/api/submission/")) return await submissionRoute(ctx);
    if (url.pathname.startsWith("/api/p2/")) return await p2Route(ctx);
    if (
      url.pathname === "/api/guides" ||
      url.pathname.startsWith("/api/ideation/") ||
      url.pathname.startsWith("/api/draft/")
    )
      return await ideationRoute(ctx);
    // --- Open folder in OS file explorer ---
    if (req.method === "POST" && url.pathname === "/api/open-folder") {
      const body = await readRequestBody(req);
      const scope = body.scope === "code" ? "code" : "paper";
      const target = scope === "code" ? active.codeDir : active.paperDir;
      if (!target || !existsSync(target)) {
        sendJson(res, 404, { ok: false, error: "Folder does not exist" });
        return;
      }
      if (process.platform === "win32") {
        const winPath = path.win32.normalize(target);
        spawn("cmd.exe", ["/c", "start", "", winPath], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }).unref();
      } else {
        const opener = process.platform === "darwin" ? "open" : "xdg-open";
        spawn(opener, [target], { detached: true, stdio: "ignore" }).unref();
      }
      sendJson(res, 200, { ok: true, target });
      return;
    }

    // --- Enriched Orca Multi-Agent & Session Management APIs ---
    if (req.method === "GET" && url.pathname === "/api/agents") {
      const force = url.searchParams.get("force") === "1";
      const [installed, sessions, modelsCatalog] = await Promise.all([
        listInstalledAgents(force).catch(() => []),
        listEnrichedSessions(active, force).catch(() => []),
        listAgentModels(force).catch(() => []),
      ]);
      sendJson(res, 200, {
        installed,
        sessions,
        modelsCatalog,
        taskRoleMetas: TASK_ROLE_METAS,
        globalSettings: loadGlobalSettings(),
        paperConfig: loadPaperProjectConfig(active.paperDir, active.name),
        routingPolicy: loadRoutingPolicy(),
        rolePool: getRolePoolOverview(active.id),
        boundSessionIds: active.boundSessionIds ?? [],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/agents/read") {
      const sessionId = url.searchParams.get("sessionId") ?? "";
      const limit = Number(url.searchParams.get("limit")) || 60;
      if (!sessionId) {
        sendJson(res, 400, { error: "Missing sessionId" });
        return;
      }
      const data = await readAgentSession(sessionId, limit);
      sendJson(res, 200, data);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/send") {
      const body = await readRequestBody(req);
      const sessionId = String(body.sessionId ?? "");
      const text = String(body.text ?? "").trim();
      if (!sessionId || !text) {
        sendJson(res, 400, { error: "Missing sessionId or text" });
        return;
      }
      const release = await taskScheduler.acquireSessionLock(sessionId);
      try {
        const receipt = await sendToAgentSession(sessionId, text);
        sendJson(res, 200, { ok: true, receipt });
      } finally {
        release();
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/agents/launch") {
      const body = await readRequestBody(req);
      const agent = String(body.agent ?? "").trim();
      const model = body.model && body.model !== "auto" ? String(body.model) : undefined;
      const effort = body.effort && body.effort !== "auto" ? String(body.effort) : undefined;
      const prompt = body.prompt ? String(body.prompt) : undefined;
      if (!agent) {
        sendJson(res, 400, { error: "Missing agent ID" });
        return;
      }
      const launched = await launchNewAgentSession({
        agent,
        model,
        effort,
        prompt,
        paperDir: active.paperDir,
      });
      if (launched.sessionId) {
        store = toggleWorkspaceBoundSession(store, active.id, launched.sessionId, true);
      }
      sendJson(res, 200, { ok: true, ...launched });
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    if (err instanceof AppError) sendJson(res, err.status, { error: err.message, details: err.details });
    else sendJson(res, 500, { error: String(err) });
  } finally {
    try {
      releaseUploads(req);
    } catch (error) {
      console.error("未能清理上传暂存目录", error);
    }
    if (busyId) {
      const n = (busy.get(busyId) ?? 1) - 1;
      if (n > 0) busy.set(busyId, n);
      else busy.delete(busyId);
    }
  }
});

server.listen(port, "127.0.0.1", () => {
  const initialActive = getActiveWorkspace(store);
  console.log(`Paper Assistant Workbench running at http://127.0.0.1:${port}`);
  console.log(`Active workspace: ${initialActive.name} (${initialActive.paperDir})`);
});
