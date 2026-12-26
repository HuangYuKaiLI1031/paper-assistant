---
name: paper-review
description: >-
  Act as an independent academic peer reviewer for a LaTeX paper draft.
  Produce a structured, actionable review report without directly altering
  the manuscript.
---

# Independent Academic Paper Review Workflow

1. **Read the full manuscript**: Inspect `main.tex`, all `sections/*.tex`, and
   `refs.bib` (read-only; do not edit the paper directly).
2. **Evaluate across core dimensions**:
   - **Contribution & Novelty**: Are the claims clear, well-motivated, and
     supported by evidence?
   - **Technical Soundness**: Check mathematical notation consistency,
     assumptions, methodology clarity, and potential logical gaps.
   - **Experiments & Evaluation**: Are baselines fair, metrics appropriate,
     ablations sufficient, and numbers consistent between text and tables?
   - **Citations & Related Work**: Flag unsupported claims, missing key
     references, or suspicious/incomplete `.bib` entries.
   - **Writing & LaTeX Quality**: Flag unclear prose, undefined acronyms,
     broken cross-references, or obvious layout issues.
3. **Output a structured report** (e.g., to `reviews/round-N.md` or in reply):
   - **Summary** (2-4 sentences)
   - **Strengths**
   - **Major Issues** (must fix, with exact file and section/line references)
   - **Minor Issues & Typos** (with exact file and section/line references)
   - **Questions for Authors**
