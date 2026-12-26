import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const browser = path.join(root, "src", "ui", "browser");
const output = path.join(root, "dist", "ui", "browser");
const stamp = path.join(output, "build-id.txt");
const compiler = path.join(root, "node_modules", "typescript", "bin", "tsc");
export function fingerprint() {
  const hash = createHash("sha256");
  const files = [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "scripts/build.mjs",
    "scripts/check-browser.mjs",
  ];
  for (const entry of readdirSync(path.join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) files.push(path.relative(root, path.join(entry.parentPath, entry.name)));
  }
  for (const f of files.sort())
    hash
      .update(f)
      .update("\0")
      .update(readFileSync(path.join(root, f)))
      .update("\0");
  return hash.digest("hex");
}
export function build(onlyIfChanged = false) {
  const id = fingerprint();
  for (const pkg of Object.keys(JSON.parse(readFileSync(path.join(root, "package.json"))).dependencies)) {
    if (!existsSync(path.join(root, "node_modules", pkg, "package.json")))
      throw Error("Missing " + pkg + ". Run npm ci first.");
  }
  if (
    onlyIfChanged &&
    existsSync(stamp) &&
    readFileSync(stamp, "utf8") === id &&
    [
      "server.js",
      "browser/workbench.js",
      "browser/client.js",
      "browser/workbench.html",
      "browser/workbench.css",
      "browser/annotation.css",
    ].every((f) => existsSync(path.resolve(output, "..", f)))
  )
    return id;
  if (!existsSync(compiler)) throw Error("Install development dependencies with npm ci before building.");
  const run = (...args) =>
    execFileSync(process.execPath, args, {
      cwd: root,
      stdio: onlyIfChanged ? ["ignore", 2, 2] : "inherit",
      windowsHide: true,
    });
  run("scripts/check-browser.mjs");
  run(compiler, "--noEmitOnError");
  mkdirSync(output, { recursive: true });
  const order = JSON.parse(readFileSync(path.join(browser, "order.json")));
  if (
    new Set(order).size !== order.length ||
    readdirSync(browser).some((f) => f.endsWith(".js") && !order.includes(f))
  )
    throw Error("Update src/ui/browser/order.json");
  const js = order.map((f) => "\n// " + f + "\n" + readFileSync(path.join(browser, f), "utf8")).join("\n");
  const target = path.join(output, "workbench.js");
  writeFileSync(target, js);
  run("--check", target);
  for (const name of ["workbench.css", "annotation.css", "workbench.html"])
    copyFileSync(path.join(browser, name), path.join(output, name));
  writeFileSync(stamp, id);
  return id;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
