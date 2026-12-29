# Paper Assistant Workspace Rules

Enforce these invariants when working in this paper directory (load specialized skills lazily on demand—never inline unused skill guides):

1. **Scientific Facts & Attribution**: Never fabricate metrics, `p`-values, CIs, sample sizes (`n`), or citations. Preserve exact entity-to-number bindings, `\cite{...}` attribution, units (`ms`/`s`, `%`, `μm`), minus signs (`-`/`−`), inequalities (`<`/`>`), negation polarity, and subpanel suffixes (`Fig. 1a` vs `1b`).
2. **References, Notices & Evidence Depth**: Every `\cite{...}` must exist in `.bib` and resolve to a verified work. Separate retraction/erratum/concern notices from DOI resolution, and never claim page/table/figure-level support when only an abstract was read.
3. **LaTeX & Typography Hygiene**: Keep `\label`, `\ref`, `\eqref`, `\cite`, `\cref`, math delimiters, and custom macros intact; escape plain-text `%`, `&`, `_`, `#`, `$`; use non-breaking ties (`Fig.~\ref{}`, `Table~\ref{}`); preserve first-use acronym expansions and Chinese GB/T 7714 tags (`[J]`, `[C]`, `[D]`).
4. **Deliverable Build State**: After `.tex`/`.bib` edits, run `compile_latex` and verify **both** `success: true` **and** `deliverable !== false` (`missingCharacters.count === 0`). If compilation fails, state clearly that `.tex` is saved while any `previousPdfPath` is stale.
5. **Venue Policy, Code/Data Lineage & Backups**: Respect bound venue/stage/blind-review rules without inventing unverified page limits; treat raw data pools (`.csv`/`.tsv`/`.xlsx`) as read-only inputs; back up overwritten paper figures/tables (`tmp/backups/`) when syncing from linked `codeDir` or scripts; never auto-submit external publisher replies.
