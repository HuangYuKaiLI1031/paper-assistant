---
name: paper-style-distill
description: >-
  Distill an evidence-backed writing style guide, section move patterns,
  caption norms, and placeholder sentence skeletons from exemplar papers (.pdf,
  .tex, or corpora/) without copying claims or inventing hard venue rules.
---

# Reference Paper Writing Style Distillation Workflow

1. **Audit Sample Coverage & Full-Text Honesty**:
   - Inspect exemplar papers (author-supplied or `<paperDir>/corpora/{journal,domain}/` + `corpora/index.json`) and assign IDs `#1..#N` (`title`, `venue`, `year`, `articleType`, and `fulltext` vs `abstract-only`).
   - **Hard Boundary**: Abstract-only items may support **only** title and abstract observations. Mark `"insufficient full-text evidence"` for Methods, Results, Discussion, or Captions whenever full-text samples are absent.
2. **Compare Moves & Attribute Sample IDs**:
   - Sample body prose and captions (skipping affiliations, headers, and bibliography) across 6 zones: **Abstract**, **Introduction**, **Methods**, **Results**, **Discussion/Limitations**, and **Figure/Table Captions**.
   - Tag every pattern with supporting IDs (`[#1, #3, #4]` vs outlier `[#2 only]`). Never present observed page/word/reference counts as official hard venue limits.
   - *Lazy Reference*: Read `references/zone-distillation-rubric.md` **only** when performing a full 6-zone distillation or drafting placeholder sentence skeletons.
3. **Zero-Plagiarism Skeletons & Persistence**:
   - Extract 5–8 communicative sentence skeletons using `[placeholders]` (never copy verbatim claims, numbers, or dataset specifics) plus a locked domain terminology list.
   - When permitted in a paper workspace, save to `<paperDir>/.paper-assistant/STYLE_GUIDE.md` for automatic reuse by `latex-polish` and `paper-review`.
