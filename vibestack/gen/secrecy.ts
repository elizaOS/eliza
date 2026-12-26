// Which values carry a secret, and where they may go (SPEC.md, "Secrets"). A type named Secret<Something> marks
// its values secret. A secret may be kept only in a place whose type is secret: a field, a variant's field, a list,
// set or map element, or the result of a definition. Every other place is public, since the program may say, log or
// show it. A value computed from a secret, or chosen by a condition on one, is secret too. A definition named
// declassify<Something> is the one way out: what it returns is public, and review names it (review.ts, `pending`).
import { fail, type Json, type Types } from "./types.ts";
import type { Param, Roles } from "./classify.ts";

// eslint-disable-next-line no-control-regex
export function secrecyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

const SECRECY_FIELDS = new Set(["name", "kind", "type", "role", "variant", "fieldName", "module", "base", "opcode", "tag", "fn"]);

export function secrecyValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && SECRECY_FIELDS.has(field) ? secrecyText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(secrecyValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = secrecyText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: secrecyValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function secrecyName(value: unknown): string {
  return typeof value === "string" ? secrecyText(value) : ""
}

export const DECLASSIFY = /^declassify[A-Z]/;

interface Flow {
  funs: Json[];
  vals: Json[];
  sig: (d: Json) => { params: Param[]; result: Json };
  inferred: (id: number) => Json | undefined;
  /** Where a definition is in the spec, for messages. */
  where: (def: string) => string;
  variants: Set<string>;
}

/** Fails with every place a secret reaches that is not secret. */
export function checkSecrets({ funs, vals, sig, inferred, where, variants }: Flow, roles: Roles, { isSecret, typedef, resolve, fields, payload, ownerOf, named }: Types) {
  funs = secrecyValue(funs) as Json[]; vals = secrecyValue(vals) as Json[]; roles = secrecyValue(roles) as Roles; variants = new Set([...variants].map((entry) => secrecyText(entry)));
  const rawSig = sig; sig = (d: Json) => secrecyValue(rawSig(secrecyValue(d) as Json)) as ReturnType<Flow["sig"]>;
  const rawResolve = resolve; resolve = ((t: Json) => secrecyValue(rawResolve(secrecyValue(t) as Json))) as typeof resolve;
  const rawFields = fields; fields = ((r: Json) => secrecyValue(rawFields(secrecyValue(r) as Json))) as typeof fields;
  /** A type that is secret itself, directly or as an alias of one, or a list, set or map of such: what is read from it is secret. */
  const safeTypedef = (n: string): Json | undefined => { try { return typedef(n); } catch { return undefined; } };
  const safeIsSecret = (t: Json | undefined): boolean => {
    if (t?.kind !== "const") return false;
    try { return isSecret(t); } catch { return /^Secret[A-Z]/.test(t.name.split("::").pop() ?? ""); }
  };
  const safeResolve = (t: Json): Json => { try { return resolve(t); } catch { return t; } };
  const secretCache = new WeakMap<object, boolean>();
  const secret = (t: Json | undefined): boolean => {
    if (!t || typeof t !== "object") return false;
    const cached = secretCache.get(t);
    if (cached !== undefined) return cached;
    const result = t.kind === "const" ? safeIsSecret(t) || secret(safeTypedef(t.name)?.type)
      : t.kind === "list" || t.kind === "set" ? secret(t.elem) : t.kind === "fun" && secret(t.res);
    secretCache.set(t, result);
    return result;
  };
  const containsSecretCache = new WeakMap<object, boolean>();
  const containsSecret = (t: Json | undefined): boolean => {
    if (!t || typeof t !== "object") return false;
    const cached = containsSecretCache.get(t);
    if (cached !== undefined) return cached;
    containsSecretCache.set(t, false);
    let result = secret(t);
    if (!result) {
      const r = safeResolve(t);
      if (r.kind === "rec") result = fields(r).some((f) => containsSecret(f.fieldType));
      else if (r.kind === "sum") result = fields(r).some((f) => { const p = payload(f); return p !== undefined && containsSecret(p); });
      else if (r.kind === "list" || r.kind === "set") result = containsSecret(r.elem);
      else if (r.kind === "fun") result = containsSecret(r.arg) || containsSecret(r.res);
    }
    containsSecretCache.set(t, result);
    return result;
  };
  const name = (t: Json) => (t.kind === "const" ? t.name : t.kind);
  const byName = new Map(funs.map((d) => [d.name as string, d]));
  const valsByName = new Map(vals.map((d) => [d.name as string, d]));
  // Rules only check, so what they return goes nowhere; opaque laws are rules too.
  const rules = new Set([...roles.always, ...roles.sometimes, ...roles.steps.map((r) => r.name), ...roles.leadsTo,
    ...[...roles.laws, ...roles.opaques.flatMap((o) => o.laws)].map((l) => l.name), ...(roles.refines ? [roles.refines.fn] : [])]);
  const found = new Set<string>();
  /** The field `f` of a record type, as declared. */
  const field = (t: Json | undefined, f: string): Json | undefined => {
    const r = t && resolve(t);
    return r?.kind === "rec" ? fields(r).find((x: Json) => x.fieldName === f)?.fieldType : undefined;
  };
  const elem = (t: Json | undefined): Json | undefined => { const r = t && resolve(t); return r?.kind === "list" || r?.kind === "set" ? r.elem : r?.kind === "fun" ? r.res : undefined; };
  // Types as the spec declares them: an inferred type may have lost the name of a secret type to unification.
  const result = (d: Json): Json => d.typeAnnotation?.res ?? sig(d).result;
  /** The declared type of a record value: the place it goes into, else the named type with its fields. */
  const declared = (e: Json, slot: Json | undefined) => slot ?? named(inferred(e.id) ?? { kind: "none" }, "rec")?.type ?? inferred(e.id);

  const valHoldsMemo = new Map<string, boolean>();
  const holdsSecret = (e: Json, env: Map<string, boolean>, deepEnv: Map<string, boolean>): boolean => {
    if (containsSecret(inferred(e.id))) return true;
    if (e.kind === "name") return Boolean(env.get(e.name) || deepEnv.get(e.name) || valHoldsSecret(e.name));
    if (e.kind === "let") {
      const boundHolds = holdsSecret(e.opdef.expr, env, deepEnv);
      return holdsSecret(e.expr, env, new Map([...deepEnv, [e.opdef.name, boundHolds]]));
    }
    if (e.kind !== "app") return false;
    const op: string = e.opcode;
    if (DECLASSIFY.test(op.split("::").pop()!)) return false;
    if (op === "Rec") {
      for (let i = 1; i < e.args.length; i += 2) if (holdsSecret(e.args[i], env, deepEnv)) return true;
      return false;
    }
    if (op === "with") return holdsSecret(e.args[0], env, deepEnv) || holdsSecret(e.args[2], env, deepEnv);
    if (op === "field") return containsSecret(field(inferred(e.args[0].id), e.args[1].value));
    if (op === "ite") return holdsSecret(e.args[1], env, deepEnv) || holdsSecret(e.args[2], env, deepEnv);
    if (op === "matchVariant") return e.args.some((x: Json, i: number) => i % 2 === 0 && i > 0 && holdsSecret(x.expr, env, deepEnv));
    if (variants.has(op)) {
      const tag = op.split("::").pop()!;
      const p = payload(fields(ownerOf(op).type).find((f: Json) => f.fieldName === tag));
      return Boolean(p && (containsSecret(p) || (e.args.length > 0 && holdsSecret(e.args[0], env, deepEnv))));
    }
    if (byName.has(op)) return containsSecret(result(byName.get(op)!));
    if (op === "List" || op === "Set" || op === "append" || op === "concat" || op === "select" || op === "tail"
      || op === "union" || op === "intersect" || op === "exclude" || op === "put" || op === "set" || op === "Map" || op === "Tup") {
      return e.args.some((x: Json) => x.kind !== "lambda" && holdsSecret(x, env, deepEnv));
    }
    if (op === "nth" || op === "head" || op === "get") {
      return containsSecret(elem(inferred(e.args[0].id))) || holdsSecret(e.args[0], env, deepEnv);
    }
    return false;
  };
  const isPublicVariant = (e: Json, env: Map<string, boolean>, deepEnv: Map<string, boolean>): boolean => {
    if (e.kind === "name" && variants.has(e.name)) return true;
    if (e.kind === "app" && variants.has(e.opcode)) {
      const tag = e.opcode.split("::").pop()!;
      const p = payload(fields(ownerOf(e.opcode).type).find((f: Json) => f.fieldName === tag));
      return !p || (!containsSecret(p) && !(e.args.length > 0 && holdsSecret(e.args[0], env, deepEnv)));
    }
    return false;
  };
  const valHoldsSecret = (n: string): boolean => {
    const d = valsByName.get(n);
    if (!d) return false;
    if (!valHoldsMemo.has(n)) {
      valHoldsMemo.set(n, false);
      valHoldsMemo.set(n, containsSecret(d.typeAnnotation ?? inferred(d.id)) || holdsSecret(d.expr, new Map(), new Map()));
    }
    return valHoldsMemo.get(n)!;
  };

  /**
   * Whether `e` carries a secret, with `env` saying which names do. `slot` is the declared type of the place `e`
   * goes into, which a record literal's fields are checked against.
   */
  const carries = (e: Json, env: Map<string, boolean>, at: string, slot?: Json, deepEnv = new Map<string, boolean>()): boolean => {
    const own = secret(inferred(e.id));
    /** Whether `x` carries a secret into a place of type `t`, which must then be secret. */
    const into = (x: Json, t: Json | undefined, what: string): boolean => {
      const carried = carries(x, env, at, t, deepEnv);
      if (carried && !secret(t)) found.add(`${at}: a secret reaches ${what}${t ? `, of type ${name(t)},` : ""} which is not secret: give that place a Secret type, or pass the value through a declassify function`);
      return carried;
    };
    // A lambda's parameters carry what the values it is applied to carry.
    const all = (xs: Json[]) => {
      const outer = xs.filter((x) => x.kind !== "lambda").map((x) => carries(x, env, at, undefined, deepEnv)).some(Boolean);
      return xs.filter((x) => x.kind === "lambda").map((l) => carries(
        l.expr,
        new Map([...env, ...l.params.map((p: Json) => [p.name, outer || secret(inferred(p.id))] as const)]),
        at,
        undefined,
        new Map([...deepEnv, ...l.params.map((p: Json) => [p.name, outer || containsSecret(inferred(p.id))] as const)]),
      )).some(Boolean) || outer;
    };
    if (e.kind === "name") return own || (env.get(e.name) ?? valCarries(e.name));
    if (e.kind === "let") {
      const boundCarries = carries(e.opdef.expr, env, at, undefined, deepEnv);
      const boundHolds = boundCarries || holdsSecret(e.opdef.expr, env, deepEnv);
      return carries(e.expr, new Map([...env, [e.opdef.name, boundCarries]]), at, slot, new Map([...deepEnv, [e.opdef.name, boundHolds]]));
    }
    if (e.kind !== "app") return own;
    const a: Json[] = e.args;
    const op: string = e.opcode;
    if (DECLASSIFY.test(op.split("::").pop()!)) { all(a); return false; }
    if (byName.has(op)) return own || call(op, a.map((x) => carries(x, env, at, undefined, deepEnv)));
    if (variants.has(op)) {
      const tag = op.split("::").pop()!;
      if (a.length) into(a[0], payload(fields(ownerOf(op).type).find((f: Json) => f.fieldName === tag)), `the payload of ${tag}`);
      return false;
    }
    if (op === "Rec") {
      const t = declared(e, slot);
      for (let i = 0; i < a.length; i += 2) into(a[i + 1], field(t, a[i].value), `the field ${a[i].value}`);
      return false;
    }
    if (op === "with") {
      into(a[2], field(declared(e, slot), a[1].value), `the field ${a[1].value}`);
      return carries(a[0], env, at, slot, deepEnv);
    }
    // A collection is as secret as what it holds: whatever reads an element reads a secret.
    if (op === "List" || op === "Set") return a.map((x) => into(x, elem(slot ?? inferred(e.id)), "an element of a collection")).some(Boolean);
    if (op === "append") return [into(a[1], elem(slot ?? inferred(e.id)), "an element of a list"), carries(a[0], env, at, slot, deepEnv)].some(Boolean);
    if (op === "put" || op === "set") return [into(a[2], elem(slot ?? inferred(e.id)), "a value in a map"), carries(a[0], env, at, slot, deepEnv), carries(a[1], env, at, undefined, deepEnv)].some(Boolean);
    if (op === "field") return own || secret(field(inferred(a[0].id), a[1].value)) || carries(a[0], env, at, undefined, deepEnv);
    if (op === "eq" || op === "neq") {
      const tainted = all(a);
      const comparesPublicVariant = a.some((x) => isPublicVariant(x, env, deepEnv));
      return own || tainted || (!comparesPublicVariant && a.some((x) => holdsSecret(x, env, deepEnv)));
    }
    if (op === "contains" || op === "in") {
      const tainted = all(a);
      const target = op === "contains" ? a[1] : a[0];
      return own || tainted || (!isPublicVariant(target, env, deepEnv) && a.some((x) => holdsSecret(x, env, deepEnv)));
    }
    return own || all(a);
  };

  const valMemo = new Map<string, boolean>();
  const valCarries = (n: string): boolean => {
    const d = valsByName.get(n);
    if (!d) return false;
    if (!valMemo.has(n)) valMemo.set(n, carries(d.expr, new Map(), where(n), d.typeAnnotation ?? inferred(d.id)));
    return valMemo.get(n)!;
  };
  /** What a definition returns carries a secret, given which of its arguments do. Quint has no recursion, so this ends. */
  const memo = new Map<string, boolean>();
  const call = (fn: string, args: boolean[]): boolean => {
    const key = `${fn}(${args.map(Number).join("")})`;
    if (!memo.has(key)) {
      const d = byName.get(fn)!;
      const env = new Map<string, boolean>(d.expr.params.map((p: Json, i: number) => [p.name, args[i] || secret(p.typeAnnotation ?? sig(d).params[i].type)]));
      const deepEnv = new Map<string, boolean>(d.expr.params.map((p: Json, i: number) => [p.name, args[i] || containsSecret(p.typeAnnotation ?? sig(d).params[i].type)]));
      memo.set(key, carries(d.expr.expr, env, where(fn), result(d), deepEnv));
    }
    return memo.get(key)!;
  };
  for (const v of vals) {
    const t = v.typeAnnotation ?? inferred(v.id);
    if (valCarries(v.name) && !secret(t)) found.add(`${where(v.name)}: it holds a secret, but its type ${name(t)} is not secret`);
  }
  // Each definition on its own, its parameters as secret as their types say.
  for (const d of funs)
    if (call(d.name, d.expr.params.map(() => false)) && !rules.has(d.name) && !DECLASSIFY.test(d.name) && !secret(result(d)))
      found.add(`${where(d.name)}: what it returns depends on a secret, but its type ${name(result(d))} is not secret: give it a Secret type, or decide by something public`);
  if (found.size) fail([...found].join("\n"));
}

/** What an operator reads its operands as: a plain value, never a place of any type. */
const OPERAND = { kind: "operand" };
const OPERATORS = new Set(["iadd", "isub", "imul", "ilt", "ilte", "igt", "igte", "eq", "neq", "iuminus", "idiv", "imod", "not", "and", "or", "implies", "iff"]);
/** Builtins whose value is made afresh, a list, a set, a record or a primitive: never a secret's brand, whatever it holds. */
const MADE = new Set([...OPERATORS, "Rec", "with", "List", "Set", "Map", "Tup", "append", "concat", "tail", "slice", "select", "range", "indices", "replaceAt",
  "keys", "put", "set", "setBy", "mapBy", "setToMap", "union", "intersect", "exclude", "filter", "map", "flatten", "powerset", "size", "length", "exists",
  "forall", "contains", "in", "subseteq", "isFinite"]);
const SET_PAIRS = new Set(["union", "intersect", "exclude", "subseteq"]);
const ELEMENT = /^(?:nth|head|get|std_(?:getOr|nthOr)_.*)$/;

/**
 * A definition's signature as the module Node runs spells it: where the type the spec writes holds a secret, what the
 * spec writes, which the inferred type may have lost, as the result of a `declassify…` function may name a plain type
 * that the inferred one names secret, or a list of secrets be inferred a list of what they hold.
 */
export function sealedSig(d: Json, sig: Flow["sig"], { isSecret, resolve, fields, payload }: Types) {
  d = secrecyValue(d) as Json;
  const rawSig = sig; sig = (entry: Json) => secrecyValue(rawSig(secrecyValue(entry) as Json)) as ReturnType<Flow["sig"]>;
  const rawResolve = resolve; resolve = ((t: Json) => secrecyValue(rawResolve(secrecyValue(t) as Json))) as typeof resolve;
  const rawFields = fields; fields = ((r: Json) => secrecyValue(rawFields(secrecyValue(r) as Json))) as typeof fields;
  const mentions = (t: Json | undefined, depth = 0): boolean => {
    if (!t || depth > 8) return false;
    if (isSecret(t)) return true;
    const r = resolve(t);
    if (r.kind === "list" || r.kind === "set") return mentions(r.elem, depth + 1);
    if (r.kind === "fun") return mentions(r.arg, depth + 1) || mentions(r.res, depth + 1);
    if (r.kind === "rec") return fields(r).some((f: Json) => mentions(f.fieldType, depth + 1));
    return r.kind === "sum" && fields(r).some((f: Json) => mentions(payload(f), depth + 1));
  };
  const { params, result } = sig(d);
  const pick = (inferred: Json, written: Json | undefined) => (written && (mentions(written) || mentions(inferred)) ? written : inferred);
  return { params: params.map((p, i) => ({ ...p, type: pick(p.type, d.expr.params[i]?.typeAnnotation) })), result: pick(result, d.typeAnnotation?.res) };
}

/**
 * Where the module Node runs, in which a secret is a brand only generated code reads or makes (types.ts, `sealed`),
 * changes the type of a value: a secret an operator or a builtin reads, or one put where a plain value is wanted, as a
 * rule may, is revealed; a plain value put where a secret is wanted is concealed, and a list or a set whose elements
 * are secret, put where they are wanted plain, or the other way, each element. Each is an expression's id, which
 * the printer wraps. A lambda over a list or a set of secrets takes the element's brand (`params`), a literal list
 * or set of them is spelled as one (`literals`), and a fold into a secret names its accumulator (`folds`).
 */
export function sealing({ funs, vals, sig, inferred, variants }: Omit<Flow, "where">, types: Types) {
  funs = secrecyValue(funs) as Json[]; vals = secrecyValue(vals) as Json[]; variants = new Set([...variants].map((entry) => secrecyText(entry)));
  const rawSig = sig; sig = (d: Json) => secrecyValue(rawSig(secrecyValue(d) as Json)) as ReturnType<Flow["sig"]>;
  let { isSecret, typedef, resolve, fields, payload, ownerOf, named } = types;
  const rawResolve = resolve; resolve = ((t: Json) => secrecyValue(rawResolve(secrecyValue(t) as Json))) as typeof resolve;
  const rawFields = fields; fields = ((r: Json) => secrecyValue(rawFields(secrecyValue(r) as Json))) as typeof fields;
  const reveal = new Set<number>(), conceal = new Set<number>(), revealEach = new Set<number>(), concealEach = new Map<number, Json>();
  const params = new Map<number, Json>(), literals = new Map<number, Json>(), folds = new Map<number, Json>();
  const byName = new Map(funs.map((d) => [d.name as string, d]));
  const signature = (d: Json) => sealedSig(d, sig, types);
  /** A record as the module spells it, by the declared type of that structure (types.ts, `tsType`), which may be a secret's. */
  const spelledAs = (t: Json | undefined): Json | undefined => {
    if (t?.kind !== "rec") return t;
    try {
      const d = named(t, "rec");
      return d ? { kind: "const", name: d.name } : t;
    } catch {
      return t;
    }
  };
  const field = (t: Json | undefined, f: string): Json | undefined => {
    const r = t && t !== OPERAND && resolve(spelledAs(t));
    return r?.kind === "rec" ? spelledAs(fields(r).find((x: Json) => x.fieldName === f)?.fieldType) : undefined;
  };
  const elem = (t: Json | undefined): Json | undefined => {
    const r = t && t !== OPERAND && resolve(t);
    return spelledAs(r?.kind === "list" || r?.kind === "set" ? r.elem : r?.kind === "fun" ? r.res : undefined);
  };
  const record = (e: Json, slot: Json | undefined) => {
    const r = spelledAs(slot && slot !== OPERAND ? slot : inferred(e.id));
    return r && resolve(r).kind === "rec" ? r : named(inferred(e.id) ?? { kind: "none" }, "rec")?.type ?? inferred(e.id);
  };
  /** What a secret holds: what a value revealed into a local is to the code after it. */
  const plain = (t: Json | undefined): Json | undefined => (t && isSecret(t) ? plain(typedef(t.name).type) : t);
  let scope = new Map<string, Json | undefined>();
  const within = <T>(names: [string, Json | undefined][], run: () => T): T => {
    const outer = scope;
    scope = new Map([...outer, ...names]);
    try { return run(); } finally { scope = outer; }
  };
  /** An expression's type as the module Node runs spells it: a field, a parameter, a local and a call keep the names their declarations give. */
  const spelled = (e: Json): Json | undefined => {
    if (e.kind === "name") return scope.has(e.name) ? scope.get(e.name) : spelledAs(inferred(e.id));
    if (e.kind !== "app") return inferred(e.id);
    if (e.opcode === "field") return field(spelled(e.args[0]), e.args[1].value) ?? spelledAs(inferred(e.id));
    const own = byName.get(e.opcode);
    if (own) return spelledAs(signature(own).result);
    if (ELEMENT.test(e.opcode)) return elem(spelled(e.args[0])) ?? spelledAs(inferred(e.id));
    return MADE.has(e.opcode) ? plain(spelledAs(inferred(e.id))) : spelledAs(inferred(e.id));
  };
  /** A lambda over the elements of `host`: a secret element is what its parameter is spelled as (print.ts, `arrow`). */
  const over = (lambda: Json, host: Json | undefined, at: number, slot?: Json) => {
    const item = elem(host);
    const p = lambda.params[at];
    if (p && item && isSecret(item)) params.set(p.id, item);
    within(lambda.params.map((q: Json) => [q.name, q === p && item ? item : spelledAs(inferred(q.id))]), () => visit(lambda.expr, slot));
  };
  const visit = (e: Json, slot?: Json): void => {
    const through = e.kind === "let" || (e.kind === "app" && (e.opcode === "ite" || e.opcode === "matchVariant"));
    if (slot && !through) {
      const held = isSecret(spelled(e)), wanted = slot !== OPERAND && isSecret(slot);
      if (held && !wanted) reveal.add(e.id);
      if (!held && wanted) conceal.add(e.id);
      const [heldItem, wantedItem] = [elem(plain(spelled(e))), slot !== OPERAND ? elem(plain(slot)) : undefined];
      if (heldItem && wantedItem && isSecret(heldItem) && !isSecret(wantedItem)) revealEach.add(e.id);
      if (heldItem && wantedItem && !isSecret(heldItem) && isSecret(wantedItem) && !(e.kind === "app" && (e.opcode === "List" || e.opcode === "Set"))) concealEach.set(e.id, wantedItem);
    }
    if (e.kind === "let") {
      const annotated = spelledAs(inferred(e.opdef.expr.id));
      const kept = annotated?.kind === "const" && resolve(annotated).kind === "rec" ? annotated : undefined;
      visit(e.opdef.expr, kept ?? OPERAND);
      return within([[e.opdef.name, kept ?? plain(spelled(e.opdef.expr))]], () => visit(e.expr, slot));
    }
    if (e.kind === "lambda") return within(e.params.map((q: Json) => [q.name, spelledAs(inferred(q.id))]), () => visit(e.expr));
    if (e.kind !== "app") return;
    const a: Json[] = e.args;
    const op: string = e.opcode;
    const own = byName.get(op);
    const kept = slot && slot !== OPERAND ? slot : spelled(e);
    if (OPERATORS.has(op) || op === "field") return visit(a[0], OPERAND), a.slice(1).forEach((x) => visit(x, op === "field" ? undefined : OPERAND));
    if (op === "ite") return visit(a[0], OPERAND), visit(a[1], slot), visit(a[2], slot);
    if (op === "Rec") return a.forEach((x, i) => i % 2 && visit(x, field(record(e, slot), a[i - 1].value)));
    if (op === "with") {
      const held = plain(record(e, slot));
      return visit(a[0], held), visit(a[2], field(held, a[1].value));
    }
    if (op === "List" || op === "Set") {
      const item = elem(kept);
      if (item && isSecret(item)) literals.set(e.id, item);
      return a.forEach((x) => visit(x, item));
    }
    if (op === "append" || op === "concat" || SET_PAIRS.has(op)) {
      const host = plain(spelled(a[0])) ?? (kept === OPERAND ? undefined : plain(kept));
      const item = elem(host);
      return visit(a[0], OPERAND), op === "append" ? visit(a[1], item) : visit(a[1], item && { kind: op === "concat" ? "list" : "set", elem: item });
    }
    if (op === "put" || op === "set") return visit(a[0], slot), a.slice(1).forEach((x, i) => visit(x, i === a.length - 2 ? elem(kept) : undefined));
    if (op === "Map") return a.forEach((pair) => (visit(pair.args[0]), visit(pair.args[1], elem(kept))));
    if (op === "contains" || op === "in") { const [set, x] = op === "in" ? [a[1], a[0]] : a; return visit(set, OPERAND), visit(x, elem(plain(spelled(set)))); }
    if (/^std_(getOr|nthOr)_/.test(op)) return visit(a[0], OPERAND), visit(a[1], OPERAND), visit(a[2], elem(plain(spelled(a[0]))));
    if (op === "matchVariant") return visit(a[0]), a.forEach((x, i) => i % 2 === 0 && i && visit(x.expr, slot));
    if (variants.has(op)) return a.forEach((x) => visit(x, payload(fields(ownerOf(op).type).find((f: Json) => f.fieldName === op.split("::").pop()))));
    if (own) return a.forEach((x, i) => visit(x, signature(own).params[i]?.type));
    if (op === "foldl") {
      if (kept && kept !== OPERAND && isSecret(kept)) folds.set(e.id, kept);
      return visit(a[0], OPERAND), visit(a[1], kept), a[2].kind === "lambda" ? over(a[2], plain(spelled(a[0])), 1, kept) : visit(a[2]);
    }
    a.forEach((x) => (x.kind === "lambda" ? over(x, plain(spelled(a[0])), 0) : visit(x, OPERAND)));
  };
  for (const d of funs) {
    const { params: types, result } = signature(d);
    within(d.expr.params.map((p: Json, i: number) => [p.name, spelledAs(types[i]?.type)]), () => visit(d.expr.expr, result));
  }
  for (const v of vals) visit(v.expr, v.typeAnnotation ?? inferred(v.id));
  return { reveal, conceal, revealEach, concealEach, params, literals, folds };
}
export type Sealing = ReturnType<typeof sealing>;
