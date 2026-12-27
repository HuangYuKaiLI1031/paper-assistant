import { app, dir, write, simple, save, log } from "./common.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import fs from "node:fs";

const project = dir("app");
const client = new Client({ name: "fixture-tests", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve(app, "dist/index.js")],
  cwd: project,
  env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1" },
  stderr: "pipe",
});
try {
  await client.connect(transport);
  const schema = (await client.listTools()).tools;
  const texFile = write(project, "main.tex", simple("MCP local check"));
  const call = async (name, args) => client.callTool({ name, arguments: args });
  const good = await call("compile_latex", {
    texFile,
    engine: "pdflatex",
    useLatexmk: false,
  });
  const unknown = await call("compile_latex", {
    texFile,
    engine: "pdflatex",
    useLatexmk: false,
    extraClientField: true,
  });
  const badType = await call("compile_latex", { texFile: 123 });
  const noFile = await call("compile_latex", {});
  const badMax = await call("search_arxiv", { query: "fixture", maxResults: 21 });
  const bad = await call("compile_latex", { texFile, engine: "bad_value" });
  const none = await call("compile_latex", {
    texFile: path.join(project, "missing.tex"),
  });
  const empty = await call("latex_diff", {});
  const out = path.join(project, "redblue.tex");
  const diff = await call("latex_diff", {
    oldTexFile: texFile,
    newTexFile: write(project, "second.tex", simple("Another local check")),
    outputTexFile: out,
  });
  const harmonizeProps = schema.find((t) => t.name === "illustrator_harmonize_style")?.inputSchema.properties;
  const rec = {
    tools: schema.map((x) => x.name),
    strictTypes: badType.isError && noFile.isError && badMax.isError,
    compatible: !unknown.isError && JSON.parse(unknown.content[0].text).success,
    bounded: schema.find((t) => t.name === "search_arxiv")?.inputSchema.properties.maxResults.maximum === 20,
    colorLockSchema: Boolean(harmonizeProps?.lockedColors && harmonizeProps?.lockedSeriesNames),
    compiled: JSON.parse(good.content[0].text).success,
    invalidRejected: !!bad.isError,
    missingRejected: !!none.isError,
    emptyRejected: !!empty.isError,
    diff: fs.existsSync(out) && !diff.isError,
  };
  log("app", rec);
} finally {
  await client.close();
}

save("mcp-results");
