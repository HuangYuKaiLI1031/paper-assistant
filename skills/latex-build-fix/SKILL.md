---
name: latex-build-fix
description: >-
  Compile a LaTeX paper via compile_latex, diagnose build errors, missing
  CJK/Unicode glyphs, or undefined references, apply minimal fixes, and verify a
  deliverable PDF.
---

# LaTeX Build & Fix Workflow

1. **Compile**: Run `compile_latex` on the entry `.tex` (default `engine: "xelatex"`, `useLatexmk: true`; use `"pdflatex"` or `"lualatex"` when required by venue class files).
2. **Enforce Deliverable Gate (`success` + `deliverable`)**:
   - Clean build requires **both** `success === true` **and** `deliverable !== false` (`!missingCharacters || missingCharacters.count === 0`).
   - If `success: false`, `pdfPath` is `null`; explicitly warn that any `previousPdfPath` is stale and does not reflect broken `.tex` edits.
   - If `deliverable === false`, inspect `missingCharacters` (`glyphs`, `fonts`, `hasCjk`, `suggestion`) and configure `xelatex`/`lualatex` + `ctex` or installed Unicode/CJK fonts (note: `acmart` preloads `newtxmath` `\Bbbk`, so omit `amssymb` on `acmart`).
3. **Minimal Targeted Fix**:
   - Fix `errors` (`file:line`) first, then high-impact `warnings` (undefined `\cite`/`\ref`, duplicate `\label`, package clashes, severe `Overfull \hbox`). Never alter scientific numbers, citations, or unrelated prose.
4. **Re-Verify**: Re-run `compile_latex` until `success === true` and `deliverable !== false`; report `pdfPath`, `sourceVersion`, and any remaining layout warnings.
