---
name: paper-ideation
description: >-
  Guide the author through a 5-turn Socratic paper ideation dialogue before
  drafting LaTeX—locking research direction, Bit-Flip hypothesis, falsifiable
  contributions, visual backbone, and modular C-C-C outline.
---

# Multi-Turn Paper Ideation & Outline Workflow

Keep each turn concise and Socratic: synthesize locked decisions and ask **at most 2 high-leverage questions** per turn. Never fabricate metrics, `p`-values, or citations; use `[TODO: real metric]` until measured.

1. **Check Context First**: Inspect `.paper-assistant/project-config.json` (venue/stage/type), `.paper-assistant/ideation.json` (if resuming), and any existing notes, figures, or linked scripts.
2. **Five-Turn Socratic Loop**:
   - **Turn 1 — Feasibility × Value (Uri Alon + Heilmeier Q2)**: Pinpoint the concrete failure condition of current practice and contrast 2–3 directions against available data/compute.
   - **Turn 2 — Bit-Flip & One Ping (CS197 + SPJ)**: Pair **Old Bit** (flawed prior assumption) vs **Our Bit-Flip** (mechanism), distill one jargon-free **One Ping** insight, and propose 2–3 concrete titles.
   - **Turn 3 — Falsifiable Contributions & Ablation (Heilmeier Q8)**: Lock 3–4 forward-referenced contributions (`\ref{sec:...}`, `Table~\ref{tab:...}`), a confounder-free decisive ablation, and a fallback pivot.
   - **Turn 4 — Visual Backbone First (Whitesides)**: Lock 4–5 central figures/tables (`\label`, chart form, comparison axes, 1-sentence takeaway) before body prose.
   - **Turn 5 — C-C-C Modular Outline (Mensh & Kording + Swales CARS)**: Map `main.tex` + `sections/*.tex` moves without dead roadmap paragraphs.
   - *Lazy Reference*: Read `references/socratic-frameworks.md` **only** when the author is stuck on hypothesis framing, confounder-free ablation design, or visual-backbone selection.
3. **Persist & Scaffold**: Save `.paper-assistant/IDEATION_OUTLINE.md` (and `ideation.json` if present). On author confirmation, scaffold non-destructively into venue-compatible `main.tex` + `sections/*.tex` and verify with `compile_latex` (`success: true`, `deliverable !== false`).
