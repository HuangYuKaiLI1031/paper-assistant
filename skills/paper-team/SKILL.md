---
name: paper-team
description: >-
  Orchestrate multiple Orca worker agents in isolated worktrees to draft,
  revise, review, and compile a modular LaTeX paper in parallel with
  non-overwriting reviews and same-commit rebuttal triplets.
---

# Paper Team — Orca Multi-Agent LaTeX Workflow

Use alongside Orca's `orchestration` skill. Keep roles agent-agnostic (assign whichever agent/model the user prefers).

1. **Enforce Disjoint File Ownership**:
   - Structure the manuscript into `main.tex` (Coordinator), `refs.bib` (Literature Worker), disjoint `sections/*.tex` (Section Writers `1..N`), and `reviews/*.md` (read-only Reviewer Workers `1..K`) with shared `AGENTS.md` invariants so two workers never edit the same file concurrently.
2. **Parallel Draft, Merge & Deliverable Gate**:
   - **Coordinator** locks the outline, Whitesides visual backbone (`\label{fig:...}`/`\label{tab:...}`), and shared notation/acronym table (reusing `.paper-assistant/ideation.json` and `STYLE_GUIDE.md` when present).
   - **Literature Worker** verifies every `\cite` key and checks retraction/erratum notices separately from DOI existence; **Section Writers** follow `latex-polish` 8-point fact preservation in isolated worktrees.
   - Coordinator merges branches and runs `compile_latex` (requiring `success: true` **and** `deliverable !== false`).
3. **Independent Review & Atomic Rebuttal Triplet**:
   - Dispatch read-only **Reviewer Workers** (`paper-review`) writing separate `reviews/reviewer-<role>-round-N.md` reports anchored to `file:line`.
   - For external peer-review revisions, split multi-part comments into atomic sub-items (`R1.2a`, `R1.2b`), commit to Git (never duplicate `paper_v1/v2.tex`), and generate the clean PDF, `latex_diff` PDF (`paperDir` + `entryTex`), and point-by-point response letter from the **same Git commit**.
