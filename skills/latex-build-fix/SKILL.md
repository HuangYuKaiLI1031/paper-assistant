---
name: latex-build-fix
description: >-
  Compile a LaTeX paper using the compile_latex MCP tool, diagnose build errors or
  warnings, apply minimal targeted fixes, and re-verify until the PDF builds cleanly.
---

# LaTeX Build & Fix Workflow

1. **Compile**: Call `compile_latex` on the main `.tex` file (default engine `xelatex`, `useLatexmk: true`; switch to `pdflatex` if the template requires it).
2. **Diagnose**:
   - Inspect `errors` first (file + line number).
   - Common issues: unescaped `_`/`&`/`%`, missing `\end{...}`, undefined control sequence (missing package), or missing `.bib` key.
3. **Fix minimally**: Edit only the offending lines; avoid reformatting unrelated sections.
4. **Re-verify**: Run `compile_latex` again until `success: true` and report the generated `pdfPath` plus any remaining high-priority warnings (e.g., undefined citations or severe `Overfull \hbox`).
