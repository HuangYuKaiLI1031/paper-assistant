/** Explicitly opt in to actual host applications and public literature services. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { build, root } from "../scripts/build.mjs";

const flag = { type: "boolean" };
const { values: args } = parseArgs({
  options: {
    orca: flag,
    review: flag,
    illustrator: flag,
    literature: flag,
    journal: flag,
    all: flag,
    keep: flag,
    browser: flag,
    help: flag,
    out: { type: "string" },
  },
});
const groups = ["orca", "literature", "illustrator", "journal"].filter((k) => args[k] || args.all);
if (args.review) groups.push("review");
if (args.help || !groups.length) {
  console.log(
    "npm run test:live -- [--orca] [--review] [--illustrator] [--literature] [--journal] [--all] [--browser] [--out new.json] [--keep]",
  );
  console.log(
    "Only explicit flags enable network requests, real Orca chat turns and Illustrator operations on a new test document.",
  );
  process.exit(0);
}
if (args.browser && !groups.some((k) => k === "illustrator" || k === "literature"))
  throw Error("--browser requires --illustrator, --literature or --all");
if (args.out && fs.existsSync(args.out)) throw Error("Choose a new report filename.");
const report = {
  startedAt: new Date().toISOString(),
  build: build(true),
  node: process.version,
  platform: process.platform,
  groups,
  checks: [],
  failures: [],
};
const tmp = path.join(root, "tmp");
fs.mkdirSync(tmp, { recursive: true });
assert.equal(fs.realpathSync(tmp), tmp);
const dir = path.join(tmp, "pa-live-" + randomUUID());
fs.mkdirSync(dir);
const paper = path.join(dir, "paper"),
  home = path.join(dir, "home"),
  scratch = path.join(dir, "scratch");
for (const f of [paper, home, scratch]) fs.mkdirSync(f);
assert.deepEqual(fs.readdirSync(dir).sort(), ["home", "paper", "scratch"]);
for (const key of Object.keys(process.env)) {
  if (
    (/^ORCA_/i.test(key) && !["ORCA_CLI_COMMAND", "ORCA_USER_DATA_PATH"].includes(key)) ||
    /^GIT_/i.test(key)
  )
    delete process.env[key];
}
// Playwright creates its own temporary profile. Leave Chrome's platform paths
// intact, particularly when the checkout is on a non-NTFS volume.
const browserEnv = args.browser ? { ...process.env } : undefined;
Object.assign(process.env, { HOME: home, USERPROFILE: home, TEMP: scratch, TMP: scratch, TMPDIR: scratch });
assert.equal(os.homedir(), home);
assert.equal(fs.realpathSync(os.tmpdir()), scratch);
fs.writeFileSync(
  path.join(paper, "main.tex"),
  String.raw`\documentclass{article}
\begin{document}
Paper Assistant integration validation.
\end{document}
`,
  { flag: "wx" },
);

async function workbench() {
  const socket = net.createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const child = spawn(
    process.execPath,
    [path.join(root, "dist/ui/server.js"), "--dir", paper, "--port", String(port)],
    {
      cwd: paper,
      stdio: ["ignore", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  const stop = () => {
    if (child.exitCode === null) child.kill();
  };
  process.once("exit", stop);
  const done = once(child, "exit");
  const close = async () => {
    stop();
    await done;
    process.off("exit", stop);
  };
  try {
    const [line] = await Promise.race([
      once(child.stdout, "data", { signal: AbortSignal.timeout(15000) }),
      done.then(() => {
        throw Error("Workbench failed to start");
      }),
    ]);
    assert.ok(line.toString().includes(base));
    child.stdout.resume();
    const html = await (await fetch(base)).text();
    const token = html.match(/name="pa-token" content="([^"]+)"/)?.[1];
    assert.ok(token);
    const headers = { "Content-Type": "application/json", "x-pa-token": token };
    const first = await (await fetch(base + "/api/workspaces", { headers })).json();
    const ws = first.workspaces.find((w) => w.id === first.activeId);
    assert.ok(ws?.binding && path.resolve(ws.paperDir) === paper);
    Object.assign(headers, { "x-pa-workspace": ws.id, "x-pa-binding": ws.binding });
    const raw = (route, body) =>
      fetch(base + "/api/" + route, {
        headers,
        signal: AbortSignal.timeout(420000),
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      });
    const api = async (route, body, code = 200) => {
      const reply = await raw(route, body);
      const data = await reply.json();
      if (reply.status !== code)
        throw Error(route.split("?")[0] + " HTTP " + reply.status + " " + (data.error || "").slice(0, 200));
      return data;
    };
    return { raw, api, close, base };
  } catch (error) {
    await close();
    throw error;
  }
}

const mcp = new Client({ name: "paper-assistant-live", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, "dist/index.js")],
  cwd: paper,
  env: { ...process.env },
  stderr: "inherit",
});
const call = async (name, params = {}) => {
  const r = await mcp.callTool({ name, arguments: params }, undefined, { timeout: 300000 });
  if (r.isError) throw Error(String(r.content[0].text).slice(0, 300));
  return JSON.parse(r.content[0].text);
};
const pass = (id, details = {}) => {
  assert.ok(!("id" in details) && !report.checks.some((check) => check.id === id));
  report.checks.push({ id, ...details });
  console.log("PASS", id, JSON.stringify(details));
};
let server,
  complete = false;
try {
  server = await workbench();
  await mcp.connect(transport);
  let sessionId, citation;
  for (const group of groups) {
    console.log("Checking", group);
    try {
      const { run } = await import("./live/" + group + ".mjs");
      const result = await run({ ...server, call, paper, pass, sessionId, citation, browserEnv });
      if (group === "orca") sessionId = result;
      if (group === "literature") citation = result;
    } catch (error) {
      report.failures.push(group);
      console.error("FAIL", group, error.message.slice(0, 420));
      process.exitCode = 1;
    }
  }
  complete = !report.failures.length;
} finally {
  try {
    await mcp.close();
  } finally {
    await server?.close();
  }
  report.finishedAt = new Date().toISOString();
  report.complete = complete;
  if (args.out) fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  if (
    complete &&
    !args.keep &&
    path.dirname(dir) === tmp &&
    /^pa-live-[a-f0-9-]{36}$/i.test(path.basename(dir)) &&
    fs.realpathSync(dir) === dir
  ) {
    fs.rmSync(dir, { recursive: true, maxRetries: 3, retryDelay: 250 });
  } else console.log("Private test workspace retained at", dir);
  console.log(report.checks.length + " checks passed, " + report.failures.length + " groups failed");
}
