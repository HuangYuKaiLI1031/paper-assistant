import { cpSync, existsSync, mkdirSync, renameSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const skillsSrcDir = path.join(repoRoot, "skills");
const distEntry = path.join(repoRoot, "dist", "index.js").replace(/\\/g, "/");

const globalAgentsSkillsDir = path.join(os.homedir(), ".agents", "skills");

const skillNames = [
  "paper-ideation",
  "latex-polish",
  "latex-build-fix",
  "paper-team",
  "paper-review",
  "paper-style-distill",
  "illustrator-figure",
];

const overwrite = process.argv.includes("--overwrite");
const dryRun = process.argv.includes("--dry-run");
const backupDir = path.join(os.homedir(), ".paper-assistant", "backups", "skills-" + Date.now());
const plan = skillNames.map((name) => {
  const src = path.join(skillsSrcDir, name),
    dest = path.join(globalAgentsSkillsDir, name);
  if (!existsSync(path.join(src, "SKILL.md"))) throw new Error("Missing skill " + name);
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && overwrite) throw new Error("Refusing to replace linked skill " + name);
  return { name, src, dest, action: !existing ? "install" : overwrite ? "backup and replace" : "keep local" };
});
for (const { name, action } of plan) console.log("[" + action + "] " + name);
if (dryRun) process.exit(0);
mkdirSync(globalAgentsSkillsDir, { recursive: true });
for (const { name, src, dest, action } of plan) {
  if (action === "keep local") continue;
  const stage = path.join(globalAgentsSkillsDir, ".pa-" + name + "-" + process.pid + "-" + Date.now());
  cpSync(src, stage, { recursive: true, force: false, errorOnExist: true });
  const backup = path.join(backupDir, name);
  if (action === "backup and replace") {
    mkdirSync(backupDir, { recursive: true });
    renameSync(dest, backup);
    console.log("Backup " + backup);
  }
  try {
    if (existsSync(dest)) throw new Error("Skill destination changed: " + name);
    renameSync(stage, dest);
  } catch (err) {
    if (existsSync(backup) && !existsSync(dest)) renameSync(backup, dest);
    throw err;
  }
}
console.log("Existing skills are kept by default. Use --overwrite to back them up and replace them.");
console.log("Optional workspace guidance is in rules/AGENTS.md and is never installed globally.");
console.log("\n--- Cross-Agent MCP Server Config ---");
console.log("Add the following entry to your agent's MCP config (Orca / Claude / Codex / Gemini):\n");
console.log(
  JSON.stringify(
    {
      mcpServers: {
        "paper-assistant": {
          command: "node",
          args: [distEntry],
        },
      },
    },
    null,
    2,
  ),
);

if (!existsSync(path.join(repoRoot, "dist", "index.js"))) {
  console.warn('\n[warn] dist/index.js not found yet. Run "npm run build" before using the MCP server.');
}
