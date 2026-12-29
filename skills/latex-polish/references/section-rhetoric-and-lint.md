# Section Rhetoric, LaTeX Lint & GB/T 7714 Reference (On-Demand)

## 1. Section-by-Section Rhetorical Moves
- **Title & Keywords**: Put `[Object + Core Mechanism + Key Outcome]` within 12–15 content words; strip empty prefixes (`A Novel Study of...`, `Towards...`). Pick 4–6 orthogonal keywords.
- **Abstract (Nature 5-Move Arc)**: (1) Concrete domain context → (2) Specific failure boundary (`However,...`) → (3) Core mechanism (`Here we show/propose...`) → (4) Headline quantified metrics matching body tables → (5) Calibrated scope/impact. No citations or undefined acronyms.
- **Introduction (Swales CARS + SPJ Forward-Refs)**: Move 1 concrete stakes → Move 2 flawed prior assumption (*Bit-Flip*) → Move 3 mechanism overview (*One Ping* on Page 1) + 3–4 falsifiable contributions forward-linked via `\ref{sec:...}` / `Table~\ref{tab:...}`. Omit dead *"The rest of this paper is organized as..."* paragraphs unless required by venue template.
- **Related Work**: Organize into 2–4 thematic taxonomy camps or trade-off axes (charitable framing of baselines before structural gap)—never chronological `[1] did X; [2] did Y` lists.
- **Methods**: Top-down overview and physical/algorithmic intuition before equations; define every symbol at first appearance (one symbol, one meaning); separate model formulation from dataset/hyperparameter protocol.
- **Results**: Lead paragraphs with analytical claim topic sentences (`Method X reduces error by 18% on low-dose CT (Table 2)`) rather than pointer-only openers (`Table 2 shows...`). Use past tense for observed experimental runs and present tense for visual pointers/mathematical invariants.
- **Discussion & Limitations**: Answer the Introduction's central question directly without copy-pasting the Abstract; explain *why* gains occur; state concrete failure modes and scope boundaries honestly.

## 2. ChkTeX / TeXtidote Typography & LaTeX Hygiene
- **Non-breaking ties (`~`)**: Always tie labels to numbers (`Fig.~\ref{fig:1}`, `Table~\ref{tab:1}`, `Section~\ref{sec:m}`, `Eq.~\eqref{eq:1}`, `word~\cite{key}`) to prevent line-break orphans.
- **Dashes & Minus Signs**: Hyphen `-` for compounds (`end-to-end`), en-dash `--` for ranges (`pages 10--18`, `2021--2025`), math minus `$-$` or `$-0.15$` for negative numbers (never plain hyphen `-0.15` outside math/tabular alignment).
- **Math Punctuation & Operators**: Punctuate display equations as grammatical parts of their sentence; use `\log`, `\exp`, `\sin`, `\max`, `\min`, `\operatorname{AUC}` instead of italic multi-letter variable products (`AUC` in math mode renders as $A\cdot U\cdot C$).
- **Tables (`booktabs`)**: Use `\toprule`, `\midrule`, `\bottomrule` with zero vertical rules (`|`) and align numeric columns consistently by decimal precision and uncertainty (`\pm`).
- **Diff-Friendly Line Breaks**: Keep one sentence per source line (without blank lines inside the same paragraph) so Git and `latexdiff` isolate edits cleanly.

## 3. Chinese Manuscripts & GB/T 7714—2015/2025 Discipline
- Use `xelatex`/`lualatex` with `ctex`; keep fullwidth Chinese punctuation (`，。；：（）`) in Chinese prose and halfwidth (`.,;:()`) inside English/math spans.
- Verify bilingual abstract/caption consistency (Chinese & English titles, numbers, units, and sample sizes must match 1:1).
- Preserve GB/T 7714 document type markers in bibliography outputs (`[J]`, `[C]`, `[D]`, `[M]`, `[EB/OL]`) and never truncate author lists inconsistently (`et al.` / `等` after 3 authors).
