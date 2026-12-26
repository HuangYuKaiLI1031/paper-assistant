import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { resolveOrcaCli } from "../../dist/ui/orcaAgent.js";

const exec = promisify(execFile);

export async function run({ api, pass }) {
  const bin = resolveOrcaCli();
  const { stdout } = await exec(bin, ["--version"], { windowsHide: true, timeout: 15000 });
  const { installed, sessions, modelsCatalog } = await api("agents?force=1");
  const agent = installed.find((a) => a.default)?.id;
  assert.ok(agent && modelsCatalog.length);
  pass("ORCA-CATALOG", {
    cli: stdout.trim().match(/\d+\.\d+\.\d+/)?.[0],
    agent,
    installed: installed.length,
    catalogs: modelsCatalog.length,
  });
  const payload = {
    text: "The blue square contains seven white circles.",
    context: "Synthetic figure for an integration test.",
    modelSpec: { agent, model: "auto", effort: "auto" },
  };
  const fresh = await api("ai/translate", payload);
  const sessionId = fresh.sessionId;
  assert.ok(sessionId && fresh.agent === agent && !fresh.cached);
  assert.ok(!sessions.some((s) => s.orcaSessionId === sessionId));
  assert.ok(/蓝/.test(fresh.translation) && /[七7]/.test(fresh.translation) && /圆/.test(fresh.translation));
  pass("ORCA-TRANSLATE", { newSession: true, nonemptyReply: true });
  const repeated = await api("ai/translate", payload);
  assert.ok(
    repeated.cached && repeated.sessionId === sessionId && repeated.translation === fresh.translation,
  );
  assert.equal(repeated.promptTokens + repeated.completionTokens, 0);
  pass("ORCA-CACHE", { newTokens: 0 });
  const marker = "PA-CHECK-" + randomUUID().slice(0, 8);
  const { receipt } = await api("agents/send", {
    sessionId,
    text: "Integration test only. Do not use tools or read files. Reply with just this marker " + marker,
  });
  const id = receipt.requestId ?? receipt.receipt?.requestId ?? receipt.id;
  assert.ok(typeof id === "string" && id);
  const { stdout: answer } = await exec(
    bin,
    ["agent", "wait", id, "--timeout", "90", "--environment", "local", "--json"],
    { windowsHide: true, timeout: 97000 },
  );
  const outcome = JSON.parse(answer).result;
  assert.ok(outcome.outcome === "success" && ["done", "completed"].includes(outcome.status ?? outcome.state));
  const chat = await api("agents/read?sessionId=" + encodeURIComponent(sessionId));
  assert.ok(chat.kind === "chat" && chat.orcaSessionId === sessionId);
  assert.equal(
    chat.entries.findLast((e) => e.role === "assistant" && e.kind === "message")?.text?.trim(),
    marker,
  );
  pass("ORCA-SEND-WAIT-READ", { matched: true });
  return sessionId;
}
