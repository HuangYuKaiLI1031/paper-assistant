import { readFileSync } from "node:fs";

const read = (name: string) => readFileSync(new URL("./browser/" + name, import.meta.url), "utf8");
export const buildId = read("build-id.txt");
const template = read("workbench.html");
export function renderWorkbenchHtml() {
  return template;
}
export const assets = new Map(
  ["workbench.css", "annotation.css", "workbench.js", "client.js"].map((name) => [
    "/ui/" + name,
    { type: (name.endsWith(".css") ? "text/css" : "text/javascript") + "; charset=utf-8", body: read(name) },
  ]),
);
