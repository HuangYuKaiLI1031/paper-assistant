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
   the appropriate venue preset:
   - `nature-single` (`88 × 66 mm`), `nature-double` (`180 × 105 mm`)
   - `ieee-single` (`88.9 × 64 mm`), `ieee-double` (`181.9 × 105 mm`)
   - `cvpr-double` (`174 × 92 mm`)

## 2. Draw or Modify with `illustrator_run_jsx` (ES3 + Preloaded `PA` SDK)

Prefer `illustrator_harmonize_style` for standard typography (and optional
opt-in palette) updates. For structural edits, show the complete script to the
user. Advanced JSX retains the host application's permissions, even on a copy.
The client must support MCP elicitation and the user must explicitly approve
that script. If the client lacks this support, use the workbench's script review
dialog.

Adobe Illustrator ExtendScript uses ECMAScript 3. Use `var` and ordinary
functions. Every `illustrator_run_jsx` execution pre-injects the **`PA` Academic
Vector SDK**, which uses **top-left `(x, y)` coordinates in points** relative to
the active artboard (`0, 0` = top-left corner; `PA.ab().width`, `PA.ab().height`
= bottom-right corner):

- `PA.ab()` -> `{ width, height, left, top, right, bottom }`
- `PA.mm(mmVal)` -> converts millimeters to points
- `PA.clearLayer("Diagram")` / `PA.ensureLayer("Diagram")`
- `PA.box(x, y, w, h, { layer, fillHex, strokeHex, strokeWidth, radius, dashed, label, fontSize, bold, textHex })`
- `PA.arrow(x1, y1, x2, y2, { layer, strokeHex, strokeWidth, dashed, headSize, label })`
- `PA.text(x, y, "Label", { layer, fontSize, bold, hex, align: "left"|"center"|"right" })`
- `PA.panelLabel(x, y, "(a)")`

Always group logical modules on clean named layers so the author can freely drag
and fine-tune every vector object inside Illustrator afterwards.

Apply publication visual design discipline across schematics and data panels:
- **Salience Hierarchy (Bang Wong)**: Keep axes, frames, and grids muted (`0.5–0.75pt` neutral slate) so primary data curves or novel modules command visual contrast; encode categories redundantly (color + shape/dash) for grayscale and color-vision-deficiency safety.
- **Direct Labeling & Arrow Semantics**: Label curves/modules directly inline when `<= 4` series to eliminate eye-jumping legend lookups, and use distinct arrow styles for data flow, gradient/loss supervision, and callout annotations.
- **Perceptual Colormaps (Fabio Crameri)**: Never use rainbow/jet colormaps for continuous quantities; use perceptually uniform sequential (`viridis`/`cividis`) or zero-centered diverging palettes.

## 3. Color-Safe Harmonization, Two-Step Approval & LaTeX Export

1. **Preserve scientific colors by default**: Call `illustrator_harmonize_style`
   with `paletteId: "none"` (the default) to unify fonts (`ArialMT` /
   `TimesNewRomanPSMT`, `7–10.5pt`) without altering existing data encoding or
   curve colors. Only apply `okabe-ito`, `nature-slate`, or `ieee-classic` when
   the author explicitly asks to recolor, and pass `lockedColors` or
   `lockedSeriesNames` (e.g., `["Ours"]`) so distinct data series never merge
   onto the same color.
2. **Inspect preview before publishing**: Open the returned `previewPngPath` and
   show the preview and intended output paths to the author. Verify labels,
   arrows, margins, layer names, dimensions, and multi-panel tags `(a)(b)(c)`.
   Changes run on an isolated temporary copy while the original remains
   untouched.
3. **Publish only after explicit approval**: Once the author approves that exact
   preview, call the same tool again with its original required arguments plus
   `publishPreviewId` set to the returned `previewId` and `approved: true`
   (previews expire after 10 minutes). Re-open the published `.ai` copy before
   starting subsequent edits on it.
4. **Export & verify in compiled PDF**: Use `illustrator_export_latex` with the
   paper directory and base filename, following the same preview-then-approve
   flow. Verify subpanel letters `(a)(b)` match `\caption{...}` and in-text
   references (`Fig. 1a` vs `1b`). Insert the returned LaTeX snippet only when
   authorized, run `compile_latex`, and check final column-width legibility and
   embedded raster resolution (≥300 dpi color, ≥600 dpi combo, ≥1000 dpi line
   art).
