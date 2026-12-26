// Who each transition's guard can admit, read off the guard itself: the conditions it puts on the sender alone,
// tried on every sender the spec names. A condition that also reads the state or another parameter refuses nobody
// here, since some state may satisfy it: the table says who can never send an event, never who always may.
import { SENDER, type Transition } from "./classify.ts";
import type { Json, Types } from "./types.ts";

/**
 * `senders` are the variants of the sender type. For each transition, `admitted` are those that no condition of its
 * guard on `by` alone refuses. `exact` if that is all the guard says of the sender: no other condition reads `by`,
 * and every one that reads it alone could be evaluated.
 */
export interface Admission { senders: string[]; steps: { name: string; admitted: string[]; exact: boolean }[] }

// eslint-disable-next-line no-control-regex
export function admissionText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "").trim()
}

export function admissionValue(value: unknown): unknown {
  if (typeof value === "string") return admissionText(value)
  if (Array.isArray(value)) return value.map((item) => admissionValue(item))
  if (typeof value === "object" && value !== null) {
    const plain: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const normalised = admissionText(key)
      if (!Object.hasOwn(plain, normalised) || key === normalised) {
        Object.defineProperty(plain, normalised, {
          value: admissionValue(item), enumerable: true, writable: true, configurable: true,
        })
      }
    }
    return plain
  }
  return value
}

export function admissionName(value: unknown): string {
  return typeof value === "string" ? admissionText(value) : ""
}

/** A condition this module does not evaluate: it leaves the table as it was, and no longer exact. */
class Unread extends Error {}

type Value = boolean | number | string | Value[];

/** The conjuncts of a guard: what its top-level `and`s join. */
const conjuncts = (e: Json): Json[] => (admissionName(e.kind) === "app" && admissionName(e.opcode) === "and" ? e.args.flatMap(conjuncts) : [e]);

/** Whether an expression names one of `params`, wherever it does. */
const reads = (e: Json, params: ReadonlySet<string>): boolean =>
  admissionName(e.kind) === "name" ? params.has(admissionName(e.name))
  : admissionName(e.kind) === "app" ? e.args.some((arg: Json) => reads(arg, params))
  : admissionName(e.kind) === "lambda" ? reads(e.expr, params)
  : admissionName(e.kind) === "let" && (reads(e.opdef.expr, params) || reads(e.expr, params));

/**
 * How a condition is evaluated on names bound to variants: `funs` and `vals` are the module's own definitions, which
 * it may call (`mayDrive(by)`, `staff.contains(by)`), and `variants` the names it knows variants by. Fails with
 * `Unread` on anything else.
 */
function reading(funs: Json[], vals: Json[], variants: ReadonlySet<string>) {
  // Exact spelling wins a normalised-name collision in both registries.
  const defined = new Map<string, Json>();
  for (const d of funs) if (!defined.has(admissionText(d.name as string)) || d.name === admissionText(d.name as string)) defined.set(admissionText(d.name as string), d);
  const constants = new Map<string, Json>();
  for (const d of vals) if (!constants.has(admissionText(d.name as string)) || d.name === admissionText(d.name as string)) constants.set(admissionText(d.name as string), d);
  const same = (a: Value, b: Value): boolean => (Array.isArray(a) && Array.isArray(b) ? a.every((x) => b.some((y) => same(x, y))) && b.every((y) => a.some((x) => same(x, y))) : typeof a === "string" && typeof b === "string" ? admissionText(a) === admissionText(b) : a === b);
  const truth = (v: Value): boolean => (typeof v === "boolean" ? v : (() => { throw new Unread(); })());
  const members = (v: Value): Value[] => (Array.isArray(v) ? v : (() => { throw new Unread(); })());
  const evaluate = (e: Json, env: ReadonlyMap<string, Value>, depth = 0): Value => {
    if (depth > 32) throw new Unread();
    const value = (x: Json) => evaluate(x, env, depth);
    if (e.kind === "bool" || e.kind === "str") return e.value;
    if (e.kind === "int") return Number(e.value);
    if (e.kind === "name") {
      if (env.has(e.name)) return env.get(e.name)!;
      const constant = constants.get(e.name);
      if (constant) return evaluate(constant.expr, new Map(), depth + 1);
      // A variant of a plain sum is its name, as the generated code holds it; any other name is not read here.
      if (variants.has(e.name)) return e.name.split("::").pop()!;
      throw new Unread();
    }
    if (e.kind === "let" && e.opdef.qualifier?.endsWith("val")) return evaluate(e.expr, new Map([...env, [e.opdef.name, value(e.opdef.expr)]]), depth);
    if (e.kind !== "app") throw new Unread();
    const [a, b, c]: Json[] = e.args;
    switch (e.opcode) {
      case "eq": return same(value(a), value(b));
      case "neq": return !same(value(a), value(b));
      case "not": return !truth(value(a));
      case "and": return e.args.every((x: Json) => truth(value(x)));
      case "or": return e.args.some((x: Json) => truth(value(x)));
      case "implies": return !truth(value(a)) || truth(value(b));
      case "iff": return truth(value(a)) === truth(value(b));
      case "ite": return truth(value(a)) ? value(b) : value(c);
      case "Set": return e.args.map(value);
      case "contains": return members(value(a)).some((x) => same(x, value(b)));
      case "in": return members(value(b)).some((x) => same(x, value(a)));
      case "union": return [...members(value(a)), ...members(value(b))];
    }
    const called = defined.get(e.opcode);
    if (called?.expr.kind !== "lambda" || called.expr.params.length !== e.args.length) throw new Unread();
    return evaluate(called.expr.expr, new Map(called.expr.params.map((p: Json, i: number) => [p.name as string, value(e.args[i])])), depth + 1);
  };
  /** Whether the condition holds with `name` bound to `variant`; undefined where it could not be read. */
  return (condition: Json, name: string, variant: string): boolean | undefined => {
    try {
      return truth(evaluate(condition, new Map([[name, variant]])));
    } catch (error) {
      if (error instanceof Unread) return undefined;
      throw error;
    }
  };
}

