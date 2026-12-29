/**
 * Black-box checks for Paper Assistant. Uses a throwaway build and sample documents.
 * Run from a project checkout with local dependencies already installed.
 * No automatic installation, no real agent sessions, and no external data are needed.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evaluate } from "./checks/expectations.mjs";

const { values: args } = parseArgs({
  options: {
    project: { type: "string", default: process.cwd() },
    tex: { type: "boolean" },
    templates: { type: "boolean" },
    "cvpr-style": { type: "string" },
    ui: { type: "boolean" },
    out: { type: "string" },
    verbose: { type: "boolean" },
    strict: { type: "boolean" },
    help: { type: "boolean" },
  },
});
if (args.help) {
  console.log(
    "node run.mjs [--project <path>] [--tex] [--ui] [--templates] [--cvpr-style <ieeenat_fullname.bst>] [--out <new.json>] [--strict] [--verbose]",
  );
  process.exit(0);
}
const project = fs.realpathSync(args.project),
  from = path.dirname(fileURLToPath(import.meta.url));
if (Number(process.versions.node.split(".")[0]) < 24)
  throw Error("Use Node.js 24 or later for these audit checks.");
const pkg = JSON.parse(fs.readFileSync(path.join(project, "package.json"), "utf8"));
if (
  pkg.name !== "paper-assistant" ||
  !fs.existsSync(path.join(project, "node_modules", "typescript", "bin", "tsc"))
)
  throw Error("Select the paper-assistant checkout with local dependencies already installed.");
if (args["cvpr-style"]) {
  const f = args["cvpr-style"];
  const st = fs.lstatSync(f);
  if (!args.templates || !st.isFile() || path.basename(f) !== "ieeenat_fullname.bst" || st.size > 1024 * 1024)
    throw Error("--cvpr-style requires --templates and a local ieeenat_fullname.bst");
}
if (args.out && fs.existsSync(args.out)) throw Error("Output file already exists. Choose a new file.");
const osTemp = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(osTemp, "pa-audit-"));
const app = path.join(temp, "app"),
  home = path.join(temp, "home");
const env = { ...process.env };
for (const key of Object.keys(env))
  if (/^(?:ORCA_|GIT_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)) delete env[key];
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
  NO_PROXY: "127.0.0.1,localhost",
  NO_COLOR: "1",
});
const evidence = {
  system: {
    node: process.version,
    platform: process.platform,
    package: pkg.version,
  },
  observations: {},
  skipped: [],
};
function execute(program, cmdArgs, limit = 140000) {
  const childEnv = { ...env };
  // Keep native path discovery for the isolated Playwright profile. The Python fixture
  // sets HOME and USERPROFILE on the workbench process itself and asserts isolation.
  if (program !== process.execPath)
    for (const k of ["HOME", "USERPROFILE"]) {
      if (process.env[k] !== undefined) childEnv[k] = process.env[k];
      else delete childEnv[k];
    }
  const r = spawnSync(program, cmdArgs, {
    windowsHide: true,
    encoding: "utf8",
    cwd: app,
    env: childEnv,
    timeout: limit,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error || r.status !== 0)
    throw Error(
      String(r.error || "Failed: " + cmdArgs.join(" ")) +
        "\n" +
        (r.stderr || "").slice(-2500) +
        "\n" +
        (r.stdout || "").slice(-900),
    );
  if (args.verbose) console.log(r.stdout);
}
function run(script, group, outfile = group + "-results.json") {
  console.log("Checking " + group + "...");
  fs.copyFileSync(path.join(from, "checks", script), path.join(app, script));
  if (script.endsWith(".py")) {
    const launcher = process.platform === "win32" ? "py" : "python3";
    execute(launcher, [
      ...(launcher === "py" ? ["-3.13"] : []),
      "-X",
      "utf8",
      script,
      ...(group === "ui-more" ? ["--more"] : group === "ui-live" ? ["--live"] : []),
    ]);
  } else if (group === "unit") execute(process.execPath, ["--test", "--test-reporter=spec", script]);
  else execute(process.execPath, [script], group === "templates" ? 600000 : 140000);
  const data = JSON.parse(fs.readFileSync(path.join(app, outfile), "utf8"));
  evidence.observations[group] = script.endsWith(".py") ? { ...data.tests, errors: data.errors } : data;
}
try {
  for (const folder of [app, home, path.join(temp, "fixtures")]) fs.mkdirSync(folder);
  for (const entry of [
    "src",
    "skills",
    "scripts",
    "tsconfig.json",
    "package.json",
    "package-lock.json",
    "node_modules",
    "start-workbench.bat",
  ]) {
    const src = path.join(project, entry);
    const dst = path.join(app, entry);
    if (entry === "node_modules") {
      try {
        fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
        continue;
      } catch {
        // Fallback to full copy if junctions/symlinks are restricted
      }
    }
    fs.cpSync(src, dst, {
      recursive: true,
      filter: (f) => !fs.lstatSync(f).isSymbolicLink(),
    });
  }
  // Include the distributed settings, excluding private workspace bindings and local documents.
  fs.mkdirSync(path.join(app, "config"));
  for (const file of ["global-settings.json", "journals-catalog.json"]) {
    const src = path.join(project, "config", file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(app, "config", file));
  }
  fs.copyFileSync(path.join(from, "checks", "common.mjs"), path.join(app, "common.mjs"));
  console.log("Compiling the disposable copy...");
  execute(process.execPath, ["scripts/build.mjs"]);
  run("unit.mjs", "unit");
  run("extended.mjs", "extended");
  run("academia.mjs", "academic");
  run("http-test.mjs", "http");
  run("sched.mjs", "sched");
  run("figure.mjs", "figure");
  run("grouped.mjs", "grouped");
  run("domain-venues.mjs", "domain-venues");
  run("suggestion-alignment.mjs", "suggestion-alignment");
  run("review-context.mjs", "review-context");
  run("pdf-reading-order.mjs", "pdf-reading-order");
  run("pdf-source.mjs", "pdf-source");
  run("journal-matching.mjs", "journal-matching");
  run("journal-study.mjs", "journal-study");
  run("p2.mjs", "p2");
  if (args.tex) {
    run("lifecycle.mjs", "lifecycle");
    run("tex-git.mjs", "tex");
    run("other.mjs", "more");
    run("mcp-check.mjs", "mcp");
  } else evidence.skipped.push("TeX, PDF, Git revision comparisons, install and MCP checks");
  if (args.ui) {
    run("workbench_ui.py", "ui");
    run("workbench_ui.py", "ui-more");
    if (args.tex) run("workbench_ui.py", "ui-live");
  } else evidence.skipped.push("UI and editor performance checks");
  if (args.templates) {
    if (args["cvpr-style"]) fs.copyFileSync(args["cvpr-style"], path.join(app, "test-input.bst"));
    run("templates.mjs", "templates");
    const { control, ...venues } = evidence.observations.templates;
    const rows = Object.values(venues);
    const complete = [
      "Alice Example",
      "Bob Example",
      "AuditCampus",
      "AuditAbstract",
      "AuditKeywords",
      "AuditTitle",
      "AuditBody",
    ];
    console.log(
      "Template comparison: control compiled " +
        control.compiled +
        ", outputs compiled " +
        rows.filter((v) => v.compiled).length +
        "/" +
        rows.length +
        ", retaining all seven source markers " +
        rows.filter((v) => complete.every((tag) => v.sourceTags[tag])).length +
        "/" +
        rows.length,
    );
  } else evidence.skipped.push("Optional template comparison");
  evidence.checks = evaluate(evidence.observations);
  const problems = evidence.checks.filter((c) => !c.pass);
  for (const c of evidence.checks) console.log((c.pass ? "PASS " : "CHECK ") + c.id + "  " + c.expect);
  console.log([evidence.checks.length + " assertions", problems.length + " requiring review"].join(", "));
  for (const msg of evidence.skipped) console.log("Skipped " + msg);
  if (args.out)
    fs.writeFileSync(path.resolve(args.out), JSON.stringify(evidence, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
    });
  if (args.strict && problems.length) process.exitCode = 1;
} finally {
  const resolved = fs.realpathSync(temp);
  if (
    path.dirname(resolved) !== osTemp ||
    !path.basename(resolved).startsWith("pa-audit-") ||
    resolved !== temp
  )
    throw Error("Unexpected temporary path, cleaning skipped.");
  fs.rmSync(resolved, {
    recursive: true,
    force: false,
    maxRetries: 4,
    retryDelay: 300,
  });
}
