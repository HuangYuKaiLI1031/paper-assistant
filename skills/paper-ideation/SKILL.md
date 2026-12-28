---
name: paper-ideation
description: >-
  Guide the author through a 5-turn Socratic paper ideation dialogue before
  drafting LaTeX—locking research direction, Bit-Flip hypothesis, falsifiable
  contributions, Whitesides visual backbone, and a modular C-C-C paper outline.
---

# Multi-Turn Paper Ideation & Outline Workflow

Use this skill at the start of a paper project (or major reframing) to turn raw research ideas or preliminary results into a sharp, reviewer-proof blueprint before writing prose. Keep each turn concise and Socratic: synthesize what is locked so far and ask **at most 2 high-leverage questions** per turn.

## 1. Check Existing Project Context First

- Inspect `.paper-assistant/project-config.json` (target venue, submission stage, article type), `.paper-assistant/ideation.json` (if resuming a workbench ideation session), and any existing notes, scripts, or figures.
- Never fabricate experimental numbers, baseline scores, p-values, sample sizes, or citations at any stage; use explicit `[TODO: real metric]` placeholders until measured.

## 2. Drive the Five-Turn Socratic Ideation Loop

1. **Turn 1 — Feasibility × Interest Frontier (Uri Alon + Heilmeier Q2)**:
   - Pinpoint the concrete failure condition of current practice (avoid vague *"low accuracy"* framing) and audit available data/compute.
   - Contrast **2–3 candidate directions** along feasibility vs scientific value so the author explicitly chooses the sharpest entry angle.
2. **Turn 2 — Bit-Flip & One Ping (Stanford CS197 + Simon Peyton Jones)**:
   - Pair the **Old Bit** (implicit assumption in prior literature) against **Our Bit-Flip** (the exact mechanism or insight that flips it).
   - Distill the single jargon-free **One Ping** sentence a tired reviewer will remember, and propose 2–3 concrete title candidates (avoiding empty *"A Novel Study on..."* prefixes).
3. **Turn 3 — Falsifiable Contributions & Decisive Ablation (DARPA Heilmeier Q8 + SPJ Forward-Refs)**:
   - Draft **3–4 falsifiable contributions**, each paired with its planned verification evidence and forward section/table anchor (`\ref{sec:method}`, `Table~\ref{tab:main}`).
   - Design the **decisive confounder-free ablation** (isolating the Bit-Flip under matched backbone, parameter count, and compute budget) plus a fallback pivot if the primary hypothesis underperforms.
4. **Turn 4 — Visual Backbone First (George Whitesides)**:
   - Lock **4–5 central figures and tables** *before* drafting body text: specify each item's `\label{fig:...}` / `\label{tab:...}`, visual form (teaser, architecture schematic, main booktabs comparison, ablation/sensitivity plot), axes/comparisons, and one-sentence takeaway.
5. **Turn 5 — C-C-C Section Outline & Modular `.tex` Handoff (Mensh & Kording + Swales CARS)**:
   - Build a section-by-section outline (`main.tex` + `sections/*.tex`) mapping *Nature*'s 5-move abstract, Swales' CARS introduction (ending with forward-linked contributions instead of a dead *"The rest of this paper is organized as..."* paragraph), thematic Related Work taxonomy, intuition-before-math Methods, finding-first Results, and calibrated Limitations.

## 3. Persist Blueprint & Scaffold Safely

- Save or update `.paper-assistant/IDEATION_OUTLINE.md` (and `.paper-assistant/ideation.json` when inside a Paper Assistant workspace) so `latex-polish`, `paper-team`, and `paper-review` inherit the locked storyline and figure anchors.
- When the author confirms scaffolding `.tex` files, back up or avoid overwriting existing drafts, generate modular `main.tex` + `sections/*.tex` matching the chosen language (`xelatex` + `ctex` for Chinese, venue/article template for English), and verify compilation via `compile_latex` (`success: true` and `deliverable !== false`).
