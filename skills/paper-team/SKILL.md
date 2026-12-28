---
name: paper-team
description: >-
  Orchestrate multiple Orca worker agents to collaboratively draft, revise,
  review, and compile a LaTeX paper in parallel using isolated worktrees,
  section-level ownership, non-overwriting reviews, and synchronized rebuttal builds.
---

# Paper Team — Orca Multi-Agent LaTeX Workflow

Use this skill together with Orca's `orchestration` skill when writing or
revising a LaTeX paper with multiple worker agents. Do not hardcode specific
models or agent types; assign whichever agent or bot the user prefers for each
role.

## 1. Enforce Conflict-Free Modular Structure

Before dispatching parallel workers, ensure the paper uses modular section
files and shared rules so workers never edit the same `.tex` file concurrently:

```text
paper/
├── AGENTS.md             # Shared scientific fact, citation & build rules
├── main.tex              # Coordinator-owned: preamble, \input{sections/...}
├── refs.bib              # Literature worker-owned
├── sections/
│   ├── abstract.tex
│   ├── intro.tex
│   ├── related.tex
│   ├── method.tex
│   ├── experiments.tex
│   └── conclusion.tex
└── reviews/              # Reviewer-owned reports & rebuttal ledger (Markdown)
```

## 2. Standard Roles (Agent-Agnostic)

Split work into non-overlapping roles and dispatch them as Orca workers in
isolated worktrees:

- **Coordinator**: Owns `main.tex`, outline, shared notation/acronym table,
  `.paper-assistant/STYLE_GUIDE.md` alignment, branch merging, and final
  deliverable `compile_latex` verification.
- **Literature Worker**: Owns `refs.bib` and evidence notes. Verifies every
  citation via `search_arxiv` or trusted metadata, checks publication notices
  (retractions/errata) separately from metadata existence, and records whether
  claims rely on full text or abstract only.
- **Section Writers (`1..N` in parallel)**: Each writer owns disjoint
  `sections/*.tex` files and follows `latex-polish` + `AGENTS.md` (strictly
  preserving entity-to-number bindings, units, signs, inequalities, subpanel
  letters, and `\label`/`\ref`/`\cite` anchors).
- **Build & Format Worker**: Fixes compilation or missing-glyph issues via
  `latex-build-fix`, checks figure/table formatting, and builds `latex_diff`
  outputs.
- **Reviewer Workers (`1..K` in parallel)**: Read-only critics using
  `paper-review` (e.g., Methodology Reviewer, Domain/Clinical Reviewer). Each
  writes a separate report (`reviews/reviewer-<role>-round-N.md`) anchored to
  exact `file:line` and formula/citation tokens without overwriting `.tex` files.

## 3. Drafting, Review & Synchronized Revision Loop

1. **Plan**: Coordinator confirms outline, Whitesides visual backbone ledger (the 4–5 central `\label{fig:...}` / `\label{tab:...}` and their one-sentence takeaways, reusing `.paper-assistant/ideation.json` if present), section ownership, venue/stage constraints, and notation/acronym table with the user.
2. **Parallel Draft / Revise**: Dispatch Literature Worker and Section Writers
   in separate Orca worktrees with explicit file ownership.
3. **Integrate & Deliverable Build**: Coordinator merges worker branches and
   runs `compile_latex`, verifying **both** `success: true` **and**
   `deliverable !== false` (`missingCharacters.count === 0`).
4. **Independent Multi-Perspective Review**: Dispatch one or more Reviewer
   Workers on the compiled draft to produce non-overwriting reports under
   `reviews/`.
5. **Atomic Rebuttal & Same-Commit Triplet Export**:
   - For external peer-review revisions, split multi-part reviewer comments into
     atomic sub-questions (`R1.2a`, `R1.2b`) so every sub-question has an owner,
     manuscript diff, evidence link, and draft reply (no half-answered items).
   - Commit each revision round to Git (never duplicate `paper_v1.tex` /
     `paper_v2.tex`), re-verify `compile_latex`, and generate the clean PDF,
     `latex_diff` marked PDF (`paperDir` + `entryTex`), and point-by-point
     response letter (with updated page/line numbers) from the **exact same Git
     commit**.
