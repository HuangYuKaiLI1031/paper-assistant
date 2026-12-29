import { execFile } from "node:child_process";
import { existsSync, createWriteStream, openSync, closeSync, readSync, statSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ProxyAgent, fetch } from "undici";
import { AppError, publishNewFile } from "../lib/files.js";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

let cachedSystemProxy: string | null | undefined;
let cachedProxyAt = 0;
let dispatcherProxyUrl: string | null = null;

/**
 * Resolves standard environment proxy (`HTTPS_PROXY` / `HTTP_PROXY`) or, on Windows,
 * the user's configured OS system proxy (`HKCU\...\Internet Settings` `ProxyEnable` & `ProxyServer`)
 * with a 60-second TTL so toggling VPN/Clash never requires restarting the workbench.
 */
async function resolveSystemProxyUrl(): Promise<string | null> {
  if (cachedSystemProxy !== undefined && Date.now() - cachedProxyAt < 60_000) return cachedSystemProxy;

  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    "";
  if (envProxy.trim()) {
    cachedSystemProxy = envProxy.trim().startsWith("http") ? envProxy.trim() : `http://${envProxy.trim()}`;
    cachedProxyAt = Date.now();
    return cachedSystemProxy;
  }

  if (process.platform === "win32") {
    try {
      const { stdout } = await execFileAsync(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          "$r = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; if ($r -and $r.ProxyEnable -eq 1 -and $r.ProxyServer) { Write-Output $r.ProxyServer }",
        ],
        { timeout: 4_000, windowsHide: true },
      );
      const raw = stdout.trim();
      if (raw) {
        // Handle `http=127.0.0.1:7897;https=127.0.0.1:7897` or plain `127.0.0.1:7897`
        const httpsPart = raw
          .split(";")
          .find((p) => p.toLowerCase().startsWith("https="))
          ?.split("=")[1];
        const cleanHostPort = (httpsPart || raw.split(";")[0].replace(/^[a-z]+=/i, "")).trim();
        if (cleanHostPort) {
          cachedSystemProxy = cleanHostPort.startsWith("http") ? cleanHostPort : `http://${cleanHostPort}`;
          cachedProxyAt = Date.now();
          return cachedSystemProxy;
        }
      }
    } catch {
      // ignore
    }
  }

  cachedSystemProxy = null;
  cachedProxyAt = Date.now();
  return null;
}

let dispatcher: ProxyAgent | undefined;
const cache = new Map<string, { at: number; value: string }>();
const pending = new Map<string, Promise<string>>();
function useProxy(url: URL) {
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  return !bypass.some(
    (pattern) =>
      pattern === "*" ||
      url.host === pattern ||
      url.hostname === pattern ||
      (pattern.startsWith(".") && (url.hostname === pattern.slice(1) || url.hostname.endsWith(pattern))),
  );
}
let nextArxiv = 0;
async function respectLimit(host: string, signal: AbortSignal) {
  if (host !== "export.arxiv.org") return;
  const now = Date.now(),
    slot = Math.max(now, nextArxiv);
  nextArxiv = slot + 3100;
  if (slot > now) await delay(slot - now, undefined, { signal });
}
function retrySeconds(value: string | null, attempt: number) {
  if (value !== null && /^\d+(?:\.\d+)?$/.test(value)) return Number(value);
  const when = value && Date.parse(value);
  if (when && Number.isFinite(when)) return Math.max(0, (when - Date.now()) / 1000);
  return 2 ** attempt;
}
async function receive(
  raw: string,
  seconds: number,
  cap: number,
  take: (b: Buffer) => Promise<void>,
  signal?: AbortSignal,
) {
  const url = new URL(raw);
  if (!["https:", "http:"].includes(url.protocol)) throw new AppError(400, "只支持 HTTP 文献地址");
  const key = process.env.OPENALEX_API_KEY;
  if (url.hostname === "api.openalex.org" && key) url.searchParams.set("api_key", key);
  signal?.throwIfAborted();
  const proxy = useProxy(url) ? await resolveSystemProxyUrl() : null;
  if (proxy && (!dispatcher || dispatcherProxyUrl !== proxy)) {
    dispatcher = new ProxyAgent(proxy);
    dispatcherProxyUrl = proxy;
  }
  const timeout = AbortSignal.timeout(Math.max(1, seconds * 1000));
  const guard = signal ? AbortSignal.any([timeout, signal]) : timeout;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await respectLimit(url.hostname, guard);
      const res = await fetch(url, {
        dispatcher: proxy ? dispatcher : undefined,
        signal: guard,
        headers: {
          "user-agent":
            "PaperAssistant/0.2 (https://github.com/HuangYuKaiLI1031/paper-assistant; mailto:paper-assistant@users.noreply.github.com)",
        },
      });
      if (!res.ok) {
        await res.body?.cancel();
        const wait = retrySeconds(res.headers.get("retry-after"), attempt);
        if ([429, 502, 503, 504].includes(res.status) && attempt < 2 && wait < seconds) {
          await delay(wait * 1000, undefined, { signal: guard });
          continue;
        }
        throw new AppError(res.status === 429 ? 429 : 502, url.host + " 返回 HTTP " + res.status);
      }
      if (Number(res.headers.get("content-length")) > cap) {
        await res.body?.cancel();
        throw new AppError(413, "下载内容超出大小上限");
      }
      if (!res.body) throw new AppError(502, "文献服务没有返回内容");
      let seen = 0;
      for await (const data of res.body) {
        seen += data.length;
        if (seen > cap) throw new AppError(413, "下载内容超出大小上限");
        await take(Buffer.from(data));
      }
      return;
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (timeout.aborted) throw new AppError(504, "读取 " + url.host + " 超时");
      if (error instanceof AppError) throw error;
      throw new AppError(502, "连接 " + url.host + " 失败，请检查网络和代理");
    }
  }
}

