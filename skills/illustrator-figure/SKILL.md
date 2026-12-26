---
name: illustrator-figure
description: >-
  Programmatically create, edit, restyle, visually verify, and export academic
  publication vector figures in Adobe Illustrator via Paper Assistant's MCP
  tools and Orca's built-in computer-use vision loop.
---

# Adobe Illustrator — Publication Vector Figure Workflow

Use this skill when creating model architecture diagrams, multi-panel `(a)(b)(c)`
scientific figures, or restyling existing `.ai / .pdf / .svg / .eps` figures in
Adobe Illustrator for a LaTeX paper.

## 1. Inspect or Create Standard Journal Artboard

1. Call `illustrator_inspect` first to see if Illustrator has an active figure
   open, its dimensions (`widthPt`, `heightPt`, `widthMm`, `heightMm`), layers,
   and text items.
2. Save the source and confirm the intended document and artboard. For a new
   figure choose an unused `.ai` path and call `illustrator_create_figure` with
   the appropriate venue preset.
   - `nature-single` (`88 × 66 mm`), `nature-double` (`180 × 105 mm`)
   - `ieee-single` (`88.9 × 64 mm`), `ieee-double` (`181.9 × 105 mm`)
   - `cvpr-double` (`174 × 92 mm`)

## 2. Draw or Modify with `illustrator_run_jsx` (ES3 + Preloaded `PA` SDK)

Prefer `illustrator_harmonize_style` for standard font and color changes.
For other edits, show the complete script to the user. Advanced JSX retains
the host application's permissions, even on a copy. The client must support
MCP elicitation and the user must explicitly approve that script. If the
client lacks this support, use the workbench's script review dialog.

Adobe Illustrator ExtendScript uses ECMAScript 3. Use `var` and ordinary
functions. Every `illustrator_run_jsx` execution
pre-injects the **`PA` Academic Vector SDK**, which uses **top-left `(x, y)`
coordinates in points** relative to the active artboard (`0, 0` = top-left
corner; `PA.ab().width`, `PA.ab().height` = bottom-right corner):

- `PA.ab()` -> `{ width, height, left, top, right, bottom }`
- `PA.mm(mmVal)` -> converts millimeters to points
- `PA.clearLayer("Diagram")` / `PA.ensureLayer("Diagram")`
- `PA.box(x, y, w, h, { layer, fillHex, strokeHex, strokeWidth, radius, dashed, label, fontSize, bold, textHex })`
- `PA.arrow(x1, y1, x2, y2, { layer, strokeHex, strokeWidth, dashed, headSize, label })`
- `PA.text(x, y, "Label", { layer, fontSize, bold, hex, align: "left"|"center"|"right" })`
- `PA.panelLabel(x, y, "(a)")`

Always group logical modules on clean named layers so the author can freely drag
and fine-tune every vector object inside Illustrator afterwards.

## 3. Visual Self-Check & Publication Harmonization

1. Use `illustrator_harmonize_style` to unify fonts (`ArialMT` /
   `TimesNewRomanPSMT`, `7pt–10pt`) and apply colorblind-safe academic palettes
   (`okabe-ito`, `nature-slate`, `ieee-classic`).
2. Open the returned PNG and show the preview and intended paths to the
   author. Check labels, arrows, margins, layer names and dimensions.
   Changes run on a temporary copy. Keep the original selected and unchanged.
3. After the author approves that exact preview, repeat the same tool with
   its original required arguments, `publishPreviewId` set to the returned
   `previewId` and `approved` set to `true`. Previews expire after ten minutes.
   Re-open the published AI copy before starting the next edit on it.
4. To generate LaTeX, use `illustrator_export_latex` with the paper directory
   and a figure name. Review and approve its preview by the same procedure.
   Check the actual output filenames. The MCP tool returns a LaTeX snippet.
   Insert it only when authorized, then use `compile_latex` to verify the PDF.
