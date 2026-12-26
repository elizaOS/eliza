// Guard-clause reading for the studio state graph: turning a Quint guard
// expression into the edge-label snippet and per-clause verdicts. Kept apart
// from StateGraph.tsx so the reading can be tested without the page.

export interface GuardEdge {
  readonly condition?: string;
  readonly guardExpr?: string;
}

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}

/** Split a guard on the `and`s that join clauses: not inside quotes or parens. */
export function splitGuardClauses(expr: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === " " || ch === "\t")) {
      const joiner = /^\s+and\s+/.exec(expr.slice(i));
      if (joiner) {
        clauses.push(expr.slice(start, i));
        i += joiner[0].length - 1;
        start = i + 1;
      }
    }
  }
  clauses.push(expr.slice(start));
  return clauses.map((clause) => clause.trim()).filter(Boolean);
}

/** Drop one layer of parens wrapping the whole clause, if it has one. */
function unwrapClause(clause: string): string {
  const trimmed = clause.trim();
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return trimmed;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0 && i < trimmed.length - 1) return trimmed;
    }
  }
  return depth === 0 ? trimmed.slice(1, -1).trim() : trimmed;
}

export function cleanExpr(expr: string): string {
  const negated = expr.replace(
    /^not\s*\(\s*([^()]+?)\s*==\s*([^()]+?)\s*\)$/,
    "$1 != $2",
  );
  // Strip the one-letter state prefix and collapse spacing only outside
  // quoted literals, so a literal like "a.b" survives as written.
  return negated
    .split(/("[^"]*")/)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(/\b[a-z]\./g, "").replace(/\s+/g, " "),
    )
    .join("")
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function shortGuardSnippet(edge: GuardEdge, statusField?: string): string {
  if (edge.condition) {
    const cond = cleanExpr(edge.condition);
    return clip(cond, 14);
  }
  if (!edge.guardExpr) return "";
  const statusRe = statusField ? new RegExp(`^\\w+\\.${escapeRegExp(statusField)}\\s*==`) : undefined;
  const clauses = splitGuardClauses(edge.guardExpr)
    .map(unwrapClause)
    .filter((c) => {
      if (/^by\s*==/.test(c)) return false;
      if (statusRe?.test(c)) return false;
      if (/^(?:not\s*\(\s*)?\w+\.[A-Za-z_]\w*\s*\)?$/.test(c)) return false;
      if (/[()]/.test(c.replace(/"[^"]*"/g, ""))) return false;
      return true;
    });
  const first = clauses[0] ? cleanExpr(clauses[0]) : "";
  return clip(first, 14);
}

export function evaluateGuardClause(
  rawClause: string,
  state: unknown,
  sender: string | undefined,
  overallAllowed: boolean | undefined,
): { status: "ok" | "bad" | "unknown"; label: string } {
  const clause = unwrapClause(rawClause);
  const rec = state && typeof state === "object" && !Array.isArray(state) ? (state as Record<string, unknown>) : undefined;
  const byEq = /^by\s*==\s*([A-Z]\w*)$/.exec(clause);
  if (byEq) {
    if (!sender) return { status: "ok", label: `✓ ${byEq[1]}` };
    return sender === byEq[1] ? { status: "ok", label: "✓" } : { status: "bad", label: `✗ (${sender})` };
  }
  if (rec) {
    const eq = /^\w+\.([A-Za-z_]\w*)\s*(==|!=)\s*("[^"]*"|-?\d+(?:\.\d+)?|[A-Za-z0-9_-]+)$/.exec(clause);
    if (eq && Object.hasOwn(rec, eq[1])) {
      const actual = rec[eq[1]];
      const literal = eq[3];
      // Compare like with like: a verdict is only claimed when the state
      // value is the kind of value the clause names.
      let equal: boolean | undefined;
      if (literal.startsWith('"')) {
        if (typeof actual === "string") equal = actual === literal.slice(1, -1);
      } else if (/^-?\d/.test(literal)) {
        if (typeof actual === "number") equal = actual === Number(literal);
      } else if (literal === "true" || literal === "false") {
        if (typeof actual === "boolean") equal = actual === (literal === "true");
      } else if (typeof actual === "string") {
        equal = actual === literal;
      }
      if (equal !== undefined) {
        const ok = eq[2] === "==" ? equal : !equal;
        return ok ? { status: "ok", label: "✓" } : { status: "bad", label: `✗ (${String(actual)})` };
      }
    }
    const cmp = /^\w+\.([A-Za-z_]\w*)\s*(>|>=|<|<=)\s*(-?\d+(?:\.\d+)?)$/.exec(clause);
    if (cmp && Object.hasOwn(rec, cmp[1]) && typeof rec[cmp[1]] === "number") {
      const val = rec[cmp[1]] as number;
      const rhs = Number(cmp[3]);
      const ok = cmp[2] === ">" ? val > rhs : cmp[2] === ">=" ? val >= rhs : cmp[2] === "<" ? val < rhs : val <= rhs;
      return ok ? { status: "ok", label: `✓ (${val})` } : { status: "bad", label: `✗ (${val})` };
    }
    const negBool = /^not\s*\(\s*\w+\.([A-Za-z_]\w*)\s*\)$/.exec(clause);
    if (negBool && Object.hasOwn(rec, negBool[1]) && typeof rec[negBool[1]] === "boolean") {
      const ok = !rec[negBool[1]];
      return ok ? { status: "ok", label: "✓" } : { status: "bad", label: "✗ (true)" };
    }
    const posBool = /^\w+\.([A-Za-z_]\w*)$/.exec(clause);
    if (posBool && Object.hasOwn(rec, posBool[1]) && typeof rec[posBool[1]] === "boolean") {
      const ok = Boolean(rec[posBool[1]]);
      return ok ? { status: "ok", label: "✓" } : { status: "bad", label: "✗ (false)" };
    }
  }
  if (overallAllowed === true) return { status: "ok", label: "✓" };
  if (overallAllowed === false) return { status: "unknown", label: "·" };
  return { status: "unknown", label: "" };
}
