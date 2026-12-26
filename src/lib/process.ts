import { spawn } from "node:child_process";
import path from "node:path";

export interface RunOptions {
  cwd: string;
  signal?: AbortSignal;
  timeout: number;
  maxBuffer: number;
}

/** Wait for close (including child output streams), even on abort. */
export function runTool(command: string, args: string[], options: RunOptions) {
  const { signal, cwd, maxBuffer, timeout } = options;
  signal?.throwIfAborted();
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const win = process.platform === "win32";
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      detached: !win,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let stopped = "",
      bytes = 0;
    let kill: Promise<void> | undefined;
    function stop(reason: string) {
      if (stopped || !child.pid || child.exitCode !== null) return;
      stopped = reason;
      if (win) {
        const proc = spawn(
          path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
          ["/T", "/F", "/PID", String(child.pid)],
          { windowsHide: true, stdio: "ignore" },
        );
        kill = new Promise<void>((done) => {
          proc.once("error", () => {
            child.kill();
            done();
          });
          proc.once("close", (code) => {
            if (code !== 0) child.kill();
            done();
          });
        });
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill();
        }
      }
    }
    const onAbort = () => stop("任务已取消");
    const timer = setTimeout(() => stop("命令执行超时"), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });
    const capture = (to: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBuffer) stop("命令输出超过上限");
      else to.push(chunk);
    };
    child.stdout.on("data", capture(out));
    child.stderr.on("data", capture(err));
    child.on("error", (error) => {
      stopped = error.message;
    });
    child.once("close", async (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (kill) await kill;
      const data = { stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
      if (stopped || code !== 0)
        reject(Object.assign(new Error(stopped || command + " 退出码 " + code), data));
      else resolve(data);
    });
  });
}
