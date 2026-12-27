# Paper Assistant Rules

When assisting with academic manuscripts in this paper directory, enforce these invariants:

1. **Protect scientific facts and attribution**:
   - Never fabricate experimental numbers, metrics, confidence intervals, p-values, sample sizes, or citations.
   - When polishing or restructuring prose, preserve exact entity-to-number bindings (e.g., which method achieved which score), `\cite{...}`-to-claim attribution, measurement units (`ms` vs `s`, `%`, `μm`), minus signs (`-` / `−`), inequality directions (`<`, `\le`, `>`), negation polarity, and subfigure suffixes (`Fig. 1a` vs `1b`) unless the author explicitly supplies updated data.
2. **Separate bibliographic existence, publication notices, and claim evidence**:
   - Every `\cite{...}` key must exist in the project's `.bib` file and resolve to a verified work (via `search_arxiv`, DOI/CrossRef/OpenAlex metadata, or the project's `corpora/`).
   - Treat retraction, erratum, and expression-of-concern notices separately from metadata lookup—never mark a retracted work as clean solely because its DOI resolves.
   - Do not claim a specific page, table, or figure of a reference supports a sentence when only its abstract was inspected.
3. **Preserve LaTeX anchors, macros, and language conventions**:
   - Keep all `\label{...}`, `\ref{...}`, `\eqref{...}`, `\cite{...}`, `\cref{...}`, math environments, balanced braces, and custom macros intact.
   - Escape `%`, `&`, `_`, `#`, `$` in plain text; do not duplicate preamble packages (`booktabs`, `graphicx`) or table labels.
   - Check acronym expansion on first use across main text and captions. In Chinese manuscripts, preserve fullwidth/halfwidth punctuation discipline, standard domain terms, and GB/T 7714 bibliography tags (`[J]`, `[C]`, `[D]`).
4. **Require deliverable compilation and honest build state**:
   - After non-trivial `.tex` or `.bib` edits, run `compile_latex` and verify **both** `success: true` **and** `deliverable !== false` (`!missingCharacters || missingCharacters.count === 0`, catching silent CJK/Unicode missing glyphs).
   - If `compile_latex` fails (`success: false`), clearly state that disk `.tex` edits are saved while any `previousPdfPath` is stale—never report an old PDF as newly updated.
5. **Honor venue stage, blind-review policy, and data/script safety**:
   - Evaluate length, abstract, and material rules against the bound venue, edition, submission stage (`initial`, `discussion`, `revision`, `camera_ready`), and article type; never enforce unverified page guesses as hard limits.
   - Follow double-blind vs single-blind policy accurately, and draft LLM/AI-use disclosures truthfully without silently altering manuscript prose.
   - Treat raw data tables (`.csv`, `.tsv`, `.xlsx`) as read-only inputs, preview scope before modifying linked scripts, and never send automated external replies to publishers or submission portals.