export async function httpGetText(url: string, timeoutSec = 14, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  const pendingKey = timeoutSec + " " + url;
  if (!signal && pending.has(pendingKey)) return pending.get(pendingKey)!;
  const operation = (async () => {
    const chunks: Buffer[] = [];
    await receive(
      url,
      timeoutSec,
      12 * 1024 * 1024,
      async (chunk) => {
        chunks.push(chunk);
      },
      signal,
    );
    const text = Buffer.concat(chunks).toString("utf8");
    if (text.length && text.length < 256000) {
      if (cache.size >= 60) cache.delete(cache.keys().next().value!);
      cache.set(url, { at: Date.now(), value: text });
    }
    return text;
  })();
  if (!signal) pending.set(pendingKey, operation);
  try {
    return await operation;
  } finally {
    if (pending.get(pendingKey) === operation) pending.delete(pendingKey);
  }
}

export async function httpDownloadPdfFile(
  url: string,
  dest: string,
  timeoutSec = 18,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!/^https?:\/\//i.test(url) || existsSync(dest)) return false;
  const part = dest + "." + randomUUID() + ".part";
  const stream = createWriteStream(part, { flags: "wx", mode: 0o600 });
  const closed = finished(stream);
  closed.catch(() => {});
  try {
    await once(stream, "open");
    await receive(
      url,
      timeoutSec,
      64 * 1024 * 1024,
      async (chunk) => {
        if (stream.errored) throw stream.errored;
        if (!stream.write(chunk)) await once(stream, "drain");
      },
      signal,
    );
    stream.end();
    await closed;
    const size = statSync(part).size;
    if (size < 1024) return false;
    const startLen = Math.min(size, 1024);
    const tailLen = Math.min(size, 2048);
    const start = Buffer.alloc(startLen),
      tail = Buffer.alloc(tailLen);
    const fd = openSync(part, "r");
    try {
      readSync(fd, start, 0, startLen, 0);
      readSync(fd, tail, 0, tailLen, size - tailLen);
    } finally {
      closeSync(fd);
    }
    if (!start.toString("latin1").includes("%PDF-") || !tail.includes("%%EOF")) return false;
    await validatePdf(part, signal);
    signal?.throwIfAborted();
    publishNewFile(part, dest);
    return true;
  } catch (error) {
    if (signal?.aborted) signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    return false;
  } finally {
    stream.destroy();
    await closed.catch(() => {});
    if (existsSync(part)) unlinkSync(part);
  }
}

export async function validatePdf(file: string, signal?: AbortSignal) {
  try {
    const { stdout } = await execFileAsync("pdfinfo", [file], {
      timeout: 10000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      signal,
    });
    if (!/^Pages:\s*[1-9]\d*/m.test(stdout)) throw new Error("empty");
  } catch (err) {
    signal?.throwIfAborted();
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      throw new AppError(503, "请安装 pdfinfo 以验证 PDF 文件");
    throw new AppError(415, "PDF 无法解析或没有可读页面");
  }
}
