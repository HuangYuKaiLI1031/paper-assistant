/**
 * String-aware balanced JSON object extractor for LLM replies.
 * Safely handles nested Markdown code fences (e.g. ```latex ... ```) inside JSON strings
 * and repairs unescaped single LaTeX backslashes (e.g. \cite, \emph, \%, \alpha) inside string literals.
 */

function repairUnescapedLatexInJsonStrings(jsonSlice: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < jsonSlice.length; i++) {
    const ch = jsonSlice[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }
    if (ch === "\\") {
      const next = jsonSlice[i + 1] ?? "";
      if (next === '"' || next === "\\" || next === "/") {
        out += "\\" + next;
        i++;
        continue;
      }
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(jsonSlice.slice(i + 2, i + 6))) {
        out += jsonSlice.slice(i, i + 6);
        i += 5;
        continue;
      }
      if ("bfnrt".includes(next)) {
        // Distinguish real JSON control escapes (\n, \t, \r) from TeX control words (\textbf, \frac, \ref, \beta_1, \toprule)
        // TeX control words terminate at any non-letter (including '_', digits, '{', whitespace), so use (?![A-Za-z]) instead of \b.
        const cmdTail = jsonSlice
          .slice(i + 1)
          .match(
            /^(?:textbf|textit|texttt|textrm|textsf|textsc|textsuperscript|textsubscript|textbackslash|textcolor|text|tfrac|toprule|tag|tau|theta|times|tilde|top|to|beta|begin|bf|bar|bm|binom|bottomrule|bibitem|frac|forall|footnote|footnotesize|fbox|flat|ref|rho|rightarrow|Rightarrow|right|rule|renewcommand|nabla|neq|nu|noindent|newcommand|not|natural|nexists)(?![A-Za-z])/,
          );
        if (cmdTail) {
          out += "\\\\";
          continue;
        }
        out += "\\" + next;
        i++;
        continue;
      }
      // Invalid JSON escape such as \cite, \emph, \section, \%, \_, \&, \alpha -> double the backslash
      out += "\\\\";
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
      continue;
    }
    if (ch === "\r") {
      continue;
    }
    if (ch === "\t") {
      out += "\\t";
      continue;
    }
    out += ch;
  }
  return out;
}

function findBalancedObjectSlices(text: string): string[] {
  const slices: string[] = [];
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          slices.push(text.slice(start, i + 1));
          start = i;
          break;
        }
      }
    }
  }
  return slices;
}

function tryParseRecord(candidate: string): Record<string, unknown> | null {
  const repaired = repairUnescapedLatexInJsonStrings(candidate);
  const attempts = repaired === candidate ? [candidate] : [repaired, candidate];
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try fallback candidate
    }
  }
  return null;
}

export function extractJsonObjectFromLlm(raw: string): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();

  // 1. Prefer balanced top-level objects scanned across the full reply (immune to inner ```latex fences)
  const balanced = findBalancedObjectSlices(trimmed);
  for (const slice of balanced) {
    const parsed = tryParseRecord(slice);
    if (parsed) return parsed;
  }

  // 2. Fallback: outer first-{ to last-} slice
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return tryParseRecord(trimmed.slice(first, last + 1));
  }
  return null;
}
