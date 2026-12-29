---
name: paper-review
description: >-
  Act as an independent read-only academic peer reviewer for a LaTeX paper
  draft, evaluating claims, evidence, numerical consistency, venue compliance,
  and domain reporting completeness.
---

# Independent Academic Paper Review Workflow

1. **Read-Only Scope & Venue Context**:
   - Inspect entry `.tex`, active `\input`/`\include` files (honoring `\includeonly{}`), `.bib`, and linked data/figure captions without modifying manuscript files. Do not quote private `%` comments unless requested.
   - Check `.paper-assistant/project-config.json` and `STYLE_GUIDE.md` (if present) for venue, stage, and article type. Never enforce unverified page/word guesses as hard limits.
2. **Audit Five Core Dimensions**:
   - **Logic & Positioning**: Reverse-outline Title → Abstract → Intro contributions → Results → Conclusion; check genuine *Bit-Flip* vs strawman and charitable Related Work taxonomy.
   - **Technical Soundness**: Audit notation consistency (one symbol, one meaning), equations/losses, data-leakage risks, and reproducibility details.
   - **Experiments & Numerical Consistency**: Check baseline fairness, confounder-free ablations, uncertainty (`n`, SD/SEM/95% CI, statistical tests), and exact number/unit/sign consistency across Abstract, prose, Tables, and `1a`/`1b` subpanels.
   - **Reference & Evidence Integrity**: Flag unsupported claims, abstract-only citations used for granular claims, missing `.bib` metadata, or retraction/erratum notices.
   - **Domain Reporting & LaTeX Quality**: Check undefined acronyms, broken `\ref`/`\cite`, and study-type disclosures.
   - *Lazy Reference*: Read `references/reporting-checklists.md` **only** when checking domain-specific items (`CLAIM 2024`, `NeurIPS Checklist`, `TRIPOD+AI`, `PRISMA 2020`, `STROBE`).
3. **Structured Output** (`reviews/round-N.md` or reply): **Summary & Venue Fit** → **Strengths** → **Major Issues** (exact `file:line` / table / equation) → **Minor Issues & Reporting Gaps** (`file:line`) → **Actionable Questions**.
