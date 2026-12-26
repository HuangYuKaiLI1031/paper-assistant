---
name: latex-polish
description: >-
  Polish and improve academic writing in LaTeX (.tex) files while strictly preserving
  citations, cross-references, math equations, and experimental data.
---

# LaTeX Academic Polishing Workflow

1. **Read context first**: Inspect the target `.tex` section and surrounding paragraphs to match the paper's notation, tense, and venue style (e.g., IEEE, ACM, NeurIPS, Chinese thesis).
2. **Preserve all structural anchors**:
   - Do NOT rename or drop `\label{}`, `\ref{}`, `\eqref{}`, `\cite{}`, `\cref{}`, or custom commands.
   - Do NOT modify numbers, formulas, or experimental claims.
3. **Improve academic prose**:
   - Tighten wordy sentences, improve logical flow and topic sentences, and replace informal phrasing with precise academic English (or formal academic Chinese).
   - Keep LaTeX line wrapping clean (one sentence per line is preferred for clean git diffs).
4. **Verify**:
   - Run `compile_latex` on the main `.tex` file to ensure no syntax errors were introduced.
   - If the user wants a visual comparison, offer to run `latex_diff` against the previous version.
