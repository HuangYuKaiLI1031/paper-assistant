import { temp, app, dir, write, read, simple, log, save } from "./common.mjs";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { once, EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import child from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
// All sample prompts stay inside this mock.
const original = child.execFile;
const recorded = [];
const answers = new Map();
const replies = [];
const launches = [];
const receipts = [];
let mockTree;
let outcome = "success";
let expireWait = false;
const waitIds = [];
const sessions = [{ kind: "chat", agent: "codex", orcaSessionId: "fixture", title: "fake" }];
child.execFile = function (command, args, ...etc) {
  if (command !== process.env.ORCA_CLI_COMMAND) return original(command, args, ...etc);
  const cb = etc.at(-1),
    action = args[1],
    sid = (args.find((k) => k.startsWith("orca_session_id:")) || "").slice(16);
  const result = (x) => cb(null, JSON.stringify({ ok: true, result: x }), "");
  setImmediate(() => {
    switch (action) {
      case "current":
        return result({
          worktree: mockTree ?? {
            path: etc[0].cwd,
            hostId: "local",
            address: { environment: "local", worktree: "identity:wt2:local:fixture" },
          },
        });
      case "list":
        return result(args[0] === "bot" ? { bots: [] } : { agents: sessions });
      case "installed":
        return result({ agents: [{ id: "codex", name: "codex" }] });
      case "models":
        return result([]);
      case "launch": {
        launches.push([...args]);
        if (receipts.length) {
          const next = receipts.shift();
          return cb(next.ok ? null : new Error("fixture"), JSON.stringify(next), "");
        }
        const id = "run" + sessions.length;
        sessions.push({ kind: "chat", agent: "codex", orcaSessionId: id });
        return result({ orcaSessionId: id });
      }
      case "read":
        return result({
          entries: answers.has(sid) ? [{ role: "assistant", text: answers.get(sid) }] : [],
          state: "done",
          orcaSessionId: sid,
          kind: "chat",
          agent: "codex",
        });
      case "send": {
        const prompt = args[args.indexOf("--text") + 1];
        recorded.push({ sid, prompt });
        answers.set(
          sid,
          replies.shift() ?? JSON.stringify({ summary: "Response " + recorded.length, items: [] }),
        );
        return result({ requestId: "req-" + recorded.length });
      }
      case "wait":
        waitIds.push(args[2]);
        if (expireWait) {
          expireWait = false;
          return cb(Object.assign(new Error("timed_out"), { code: 2 }), "", "");
        }
        return setTimeout(() => result({ status: "done", outcome }), 100);
      default:
        throw Error("Unexpected mock: " + action);
    }
  });
  return new EventEmitter();
};
let server;
const oldCreate = http.createServer;
http.createServer = (...args) => {
  server = oldCreate(...args);
  const listen = server.listen.bind(server);
  server.listen = (_port, ...others) => listen(0, ...others);
  return server;
};
syncBuiltinESMExports();
const scratch = dir("incoming");
process.env.TMP = process.env.TEMP = process.env.TMPDIR = scratch;
const paper = dir("paper");
write(paper, "main.tex", simple("Some text.\n\\input{diffusion}\n\\input{end}"));
write(paper, "diffusion.tex", "DIFFUSION-SENTINEL");
write(paper, "end.tex", "CONCLUSION-SENTINEL");
write(paper, ".gitignore", "# user notes\n");
process.argv = [process.execPath, "server", "--dir", paper];
await import("./dist/ui/server.js");
if (!server.listening) await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port;
const { versionOf, dataRoot } = await import("./dist/lib/files.js");
const token = (await (await fetch(base)).text()).match(/name="pa-token" content="([^"]+)"/)[1];
const headers = { "Content-Type": "application/json", "x-pa-token": token };
const first = await (await fetch(base + "/api/workspaces", { headers })).json();
let workspace = first.workspaces.find((w) => w.id === first.activeId);
async function request(ep, body, ws = workspace) {
  const res = await fetch(base + "/api/" + ep, {
    headers: { ...headers, "x-pa-workspace": ws.id, "x-pa-binding": ws.binding },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  return [res.status, await res.json()];
}
const api = async (...args) => (await request(...args))[1];
const usetime = async (k, n) => {
  const times = [];
  let v;
  for (let i = 0; i <= n; i++) {
    const t = performance.now();
    v = await api(k);
    if (i > 0) times.push(Math.round(performance.now() - t));
  }
  const sorted = times.sort((a, b) => a - b);
  return {
    n,
    median: sorted[Math.floor(n / 2)],
    min: sorted[0],
    max: sorted.at(-1),
    listed: v.texFiles?.length,
    size: Buffer.byteLength(JSON.stringify(v)),
  };
};
const activate = async (d) => {
  const meta = await api("workspaces/save", { paperDir: d, name: path.basename(d) });
  if (!meta.workspace) throw new Error(JSON.stringify(meta));
  workspace = meta.workspace;
};
try {
  const info = await api("info");
  log("info_side_effects", {
    folders: fs.readdirSync(paper),
    gitignore: read(paper, ".gitignore"),
    binding: fs.existsSync(path.join(app, "config", "paper-bindings.json")),
  });
  const form = {
    sessionId: "fixture",
    requirement: "proofread",
    entryTex: "main.tex",
    scopeMode: "main",
  };
  expireWait = true;
  const full = await request("ai/full-review", form);
  log(
    "wait_resume",
    full[0] === 200 && recorded.length === 1 && waitIds.length === 2 && waitIds[0] === waitIds[1],
  );
  const last = () => recorded.at(-1)?.prompt || "";
  log("review_short", {
    code: full[0],
    result: full[1].summary || full[1].error,
    files: info.texFiles,
    hasDiffusion: last().includes("DIFFUSION-SENTINEL"),
    hasEnd: last().includes("CONCLUSION-SENTINEL"),
  });
  {
    const start = recorded.length;
    const fileReview = (reviewMode) =>
      request("ai/full-review", { ...form, reviewMode, forceFullContext: true });
    replies.push('{"unavailable":true}');
    const [status, auto] = await fileReview("auto");
    const automatic =
      status === 200 &&
      auto.reviewContext.fallback &&
      auto.complete &&
      recorded.length === start + 2 &&
      !recorded[start].prompt.includes("DIFFUSION-SENTINEL") &&
      last().includes("DIFFUSION-SENTINEL");
    replies.push('{"receipts":["fake"],"summary":"false success","items":[]}');
    const [strict] = await fileReview("file");
    log(
      "file_modes",
      Boolean(
        automatic &&
        strict === 422 &&
        recorded.length === start + 3 &&
        !fs.readdirSync(path.join(paper, ".paper-assistant")).some((f) => /^review-.*\.txt$/.test(f)),
      ),
    );
  }
  write(paper, "main.tex", simple("Intro. ".repeat(7100) + "\n\\input{end}"));
  const long = await request("ai/full-review", {
    ...form,
    requirement: "long",
    forceFullContext: true,
  });
  log("review_long", {
    code: long[0],
    input: read(paper, "main.tex").length,
    result: long[1].summary || long[1].error,
    promptSize: last().length,
    hasEnd: last().includes("CONCLUSION-SENTINEL"),
    title: (await api("scheduler/overview")).tasks[0].title,
  });
  write(paper, "main.tex", simple("WordA. WordB."));
  const edit = (originalLatex, replacementLatex, autoGitCommit = true) =>
    request("file/replace", {
      path: "main.tex",
      version: versionOf(read(paper, "main.tex")),
      originalLatex,
      replacementLatex,
      autoGitCommit,
    });
  const changes = await Promise.all([edit("WordA.", "EditA."), edit("WordB.", "EditB.")]);
  log("concurrent_edits", {
    status: changes.map((r) => r[0]),
    content: read(paper, "main.tex"),
  });
  write(paper, "main.tex", simple("Repeat. Repeat."));
  const repeated = await edit("Repeat.", "Replaced.", false);
  log("repeated_text", {
    status: repeated[0],
    content: read(paper, "main.tex"),
  });
  write(paper, "main.tex", simple("Alpha. Beta."));
  const batch = await request("file/batch-replace", {
    items: [
      {
        id: "a",
        targetTexFile: "main.tex",
        version: versionOf(read(paper, "main.tex")),
        originalLatex: "Alpha.",
        replacementLatex: "Beta.",
      },
      {
        id: "b",
        targetTexFile: "main.tex",
        version: versionOf(read(paper, "main.tex")),
        originalLatex: "Beta.",
        replacementLatex: "Gamma.",
      },
      { id: "c", originalLatex: "yes", replacementLatex: "changed" },
    ],
    autoGitCommit: false,
  });
  log("overlap_batch", { response: batch, content: read(paper, "main.tex") });
  const validBatch = await request("file/batch-replace", {
    items: [
      ["a", "Alpha.", "Beta."],
      ["b", "Beta.", "Gamma."],
    ].map(([id, originalLatex, replacementLatex]) => ({
      id,
      originalLatex,
      replacementLatex,
      version: versionOf(read(paper, "main.tex")),
      targetTexFile: "main.tex",
    })),
    highlightChange: false,
  });
  const backup = validBatch[1].backupDir;
  const backupPath = path.relative(paper, path.join(backup, "files/main.tex")).replace(/\\/g, "/");
  const afterBatch = await api("info");
  log("paper_backup", {
    local: path.dirname(backup) === path.join(paper, "tmp", "backups"),
    original: read(backup, "files/main.tex") === simple("Alpha. Beta."),
    hidden: !afterBatch.texFiles.some((f) => f.includes("tmp/backups/")),
    status: (await request("file?path=" + encodeURIComponent(backupPath)))[0],
  });
  log("valid_batch", {
    status: validBatch[0],
    applied: validBatch[1].appliedIds,
    content: read(paper, "main.tex"),
  });
  const upl = await request("file/upload", {
    files: [{ name: "main.tex", base64: Buffer.from("Override").toString("base64") }],
  });
  log("upload_overwrite", { status: upl[0], content: read(paper, "main.tex") });
  write(paper, "undo-sample.tex", simple("Original clause."));
  const appliedUndoSample = await request("file/replace", {
    path: "undo-sample.tex",
    version: versionOf(read(paper, "undo-sample.tex")),
    originalLatex: "Original clause.",
    replacementLatex: "Broken \\MissingMacro clause.",
    highlightChange: false,
    autoGitCommit: false,
  });
  const revertedSample = await request("file/undo-batch", {
    backupId: appliedUndoSample[1].backupId,
  });
  const restoredText = read(paper, "undo-sample.tex");
  const appliedAgain = await request("file/replace", {
    path: "undo-sample.tex",
    version: versionOf(restoredText),
    originalLatex: "Original clause.",
    replacementLatex: "Second clause.",
    highlightChange: false,
    autoGitCommit: false,
  });
  write(paper, "undo-sample.tex", simple("External manual edit."));
  const blockedUndo = await request("file/undo-batch", {
    backupId: appliedAgain[1].backupId,
  });
  fs.unlinkSync(path.join(paper, "undo-sample.tex"));
  log("undo_batch", {
    applied: appliedUndoSample[0] === 200 && Boolean(appliedUndoSample[1].backupId),
    reverted: revertedSample[0] === 200 && restoredText === simple("Original clause."),
    conflictProtected: blockedUndo[0] === 409,
  });
  const fail = await request("compile", { texFile: "absent.tex" });
  const sched = await api("scheduler/overview");
  log("failed_compile", {
    compile: fail[1].success,
    status: sched.tasks.find((t) => t.kind === "compile")?.status,
  });
  await activate(path.join(temp, "nonexistent"));
  const missing = await api("info");
  log("missing_dir", {
    exists: missing.paperDirExists,
    created: fs.existsSync(path.join(temp, "nonexistent")),
  });

  const big = dir("big");
  write(big, "main.tex", simple("Main text."));
  for (let i = 0; i < 405; i++) write(big, "build/b" + i + ".aux", "intermediate");
  await activate(big);
  const huge = await api("info");
  log("hidden_main", {
    texFiles: huge.texFiles,
    nAssets: huge.assetFiles?.length,
  });
  log("no_tex_review", await request("ai/full-review", form));
  const perf = dir("timings");
  write(perf, "main.tex", simple("Main test."));
  await activate(perf);
  log("perf_1", await usetime("info", 7));
  for (let i = 1; i <= 1200; i++) {
    write(perf, "p" + String(i).padStart(4, "0") + ".tex", "a".repeat(4096));
    if ([99, 1199].includes(i)) log("perf_" + (i + 1), await usetime("info", 7));
  }
  const quick = "info?includeGit=0";
  log("perf_1200_explorer", await usetime(quick, 7));
  const newTex = write(perf, "章节/新文件.tex", "new");
  const added = await api(quick);
  const moved = path.join(perf, "章节/已改名.tex");
  fs.renameSync(newTex, moved);
  const changed = await api(quick);
  fs.unlinkSync(moved);
  const removed = await api(quick);
  log(
    "external_tree",
    !Object.hasOwn(added, "gitOverview") &&
      added.texFiles.includes("章节/新文件.tex") &&
      changed.texFiles.includes("章节/已改名.tex") &&
      !changed.texFiles.includes("章节/新文件.tex") &&
      !removed.texFiles.includes("章节/已改名.tex") &&
      removed.fileCounts.paper === 1201 &&
      !removed.truncated,
  );
  const another = dir("other");
  write(another, "main.tex", simple("text"));
  const params1 = {
    text: "mass",
    context: "mass in data",
    modelSpec: { agent: "codex", model: "model_a" },
  };
  const t1 = await request("ai/translate", params1);
  await activate(another);
  const t2 = await request("ai/translate", {
    ...params1,
    modelSpec: { agent: "codex", model: "model_b" },
  });
  log("translation_cache", { a: t1, b: t2 });
  const pred = recorded.length;
  const ts = await Promise.all(
    ["left", "right"].map((context) => api("ai/translate", { text: "scale", context, sessionId: "fixture" })),
  );
  log("translation_dedup", {
    inputContexts: 2,
    sent: recorded.length - pred,
    ids: ts.map((t) => t.taskId),
  });
  const wsHeaders = { ...headers, "x-pa-workspace": workspace.id, "x-pa-binding": workspace.binding };
  const rawRequest = async (ep, custom = {}, body = "{}") => {
    const r = await fetch(base + "/api/" + ep, {
      method: "POST",
      headers: { ...wsHeaders, ...custom },
      body,
    });
    await r.text();
    return r.status;
  };
  write(another, "protected.pdf", "untouched PDF");
  const protectedFiles = fs.readdirSync(another);
  const validPayload = JSON.stringify({ path: "blocked.tex", content: "do not write" });
  const denied = {
    missingAuth: await rawRequest("file/create", { "x-pa-token": "" }, validPayload),
    invalidOrigin: await rawRequest("file/create", { origin: "http://invalid.example" }, validPayload),
    invalidType: await rawRequest("file/create", { "content-type": "text/plain" }, validPayload),
    missingWorkspace: await rawRequest("file/create", { "x-pa-workspace": "" }, validPayload),
    changedBinding: await rawRequest("file/create", { "x-pa-binding": "old" }, validPayload),
    malformed: await rawRequest("file/create", {}, "{"),
    invalidScope: await rawRequest(
      "file/create",
      {},
      JSON.stringify({ scope: "other", path: "blocked.tex" }),
    ),
    oversized: await rawRequest(
      "file/create",
      {},
      JSON.stringify({ path: "blocked.tex", content: "a".repeat(4 * 1024 * 1024) }),
    ),
    invalidUpload: await rawRequest(
      "file/upload",
      {},
      JSON.stringify({ files: [{ name: "x.tex", base64: "nope!" }] }),
    ),
    wrongType: await rawRequest(
      "corpora/upload",
      {},
      JSON.stringify({ track: "domain", files: [{ name: "x.bin", base64: "eA==" }] }),
    ),
    invalidSetting: await rawRequest(
      "config/paper",
      {},
      JSON.stringify({ revisionHighlight: { markNewEdits: "false" } }),
    ),
    invalidRegion: await rawRequest(
      "figure/apply-annotations",
      {},
      JSON.stringify({
        figurePath: "protected.pdf",
        annotations: [{ shape: "ellipse", xPct: 98, yPct: 0, wPct: 5, hPct: 10, note: "test" }],
      }),
    ),
    invalidFigure: await rawRequest("illustrator/open", {}, JSON.stringify({ path: "main.tex" })),
    invalidArtboard: await rawRequest("illustrator/create", {}, JSON.stringify({ subPanelsCols: -1 })),
    invalidAgent: await rawRequest("agents/send", {}, JSON.stringify({ sessionId: "fixture", text: {} })),
    invalidSnapshot: await rawRequest("workspaces/snapshot", {}, JSON.stringify({ snapshot: "no" })),
    invalidIteration: await rawRequest(
      "ai/review-item-iterate",
      {},
      JSON.stringify({ originalLatex: "text", targetTexFile: "protected.pdf", authorFeedback: "feedback" }),
    ),
    staleNote: await rawRequest(
      "ai/review-item-iterate",
      {},
      JSON.stringify({
        originalLatex: "text",
        targetTexFile: "main.tex",
        version: versionOf("old"),
        authorFeedback: "feedback",
      }),
    ),
    diffCollision: await rawRequest(
      "diff",
      {},
      JSON.stringify({
        mode: "files",
        oldTexFile: "main.tex",
        newTexFile: "main.tex",
        outputTexFile: "protected.tex",
      }),
    ),
    stripNoPreview: await rawRequest("revision-highlight/strip"),
    templateNoPreview: await rawRequest(
      "templates/switch",
      {},
      JSON.stringify({ entryTex: "main.tex", targetJournalId: "icml" }),
    ),
    traversal: (await request("file/create", { path: "../blocked.tex" }))[0],
    metadata: (await request("file?path=.paper-assistant%2Fproject-config.json"))[0],
    taskGone: (await request("tasks/detail?id=does-not-exist"))[0],
    wrongHost: await new Promise((resolve, reject) =>
      http
        .get(base + "/api/info", { headers: { ...wsHeaders, host: "invalid.example" } }, (r) => {
          r.resume();
          resolve(r.statusCode);
        })
        .on("error", reject),
    ),
  };
  log("boundary", {
    denied,
    unchanged:
      read(another, "protected.pdf") === "untouched PDF" &&
      JSON.stringify(protectedFiles) === JSON.stringify(fs.readdirSync(another)) &&
      !fs.existsSync(path.join(temp, "blocked.tex")),
  });
  const large = write(another, "large.tex", "");
  fs.truncateSync(large, 32 * 1024 ** 2 + 1);
  const tooLarge = await request("ai/suggest", { selectedText: "text" });
  const tooMany = await request("ai/batch-annotate-suggest", { annotations: [{ selectedText: "text" }] });
  log("sourceCaps", [tooLarge[0], tooMany[0]]);
  fs.unlinkSync(large);
  const multipart = async (ep, items, fields = {}) => {
    const form = new FormData();
    for (const [key, v] of Object.entries(fields)) form.append(key, v);
    for (const [name, v] of items) form.append("files", new Blob([v]), name);
    const h = new Headers(wsHeaders);
    h.delete("content-type");
    const r = await fetch(base + "/api/" + ep, { method: "POST", headers: h, body: form });
    return [r.status, await r.json()];
  };
  const bin = Buffer.alloc(2 * 1024 ** 2, 0xa5);
  const sent = await multipart(
    "file/upload",
    [
      ["样本.bin", bin],
      ["table.csv", "标题\n样本"],
    ],
    { scope: "paper", subDir: "raw" },
  );
  const collision = await multipart(
    "file/upload",
    [
      ["other.txt", "new"],
      ["样本.bin", "replaced"],
    ],
    { subDir: "raw" },
  );
  const style = await multipart("templates/upload", [["foil.sty", "% sample"]], { journalId: "cvpr" });
  const reference = await multipart(
    "corpora/upload",
    [["文献.txt", "研究标题测试\n" + "X".repeat(65516) + "跨段中文"]],
    { track: "domain" },
  );
  const invalid = await multipart(
    "corpora/upload",
    [
      ["valid.txt", "good"],
      ["乱码.txt", Buffer.concat([Buffer.alloc(65536, 65), Buffer.from([0xc3])])],
    ],
    { track: "domain" },
  );
  const badPdf = await multipart("corpora/upload", [["wrong.pdf", "plain text"]], { track: "domain" });
  const attach = await multipart("corpora/attach-pdf", [["real.pdf", "%PDF-"]], {
    itemId: reference[1].added?.[0]?.id || "missing",
  });
  const staged = await rawRequest(
    "file/upload",
    {},
    JSON.stringify({ files: [{ name: "blocked.tex", staged: { path: large, size: 12 } }] }),
  );
  const boundary = { "Content-Type": "multipart/form-data; boundary=part" };
  const prefix =
    '--part\r\nContent-Disposition: form-data; name="files"; filename="unfinished.tex"\r\nContent-Type: text/plain\r\n\r\n' +
    "x".repeat(65535);
  const truncated = await rawRequest("file/upload", boundary, prefix);
  const misplaced = await rawRequest("file/create", boundary, prefix + "\r\n--part--\r\n");
  const tooBig = await multipart("file/upload", [
    ["large.bin", Buffer.alloc(32 * 1024 ** 2)],
    ["overflow.txt", "x"],
  ]);
  const tooManyFiles = await multipart(
    "file/upload",
    Array.from({ length: 65 }, (_, i) => ["empty" + i + ".txt", ""]),
  );
  const tempNames = () => fs.readdirSync(scratch).filter((n) => n.startsWith("pa-upload-"));
  const cleanup = tempNames().length === 0;
  const disconnected = http.request(base + "/api/file/upload", {
    method: "POST",
    headers: { ...wsHeaders, ...boundary },
  });
  disconnected.on("error", () => {});
  disconnected.write(prefix);
  for (let i = 0; i < 100 && !tempNames().length; i++) await wait(15);
  const activeStage = tempNames().length === 1;
  disconnected.destroy();
  for (let i = 0; i < 100 && tempNames().length; i++) await wait(15);
  log("multipart", {
    uploaded:
      sent[0] === 200 &&
      collision[0] === 409 &&
      !fs.existsSync(path.join(another, "raw", "other.txt")) &&
      fs.readFileSync(path.join(another, "raw", "样本.bin")).equals(bin) &&
      read(another, "raw/table.csv") === "标题\n样本",
    template: style[0] === 200 && read(dataRoot, "templates/cvpr/foil.sty") === "% sample",
    corpus:
      reference[0] === 200 &&
      reference[1].added[0]?.title === "研究标题测试" &&
      fs.readdirSync(path.join(another, "corpora/domain/uploaded")).length === 1,
    rejected: [invalid[0], badPdf[0], attach[0], staged, truncated, misplaced, tooBig[0], tooManyFiles[0]],
    cleanup:
      cleanup &&
      activeStage &&
      !tempNames().length &&
      !["blocked.tex", "unfinished.tex", "large.bin", "overflow.txt", "empty0.txt"].some((f) =>
        fs.existsSync(path.join(another, f)),
      ),
  });
  const corpusFile = path.join(another, "corpora/index.json");
  const originalIndex = fs.readFileSync(corpusFile);
  const good = await api(quick);
  fs.writeFileSync(corpusFile, "{damaged");
  const damaged = await api(quick),
    blocked = await request("corpora/upload", {
      files: [{ name: "never.txt", base64: "eA==" }],
      track: "domain",
    });
  const retained = fs.readFileSync(corpusFile, "utf8") === "{damaged";
  fs.writeFileSync(corpusFile, originalIndex);
  const recovered = await api(quick);
  log(
    "corpus_notice",
    good.corpusTotalCount === 1 &&
      !!damaged.corpusNotice &&
      damaged.texFiles.includes("main.tex") &&
      blocked[0] === 409 &&
      retained &&
      recovered.corpusTotalCount === 1 &&
      !recovered.corpusNotice,
  );
  const table = async (data) => (await request("tools/generate-table", data))[0];
  const blanks = await request("tools/generate-table", { rawDataText: "Method\tA\tB\nA\t1\t2\nB\t2\t" });
  write(another, "scores-a04.csv", "Method,AUC\nA,0.81\nB,0.92\n");
  const genV1 = await request("tools/generate-table", { scope: "paper", fileRelPath: "scores-a04.csv" });
  const statV1 = await api("tools/tabular-file-stat?scope=paper&path=scores-a04.csv");
  write(another, "scores-a04.csv", "Method,AUC\nA,0.96\nB,0.92\n");
  const statV2 = await api("tools/tabular-file-stat?scope=paper&path=scores-a04.csv");
  const genV2 = await request("tools/generate-table", { scope: "paper", fileRelPath: "scores-a04.csv" });
  fs.unlinkSync(path.join(another, "scores-a04.csv"));
  const statRemoved = await api("tools/tabular-file-stat?scope=paper&path=scores-a04.csv");
  log("table_file_binding_a04", {
    v1Matched:
      genV1[0] === 200 &&
      Boolean(genV1[1].sourceFile?.version) &&
      statV1.exists === true &&
      statV1.version === genV1[1].sourceFile.version &&
      genV1[1].bestSummary?.AUC?.winner === "B",
    v2DetectedChange:
      statV2.exists === true &&
      statV2.version !== genV1[1].sourceFile.version &&
      genV2[1].bestSummary?.AUC?.winner === "A",
    removedDetected: statRemoved.exists === false,
  });
  log(
    "table_source",
    blanks[0] === 200 &&
      blanks[1].sourceRows[2][2] === "" &&
      (await table({ rawDataText: "M,V,V\nA,1,2" })) === 422 &&
      (await table({ rawDataText: "X,V\nA,1", fileRelPath: "raw/table.csv" })) === 400 &&
      (await table({ fileRelPath: "does-not-exist.csv" })) === 404,
  );
  const previousWs = workspace;
  const fixture = dir("new paper");
  write(fixture, "main.tex", simple("English. 中文引用。".repeat(1300)));
  await activate(fixture);
  const refused = await request("workspaces/delete", { id: previousWs.id, targetBinding: "old" });
  const previousView = await request("info", undefined, previousWs);
  const rebind = await request("workspaces/save", {
    id: previousWs.id,
    paperDir: fixture,
    name: "rebound",
    targetBinding: previousWs.binding,
  });
  const stale = await request("file/create", { path: "must_not_be_written.tex" }, previousWs);
  log("targetBinding", {
    refused: refused[0],
    previousView: previousView[0],
    rebind: rebind[0],
    stale: stale[0],
    unchanged: ![fixture, another].some((dir) => fs.existsSync(path.join(dir, "must_not_be_written.tex"))),
  });
  const ask = (requirement, extra = {}) => request("ai/full-review", { ...form, requirement, ...extra });
  const priorCount = recorded.length;
  const absentSession = await ask("unavailable", { sessionId: "missing" });
  const over = await ask('长文"'.repeat(18000));
  const unsent = priorCount === recorded.length;
  const fixed = JSON.stringify({ summary: "same success", items: [] });
  replies.push(fixed, fixed);
  const same = await ask("same");
  replies.push(fixed, "not JSON");
  const partial = await ask("partial", { forceFullContext: true });
  replies.push('{"items":[]}');
  const malformed = await ask("malformed");
  outcome = "failed";
  const failed = await ask("end without success");
  outcome = "success";
  log("agentGuards", {
    missing: absentSession[0],
    over: over[0],
    unsent,
    same: same[1].complete && same[1].summary.match(/same success/g)?.length === 2,
    partial:
      partial[1].complete === false && partial[1].coverage?.length > 0 && partial[1].remaining?.length > 0,
    malformed: malformed[0],
    failed: failed[0],
    launchFlags:
      launches.length > 0 && launches.every((a) => !a.includes("--effort") || a.includes("--model")),
  });
  const { launchNewAgentSession } = await import("./dist/ui/orcaAgent.js");
  const launchArgs = {
    agent: "codex",
    model: "model_a",
    effort: "high",
    paperDir: fixture,
    prompt: "fixture only",
  };
  const lost = {
    ok: false,
    error: { code: "launch_reply_lost", details: { operationId: "op-recovery-fixture" } },
  };
  const caughtStatus = async () =>
    launchNewAgentSession(launchArgs).then(
      () => 200,
      (e) => e.status,
    );
  const offset = launches.length;
  receipts.push(lost, {
    ok: true,
    result: { outcome: { kind: "chat", orcaSessionId: "orca_session_id:resumed" } },
  });
  const resumed = await launchNewAgentSession(launchArgs);
  const [orig, again] = launches.slice(offset),
    pos = again.indexOf("--retry-launch");
  const sameCommand =
    pos > 0 &&
    again[pos + 1] === "op-recovery-fixture" &&
    JSON.stringify([...again.slice(0, pos), ...again.slice(pos + 2)]) === JSON.stringify(orig);
  receipts.push(lost, lost);
  const lostTwice = await caughtStatus();
  receipts.push(
    { ok: true, result: { requestId: "not-operation" } },
    { ok: true, result: { outcome: { kind: "terminal" }, orcaSessionId: "ambiguous" } },
    { ok: true, result: { orcaSessionId: "a", session: { orcaSessionId: "b" } } },
  );
  const untrusted = [await caughtStatus(), await caughtStatus(), await caughtStatus()];
  log("retry_launch", {
    sameCommand: resumed.sessionId === "resumed" && sameCommand,
    lostTwice,
    bounded:
      launches.length - offset === 7 &&
      launches.slice(offset).filter((a) => a.includes("--retry-launch")).length === 2,
    untrusted,
  });
  const { listAgentSessions } = await import("./dist/ui/orcaAgent.js");
  const structured = {
    kind: "structured",
    sessionId: "new-structured",
    handle: "structured-agent-session-new-structured",
  };
  const address = { environment: "local", worktree: "identity:wt2:local:parent" };
  mockTree = { path: path.dirname(fixture), hostId: "local", address };
  receipts.push({ ok: true, result: { outcome: structured } });
  const created = await launchNewAgentSession({ ...launchArgs, prompt: undefined });
  const selected = () => launches.at(-1)[launches.at(-1).indexOf("--worktree") + 1];
  const parent = selected() === address.worktree;
  const blank = (await listAgentSessions(true)).filter((x) => x.orcaSessionId === created.sessionId);
  sessions.push({ orcaSessionId: created.sessionId, kind: "chat", agent: "codex", state: "done" });
  const listed = (await listAgentSessions(true)).filter((x) => x.orcaSessionId === created.sessionId);
  mockTree = { path: dir("other-worktree"), hostId: "local", address };
  receipts.push({ ok: true, result: { outcome: { ...structured, sessionId: "conflict" } } });
  const conflict = await caughtStatus();
  log("orca_live", {
    parent,
    wrongTree: selected() === "path:" + fs.realpathSync(fixture),
    conflict,
    receipt: created.sessionId === "new-structured",
    empty:
      blank.length === 1 && blank[0].kind === "chat" && listed.length === 1 && listed[0].state === "done",
  });
  mockTree = undefined;
  // The target itself must reach every review route even when borrowing
  // writing samples is disabled. Stale browser tabs must not switch silently.
  {
    const reviewPaper = dir("review-journal");
    write(reviewPaper, "main.tex", simple("Current review sentence."));
    await activate(reviewPaper);
    const reviewTarget = { journalId: "nature-comms", sessionId: "fixture" };
    const bound = await api("config/paper", {
      targetJournalId: reviewTarget.journalId,
      injectJournalStyle: false,
    });
    const { journalWindow } = await import("./dist/ui/journalMatching.js");
    const guideMarker = "GUIDE-SENTINEL-LIMIT-CLAIMS";
    const cohort = {
      id: "guide-example",
      journalId: reviewTarget.journalId,
      yearsBack: 5,
      ...journalWindow(new Date(), 5),
      broadField: "生态学",
      articleType: "research",
      fieldTerms: ["ecology"],
      sampleIds: ["record"],
      updatedAt: 1,
    };
    const card = {
      id: "record",
      track: "journal",
      source: "crawled",
      title: "Examining ecosystem diversity",
      journalId: cohort.journalId,
      journalMatch: {
        articleType: cohort.articleType,
        publicationDate: journalWindow(new Date(), 4).from,
        field: "Ecology",
        subfield: "Ecology",
        topic: "Communities",
        matchedTerm: "ecology",
      },
      abstract: "A synthetic reference.",
    };
    write(reviewPaper, "corpora/index.json", JSON.stringify({ items: [card], journalStudy: cohort }));
    write(
      reviewPaper,
      "corpora/profiles/journal-profile.json",
      JSON.stringify({
        journalId: cohort.journalId,
        journalName: "Nature Communications",
        studyId: cohort.id,
        sampleIds: cohort.sampleIds,
        yearsBack: cohort.yearsBack,
        fullTextCount: 0,
        stylePlaybook: guideMarker,
        sectionStructureNorms: "UNSUPPORTED-BODY",
        figureAndTableNorms: "UNSUPPORTED-CAPTIONS",
        paperCount: 1,
        updatedAt: 1,
        samplePhrases: ["Use [evidence] cautiously."],
        recommendedPaletteHex: [],
      }),
    );
    let previousGuidance;
    const reviewCase = async (endpoint, data, learned = false) => {
      const start = recorded.length;
      const [status, result] = await request("ai/" + endpoint, { ...reviewTarget, ...data });
      const reused = last().includes("沿用上一轮投稿目标和写作参考");
      const guidance = reused ? previousGuidance : last();
      previousGuidance = guidance;
      return (
        status === 200 &&
        result.reviewJournal?.id === reviewTarget.journalId &&
        result.reviewJournal.guideCount === Number(learned) &&
        recorded.length > start &&
        /Nature Communications/.test(guidance) &&
        guidance.includes(guideMarker) === learned &&
        (!reused || !last().includes(guideMarker)) &&
        !last().includes("UNSUPPORTED-")
      );
    };
    const feedback = {
      targetTexFile: "main.tex",
      originalLatex: "Current review sentence.",
      authorFeedback: "Clarify this claim.",
    };
    const focused = await reviewCase("full-review", { requirement: "Assess contribution." });
    replies.push(JSON.stringify({ proposedLatex: "A clearer review sentence." }));
    const perItem = await reviewCase("review-item-iterate", feedback);
    const nextRound = await reviewCase("review-batch-iterate", { items: [feedback] });
    const qa = await reviewCase("review-followup", { question: "Is the introduction suitable?" });
    const annotations = [{ selectedText: feedback.originalLatex }];
    const noteReply = JSON.stringify({
      summary: "Notes",
      items: [
        {
          ...feedback,
          id: "ann-1",
          category: "润色",
          issue: "Improve clarity.",
          proposedLatex: "A clearer review sentence.",
          authorReply: "Updated.",
        },
      ],
    });
    replies.push(noteReply);
    const notes = await reviewCase("batch-annotate-suggest", { annotations });
    async function styleOfSuggestion(enabled) {
      const option = {
        id: "A",
        title: "Polish",
        rationale: "Clarity",
        replacementLatex: "A clearer review sentence.",
      };
      replies.push(
        JSON.stringify({
          diagnosis: "Shorten",
          targetTexFile: feedback.targetTexFile,
          originalLatex: feedback.originalLatex,
          options: [option],
        }),
      );
      const [status, result] = await request("ai/suggest", {
        sessionId: "fixture",
        selectedText: feedback.originalLatex,
        activeTex: feedback.targetTexFile,
      });
      return (
        status === 200 &&
        result.guideCount === Number(enabled) &&
        (enabled ? result.guideTokens > 0 && result.guideTokens < 180 : result.guideTokens === 0) &&
        last().includes(guideMarker) === enabled &&
        (!enabled || last().includes("近 5 年")) &&
        !last().includes("UNSUPPORTED-")
      );
    }
    const plain = await styleOfSuggestion(false);
    await api("config/paper", { injectJournalStyle: true });
    const withGuide = await styleOfSuggestion(true);
    const revised = await reviewCase("full-review", { requirement: "Assess contribution." }, true);
    replies.push(JSON.stringify({ proposedLatex: "A clearer review sentence." }));
    const single = await reviewCase("review-item-iterate", feedback, true);
    const batch = await reviewCase("review-batch-iterate", { items: [feedback] }, true);
    const followup = await reviewCase("review-followup", { question: "Adjust the tone?" }, true);
    replies.push(noteReply);
    const withNotes = await reviewCase("batch-annotate-suggest", { annotations }, true);
    log("styleInPrompts", { plain, withGuide, revised, single, batch, followup, withNotes });
    // The same local profile should supply different advice for a caption
    // and for a methods sentence that happens to cite a figure.
    const { writingContext } = await import("./dist/ui/writingContext.js");
    const profilePath = "corpora/profiles/journal-profile.json";
    const syntheticProfile = {
      journalId: cohort.journalId,
      journalName: "Nature Communications",
      studyId: cohort.id,
      sampleIds: cohort.sampleIds,
      yearsBack: cohort.yearsBack,
      paperCount: 1,
      updatedAt: 1,
      fullTextCount: 1,
      stylePlaybook: "摘要介绍研究背景。".repeat(150) + "讨论应限定结论范围。",
      sectionStructureNorms: "方法部分列出实验步骤，并说明数据来源。",
      figureAndTableNorms: "图注逐一解释各面板。",
      samplePhrases: ["EXAMPLE-PHRASE"],
      recommendedPaletteHex: [],
    };
    write(reviewPaper, profilePath, JSON.stringify(syntheticProfile));
    const methods = writingContext(reviewPaper, false, "Methods training images (Fig.~\\ref{fig:demo}c).");
    const caption = writingContext(reviewPaper, false, "Figure caption");
    const discussion = writingContext(reviewPaper, true, "Discussion");
    log(
      "conciseGuidance",
      methods.guideCount === 1 &&
        methods.styleGuide.includes("实验步骤") &&
        !/图注|摘要介绍|EXAMPLE-PHRASE/.test(methods.styleGuide) &&
        methods.styleGuide.length < 300 &&
        caption.styleGuide.includes("面板") &&
        !caption.styleGuide.includes("实验步骤") &&
        discussion.styleGuide.includes("限定结论"),
    );
    const customFilters = {
      domainJournalIds: ["ieee-tip", "nature-comms"],
      domainMaxLimit: 112,
      domainCollectLimit: 84,
      journalYearsBack: 7,
    };
    await api("config/paper", customFilters);
    const prefs = (await api("corpora/overview")).paperConfig;
    const rejected = await Promise.all([
      request("corpora/crawl", {
        track: "domain",
        query: "Sample",
        journalIds: ["invalid-journal"],
        limit: 2,
      }),
      request("corpora/crawl", { track: "domain", maxLimit: 4, limit: 5 }),
      request("corpora/crawl", { track: "domain", maxLimit: 201, limit: 1 }),
      request("corpora/crawl", { track: "journal", limit: 51 }),
      request("corpora/journal-study", { yearsBack: 0 }),
      request("corpora/journal-study", { yearsBack: 1.5 }),
      request("corpora/journal-study", { yearsBack: 101 }),
    ]);
    log(
      "corpusPreferences",
      Object.entries(customFilters).every(([k, v]) => JSON.stringify(prefs[k]) === JSON.stringify(v)) &&
        rejected.every(([status]) => status === 400) &&
        (await api("corpora/overview")).paperConfig.updatedAt === prefs.updatedAt,
    );
    await api("config/paper", { targetJournalId: "ieee-tip" });
    const beforeStale = recorded.length;
    const old = await request("ai/full-review", reviewTarget);
    const oldGeneral = await request("ai/review-followup", { question: "Focus?", journalId: "" });
    const noSend = beforeStale === recorded.length;
    const fresh = await request("ai/full-review", { ...reviewTarget, journalId: "ieee-tip" });
    log(
      "reviewJournal",
      bound.paperConfig?.injectJournalStyle === false &&
        focused &&
        perItem &&
        nextRound &&
        qa &&
        notes &&
        old[0] === 409 &&
        oldGeneral[0] === 409 &&
        noSend &&
        fresh[0] === 200 &&
        fresh[1].reviewJournal?.id === "ieee-tip" &&
        /IEEE Transactions on Image Processing/.test(last()) &&
        !/Nature Communications/.test(last()) &&
        !last().includes(guideMarker),
    );
  }
  // Inspect actual sends, including any secondary context turns, instead
  // of trusting reported savings when reusing a review session.
  {
    const manuscript = dir("review-delta");
    const main = simple(
      "MAIN-STABLE.\n\\includegraphics[width=2cm]{example}\n\\input{methods}\n\\input{supplement}",
    );
    const methods = "LEFT-STABLE.\n\nInitial measurement.\n\nRIGHT-STABLE.";
    const supplement = "APPENDIX-STABLE.";
    write(manuscript, "main.tex", main);
    write(manuscript, "methods.tex", methods);
    write(manuscript, "supplement.tex", supplement);
    await activate(manuscript);
    const scope = { sessionId: "fixture", entryTex: "main.tex", scopeMode: "main" };
    const turn = async (route, body) => {
      const start = recorded.length;
      const [status, result] = await request("ai/" + route, { ...scope, ...body });
      const sends = recorded.slice(start);
      return {
        ...result.reviewContext,
        ok: status === 200 && sends.length === 1 && sends[0].sid === scope.sessionId,
        prompt: sends.map(({ prompt }) => prompt).join("\n"),
      };
    };
    const full = (requirement, forceFullContext = false) =>
      turn("full-review", { requirement, forceFullContext });
    const follow = (question) => turn("review-followup", { question });
    const first = await full("CHECK-INITIAL");
    const unchanged = await follow("CHECK-TERMINOLOGY");
    const repeated = await full("CHECK-LOGIC");
    const revised = methods.replace("Initial measurement.", "Revised observation.");
    write(manuscript, "methods.tex", revised);
    const changed = await follow("CHECK-REVISIONS");
    const batch = await turn("review-batch-iterate", {
      items: [],
      globalFollowupPrompt: "CHECK-BATCH",
    });
    // Remove a source from the dependency graph without deleting its file.
    const trimmed = main.replace("\n\\input{supplement}", "");
    write(manuscript, "main.tex", trimmed);
    const removed = await follow("CHECK-REMOVAL");
    const forced = await full("CHECK-RELOAD", true);
    const copy = dir("review-delta-copy");
    write(copy, "main.tex", trimmed);
    write(copy, "methods.tex", revised);
    await activate(copy);
    const switched = await follow("CHECK-WORKSPACE");
    const unchangedText = ["MAIN-STABLE", "LEFT-STABLE", "RIGHT-STABLE", "APPENDIX-STABLE"];
    const skipped = (t) => !unchangedText.some((text) => t.prompt.includes(text));
    const reused = (t, requirement) =>
      t.ok && t.mode === "reuse" && t.sentChars === 0 && skipped(t) && t.prompt.includes(requirement);
    const reloaded = (t) =>
      t.ok &&
      t.mode === "full" &&
      t.sentChars === trimmed.length + revised.length &&
      t.prompt.includes("MAIN-STABLE") &&
      t.prompt.includes(revised) &&
      !t.prompt.includes("APPENDIX-STABLE");
    log(
      "reviewDelta",
      first.ok &&
        first.mode === "full" &&
        first.sentChars === main.length + methods.length + supplement.length &&
        first.sentChars === first.totalChars &&
        unchangedText.every((text) => first.prompt.includes(text)) &&
        reused(unchanged, "CHECK-TERMINOLOGY") &&
        reused(repeated, "CHECK-LOGIC") &&
        changed.ok &&
        changed.mode === "delta" &&
        changed.sentChars > 0 &&
        changed.sentChars < revised.length &&
        changed.prompt.includes("Revised observation") &&
        changed.prompt.includes("CHECK-REVISIONS") &&
        skipped(changed) &&
        reused(batch, "CHECK-BATCH") &&
        !batch.prompt.includes("Revised observation") &&
        removed.ok &&
        removed.mode === "delta" &&
        removed.removedFiles === 1 &&
        removed.prompt.includes("supplement.tex") &&
        skipped(removed) &&
        !removed.prompt.includes("Revised observation") &&
        reloaded(forced) &&
        reloaded(switched),
    );
  }
  {
    const privDir = dir("review-privacy-a06");
    write(
      privDir,
      "main.tex",
      [
        "\\documentclass{article}",
        "\\includeonly{public}",
        "\\begin{document}",
        "% PRIVATE-COMMENT-MAIN",
        "Main visible sentence. 98.5\\% accuracy.",
        "\\include{public}",
        "\\include{excluded}",
        "\\end{document}",
        "",
      ].join("\n"),
    );
    write(privDir, "public.tex", "% PRIVATE-COMMENT-PUB\nPublic chapter sentence.\n");
    write(privDir, "excluded.tex", "EXCLUDED-SECRET-CHAPTER.\n");
    await activate(privDir);
    const scopePreview = await api("ai/review-scope-preview?scopeMode=main&entryTex=main.tex");
    for (const orcaSessionId of ["priv-conf", "priv-sess", "priv-iter"]) {
      sessions.push({ kind: "chat", agent: "codex", orcaSessionId, state: "done" });
    }

    // 1. Confidential mode blocks automatic fallback to chunks when file receipt fails
    replies.push('{"unavailable":true}');
    const confStart = recorded.length;
    const [confStatus] = await request("ai/full-review", {
      sessionId: "priv-conf",
      entryTex: "main.tex",
      scopeMode: "main",
      reviewMode: "auto",
      confidentialMode: true,
      forceFullContext: true,
      requirement: "PRIVACY-CONF",
    });
    const confNoFallback = confStatus === 422 && recorded.length === confStart + 1;

    // 2. Chunks path
    const chunkStart = recorded.length;
    const [chunkStatus] = await request("ai/full-review", {
      sessionId: "priv-sess",
      entryTex: "main.tex",
      scopeMode: "main",
      reviewMode: "chunks",
      forceFullContext: true,
      requirement: "PRIVACY-CHUNKS",
    });
    const chunkPayload = recorded
      .slice(chunkStart)
      .map((r) => r.prompt)
      .join("\n");

    // 3. Delta + Followup path after editing public.tex
    write(
      privDir,
      "public.tex",
      "% PRIVATE-COMMENT-PUB-2\nPublic chapter sentence. Updated public finding.\n",
    );
    const followStart = recorded.length;
    const [followStatus] = await request("ai/review-followup", {
      sessionId: "priv-sess",
      entryTex: "main.tex",
      scopeMode: "main",
      question: "PRIVACY-FOLLOWUP",
    });
    const followPayload = recorded
      .slice(followStart)
      .map((r) => r.prompt)
      .join("\n");

    // 4. Item iterate path
    const iterStart = recorded.length;
    replies.push(
      JSON.stringify({
        authorReply: "ok",
        issue: "clarity",
        proposedLatex: "Main clearer visible sentence. 98.5\\% accuracy.",
      }),
    );
    const [iterStatus] = await request("ai/review-item-iterate", {
      sessionId: "priv-iter",
      targetTexFile: "main.tex",
      originalLatex: "Main visible sentence. 98.5\\% accuracy.",
      currentProposedLatex: "Main visible sentence. 98.5\\% accuracy.",
      currentIssue: "issue",
      authorFeedback: "clarify",
    });
    const iterPayload = recorded
      .slice(iterStart)
      .map((r) => r.prompt)
      .join("\n");

    const combinedSent = [chunkPayload, followPayload, iterPayload].join("\n");
    log("review_privacy_a06", {
      previewFiles: scopePreview.files?.map((f) => f.file),
      previewExcluded: scopePreview.excludedFiles,
      previewUnverifiedWarned:
        scopePreview.scopeVerified === false && scopePreview.verificationNote.includes(".fls"),
      previewRedactedCount: scopePreview.redactedCommentCount,
      confNoFallback,
      allPathsSucceeded: chunkStatus === 200 && followStatus === 200 && iterStatus === 200,
      noSecretsLeaked:
        !combinedSent.includes("PRIVATE-COMMENT") &&
        !combinedSent.includes("EXCLUDED-SECRET-CHAPTER") &&
        !scopePreview.samplePreview.includes("PRIVATE-COMMENT") &&
        !scopePreview.samplePreview.includes("EXCLUDED-SECRET-CHAPTER"),
      escapedPercentKept: chunkPayload.includes("98.5\\%"),
    });
  }
  // A PDF selection can map to a late LaTeX reference. Cache hits and
  // unresolved source choices must cost zero Orca launches and sends.
  {
    const selectionPaper = dir("selection-cost");
    const selectedText =
      "For text-image alignment, each of 42,537 training images, covering 12 landscape concepts, is paired with a text that concatenates two complementary descriptions (Fig. 1c).";
    const tex = selectedText.replace("Fig. 1c", "Fig.~\\ref{fig:fig1}c");
    const main = simple("DISTANT-SENTINEL. " + "Intro. ".repeat(750) + "\n\n" + tex);
    write(selectionPaper, "main.tex", main);
    await activate(selectionPaper);
    const selection = { sessionId: "auto", selectedText, activeTex: "main.tex", pdfFile: "main.pdf" };
    const safe = tex.replace("is paired with a text that concatenates", "is paired with text combining");
    const option = (id, replacementLatex) => ({
      id,
      title: "Polish",
      rationale: "Clarity",
      replacementLatex,
    });
    const options = [
      option("A", safe),
      option("B", safe.replace("42,537", "42,538")),
      option("C", safe.replace("fig:fig1", "fig:fig2")),
    ];
    async function suggest(extra, diagnosis) {
      const sends = recorded.length;
      const starts = launches.length;
      if (diagnosis) replies.push(JSON.stringify({ sourceId: "S1", diagnosis, options }));
      const [status, body] = await request("ai/suggest", { ...selection, ...extra });
      return {
        status,
        body,
        sends: recorded.length - sends,
        starts: launches.length - starts,
        prompt: last(),
      };
    }
    const noModel = (result) => result.starts === 0 && result.sends === 0;
    const initial = await suggest({}, "Clarify pairing.");
    const cached = await suggest({});
    const userInstruction = "Make the pairing more concise.";
    const revised = await suggest({ userInstruction }, "Shorten.");

    // Even the active editor file and a previous cache hit cannot resolve a tie.
    const appendix = simple(tex);
    write(selectionPaper, "appendix.tex", appendix);
    const ambiguous = await suggest({});
    const choices = ambiguous.body.details?.choices || [];
    const choice = (file) => choices.find((c) => c.file === file && c.originalLatex === tex);
    const original = choice("main.tex");
    const alternate = choice("appendix.tex");
    write(selectionPaper, "main.tex", main + "% changed\n");
    const stale = await suggest({ sourceChoice: original });
    const chosen = await suggest({ sourceChoice: alternate, activeTex: "appendix.tex" }, "Polish appendix.");
    log(
      "selectionCost",
      initial.status === 200 &&
        initial.sends === 1 &&
        initial.starts === 1 &&
        initial.body.sessionUsage === "new" &&
        initial.body.targetTexFile === "main.tex" &&
        initial.body.version === versionOf(main) &&
        initial.body.originalLatex === tex &&
        initial.body.options?.length === 1 &&
        initial.body.options[0].replacementLatex === safe &&
        initial.prompt.includes(tex) &&
        !initial.prompt.includes("DISTANT-SENTINEL") &&
        cached.status === 200 &&
        cached.body.cached === true &&
        cached.body.sessionUsage === "cached" &&
        cached.body.promptTokens === 0 &&
        cached.body.completionTokens === 0 &&
        noModel(cached) &&
        revised.status === 200 &&
        revised.sends === 1 &&
        revised.starts === 0 &&
        revised.body.sessionUsage === "reuse" &&
        revised.body.sessionId === initial.body.sessionId &&
        revised.prompt.includes(userInstruction) &&
        ambiguous.status === 422 &&
        ambiguous.body.details?.modelCalled === false &&
        noModel(ambiguous) &&
        original?.version === versionOf(main) &&
        alternate?.version === versionOf(appendix) &&
        stale.status === 409 &&
        noModel(stale) &&
        chosen.status === 200 &&
        chosen.sends === 1 &&
        chosen.body.targetTexFile === "appendix.tex" &&
        chosen.body.originalLatex === tex &&
        chosen.body.version === versionOf(appendix),
    );
  }
  const cliPaper = dir("启动 测试");
  write(cliPaper, "main.tex", "test");
  const launch = () =>
    new Promise((resolve, reject) =>
      original(
        process.execPath,
        ["scripts/launch-ui.mjs", "--no-open", "--dir", cliPaper, "--port", String(server.address().port)],
        { windowsHide: true, timeout: 20000 },
        (err, out) => (err ? reject(err) : resolve(out.trim())),
      ),
    );
  const url1 = await launch(),
    url2 = await launch();
  let batOk = true;
  if (process.platform === "win32" && fs.existsSync("start-workbench.bat")) {
    const batRaw = fs.readFileSync("start-workbench.bat");
    const batAscii = batRaw.every((b) => b < 128);
    const batStr = batRaw.toString("ascii");
    const batCrlf = batStr.includes("\r\n") && !/(?<!\r)\n/.test(batStr);
    const batPath = path.resolve("start-workbench.bat");
    const batCmd = `""${batPath}" --no-open --dir "${cliPaper}" --port ${server.address().port}"`;
    const batOut = await new Promise((resolve, reject) =>
      original(
        "cmd.exe",
        ["/d", "/s", "/c", batCmd],
        { windowsHide: true, windowsVerbatimArguments: true, timeout: 20000 },
        (err, out, errOut) => (err ? reject(err) : resolve({ out: out.trim(), errOut: errOut.trim() })),
      ),
    );
    batOk = batAscii && batCrlf && batOut.out === url1 && batOut.errOut === "";
  }
  const openedId = new URL(url1).searchParams.get("workspace");
  const matches = (await api("workspaces")).workspaces.filter((w) => w.paperDir === cliPaper);
  log("launcher", {
    reused: url1 === url2 && matches.length === 1 && openedId === matches[0]?.id && batOk,
    untouched: read(cliPaper, "main.tex") === "test",
  });
  const registry = path.join(dataRoot, "workspaces.json");
  const updated = JSON.parse(fs.readFileSync(registry, "utf8"));
  const otherRoot = dir("second-process");
  updated.workspaces.find((w) => w.id === openedId).paperDir = otherRoot;
  fs.writeFileSync(registry, JSON.stringify(updated));
  const changedRegistry = await request("file/create", { path: "stale.tex", content: "never" }, matches[0]);
  log(
    "externalChange",
    changedRegistry[0] === 409 &&
      [cliPaper, otherRoot].every((d) => !fs.existsSync(path.join(d, "stale.tex"))),
  );
  const r = await api("info");
  log("info_tasks", {
    title: r.activeTasks?.[0]?.title,
    includesResult: !!r.activeTasks?.[0]?.result,
  });
} finally {
  server.closeAllConnections();
  server.close();
  save("http-results");
}
