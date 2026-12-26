---
name: paper-team
description: >-
  Orchestrate multiple Orca worker agents to collaboratively draft, revise,
  review, and compile a LaTeX paper in parallel using isolated worktrees and
  section-level file ownership. Agent/model assignment is left to the user.
---

# Paper Team — Orca Multi-Agent LaTeX Workflow

Use this skill together with Orca's `orchestration` skill when writing or
revising a LaTeX paper with multiple worker agents. Do not hardcode specific
models or agent types; assign whichever agent or bot the user prefers for each
role.

## 1. Enforce Conflict-Free File Structure

Before dispatching parallel workers, ensure the paper uses modular section
files so workers never edit the same `.tex` file simultaneously:

```text
paper/
├── main.tex              # Coordinator-owned: preamble, \input{sections/...}
├── refs.bib              # Literature worker-owned
├── sections/
│   ├── abstract.tex
│   ├── intro.tex
│   ├── related.tex
│   ├── method.tex
│   ├── experiments.tex
│   └── conclusion.tex
└── reviews/              # Reviewer-owned feedback reports (Markdown)
```

## 2. Standard Roles (Agent-Agnostic)

Split work into clear, non-overlapping roles and dispatch them as Orca workers
in isolated worktrees:

- **Coordinator**: Owns `main.tex`, outline, symbol/terminology table, branch
  merging, and final `compile_latex` verification.
- **Literature Worker**: Owns `refs.bib` and literature notes. Uses
  `search_arxiv` to verify every citation and prevent hallucinated references.
- **Section Writers (1..N in parallel)**: Each writer owns one or more
  disjoint `sections/*.tex` files. Follows `latex-polish` and `AGENTS.md`
  (preserve all `\label{}`, `\ref{}`, `\cite{}`, and experimental numbers).
- **Build & Format Worker**: Fixes LaTeX compilation errors, tables/figures,
  and generates `latex_diff` comparison files when requested.
- **Reviewer Worker**: Read-only critic using the `paper-review` skill. Writes
  a structured review report under `reviews/` without directly overwriting
  author prose.

## 3. Collaboration Loop

1. **Plan**: Coordinator confirms the outline, section ownership, and notation
   table with the user.
2. **Parallel Draft / Revise**: Dispatch Literature Worker and Section Writers
   in separate Orca worktrees with explicit file ownership.
3. **Integrate & Build**: Coordinator merges worker branches into the main
   worktree and runs `compile_latex` (using `latex-build-fix` if needed).
4. **Independent Review**: Dispatch Reviewer Worker on the compiled draft to
   produce a structured review (`reviews/round-N.md`).
5. **Targeted Revision & Git Diff**: Commit each revision round to Git (never duplicate `paper_v1.tex` / `paper_v2.tex` files), dispatch Section Writers to address accepted review comments, re-merge, run `latex_diff` with `paperDir` + `entryTex` (which automatically flattens `\input` sections and defaults to comparing against the previous Git round, or any chosen `baseRev`), and verify the final PDF compiles cleanly.
