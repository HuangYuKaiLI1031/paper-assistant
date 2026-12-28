---
name: paper-review
description: >-
  Act as an independent academic peer reviewer for a LaTeX paper draft.
  Evaluate claims, evidence, venue/stage compliance, and reporting completeness
  to produce an actionable review report without altering the manuscript.
---

# Independent Academic Paper Review Workflow

1. **Determine Active Scope & Venue Context (Read-Only)**:
   - Inspect the entry `.tex` file, active `\input{}` / `\include{}` sections (respecting `\includeonly{}` so excluded scratch drafts are not reviewed as active prose), and `.bib` files without modifying manuscript files.
   - Do not quote private `%` author comments in shareable review outputs unless the author explicitly asks to audit comments.
   - Check `.paper-assistant/project-config.json` (if present) for target venue, edition, submission stage (`initial`, `discussion`, `revision`, `camera_ready`), and article type, plus `.paper-assistant/STYLE_GUIDE.md` or `corpora/profiles/` for venue writing norms. Never flag unverified page or word guesses as hard compliance violations.
2. **Evaluate Across Five Core Dimensions**:
   - **Contribution, Structure & Logic**: Build an implicit reverse outline—verify whether the stated *Bit-Flip* flips a genuine prior assumption (not a strawman), whether Related Work organizes prior art charitably by thematic taxonomy, and whether Title, Abstract, Introduction contributions, Results, and Conclusion align without overclaiming.
   - **Technical Soundness**: Audit mathematical notation consistency, assumptions, loss/algorithm definitions, leakage risks, and reproducibility details.
   - **Experiments & Numerical Consistency**: Check baseline fairness, confounder-free ablation design (isolating the core mechanism under matched backbone/compute), error-bar / sample-size (`n`) / statistical-test definitions, and exact numerical consistency across Abstract, prose, Tables, and Figure captions (including subpanel `1a`/`1b` bindings).
   - **Claim-to-Evidence & Reference Integrity**: Flag unsupported claims, missing key baselines, incomplete `.bib` entries, claims relying on abstract-only readings for detailed numbers, or cited works carrying retraction/erratum notices.
   - **Domain Reporting Checklist & LaTeX Quality**: Cross-check essential study-design disclosures appropriate to the domain (e.g., `CLAIM 2024` for medical imaging AI, `NeurIPS Checklist` for ML, `TRIPOD+AI` for clinical prediction, `PRISMA 2020` for systematic reviews, `STROBE` for observational studies), alongside undefined acronyms, broken `\ref`/`\cite`, and layout issues.
3. **Output a Structured, Evidence-Anchored Report** (e.g., `reviews/round-N.md` or in reply):
   - **Summary & Venue Fit** (2–4 sentences, noting stage/article-type assumptions)
   - **Strengths**
   - **Major Issues** (must fix, anchored to exact `file:line`, section, table/figure, or equation)
   - **Minor Issues, Reporting Gaps & Typos** (with exact `file:line` pointers)
   - **Actionable Questions for Authors**
