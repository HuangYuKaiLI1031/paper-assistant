# Paper Assistant Rules

When assisting with LaTeX academic papers, follow these strict rules:

1. **Never fabricate citations or data**:
   - Every `\cite{...}` key must correspond to a real entry in the project's `.bib` file.
   - When adding a new reference, always verify it via `search_arxiv` (or another verified source) before writing BibTeX.
   - Never alter experimental numbers, metrics, p-values, or ablation results unless the user explicitly provides updated data.
2. **Preserve LaTeX structure and anchors**:
   - Keep all `\label{...}`, `\ref{...}`, `\eqref{...}`, `\cite{...}`, and custom macros intact when polishing prose.
   - Avoid introducing unescaped special characters (`%`, `&`, `_`, `#`, `$`) in plain text.
3. **Verify compilation**:
   - After non-trivial edits to `.tex` files, run `compile_latex` to confirm the document still compiles cleanly without new errors.
