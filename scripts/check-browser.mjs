import fs from "node:fs";
import { parse } from "acorn";
import globals from "globals";
import { analyze } from "eslint-scope";

// The browser files share one ES module scope in order.json. Check against the same unit that is served.
const dir = new URL("../src/ui/browser/", import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, dir), "utf8");
const order = JSON.parse(read("order.json"));
const html = read("workbench.html");
const ids = [...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]);
const errors = [];
if (new Set(ids).size !== ids.length)
  errors.push("Duplicate HTML IDs " + ids.filter((id, i) => ids.indexOf(id) !== i).join(", "));
const sources = order.map((name) => ({ name, lines: read(name).split("\n") }));
const code = sources.flatMap((s) => s.lines).join("\n");
const sourceType = "module",
  ecmaVersion = 2024;
const ast = parse(code, { sourceType, ecmaVersion, locations: true, ranges: true });
const scope = analyze(ast, { sourceType, ecmaVersion });
function report(line, message) {
  for (const file of sources) {
    if (line <= file.lines.length) {
      errors.push(file.name + ":" + line + " " + message);
      return;
    }
    line -= file.lines.length;
  }
}
const names = { ...globals.browser, ...globals.builtin };
for (const { identifier } of scope.globalScope.through)
  if (!Object.hasOwn(names, identifier.name))
    report(identifier.loc.start.line, "Unknown variable " + identifier.name);
for (const m of code.matchAll(/(?<![\w$])\$\("([\w-]+)"\)/g)) {
  if (!ids.includes(m[1]) && !code.includes('id="' + m[1] + '"'))
    report(code.slice(0, m.index).split("\n").length, "Unknown element #" + m[1]);
}
if (errors.length) throw Error([...new Set(errors)].join("\n"));
console.log(order.length + " browser sources and " + ids.length + " HTML IDs checked.");