/** The variants of a plain sum, or undefined for any other type. */
const plain = (t: Json | undefined, { resolve, fields, tagged }: Types): string[] | undefined => {
  // The Types boundary reads by spelling too: a named type reference or
  // variant field carrying invisible characters resolves as its plain name.
  const named = t?.kind === "const" && typeof t.name === "string" ? { ...t, name: admissionText(t.name) } : t;
  const type = named && resolve(named);
  return type?.kind === "sum" && !tagged(type) ? fields(type).map((f) => admissionText(f.fieldName as string)) : undefined;
};

/** The table of a machine whose sender type is a plain sum; undefined for any other, whose senders cannot be listed. */
export function admission(rawTransitions: Transition[], sender: Json | undefined, rawFuns: Json[], rawVals: Json[], rawVariants: ReadonlySet<string>, types: Types): Admission | undefined {
  const transitions = admissionValue(rawTransitions) as Transition[];
  const funs = admissionValue(rawFuns) as Json[];
  const vals = admissionValue(rawVals) as Json[];
  const variants = new Set([...rawVariants].map((name) => admissionText(name)));
  const senders = plain(sender, types)?.map((name) => admissionText(name));
  if (!senders) return undefined;
  const holds = reading(funs, vals, variants);
  const steps = transitions.map((t) => {
    const guard = t.guard && t.guardParams.includes(SENDER) ? funs.find((d) => d.name === t.guard) : undefined;
    if (!guard) return { name: t.name, admitted: senders, exact: true };
    const others = new Set<string>(guard.expr.params.map((p: Json) => p.name as string).filter((n: string) => n !== SENDER));
    const onSender = conjuncts(guard.expr.expr).filter((c) => reads(c, new Set([SENDER])));
    const alone = onSender.filter((c) => !reads(c, others));
    const tried = senders.map((by) => alone.map((c) => holds(c, SENDER, by)));
    return { name: t.name, admitted: senders.filter((_, at) => !tried[at].includes(false)), exact: alone.length === onSender.length && !tried.flat().includes(undefined) };
  });
  return { senders, steps };
}

/**
 * A definition that takes one value of a plain sum and says yes to some of its variants and no to the rest:
 * `isOpen(p: Phase) = p == Draft or p == Pending`. `held` are the variants it says yes to, and `name` what their
 * type is called: `OpenPhase`, from `isOpen` or `open` and `Phase`.
 */
export interface Subset { predicate: string; of: Json; held: string[]; name: string }

/** The name of the type a predicate on a sum narrows to. */
export const subsetName = (rawPredicate: string, rawSum: string): string => {
  const predicate = admissionText(rawPredicate);
  const sum = admissionText(rawSum);
  const said = predicate.replace(/^is(?=[A-Z])/, "");
  return said ? said[0].toUpperCase() + said.slice(1) + sum : sum;
};

/** The subsets the module's predicates define; `free` says whether a name is still unused. `sig` gives a definition's parameters and result. */
export function subsets(rawFuns: Json[], rawVals: Json[], rawVariants: ReadonlySet<string>, sig: (d: Json) => { params: { name: string; type: Json }[]; result: Json }, free: (name: string) => boolean, types: Types): Subset[] {
  const funs = admissionValue(rawFuns) as Json[];
  const vals = admissionValue(rawVals) as Json[];
  const variants = new Set([...rawVariants].map((name) => admissionText(name)));
  const holds = reading(funs, vals, variants);
  return funs.flatMap((d): Subset[] => {
    const { params, result } = sig(d);
    const all = params.length === 1 && result.kind === "bool" && params[0].type.kind === "const" ? plain(params[0].type, types) : undefined;
    if (!all) return [];
    const said = all.map((variant) => holds(d.expr.expr, params[0].name, variant));
    const held = all.filter((_, at) => said[at]);
    const name = subsetName(d.name, admissionText(types.typedef(admissionText(params[0].type.name)).name).split("::").pop()!);
    return said.includes(undefined) || !held.length || held.length === all.length || !free(name) ? [] : [{ predicate: d.name, of: params[0].type, held, name }];
  });
}

/**
 * A definition `valid<Name>` that takes one value of a type whose values cannot be listed, as a plain sum's can, and
 * says yes or no: `validGeometry(g: Geometry)`. Its yes is the type `Valid<Name>` (`ValidGeometry`), a brand of the
 * values it held of, which the generated predicate, as a type guard, and its Schema alone give.
 */
export interface Check { predicate: string; of: Json; name: string }

/** The checks the module's predicates define. `sig` gives a definition's parameters and result. */
export function checks(rawFuns: Json[], sig: (d: Json) => { params: { name: string; type: Json }[]; result: Json }, types: Types): Check[] {
  const funs = admissionValue(rawFuns) as Json[];
  return funs.flatMap((d): Check[] => {
    const { params, result } = sig(d);
    return /^valid[A-Z]/.test(d.name) && params.length === 1 && result.kind === "bool" && !plain(params[0].type, types)
      ? [{ predicate: d.name, of: params[0].type, name: d.name[0].toUpperCase() + d.name.slice(1) }] : [];
  });
}
