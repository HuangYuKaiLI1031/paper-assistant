import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { build, root } from "./build.mjs";

process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

const { values } = parseArgs({
  options: {
    dir: { type: "string" },
    port: { type: "string", default: "4321" },
    "no-open": { type: "boolean" },
  },
});
const port = Number(values.port);
const address = "http://127.0.0.1:" + port;
const folder = values.dir ? path.resolve(values.dir) : "";
const logDir = path.join(os.homedir(), ".paper-assistant", "logs");
const log = path.join(logDir, "server-" + port + ".log");

function localRequest(urlPath, { method = "GET", headers = {}, body, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? Buffer.from(body, "utf8") : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        agent: false,
        headers: payload ? { ...headers, "Content-Length": String(payload.byteLength) } : headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode || 0,
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            text,
            json() {
              try {
                return JSON.parse(text);
              } catch {
                return null;
              }
            },
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function isConnRefusedOrReset(err) {
  const codes = new Set(["ECONNREFUSED", "ECONNRESET", "EPIPE"]);
  if (!err || typeof err !== "object") return false;
  if (codes.has(err.code) || codes.has(err.cause?.code)) return true;
  const sub = err.errors || err.cause?.errors;
  return Array.isArray(sub) && sub.some((e) => e && codes.has(e.code));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function probe(id, allowUpgradeRestart = false) {
  let res;
  try {
    res = await localRequest("/health", { timeoutMs: 3800 });
  } catch (e) {
    if (isConnRefusedOrReset(e)) return false;
    throw Error("端口无响应，请检查服务状态或用 --port 指定空闲端口。");
  }
  const info = res.json();
  if (!res.ok || info?.service !== "paper-assistant" || info?.version !== 2)
    throw Error("端口已被其他服务占用，请用 --port 指定空闲端口。");
  if (info.buildId !== id) {
    if (allowUpgradeRestart && info.idle === true && Number.isInteger(info.pid) && info.pid > 0) {
      try {
        process.kill(info.pid);
        for (let w = 0; w < 30; w++) {
          await delay(120);
          if (!isPidAlive(info.pid)) {
            await delay(150);
            return false;
          }
          try {
            await localRequest("/health", { timeoutMs: 1200 });
          } catch (err) {
            if (isConnRefusedOrReset(err)) return false;
          }
        }
      } catch {}
    }
    throw Error("此端口正在运行旧版工作台。请先保存并关闭旧服务，再重新启动。");
  }
  return true;
}

async function launch() {
  mkdirSync(logDir, { recursive: true });
  const fd = openSync(log, "a", 0o600);
  try {
    const args = [path.join(root, "dist", "ui", "server.js"), "--port", String(port)];
    if (folder) args.push("--dir", folder);
    const child = spawn(process.execPath, args, {
      cwd: root,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    child.unref();
    child.once("error", (e) => console.error(e.message));
    return child;
  } finally {
    closeSync(fd);
  }
}

async function selectDirectory() {
  if (!folder) return address;
  const get = async (urlPath, init = {}) => {
    const res = await localRequest(urlPath, { ...init, timeoutMs: 8000 });
    if (!res.ok) throw Error("工作区载入失败，请检查 " + log);
    return res;
  };
  const page = (await get("/")).text;
  const token = page.match(/name="pa-token" content="([^"]+)"/)?.[1];
  if (!token) throw Error("启动会话无效");
  const headers = { "x-pa-token": token };
  const store = (await get("/api/workspaces", { headers })).json();
  let ws = store?.workspaces?.find((w) => path.relative(folder, w.paperDir) === "");
  if (!ws) {
    const current = store?.workspaces?.find((w) => w.id === store.activeId);
    const res = await get("/api/workspaces/save", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "x-pa-workspace": current.id,
        "x-pa-binding": current.binding,
      },
      body: JSON.stringify({ name: path.basename(folder), paperDir: folder }),
    });
    ws = res.json()?.workspace;
  }
  if (!ws || path.relative(folder, ws.paperDir) !== "") throw Error("未能确认指定目录，已停止打开页面。");
  return address + "/?workspace=" + encodeURIComponent(ws.id);
}

function openBrowser(url) {
  const [exe, args] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  const child = spawn(exe, args, { detached: true, windowsHide: true, stdio: "ignore" });
  child.once("error", () => console.error("浏览器未打开，请手动访问 " + url));
  child.unref();
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 24) throw Error("请安装 Node.js 24 或更新版本");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("端口必须在 1–65535 之间");
  if (folder && !statSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw Error("论文目录不存在 " + folder);
  if (!values["no-open"]) {
    process.stderr.write("[Paper Assistant] Checking build and local workbench service...\n");
  }
  const id = build(true);
  if (!(await probe(id, true))) {
    const child = await launch();
    const deadline = Date.now() + 35000;
    while (true) {
      await delay(200);
      if (await probe(id)) break;
      if (child.exitCode !== null) {
        // Another concurrent launch may have just bound the port cleanly; re-probe once before failing.
        await delay(250);
        if (await probe(id)) break;
        throw Error("启动未完成，请检查 " + log);
      }
      if (Date.now() >= deadline) {
        throw Error("启动未完成，请检查 " + log);
      }
    }
  }
  const url = await selectDirectory();
  console.log(url);
  if (!values["no-open"]) openBrowser(url);
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
