---
name: latex-polish
description: >-
  Polish academic writing in LaTeX (.tex) files using Topic/Stress and C-C-C
  flow, project/corpus style guides, strict 8-point fact preservation, and
  deliverable compilation checks.
---

# LaTeX Academic Polishing Workflow

1. **Load Local Context Only**:
   - Read the target `.tex` passage and adjacent paragraphs to match notation, macros, voice, and tense.
   - Check `.paper-assistant/project-config.json` (venue, stage, US/UK spelling, `Fig.` vs `Figure`) and `.paper-assistant/STYLE_GUIDE.md` (if present). Apply writing craft only—never import claims or numbers from reference papers.
2. **Polish Prose & LaTeX Hygiene**:
   - Place link-back context in the **Topic** (opening) and key findings in **Stress** (ending) with concrete subjects close to active verbs (**Gopen & Swan**); structure paragraphs as **Context → Content → Conclusion** (**Mensh & Kording**).
   - Eliminate throat-clearing (`It is worth noting that`), unquantified hype (`novel`, `prove` → `demonstrate`, `reduce error by X`), and LLM clichés (`delve into`, `pivotal`, `underscores`, `tapestry`).
   - Keep non-breaking ties (`Fig.~\ref{}`, `Table~\ref{}`, `~\cite{}`), first-use acronym expansions, self-contained captions, and one sentence per line for clean `latex_diff`.
   - *Lazy Reference*: Read `references/section-rhetoric-and-lint.md` **only** when restructuring a specific section (Abstract/Intro/Related/Methods/Results/Discussion), auditing ChkTeX/TeXtidote typography traps, or polishing Chinese GB/T 7714 manuscripts.
3. **8-Point Scientific Fact Gate (Mandatory Before Write)**:
   - Verify unchanged: (1) entity–number attribution, (2) `\cite`–claim binding, (3) units/SI prefixes, (4) minus signs & tolerances (`\pm`/CI), (5) inequality directions, (6) negation/scope qualifiers, (7) subpanel suffixes (`1a`/`1b`) & `\label`/`\ref`/`\eqref`, (8) balanced `{}`/`$...$` and escaped `% & _ # $`.
4. **Verify Deliverable Build**:
   - Run `compile_latex` on the entry `.tex` and verify `success: true` **and** `deliverable !== false` (`missingCharacters.count === 0`). Use `latex_diff` (`paperDir` + `entryTex`) when visual revision markup is requested.
