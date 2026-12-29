# Illustrator `PA` ES3 SDK & Scientific Visual Design Reference (On-Demand)

## 1. Preloaded `PA` SDK (Top-Left `(x, y)` Artboard Coordinates in `pt`)
Adobe Illustrator ExtendScript is **ECMAScript 3**: use `var` and `for (var i = 0; i < arr.length; i++)` only. Never use `let`, `const`, `=>`, template backticks, or `Array.map/filter/forEach`.

- `var ab = PA.ab();` → `{ width, height, left, top, right, bottom }` (keep content within `12 .. ab.width - 12` and `12 .. ab.height - 12` pt).
- `PA.mm(mmVal)` → converts millimeters to points (`1 mm ≈ 2.83465 pt`).
- `PA.hex("#2563EB")` → Illustrator `RGBColor`.
- `PA.ensureLayer("AI_Diagram")` / `PA.clearLayer("AI_Diagram")` → isolate generated elements on clean named layers.
- `PA.box(x, y, w, h, { layer, fillHex, strokeHex, strokeWidth, radius, dashed, label, fontSize, bold, textHex })` → grouped rounded rectangle + centered label.
- `PA.arrow(x1, y1, x2, y2, { layer, strokeHex, strokeWidth, dashed, headSize, label })` → vector line + solid triangle arrowhead.
- `PA.text(x, y, "Text", { layer, fontSize, bold, hex, align: "left"|"center"|"right" })` → point text (`7–10.5 pt` for print legibility).
- `PA.panelLabel(x, y, "(a)")` → bold subpanel tag.

## 2. Scientific Color & Typography Standards (Wong / Crameri / Wilke)
- **Okabe-Ito Colorblind-Safe Categorical Hex**: Blue `#0072B2`, Vermilion `#D55E00`, Bluish Green `#009E73`, Reddish Purple `#CC79A7`, Orange `#E69F00`, Sky Blue `#56B4E9`, Slate `#334155`.
- **Schematic Module Fills/Strokes**: Soft Blue `#EEF4FF`/`#2563EB`, Mint `#ECFDF5`/`#0D9488`, Warm Apricot `#FFF7ED`/`#EA580C`, Soft Violet `#F5F3FF`/`#7C3AED`, Neutral Backbone `#F8FAFC`/`#94A3B8`, Text `#0F172A`.
- **Salience & Redundant Coding**: Keep axes/grids muted (`0.5–0.75 pt`); reserve high saturation for the novel mechanism or `"Ours"` curve; pair color with dash/marker shape; never use Jet/Rainbow colormaps.
- **Final Print PPI Targets**: Vector `.pdf` preferred for schematics/plots; embedded rasters ≥ 300 dpi (photos), ≥ 600 dpi (combo), ≥ 1000 dpi (line art) at placed column width.
