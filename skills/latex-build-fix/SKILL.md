---
name: latex-build-fix
description: >-
  Compile a LaTeX paper using the compile_latex MCP tool, diagnose build errors,
  missing CJK/Unicode glyphs, or high-impact warnings, apply minimal targeted
  fixes, and re-verify until a deliverable PDF builds cleanly.
---

# LaTeX Build & Fix Workflow

1. **Compile**: Call `compile_latex` on the entry `.tex` file (default `engine: "xelatex"`, `useLatexmk: true`; switch to `"pdflatex"` or `"lualatex"` when required by the venue template).
2. **Check both `success` and `deliverable`**:
   - A build is clean **only** when `success === true` **and** `deliverable !== false` (`!missingCharacters || missingCharacters.count === 0`).
   - **Failed build (`success: false`)**: `pdfPath` is `null`; if `previousPdfPath` exists, explicitly inform the author that it is an older stale PDF and does not reflect unsaved/broken `.tex` changes.
   - **Silent missing glyphs (`deliverable === false` or `missingCharacters.count > 0`)**: Inspect `missingCharacters.glyphs`, `fonts`, `hasCjk`, and `suggestion`. For CJK missing characters, switch to `xelatex` / `lualatex` and configure `ctex` or an explicit installed CJK/Unicode math font instead of leaving blank characters in the PDF.
3. **Diagnose & Fix Minimally**:
   - Inspect `errors` first (exact file + line), then high-priority `warnings` (undefined citations/references, duplicate `\label{...}`, duplicate package options such as `booktabs` / `graphicx`, or severe `Overfull \hbox`).
   - Edit only the offending lines or preamble declarations; never alter experimental numbers, citations, or unrelated prose.
4. **Re-verify**: Re-run `compile_latex` until `success === true` and `deliverable !== false`, then report `pdfPath`, `sourceVersion`, and any remaining layout warnings requiring author judgment.
