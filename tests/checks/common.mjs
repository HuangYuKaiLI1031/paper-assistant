import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const basedir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.dirname(basedir);
if (
  !path.basename(rootDir).startsWith("pa-audit-") ||
  path.basename(basedir) !== "app" ||
  !fs.existsSync(path.join(rootDir, "fixtures"))
)
  throw Error("Run only on a disposable audit copy");
export const temp = fs.mkdtempSync(path.join(rootDir, "fixtures", "node-"));
export const app = basedir;
export const dir = (name) => {
  const d = path.join(temp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const home = dir("home");
Object.assign(process.env, {
  USERPROFILE: home,
  HOME: home,
  TEMP: dir("cache"),
  TMP: dir("cache"),
  TMPDIR: dir("cache"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
  GIT_AUTHOR_NAME: "Audit",
  GIT_AUTHOR_EMAIL: "audit@example.invalid",
  GIT_COMMITTER_NAME: "Audit",
  GIT_COMMITTER_EMAIL: "audit@example.invalid",
});
for (const key of Object.keys(process.env)) if (key.startsWith("ORCA_")) delete process.env[key];
process.env.ORCA_CLI_COMMAND = path.join(temp, "inactive");
fs.writeFileSync(process.env.ORCA_CLI_COMMAND, "offline");
if (path.resolve(os.homedir()) !== home) throw Error("isolation failed");
export function write(d, name, v) {
  const file = path.join(d, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, v);
  return file;
}
export function read(d, name) {
  return fs.readFileSync(path.join(d, name), "utf8");
}
export function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}
export function simple(body) {
  return "\\documentclass{article}\n\\begin{document}\n" + body + "\n\\end{document}\n";
}
const results = {};
export function log(key, val) {
  results[key] = val;
  console.log(key, JSON.stringify(val));
}
export function save(name) {
  fs.writeFileSync(path.join(app, name + ".json"), JSON.stringify(results, null, 2));
}
console.log("isolated:", temp);
