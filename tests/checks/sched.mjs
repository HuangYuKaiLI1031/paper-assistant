import { temp, dir, write, read, simple, log, save } from "./common.mjs";
import { setTimeout as wait } from "node:timers/promises";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
const { taskScheduler: s } = await import("./dist/ui/scheduler.js");
const release = await s.acquireSessionLock("fake");
const ctrl = new AbortController();
const b = s.acquireSessionLock("fake", ctrl.signal).catch((e) => e.message);
ctrl.abort();
const reason = await b;
const tracked = s.isSessionLocked("fake");
let entered = false;
const c = s.acquireSessionLock("fake").then((fn) => {
  entered = true;
  return fn;
});
await wait(20);
const enteredEarly = entered;
release();
(await c)();
log("lock_cancel", {
  aborted: reason,
  trackedBeforeRelease: tracked,
  thirdBeforeRelease: enteredEarly,
});
const base = {
  kind: "compile",
  workspaceId: "example",
  workspaceName: "test",
  dedupKey: "same-doc",
  title: "test",
};
let go1,
  go2,
  starts = 0;
const a1 = s.enqueue({
  ...base,
  runner: async () => {
    starts++;
    await new Promise((r) => (go1 = r));
  },
});
s.cancelTask(a1.task.id);
const a2 = s.enqueue({
  ...base,
  runner: async () => {
    starts++;
    await new Promise((r) => (go2 = r));
    return 2;
  },
});
go1();
await a1.promise.catch(() => {});
const a3 = s.enqueue({
  ...base,
  runner: async () => {
    starts++;
    return 3;
  },
});
go2();
await Promise.all([a2.promise, a3.promise]);
log("dedup_cancel", { starts, coalesced: a3.coalesced });
const n = s.enqueue({
  ...base,
  runner: async () => ({ success: false, errors: ["test failure"] }),
});
await n.promise;
log("failed_result", { status: n.task.status, success: n.task.result.success });
const { compactLatexForPrompt } = await import("./dist/ui/tokenOptimizer.js");
const oneLine = "\\begin{tikzpicture}a\\end{tikzpicture}\n";
log("compact", {
  contentAfterInlineTikz: compactLatexForPrompt(simple(oneLine + "TAIL CHECK")).compacted,
});
const { sendToAgentSession, sanitizeEs3ExtendScript } = await import("./dist/ui/orcaAgent.js");
log(
  "jsx_literal",
  sanitizeEs3ExtendScript(
    JSON.stringify({
      summary: "Fixture",
      jsxCode: 'var label = "let x => y";',
    }),
  ),
);
process.env.ORCA_CLI_COMMAND = process.execPath;
if (process.platform === "win32")
  try {
    await sendToAgentSession("fixture", "x".repeat(48000));
    log("win_cmd", "unexpected completion");
  } catch (e) {
    log("win_cmd", { code: e.code, msg: e.message.slice(0, 100) });
  }
const { saveWorkspaceSnapshot, getWorkspaceSnapshot, loadStore } = await import("./dist/ui/store.js");
const local = path.join(os.homedir(), ".paper-assistant");
fs.mkdirSync(local, { recursive: true });
const old = '{"activeId":"important","workspaces":[{"id":"important"';
write(local, "workspaces.json", old);
const loaded = loadStore(dir("paper"));
log("store_corrupt", {
  active: loaded.activeId,
  originalRetained: read(local, "workspaces.json") === old,
});
fs.mkdirSync(path.join(local, "workspace-snapshots.json"), { recursive: true });
let ack;
try {
  ack = saveWorkspaceSnapshot("ws", { activeFile: "test.tex" }).activeFile;
} catch {
  ack = "write rejected";
}
log("snapshot_write_failure", {
  returned: ack,
  memory: (() => {
    try {
      return getWorkspaceSnapshot("ws")?.activeFile;
    } catch (err) {
      if (err.status !== 409) throw err;
      return "read rejected";
    }
  })(),
  onDisk: fs.statSync(path.join(local, "workspace-snapshots.json")).isFile(),
});
save("sched-results");
