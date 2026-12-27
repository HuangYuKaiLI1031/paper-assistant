---
name: latex-polish
description: >-
  Polish and improve academic writing in LaTeX (.tex) files using reader-expectation
  and Context-Content-Conclusion principles, project/corpus style guides, strict
  scientific fact verification, and deliverable LaTeX compilation checks.
---

# LaTeX Academic Polishing Workflow

## 1. Load Manuscript & Venue Style Context First

1. Read the target `.tex` passage and surrounding paragraphs to match mathematical notation, macro definitions, voice, and tense.
2. Check project-local style sources when present in the paper directory:
   - `.paper-assistant/project-config.json`: target venue (`targetJournalId`), submission stage (`initial` / `discussion` / `revision` / `camera_ready`), article type, English variant (US/UK), and in-sentence figure/equation conventions (`Fig. 1` vs `Figure 1`, `Eq. (1)`).
   - `.paper-assistant/STYLE_GUIDE.md` and `corpora/profiles/journal-profile.json` / `domain-profile.json`: empirical section move patterns, caption conventions, and locked domain terminology distilled from reference papers. Apply writing craft only—never import claims, datasets, or numbers from reference papers.

## 2. Apply Grounded Academic Writing Principles

- **Reader-Expectation Placement (Gopen & Swan)**: Put familiar link-back context in the **topic position** (sentence opening) and new, high-emphasis findings in the **stress position** (sentence end). Keep grammatical subjects concrete and close to their main verbs.
- **Context–Content–Conclusion Flow (Mensh & Kording)**: Ensure each paragraph establishes purpose/context, presents concrete mechanism or evidence, and closes with a calibrated takeaway—removing empty throat-clearing (`It is worth noting that`, `As we all know`) and unquantified hype (`novel`, `prove` -> `demonstrate`, `indicate`, `reduce error by X`).
- **Section-Specific Discipline**:
  - *Abstract & Introduction*: State the concrete bottleneck and contribution boundaries clearly without overclaiming beyond tested conditions.
  - *Methods*: Keep procedural verbs, parameter definitions, and reproducibility conditions unambiguous.
  - *Results & Captions*: Lead with the finding supported by the figure/table pointer; keep past tense for completed experimental runs and present tense for visual pointers (`Fig. 2 shows...`) and invariants.
- **Acronyms, Chinese Conventions & Diff Hygiene**:
  - Preserve first-use acronym definitions (`Full Term (ACR)`) and verify captions remain self-contained.
  - For Chinese manuscripts, preserve fullwidth Chinese punctuation, English/numeric spacing conventions, and GB/T 7714 bibliography markers (`[J]`, `[C]`, `[D]`).
  - Prefer one sentence per line in `.tex` files for clean Git and `latex_diff` review.

## 3. Pre-Write Scientific Fact & Anchor Verification

Before writing changes to disk, verify every modified sentence against the original `.tex` on all eight checks:

1. **Entity–Value Attribution**: Every number, metric, `p`-value, and sample size remains bound to the exact same method, dataset, and condition (no `A=91, B=83` -> `A=83, B=91` swaps).
2. **Citation Attribution**: Every `\cite{...}` stays attached to the exact claim or baseline it originally supported.
3. **Units & Magnitude**: Units and SI prefixes (`ms` vs `s`, `μm` vs `mm`, `%`, `dB`) are unchanged.
4. **Signs & Uncertainty**: Minus signs (`-`, `−`) and tolerances (`\pm`, CI bounds) are preserved.
5. **Inequalities & Direction**: `<`, `\le`, `>`, `\ge`, and comparative direction (`higher` vs `lower` error) are not inverted.
6. **Negation & Hedging Polarity**: Negations (`not`, `without`, `non-significant`) and scope qualifiers (`under low-dose settings`) are intact.
7. **Subpanel & Cross-Reference Pointers**: Subfigure suffixes (`Fig.~\ref{fig:arch}a` vs `b`, `(a)` vs `(b)`) and `\label{}` / `\ref{}` / `\eqref{}` / `\cref{}` keys are untouched.
8. **LaTeX Syntax Safety**: Custom macros are preserved, plain-text `%`, `&`, `_`, `#`, `$` are properly escaped, and `{}` / `$...$` delimiters are balanced.

## 4. Verify Deliverable Compilation

- Run `compile_latex` on the entry `.tex` file and confirm **both** `success: true` **and** `deliverable !== false` (`!missingCharacters || missingCharacters.count === 0`).
- If `compile_latex` fails, report honestly that `.tex` edits are saved on disk while any `previousPdfPath` is stale, then fix the syntax issue.
- When the author wants a visual comparison of revisions, run `latex_diff` (`paperDir` + `entryTex`).
