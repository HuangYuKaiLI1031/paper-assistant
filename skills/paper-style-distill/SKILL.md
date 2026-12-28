---
name: paper-style-distill
description: >-
  Distill an evidence-backed academic writing style guide, section move structure,
  figure/table caption norms, and placeholder sentence skeletons from exemplar
  reference papers (.pdf, .tex, or corpora/) without copying scientific claims or
  inventing hard submission rules.
---

# Reference Paper Writing Style Distillation Workflow

Use this skill when the author asks to learn, analyze, or extract academic writing style, section structure, caption conventions, or reusable phrase templates from exemplar papers (`.pdf`, `.tex`, `.md`, or `<paperDir>/corpora/`).

## 1. Audit Sample Coverage & Full-Text Honesty

1. Inspect the exemplar set provided by the author (or under `<paperDir>/corpora/journal/`, `<paperDir>/corpora/domain/`, and `corpora/index.json`).
2. Assign stable sample IDs (`#1`..`#N`) recording `title`, `venue`, `year`, `articleType` (`research`, `methods`, `review`, `case-report`), and **text coverage (`fulltext` vs `abstract-only`)**.
3. **Strict Evidence Boundary**: Abstract-only records may ONLY support observations about title and abstract structure. Never infer Methods, Results, Discussion, or Caption norms from abstracts—explicitly mark `"insufficient full-text evidence"` for any zone lacking full-text samples.

## 2. Compare Functional Moves Across Six Zones

Sample actual body prose and captions (skipping author affiliations, headers, and reference lists) and compare across `#1`..`#N`:

- **Abstract**: Opening framing (domain burden vs technical bottleneck), how the gap and core contribution are paired, how headline quantitative results and scope are stated.
- **Introduction**: Hook granularity, how prior work limitations are contrasted without straw-manning, whether contributions end with a bulleted list or integrated roadmap paragraph.
- **Methods / Experimental Setup**: Balance between high-level intuition and formal notation, how datasets, sample sizes, baselines, implementation details, and statistical tests are organized.
- **Results**: Paragraph opening pattern (finding-first vs setup-first), active vs passive voice, tense transitions (past tense for experimental observations vs present tense for figure pointers and mathematical properties), uncertainty/error-bar reporting.
- **Discussion & Limitations**: Claim calibration and hedging verbs (`demonstrates`, `indicates`, `suggests`), how clinical/practical implications and explicit limitations are bounded.
- **Figure & Table Captions**: Headline phrase vs full declarative sentence, Page-1 teaser vs architecture-figure placement norms, subpanel label style (`(a)`, `a,`, **a**), and self-contained reporting of metrics, units, sample sizes (`n`), and error-bar definitions.
- **Math & Algorithmic Exposition**: How exemplars balance plain-language intuition before equations, inline vs display equation density, and algorithm box conventions.

## 3. Attribute Sample Evidence & Separate Habits from Official Rules

- Tag every distilled pattern with supporting sample IDs (e.g., `[#1, #3, #4]`), and separate cross-sample patterns from single-paper choices (`[#2 only]`).
- **Never turn sample observations into fake hard venue rules**: Observed page counts, abstract word counts, or reference counts in `#1`..`#N` are empirical habits, NOT official journal/conference limits. Always defer hard formatting or length limits to verified official author instructions.

## 4. Extract Placeholder Skeletons & Locked Terminology

- **Zero-Plagiarism Sentence Skeletons**: Draft 5–8 reusable patterns annotated by communicative purpose using `[placeholders]` (e.g., *Gap introduction* — `Although [prior approach Category] achieves strong performance under [standard setting], its reliability degrades when [specific bottleneck]...`). Never copy verbatim sentences, experimental numbers, dataset names, or scientific conclusions from exemplar papers.
- **Locked Domain Terminology**: List standard domain terms, standard abbreviations, and preferred hyphenation/casing observed across the exemplars so `latex-polish` does not synonym-swap technical terms.

## 5. Persist for Downstream Polishing & Review

- Present the distilled guide clearly by functional zone.
- When working inside a paper directory (and permitted to write project metadata), save the structured guide to `<paperDir>/.paper-assistant/STYLE_GUIDE.md` (and note any existing `<paperDir>/corpora/profiles/{journal,domain}-profile.json` from the Workbench) so `latex-polish` and `paper-review` can reuse it directly in subsequent sessions.
