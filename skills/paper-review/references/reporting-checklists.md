# Domain Reporting Checklists & Statistical Audit Reference (On-Demand)

Consult only the checklist matching the manuscript's study design:

## 1. Medical Imaging AI — CLAIM 2024 Essentials
- Patient-level (not slice-level!) train/val/test split isolation; explicit exclusion flowchart and multi-center / scanner vendor distribution.
- Reference standard definition (histopathology vs expert consensus, reader count, inter-observer agreement).
- Uncertainty intervals (95% CI via patient-level bootstrap/DeLong) and calibration/failure-case analysis across subgroups.

## 2. Machine Learning — NeurIPS Reproducibility Checklist Essentials
- Exact compute budget (GPU model, hours), parameter/FLOP parity across compared baselines, hyperparameter search bounds, and random seed count (`mean ± SD` across $\ge 3$ seeds where stochastic).
- Dataset/code license disclosure, train/test contamination check, and confounder-free ablation isolating the claimed mechanism.

## 3. Clinical Prediction Models — TRIPOD+AI Essentials
- Target population, care setting, predictor measurement timing (no post-outcome feature leakage), missing-data handling strategy (imputation fit on train split only).
- Both discrimination (AUROC/C-index) **and** calibration (calibration slope/curve, Brier score) plus clinical utility / decision-curve bounds.

## 4. Systematic Reviews — PRISMA 2020 Essentials
- Exact database query strings and search dates, dual-reviewer screening/extraction protocol, PRISMA flow counts (identified → screened → excluded with reasons → included), risk-of-bias tool, and heterogeneity ($I^2$) / publication-bias assessment.

## 5. Observational Studies — STROBE Essentials
- Cohort/case-control/cross-sectional design declaration, eligibility dates, follow-up time, confounder adjustment rationale, unadjusted vs adjusted estimates with 95% CIs, and sensitivity analyses for missingness/loss to follow-up.
