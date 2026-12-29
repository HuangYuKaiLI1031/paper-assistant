---
name: illustrator-figure
description: >-
  Create, edit, restyle, visually verify, and export publication vector figures
  in Adobe Illustrator via Paper Assistant MCP tools and two-step preview
  approval.
---

# Adobe Illustrator — Publication Vector Figure Workflow

1. **Inspect or Create Venue Artboard**:
   - Call `illustrator_inspect` to check active document dimensions (`widthPt`/`widthMm`), layers, and fonts.
   - For a new figure, call `illustrator_create_figure` with an unused `.ai` path and venue preset (`nature-single` 88×66mm, `nature-double` 180×105mm, `ieee-single` 88.9×64mm, `ieee-double` 181.9×105mm, `cvpr-double` 174×92mm).
2. **Restyle or Edit via Preview-First Approval**:
   - Prefer `illustrator_harmonize_style` (`paletteId: "none"` default preserves scientific data colors; pass `lockedColors`/`lockedSeriesNames` when recoloring).
   - For structural vector drawing/edits, use `illustrator_run_jsx` (ES3 `var` + `for` loops only, top-left pt coordinates via preloaded `PA` SDK on named layers; requires user elicitation/review).
   - *Lazy Reference*: Read `references/pa-jsx-sdk-and-palettes.md` **only** before writing custom `PA` ExtendScript (`illustrator_run_jsx`) or choosing colorblind-safe/perceptual palettes and PPI targets.
3. **Two-Step Publish & LaTeX Verification**:
   - Every mutating tool runs on an isolated copy first: show `previewPngPath` and target paths to the author, then re-call with `publishPreviewId` and `approved: true` only after explicit approval.
   - Export via `illustrator_export_latex`, verify `(a)(b)` subpanel alignment with `\caption` and `Fig. 1a` prose, and run `compile_latex` (`success: true`, `deliverable !== false`).
