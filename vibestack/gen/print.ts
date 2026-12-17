// Quint expressions as TypeScript. Anything outside the supported subset throws with the name of the construct.
import type { Param } from "./classify.ts";
import type { Sealing } from "./secrecy.ts";
import { fail, typeOfIn, type Json, type Types } from "./types.ts";

// Operator precedence, loosest first. Mixed `&&`/`||` is always parenthesised.
const [ARROW, TERNARY, OR, AND, EQ, COMPARE, ADD, MULTIPLY, UNARY, ATOM] = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8];
const BINARY: Record<string, [string, number]> = {
  iadd: ["+", ADD], isub: ["-", ADD], imul: ["*", MULTIPLY],
  ilt: ["<", COMPARE], ilte: ["<=", COMPARE], igt: [">", COMPARE], igte: [">=", COMPARE],
  eq: ["===", EQ], neq: ["!==", EQ],
};
/** Quint's set operations, as array expressions that keep the "no value twice" property. */
type SetArgs = { a: string; b: string; el: string; out: string; not: () => string };
const SET_OPS: Record<string, (x: SetArgs) => string> = {
  contains: ({ a, b }) => `${a}.includes(${b})`,
  in: ({ a, b }) => `${a}.includes(${b})`,
  size: ({ a }) => `${a}.length`,
  intersect: ({ a, b, el }) => `${a}.filter((set_x: ${el}) => ${b}.includes(set_x))`,
  exclude: ({ a, b, el }) => `${a}.filter((set_x: ${el}) => !${b}.includes(set_x))`,
  subseteq: ({ a, b, el }) => `!${a}.some((set_x: ${el}) => !${b}.includes(set_x))`,
  filter: ({ a, b }) => `${a}.filter(${b})`,
  forall: ({ a, not }) => `!${a}.some(${not()})`, // as `every` (LIST_HELPERS)
  exists: ({ a, b }) => `${a}.some(${b})`,
  map: ({ a, b, out }) => `${a}.map(${b}).reduce((set_acc: ${out}[], set_x: ${out}) => set_acc.includes(set_x) ? set_acc : [...set_acc, set_x], ([] as ${out}[]))`,
};

/** Every Quint operator a spec may use, beside the list helpers and builtins below: `print` refuses any other. */
// eslint-disable-next-line no-control-regex
export function printNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

const PRINT_NAME_FIELDS = new Set(["name", "kind", "opcode", "fieldName", "module", "base", "tag", "guard", "fn", "type", "variant", "role"]);

export function printNameValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && PRINT_NAME_FIELDS.has(field) ? printNameText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(printNameValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = printNameText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: printNameValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function printNameName(value: unknown): string {
  return typeof value === "string" ? printNameText(value) : ""
}

export const OPERATORS = new Set([
  ...Object.keys(BINARY), ...Object.keys(SET_OPS), "union", "Set", "iuminus", "idiv", "imod", "not", "and", "or", "implies", "iff", "ite",
  "Map", "put", "set", "get", "keys", "field", "Rec", "with", "matchVariant",
  "List", "append", "concat", "length", "nth", "head", "tail", "select", "foldl",
]);

/** What the printer needs to know about the module an expression is in. */
export interface Scope {
  types: Types;
  /** The type the checker inferred for an expression or parameter, if it recorded one. */
  inferred: (id: number) => Json | undefined;
  /** The declaring module's type for an imported constant, as it appears in a proof bundle. */
  importedConstantType: (name: string) => string | undefined;
  importedDeclaredType?: (name: string) => Json | undefined;
  /** A reference to a definition, as TypeScript spells it. */
  ref: (name: string) => string;
  /** The name of a helper function the module carries for itself (HELPERS in typescript.ts). */
  helper: (which: string) => string;
  /** Checks that a name the spec binds survives translation unchanged. */
  bind: (name: string) => string;
  variants: Set<string>;
  definitions: Set<string>;
  /** Sample sets and `weight_`, `fair_` and `within_` settings, which never reach TypeScript (gen.ts). */
  simulatorOnly: Set<string>;
  /**
   * Whether the code is for the prover rather than for Node. Node's code checks at run time two things the proof takes
   * as given: that integer arithmetic is exact (a number past 2^53 is rounded, where Quint's and Dafny's integers are
   * not, so such a result throws a RangeError), that a divisor is not zero and a list or map holds what is read from
   * it (a RangeError too), and that `==` on records, lists and variants compares their structure (which JavaScript's
   * `===` does not, but Dafny's `==` does). And the prover's code states the type of a value where LemmaScript cannot
   * infer it (`Expected`). Otherwise the two are the same text.
   */
  proof: boolean;
  /** In the module Node runs, where a secret is a brand: the expressions whose type changes there (secrecy.ts). */
  sealing?: Sealing;
}

type Expected = "typed" | "strings" | "none" | "fields";
type IntMode = "auto" | "wide" | "narrow";
type Printed = [text: string, prec: number, wide: boolean];

export const LIST_HELPERS: Record<string, { init: string; step: (acc: string, body: string) => string; method?: string }> = {
  every: { init: "true", step: (acc, body) => `${acc} and (${body})` },
  some: { init: "false", step: (acc, body) => `${acc} or (${body})`, method: "some" },
  listMap: { init: "List()", step: (acc, body) => `${acc}.append(${body})`, method: "map" },
  includes: { init: "false", step: (acc, body) => `${acc} or ${body}` },
};
const LIST_HELPER = new RegExp(`^std_(${Object.keys(LIST_HELPERS).join("|")})_`);

export const BUILTINS: Record<string, string> = {
  getOr: "(std_m: a -> b, std_k: a, std_d: b): b = if (std_m.keys().contains(std_k)) std_m.get(std_k) else std_d",
  nthOr: "(std_xs: List[a], std_i: int, std_d: a): a = if (0 <= std_i and std_i < std_xs.length()) std_xs.nth(std_i) else std_d",
  removeAt: "(std_xs: List[a], std_i: int): List[a] = if (0 <= std_i and std_i < std_xs.length()) std_xs.slice(0, std_i).concat(std_xs.slice(std_i + 1, std_xs.length())) else std_xs",
};
export const BUILTIN = new RegExp(`^std_(${Object.keys(BUILTINS).join("|")})_`);

const MIN_SAFE_BIG = -9007199254740991n;
const MAX_SAFE_BIG = 9007199254740991n;
const fitsSafeNumber = (v: number | bigint): boolean =>
  typeof v === "bigint" ? v >= MIN_SAFE_BIG && v <= MAX_SAFE_BIG : Number.isSafeInteger(v);

const STD_NUM_WIDE_VALS = new Set([
  "num_MIN_I64", "num_MAX_I64", "num_MAX_U64",
  "num_MIN_I128", "num_MAX_I128", "num_MAX_U128",
  "num_MIN_I256", "num_MAX_I256", "num_MAX_U256",
]);
const STD_NUM_WIDE_PARAM_FUNS = new Set([
  "num_isSafeInt", "num_isI64", "num_isU64", "num_isI128", "num_isU128", "num_isI256", "num_isU256",
  "num_lawSafeIntFitsInI64", "num_lawU64FitsInU128", "num_lawU128FitsInU256",
]);

/** The set and the value of a membership test, whichever way round it is written. */
const members = (op: string, a: Json[]): [Json, Json] => (op === "in" ? [a[1], a[0]] : [a[0], a[1]]);

/** `-1` arrives as `iuminus(1)`: the literal it is, or undefined. */
const negative = (e: Json): Json | undefined => {
  if (e.kind !== "app" || e.opcode !== "iuminus" || e.args[0].kind !== "int") return undefined;
  const v = e.args[0].value;
  return { kind: "int", id: e.id, value: typeof v === "bigint" ? -v : v === 0 ? 0 : -v };
};

/** Puts a binding back as it was before an inner scope shadowed it. */
const restore = <V>(m: Map<string, V>, k: string, v: V | undefined) => (v === undefined ? m.delete(k) : m.set(k, v));
const intern = <T>(list: T[], index: Map<string, number>, key: string, value: T): number => {
  let i = index.get(key);
  if (i === undefined) { i = list.push(value) - 1; index.set(key, i); }
  return i;
};
const flatOp = (e: Json, op: string): Json[] => (e.kind === "app" && e.opcode === op ? e.args.flatMap((x: Json) => flatOp(x, op)) : [e]);
const tagOf = (variant: string) => JSON.stringify(variant.split("::").pop());
const holdsLiteral = (e: Json): boolean =>
  e.kind === "app" && (e.opcode === "List" || e.opcode === "append" || (e.opcode === "concat" && (holdsLiteral(e.args[0]) || holdsLiteral(e.args[1]))));
const formatJoined = ([first, ...rest]: (string | string[])[]): string => {
  const args: (string | string[])[] = [];
  for (const p of rest) {
    const prev = args.at(-1);
    if (Array.isArray(p) && Array.isArray(prev)) prev.push(...p);
    else args.push(Array.isArray(p) ? [...p] : p);
  }
  return `${first as string}.concat(${args.map((p) => (Array.isArray(p) ? `[${p.join(", ")}]` : p)).join(", ")})`;
};

/** An expression of the module Node runs, revealed, concealed or mapped element by element as its sealing says (secrecy.ts). */
function seal(sealing: Sealing, id: number, printed: Printed, call: (which: "reveal" | "conceal", inner: string, typeArg?: string) => string, tsType: (t: Json) => string): Printed {
  const operand = ([text, prec]: Printed) => (prec < ATOM ? `(${text})` : text);
  const each = sealing.concealEach.get(id);
  let out = printed;
  if (sealing.reveal.has(id)) out = [call("reveal", out[0]), ATOM, out[2]];
  if (sealing.revealEach.has(id)) out = [`${operand(out)}.map((x) => ${call("reveal", "x")})`, ATOM, false];
  if (each) out = [`${operand(out)}.map((x) => ${call("conceal", "x", `<${tsType(each)}>`)})`, ATOM, false];
  if (sealing.conceal.has(id)) out = [call("conceal", out[0]), ATOM, out[2]];
  return out;
}

class ExprPrinter {
  readonly scope: Scope;
  readonly typeOf: (id: number) => Json;
  readonly helpers = new Set<string>();
  readonly lookups: { map: string; key: string; of: string; stored: string }[] = [];
  readonly lookupIndex = new Map<string, number>();
  readonly nthOrs: string[] = [];
  readonly nthOrIndex = new Map<string, number>();
  readonly removeAts: string[] = [];
  readonly removeAtIndex = new Map<string, number>();
  readonly unions: string[] = [];
  readonly unionIndex = new Map<string, number>();
  readonly typings: string[] = [];
  readonly typingIndex = new Map<string, number>();
  readonly renamed = new Map<string, string>();
  readonly matchedAs = new Map<string, string>();
  locals = new Map<string, string>();
  wideLocals = new Set<string>();
  readonly wideVals = new Set<string>();
  readonly funDecls = new Map<string, { params: Json[]; result: Json }>();
  usesBigInt = false;
  localId = 0;
  nesting = 0;
  expected: Expected = "typed";
  intMode: IntMode = "auto";
  currentSlot: Json | undefined;
  constant = false;

  constructor(scope: Scope) {
    this.scope = scope;
    this.typeOf = typeOfIn(scope.inferred);
  }

  forSimulator(n: string): never {
    return fail(`\`${n}\` is for the simulator only (a sample set or a weight_, fair_ or within_ setting) and cannot be used in a definition`);
  }

  prepare(defs: { vals: Json[]; funs: Json[]; sig: (d: Json) => { params: Param[]; result: Json } }) {
    const { types, inferred } = this.scope;
    this.wideVals.clear();
    this.funDecls.clear();
    for (const v of defs.vals) {
      const t = v.typeAnnotation ?? inferred(v.id);
      if (types.isWideInt(t)) this.wideVals.add(v.name);
    }
    for (const f of defs.funs) {
      const s = defs.sig(f);
      const params = f.expr.params.map((p: Json, i: number) => p.typeAnnotation ?? s.params[i].type);
      const result = f.typeAnnotation?.res ?? s.result;
      this.funDecls.set(f.name, { params, result });
    }
  }

  at<T>(where: Expected, render: () => T): T {
    const outer = this.expected;
    this.expected = where;
    try { return render(); } finally { this.expected = outer; }
  }

  withIntMode<T>(mode: IntMode, render: () => T): T {
    const outer = this.intMode;
    this.intMode = mode;
    try { return render(); } finally { this.intMode = outer; }
  }

  withSlot<T>(slot: Json | undefined, render: () => T): T {
    const outer = this.currentSlot;
    this.currentSlot = slot;
    try { return render(); } finally { this.currentSlot = outer; }
  }

  within(): Expected { return this.expected === "typed" || this.expected === "fields" ? "typed" : "none"; }

  ascribe(text: string, type: string) {
    return `${this.scope.helper(`typed${intern(this.typings, this.typingIndex, type, type)}`)}(${text})`;
  }

  variant(text: string, owner: Json): Printed {
    const { proof, types } = this.scope;
    return [proof && (this.expected === "none" || (this.expected === "strings" && types.tagged(owner.type)) || (this.expected === "fields" && !types.tagged(owner.type)))
      ? this.ascribe(text, types.typeName(owner)) : text, ATOM, false];
  }

  reference(name: string) { return this.locals.get(name) ?? this.scope.ref(name); }

  scoped<T>(names: string[], render: () => T, wideParams: ReadonlySet<string> = new Set()): T {
    const outer = this.locals;
    const outerWide = this.wideLocals;
    this.locals = new Map([...outer, ...names.map((name) => [name, name] as const)]);
    this.wideLocals = new Set([...outerWide]);
    for (const name of names) {
      if (wideParams.has(name)) this.wideLocals.add(name);
      else this.wideLocals.delete(name);
    }
    try { return render(); } finally { this.locals = outer; this.wideLocals = outerWide; }
  }

  sealed(e: Json, printed: Printed): Printed {
    const { sealing, helper, types } = this.scope;
    return sealing ? seal(sealing, e.id, printed, (which, inner, typeArg = "") => `${helper(which)}${typeArg}(${(this.helpers.add(which), inner)})`, types.tsType) : printed;
  }

  exRaw(e: Json): Printed {
    this.nesting++;
    const result = this.sealed(e, this.print(e));
    this.nesting--;
    if (result[2]) this.usesBigInt = true;
    return result;
  }

  wrapPrec(text: string, prec: number, min: number) { return prec < min ? `(${text})` : text; }

  ex(e: Json, min = ARROW): string {
    const [text, prec] = this.exRaw(e);
    return this.wrapPrec(text, prec, min);
  }

  promoteBig(e: Json, text: string, prec: number, wide: boolean, min: number): string {
    if (wide) return this.wrapPrec(text, prec, min);
    this.usesBigInt = true;
    const lit = e.kind === "int" ? e : negative(e);
    if (lit) {
      const big = `${lit.value}n`;
      return this.wrapPrec(big, lit.value < 0 ? UNARY : ATOM, min);
    }
    return `BigInt(${text})`;
  }

  exSlot(e: Json, slot: Json | undefined, min = ARROW): string {
    const { proof, types, helper } = this.scope;
    if (proof || !slot) return this.ex(e, min);
    if (types.isWideInt(slot)) {
      const [text, prec, wide] = this.withSlot(slot, () => this.withIntMode("wide", () => this.exRaw(e)));
      return this.promoteBig(e, text, prec, wide, min);
    }
    if (types.resolve(slot).kind === "int") {
      const [text, prec, wide] = this.withSlot(slot, () => this.withIntMode("narrow", () => this.exRaw(e)));
      if (wide) return `${helper("exact")}(Number(${(this.helpers.add("exact"), text)}))`;
      return this.wrapPrec(text, prec, min);
    }
    return this.withSlot(slot, () => this.withIntMode("auto", () => this.ex(e, min)));
  }

  importedFieldType(e: Json): Json | undefined {
    if (e.kind === "name" && !this.locals.has(e.name)) return this.scope.importedDeclaredType?.(e.name);
    if (e.kind !== "app" || e.opcode !== "field") return undefined;
    const parent = this.importedFieldType(e.args[0]);
    return parent && this.fieldTypeOf(this.scope.types.resolve(parent), e.args[1].value);
  }

  declaredRec(e: Json, slot?: Json): Json | undefined {
    const { types, inferred } = this.scope;
    const declared = slot ?? this.importedFieldType(e);
    if (declared && types.resolve(declared).kind === "rec") return types.resolve(declared);
    const inf = inferred(e.id);
    if (!inf) return undefined;
    const d = types.named(inf, "rec");
    if (d) return types.resolve(d.type);
    const r = types.resolve(inf);
    return r.kind === "rec" ? r : undefined;
  }

  fieldTypeOf(rec: Json | undefined, name: string): Json | undefined {
    return rec && rec.kind === "rec" ? this.scope.types.fields(rec).find((f) => f.fieldName === name)?.fieldType : undefined;
  }

  mapKey(m: Json, k: Json) {
    const t = this.scope.types.resolve(this.typeOf(m.id));
    return this.scope.types.storedKey(t, this.exSlot(k, t.arg, ADD + 1));
  }

  putProof(m: string, t: Json, key: string, value: string) {
    return `({ ...${m}, [${key}]: ${value} } as ${this.scope.types.tsType(t)})`;
  }

  lookup(m: Json, k: Json, d: Json): Printed {
    const { types, helper, proof } = this.scope;
    const t = types.resolve(this.typeOf(m.id));
    const entry = { map: types.tsType(t), key: types.tsType(t.arg), of: types.tsType(t.res), stored: types.storedKey(t, "k") };
    const i = intern(this.lookups, this.lookupIndex, `${entry.map}\0${entry.key}`, entry);
    const args = this.at("typed", () => [this.ex(m, TERNARY), this.exSlot(k, t.arg, TERNARY), this.exSlot(d, t.res, TERNARY)].join(", "));
    return [`${helper(`lookup${i}`)}(${args})`, ATOM, !proof && types.isWideInt(t.res)];
  }

  nthOrHelper(xs: Json, idx: Json, d: Json): Printed {
    const { types, helper, proof } = this.scope;
    const elemType = types.resolve(this.typeOf(xs.id)).elem;
    const elem = types.tsType(elemType);
    const i = intern(this.nthOrs, this.nthOrIndex, elem, elem);
    const args = this.at("typed", () => [this.ex(xs, TERNARY), this.exSlot(idx, { kind: "int" }, TERNARY), this.exSlot(d, elemType, TERNARY)].join(", "));
    return [`${helper(`nthOr${i}`)}(${args})`, ATOM, !proof && types.isWideInt(elemType)];
  }

  removeAtHelper(xs: Json, idx: Json): Printed {
    const { types, helper } = this.scope;
    const elem = types.tsType(types.resolve(this.typeOf(xs.id)).elem);
    const i = intern(this.removeAts, this.removeAtIndex, elem, elem);
    const args = this.at("typed", () => [this.ex(xs, TERNARY), this.exSlot(idx, { kind: "int" }, TERNARY)].join(", "));
    return [`${helper(`removeAt${i}`)}(${args})`, ATOM, false];
  }

  exact(text: string, prec: number): Printed {
    return this.scope.proof ? [text, prec, false] : [`${this.scope.helper("exact")}(${(this.helpers.add("exact"), text)})`, ATOM, false];
  }

  partial(which: "nth" | "get", from: string, index: string, wide = false): Printed {
    const { proof, helper } = this.scope;
    return [proof ? `${from}[${index}]${which === "get" ? "!" : ""}` : `${helper(which)}(${(this.helpers.add(which), from)}, ${index})`, ATOM, !proof && wide];
  }

  comparable(e: Json) {
    return !this.scope.types.holdsSet(this.typeOf(e.id)) || fail("== and includes on a value that holds a set are not supported: in the proof a set is a sequence, compared in order; compare sets with subseteq both ways");
  }

  equal(a: string, b: string) {
    return `${this.scope.helper("equal")}(${(this.helpers.add("equal"), a)}, ${b})`;
  }

  typed(text: string, e: Json): string {
    const { types, sealing, proof } = this.scope;
    const d = this.nesting > 1 ? types.named(this.typeOf(e.id), "rec") : undefined;
    if (sealing && d && types.isSecret({ kind: "const", name: d.name })) return text;
    return !d ? text : proof && this.expected === "strings" ? this.ascribe(text, types.typeName(d)) : `(${text} as ${types.typeName(d)})`;
  }

  pairs(args: Json[], rec?: Json) {
    return this.at(this.within(), () => args.flatMap((_, i) => (i % 2 ? [] : [`${args[i].value}: ${this.exSlot(args[i + 1], this.fieldTypeOf(rec, args[i].value), TERNARY)}`])));
  }

  unroll(e: Json, where: Expected = "typed", rec?: Json): { base: Json; updates: string[] } {
    const updates: string[] = [];
    for (; e.kind === "app" && e.opcode === "with"; e = e.args[0]) {
      const fType = this.fieldTypeOf(rec, e.args[1].value);
      updates.unshift(`${e.args[1].value}: ${this.at(where, () => this.exSlot(e.args[2], fType, TERNARY))}`);
    }
    return { base: e, updates };
  }

  parts(e: Json, elemSlot?: Json): (string | string[])[] {
    return e.kind === "app" && e.opcode === "append" ? [...this.parts(e.args[0], elemSlot), [this.at(this.within(), () => this.exSlot(e.args[1], elemSlot, TERNARY))]]
      : e.kind === "app" && e.opcode === "concat" ? [...this.parts(e.args[0], elemSlot), ...this.parts(e.args[1], elemSlot)]
      : [this.ex(e, ATOM)];
  }

  joined(e: Json, elemSlot?: Json): string { return formatJoined(this.parts(e, elemSlot)); }

  arrow(params: Json[], result: Json, not = false, paramSlots?: (Json | undefined)[], resultSlot?: Json): string {
    const { types, inferred, bind, proof } = this.scope;
    const hidden = params.map((p) => [p.name, this.renamed.get(p.name), this.matchedAs.get(p.name)] as const);
    for (const [n] of hidden) { this.renamed.delete(n); this.matchedAs.delete(n); }
    const wideParams = new Set<string>();
    const paramType = (p: Json, i: number): Json | undefined => paramSlots?.[i] ?? inferred(p.id);
    if (!proof) {
      params.forEach((p, i) => {
        const pt = paramType(p, i);
        if (types.isWideInt(pt)) wideParams.add(p.name);
      });
    }
    const text = this.scoped(params.map((p) => p.name), () => (not ? `!${this.ex(result, ATOM)}` : this.exSlot(result, resultSlot, TERNARY)), wideParams);
    for (const [n, r, m] of hidden) { restore(this.renamed, n, r); restore(this.matchedAs, n, m); }
    const param = (p: Json, i: number) => {
      const pt = this.scope.sealing?.params.get(p.id) ?? paramType(p, i);
      return pt ? `${bind(p.name)}: ${types.tsType(pt)}` : bind(p.name);
    };
    return `(${params.map(param).join(", ")}) => ${text.startsWith("{") ? `(${text})` : text}`;
  }

  printBinary(op: string, a: Json[]): Printed {
    const { types, variants, proof } = this.scope;
    const [symbol, prec] = BINARY[op];
    const compares = op === "eq" || op === "neq";
    const bare = (x: Json) => x.kind === "name" && variants.has(x.name) && !this.locals.has(x.name) && types.tagged(types.ownerOf(x.name).type);
    const lone = compares ? a.findIndex(bare) : -1;
    if (lone >= 0) return [`${this.ex(a[1 - lone], ATOM)}.tag ${symbol} ${tagOf(a[lone].name)}`, EQ, false];
    const sideRaw = (x: Json) => this.withIntMode("auto", () => (compares ? this.at("strings", () => this.exRaw(x)) : this.exRaw(x)));
    const structural = compares && !types.isScalar(this.typeOf(a[0].id)) && this.comparable(a[0]);
    if (structural && !proof) {
      const [l0] = sideRaw(a[0]);
      const [l1] = sideRaw(a[1]);
      return op === "eq" ? [this.equal(l0, l1), ATOM, false] : [`!${this.equal(l0, l1)}`, UNARY, false];
    }
    const [t0, p0, w0] = sideRaw(a[0]);
    const [t1, p1, w1] = sideRaw(a[1]);
    if (!proof && (w0 || w1)) {
      const lhs = this.promoteBig(a[0], t0, p0, w0, prec);
      const rhs = this.promoteBig(a[1], t1, p1, w1, prec + 1);
      return [`${lhs} ${symbol} ${rhs}`, prec, prec === ADD || prec === MULTIPLY];
    }
    const text = `${this.wrapPrec(t0, p0, prec)} ${symbol} ${this.wrapPrec(t1, p1, prec + 1)}`;
    return prec === ADD || prec === MULTIPLY ? this.exact(text, prec) : [text, prec, false];
  }

  printCoreOp(e: Json, op: string, a: Json[]): Printed | undefined {
    const { types, inferred, helper, proof } = this.scope;
    const { isWideInt, resolve, isScalar, keyOf, storedKey, mapKeyTsType, tsType } = types;
    const recv = () => this.at("none", () => this.withIntMode("auto", () => this.ex(a[0], ATOM)));
    switch (op) {
      case "iuminus": {
        const [t0, p0, w0] = this.withIntMode("auto", () => this.exRaw(a[0]));
        if (!proof && w0) return [`0n - ${this.wrapPrec(t0, p0, ADD + 1)}`, ADD, true];
        return this.exact(`0 - ${this.wrapPrec(t0, p0, ADD + 1)}`, ADD);
      }
      case "idiv": {
        const [t0, p0, w0] = this.withIntMode("auto", () => this.exRaw(a[0]));
        const [t1, p1, w1] = this.withIntMode("auto", () => this.exRaw(a[1]));
        if (!proof && (w0 || w1)) {
          this.helpers.add("quotientBig");
          return [`${helper("quotientBig")}(${this.promoteBig(a[0], t0, p0, w0, TERNARY)}, ${this.promoteBig(a[1], t1, p1, w1, TERNARY)})`, ATOM, true];
        }
        this.helpers.add("quotient");
        return [`${helper("quotient")}(${this.wrapPrec(t0, p0, TERNARY)}, ${this.wrapPrec(t1, p1, TERNARY)})`, ATOM, false];
      }
      case "imod": {
        const [t0, p0, w0] = this.withIntMode("auto", () => this.exRaw(a[0]));
        const [t1, p1, w1] = this.withIntMode("auto", () => this.exRaw(a[1]));
        if (!proof && (w0 || w1)) {
          this.helpers.add("remainderBig");
          return [`${helper("remainderBig")}(${this.promoteBig(a[0], t0, p0, w0, TERNARY)}, ${this.promoteBig(a[1], t1, p1, w1, TERNARY)})`, ATOM, true];
        }
        this.helpers.add("quotient").add("remainder");
        return [`${helper("remainder")}(${this.wrapPrec(t0, p0, TERNARY)}, ${this.wrapPrec(t1, p1, TERNARY)})`, ATOM, false];
      }
      case "Map": {
        const mapType = this.currentSlot && resolve(this.currentSlot).kind === "fun" ? resolve(this.currentSlot) : resolve(this.typeOf(e.id));
        const map = tsType(mapType);
        if (proof) {
          const empty = `(new Map<${tsType(keyOf(mapType))}, ${tsType(mapType.res)}>() as unknown as ${map})`;
          return [this.at("none", () => a.reduce((m, pair) => this.putProof(m, mapType, this.mapKey(e, pair.args[0]), this.ex(pair.args[1], TERNARY)), empty)), ATOM, false];
        }
        this.helpers.add("mapNew");
        const kTs = mapKeyTsType(mapType);
        const vTs = tsType(mapType.res);
        if (!a.length) return [`${helper("mapNew")}<${kTs}, ${vTs}>()`, ATOM, false];
        const entries = this.at("none", () => a.map((pair) => `[${storedKey(mapType, this.exSlot(pair.args[0], mapType.arg, ADD + 1))}, ${this.exSlot(pair.args[1], mapType.res, TERNARY)}]`).join(", "));
        return [`${helper("mapNew")}<${kTs}, ${vTs}>([${entries}])`, ATOM, false];
      }
      case "put": case "set": {
        const t = this.currentSlot && resolve(this.currentSlot).kind === "fun" ? resolve(this.currentSlot) : resolve(this.typeOf(a[0].id));
        if (proof) return [this.putProof(recv(), t, ...this.at("none", () => [this.mapKey(a[0], a[1]), this.ex(a[2], TERNARY)] as const)), ATOM, false];
        this.helpers.add("mapPut");
        const base = this.at("none", () => this.exSlot(a[0], t, ATOM));
        const [k, v] = this.at("none", () => [storedKey(t, this.exSlot(a[1], t.arg, ADD + 1)), this.exSlot(a[2], t.res, TERNARY)] as const);
        return [`${helper("mapPut")}(${base}, ${k}, ${v})`, ATOM, false];
      }
      case "get": {
        const t = resolve(this.typeOf(a[0].id));
        return this.partial("get", recv(), this.at("none", () => this.mapKey(a[0], a[1])), isWideInt(t.res));
      }
      case "keys": return fail("a map cannot be listed or iterated, only asked about one key: write `m.keys().contains(k)`, and keep a list of keys beside the map if you need to go through them");
      case "not": return [`!${this.withIntMode("auto", () => this.ex(a[0], ATOM))}`, UNARY, false];
      case "and": return [flatOp(e, "and").map((x) => this.withIntMode("auto", () => this.ex(x, AND + 1))).join(" && "), AND, false];
      case "or": return [flatOp(e, "or").map((x) => this.withIntMode("auto", () => this.ex(x, AND + 1))).join(" || "), OR, false];
      case "implies": return [`!${this.withIntMode("auto", () => this.ex(a[0], ATOM))} || ${this.withIntMode("auto", () => this.ex(a[1], AND + 1))}`, OR, false];
      case "iff": return [`${this.withIntMode("auto", () => this.ex(a[0], EQ + 1))} === ${this.withIntMode("auto", () => this.ex(a[1], EQ + 1))}`, EQ, false];
      case "ite": {
        const cond = this.withIntMode("auto", () => this.ex(a[0], OR));
        const [t1, p1, w1] = this.exRaw(a[1]);
        const [t2, p2, w2] = this.exRaw(a[2]);
        if (!proof && (w1 || w2)) {
          return [`${cond} ? ${this.promoteBig(a[1], t1, p1, w1, OR)} : ${this.promoteBig(a[2], t2, p2, w2, OR)}`, TERNARY, true];
        }
        return [`${cond} ? ${this.wrapPrec(t1, p1, OR)} : ${this.wrapPrec(t2, p2, OR)}`, TERNARY, false];
      }
      case "field": {
        const base = a[0].kind === "name" && this.renamed.has(a[0].name) ? this.renamed.get(a[0].name) : recv();
        const rec = this.declaredRec(a[0]);
        const fType = this.fieldTypeOf(rec, a[1].value);
        const wide = !proof && (isWideInt(inferred(e.id)) || isWideInt(fType));
        return [`${base}.${a[1].value}`, ATOM, wide];
      }
      case "Rec": {
        const rec = this.declaredRec(e, this.currentSlot);
        return [this.typed(`{ ${this.pairs(a, rec).join(", ")} }`, e), ATOM, false];
      }
      case "with": {
        const rec = this.declaredRec(e, this.currentSlot);
        const { base, updates } = this.unroll(e, "typed", rec);
        return [this.typed(`{ ...${this.ex(base, ATOM)}, ${updates.join(", ")} }`, e), ATOM, false];
      }
      case "List": {
        const listType = this.currentSlot && resolve(this.currentSlot).kind === "list" ? resolve(this.currentSlot) : resolve(this.typeOf(e.id));
        const items = `[${this.at(this.within(), () => a.map((x) => this.exSlot(x, listType.elem, TERNARY))).join(", ")}]`;
        return [this.scope.sealing?.literals.has(e.id) ? `(${items} as ${tsType(this.scope.sealing.literals.get(e.id)!)}[])` : a.length && this.nesting <= 1 ? items : `(${items} as ${tsType(listType)})`, ATOM, false];
      }
      case "append": case "concat": {
        const listType = this.currentSlot && resolve(this.currentSlot).kind === "list" ? resolve(this.currentSlot) : resolve(this.typeOf(e.id));
        return [this.joined(e, listType.elem), ATOM, false];
      }
      case "length": return [`${recv()}.length`, ATOM, false];
      case "nth": {
        const elem = resolve(this.typeOf(a[0].id)).elem;
        return this.partial("nth", recv(), this.exSlot(a[1], { kind: "int" }), isWideInt(elem));
      }
      case "head": {
        const elem = resolve(this.typeOf(a[0].id)).elem;
        return this.partial("nth", recv(), "0", isWideInt(elem));
      }
      case "tail": return [`${recv()}.slice(1)`, ATOM, false];
      case "select": {
        const elem = resolve(this.typeOf(a[0].id)).elem;
        const pred = a[1].kind === "lambda" ? this.arrow(a[1].params, a[1].expr, false, [elem]) : this.ex(a[1]);
        return [`${recv()}.filter(${pred})`, ATOM, false];
      }
      case "foldl": {
        const [acc, item] = a[2].kind === "lambda" ? a[2].params : [];
        const which = acc?.name.match(LIST_HELPER)?.[1] ?? "";
        const method = LIST_HELPERS[which]?.method;
        const inner = a[2].expr?.args?.[1];
        const elemType = resolve(this.typeOf(a[0].id)).elem;
        const src = () => this.withSlot(undefined, () => recv());
        if (which === "every") return [`!${src()}.some(${this.arrow([item], inner, true, [elemType])})`, UNARY, false];
        const mapped = () => (proof && method === "map" && holdsLiteral(a[0]) ? this.ascribe(src(), tsType(this.typeOf(a[0].id))) : src());
        if (method && !(proof && this.constant && method === "map")) {
          const outElem = method === "map" ? (this.currentSlot && resolve(this.currentSlot).kind === "list" ? resolve(this.currentSlot).elem : resolve(this.typeOf(e.id)).elem) : undefined;
          return [`${mapped()}.${method}(${this.at(this.within(), () => this.arrow([item], inner, false, [elemType], outElem))})`, ATOM, false];
        }
        if (which === "includes") {
          const [v, t] = [inner.args[1], this.typeOf(inner.args[1].id)];
          const value = this.at("none", () => this.exSlot(v, elemType, TERNARY));
          return [isScalar(t) || (this.comparable(v) && proof) ? `${src()}.includes(${value})` : `${src()}.some((x0: ${tsType(t)}) => ${this.equal("x0", value)})`, ATOM, false];
        }
        const accSlot = this.currentSlot ?? inferred(e.id);
        const [initText, initPrec, initWide] = this.at("none", () => (
          !proof && isWideInt(accSlot)
            ? this.withIntMode("wide", () => this.exRaw(a[1]))
            : this.exRaw(a[1])
        ));
        const initPrinted = !proof && isWideInt(accSlot) ? this.promoteBig(a[1], initText, initPrec, initWide, TERNARY) : this.wrapPrec(initText, initPrec, TERNARY);
        const accIsWide = !proof && (initWide || isWideInt(accSlot));
        const accParamSlot = accIsWide ? (isWideInt(accSlot) ? accSlot : { kind: "const", name: "BigInt" }) : inferred(acc?.id);
        const reducer = a[2].kind === "lambda"
          ? this.at("typed", () => this.arrow(a[2].params, a[2].expr, false, [accParamSlot, elemType], accParamSlot))
          : this.at("typed", () => this.ex(a[2]));
        const into = this.scope.sealing?.folds.get(e.id);
        return [`${src()}.reduce${into ? `<${tsType(into)}>` : ""}(${reducer}, ${initPrinted})`, ATOM, accIsWide];
      }
      default: return undefined;
    }
  }

  printTailApp(e: Json, op: string, a: Json[]): Printed {
    const { types, inferred, helper, variants, proof } = this.scope;
    const { isWideInt, fields, resolve, payload, tagged, setElem, ownerOf, typeName, tsType } = types;
    if (variants.has(op)) {
      const owner = ownerOf(op);
      const tagName = op.split("::").pop()!;
      const variantField = fields(owner.type).find((f: Json) => f.fieldName === tagName);
      const carried = variantField ? payload(variantField) : undefined;
      const { base, updates } = this.unroll(a[0], "fields", carried);
      if (base.kind === "name" && this.matchedAs.get(base.name) === tagName)
        return [updates.length ? `({ ...${this.renamed.get(base.name)}, ${updates.join(", ")} } as ${typeName(owner)})` : this.renamed.get(base.name)!, ATOM, false];
      if (a[0].kind !== "app" || a[0].opcode !== "Rec") fail(`${op}(…): give the record field by field, or update the value matched in the ${op} arm`);
      return this.variant(`({ ${[`tag: ${tagOf(op)}`, ...this.at("typed", () => this.pairs(a[0].args, carried))].join(", ")} } as ${typeName(owner)})`, owner);
    }
    if (op === "matchVariant") {
      if (a[0].kind !== "name") fail("`match` must be on a name; bind the value with `val` first");
      const subject = this.withIntMode("auto", () => this.ex(a[0], ATOM));
      const isTagged = tagged(resolve(this.typeOf(a[0].id)));
      const arms: { test?: string; expr: Json; printed: Printed }[] = [];
      for (let i = 1; i < a.length; i += 2) {
        const binder = a[i + 1].params[0]?.name;
        const bound = binder && binder !== "_";
        const outer = bound ? [this.renamed.get(binder), this.matchedAs.get(binder)] : [];
        if (bound) { this.renamed.set(binder, subject); this.matchedAs.set(binder, a[i].value); }
        const printed = this.exRaw(a[i + 1].expr);
        if (bound) { restore(this.renamed, binder, outer[0]); restore(this.matchedAs, binder, outer[1]); }
        arms.push({ test: a[i].value === "_" ? undefined : `${subject}${isTagged ? ".tag" : ""} === ${JSON.stringify(a[i].value)}`, expr: a[i + 1].expr, printed });
      }
      const anyWide = !proof && arms.some((arm) => arm.printed[2]);
      const renderArm = (arm: (typeof arms)[number]) =>
        anyWide ? this.promoteBig(arm.expr, arm.printed[0], arm.printed[1], arm.printed[2], OR) : this.wrapPrec(arm.printed[0], arm.printed[1], OR);
      const last = arms.pop()!;
      return [arms.reduceRight((rest, arm) => `${arm.test} ? ${renderArm(arm)} : ${rest}`, renderArm(last)), arms.length ? TERNARY : OR, anyWide];
    }
    const [x, y] = members(op, a);
    if ((op === "contains" || op === "in") && x.opcode === "keys") {
      if (proof) return [this.at("none", () => `(${this.mapKey(x.args[0], y)}) in ${this.ex(x.args[0], COMPARE + 1)}`), COMPARE, false];
      this.helpers.add("mapHas");
      return [this.at("none", () => `${helper("mapHas")}(${this.withIntMode("auto", () => this.ex(x.args[0], TERNARY))}, ${this.mapKey(x.args[0], y)})`), ATOM, false];
    }
    const setElemInfo = (t: Json): { elemType?: Json; el: string } => {
      if (resolve(t.elem).kind === "var") return { el: proof ? "number" : "never" };
      const elemType = setElem(t);
      return { elemType, el: tsType(elemType) };
    };
    if (op === "union") {
      const t = resolve(this.typeOf(x.id));
      if (t.kind !== "set") return fail("'union' is supported on sets only");
      const { el: elem } = setElemInfo(t);
      const index = intern(this.unions, this.unionIndex, elem, elem);
      const args = this.at("none", () => this.withIntMode("auto", () => [x, y].map((arg) => this.ex(arg, TERNARY)).join(", ")));
      return [helper("union" + index) + "(" + args + ")", ATOM, false];
    }
    if (SET_OPS[op]) {
      const t = resolve(this.typeOf(x.id));
      if (t.kind !== "set") return fail(`\`${op}\` is supported on sets only`);
      const { elemType, el } = setElemInfo(t);
      const not = () => (y.kind === "lambda" ? this.arrow(y.params, y.expr, true, elemType ? [elemType] : undefined) : `(set_x: ${el}) => !${this.ex(y, ATOM)}(set_x)`);
      const outInfo = op === "map" ? setElemInfo(resolve(this.typeOf(e.id))) : { elemType, el };
      const bStr = !y ? ""
        : op === "contains" || op === "in" ? (elemType ? this.exSlot(y, elemType, ATOM) : this.ex(y, ATOM))
        : y.kind === "lambda" ? this.arrow(y.params, y.expr, false, elemType ? [elemType] : undefined, op === "map" ? outInfo.elemType : undefined)
        : this.ex(y, ATOM);
      const text = this.at("none", () => SET_OPS[op]({ a: this.withIntMode("auto", () => this.ex(x, ATOM)), b: bStr, el, out: outInfo.el, not }));
      return [text, text.startsWith("!") ? UNARY : ATOM, false];
    }
    if (op === "Set") {
      const setType = this.currentSlot && resolve(this.currentSlot).kind === "set" ? resolve(this.currentSlot) : resolve(this.typeOf(e.id));
      if (a.length === 0 && resolve(setType.elem).kind === "var") {
        return [`([] as ${proof ? "number" : "never"}[])`, ATOM, false];
      }
      const el = setElem(setType);
      const distinct = [...new Set(this.at(this.within(), () => a.map((item) => this.exSlot(item, el, TERNARY))))];
      const literal = (item: Json) => ["int", "str", "bool"].includes(item.kind) || !!negative(item) || (item.kind === "name" && variants.has(item.name));
      if (a.length > 1 && !a.every(literal)) fail("Set(…) with several members that are not literals could hold the same value twice; write Set(a).union(Set(b))");
      const items = `[${distinct.join(", ")}]`;
      return [this.scope.sealing?.literals.has(e.id) ? `(${items} as ${tsType(this.scope.sealing.literals.get(e.id)!)}[])` : distinct.length && this.nesting <= 1 && (proof || resolve(el).kind !== "sum") ? items : `(${items} as ${tsType(el)}[])`, ATOM, false];
    }
    const target = this.reference(op);
    const localSig = this.funDecls.get(op);
    const isStdNumPred = STD_NUM_WIDE_PARAM_FUNS.has(target);
    const argStrs = this.at("typed", () => a.map((arg, i) => {
      if (!proof && isStdNumPred && i === 0) {
        const [text, prec, wide] = this.withIntMode("wide", () => this.exRaw(arg));
        return this.promoteBig(arg, text, prec, wide, TERNARY);
      }
      const pSlot = localSig?.params[i];
      return pSlot ? this.exSlot(arg, pSlot, TERNARY) : this.withIntMode("auto", () => this.ex(arg, TERNARY));
    }));
    const retWide = !proof && (isWideInt(localSig?.result) || isWideInt(inferred(e.id)));
    return [`${target}(${argStrs.join(", ")})`, ATOM, retWide];
  }

  print(e: Json): Printed {
    const { types, inferred, importedConstantType, variants, definitions, simulatorOnly, proof } = this.scope;
    switch (e.kind) {
      case "int": {
        const val = e.value;
        if (proof) return [String(val), val < 0 ? UNARY : ATOM, false];
        if (this.intMode === "wide") return [`${val}n`, val < 0 ? UNARY : ATOM, true];
        if (!fitsSafeNumber(val)) {
          if (this.intMode === "narrow") fail(`integer literal ${val} is beyond 2^53 and would lose precision in TypeScript`);
          return [`${val}n`, val < 0 ? UNARY : ATOM, true];
        }
        return [String(val), val < 0 ? UNARY : ATOM, false];
      }
      case "bool": return [String(e.value), ATOM, false];
      case "str": return [JSON.stringify(e.value), ATOM, false];
      case "name": {
        if (!this.locals.has(e.name) && simulatorOnly.has(e.name)) return this.forSimulator(e.name);
        if (this.renamed.has(e.name)) return fail(`\`${e.name}\` is what a match arm carries; use its fields (${e.name}.field), or rebuild the variant, rather than the value as a whole`);
        if (!variants.has(e.name)) {
          const name = this.reference(e.name);
          const isWide = !proof && (
            this.locals.has(e.name)
              ? this.wideLocals.has(e.name) || types.isWideInt(inferred(e.id))
              : this.wideVals.has(e.name) || STD_NUM_WIDE_VALS.has(name) || types.isWideInt(inferred(e.id)) || importedConstantType(e.name) === "bigint"
          );
          return [proof && this.constant && this.expected !== "typed" && this.expected !== "fields" && !this.locals.has(e.name)
            ? this.ascribe(name, importedConstantType(e.name) ?? types.tsType(this.typeOf(e.id))) : name, ATOM, isWide];
        }
        const owner = types.ownerOf(e.name);
        return this.variant(types.tagged(owner.type) ? `({ tag: ${tagOf(e.name)} } as ${types.typeName(owner)})` : tagOf(e.name), owner);
      }
      case "let": return fail(`\`val ${e.opdef.name}\` must be at the top of a definition, not inside an expression`);
      case "lambda": return [this.arrow(e.params, e.expr), ARROW, false];
      case "app": break;
      default: return fail(`unsupported expression kind ${e.kind}`);
    }
    const a: Json[] = e.args;
    const op: string = e.opcode;
    if (!OPERATORS.has(op) && !BUILTIN.test(op) && !variants.has(op) && !definitions.has(op))
      return simulatorOnly.has(op) ? this.forSimulator(op) : fail(`\`${op}\` is not in the Quint a spec may use (SPEC.md, "Supported Quint"); write it with the operators listed there`);
    const neg = negative(e);
    if (neg) return this.print(neg);
    if (BINARY[op]) return this.printBinary(op, a);
    const builtin = op.match(BUILTIN)?.[1];
    if (builtin === "getOr") return this.lookup(a[0], a[1], a[2]);
    if (builtin === "nthOr") return this.nthOrHelper(a[0], a[1], a[2]);
    if (builtin === "removeAt") return this.removeAtHelper(a[0], a[1]);
    return this.printCoreOp(e, op, a) ?? this.printTailApp(e, op, a);
  }

  body(e: Json, params: Json[] = [], resultSlot?: Json): string[] {
    const { types, inferred, bind, proof } = this.scope;
    const wideParams = new Set<string>();
    if (!proof) {
      for (const p of params) {
        const pt = p.typeAnnotation ?? inferred(p.id);
        if (types.isWideInt(pt)) wideParams.add(p.name);
      }
    }
    return this.scoped(params.map((p) => p.name), () => {
      const lines: string[] = [];
      for (; e.kind === "let"; e = e.expr) {
        if (e.opdef.expr.kind === "lambda") fail(`local def ${e.opdef.name} is not supported`);
        const t = e.opdef.typeAnnotation ?? this.typeOf(e.opdef.expr.id);
        const record = types.named(t, "rec");
        const annotation = types.resolve(t).kind === "sum" ? `: ${types.tsType(t)}` : record ? `: ${types.typeName(record)}` : "";
        const name = bind(e.opdef.name);
        const local = `local_${this.localId++}`;
        const [rhsText, , rhsWide] = this.withSlot(e.opdef.typeAnnotation, () => (
          !proof && types.isWideInt(t) ? this.withIntMode("wide", () => this.exRaw(e.opdef.expr)) : this.exRaw(e.opdef.expr)
        ));
        const rhs = !proof && types.isWideInt(t) ? this.promoteBig(e.opdef.expr, rhsText, ATOM, rhsWide, ARROW) : rhsText;
        lines.push(`const ${local}${annotation} = ${rhs};`);
        this.locals.set(name, local);
        if (!proof && (rhsWide || types.isWideInt(t))) this.wideLocals.add(name);
        else this.wideLocals.delete(name);
      }
      return [...lines, `return ${this.exSlot(e, resultSlot)};`];
    }, wideParams);
  }

  constantEx(e: Json, slot?: Json): string {
    this.constant = true;
    try { return this.exSlot(e, slot); } finally { this.constant = false; }
  }
}

export function printer(scope: Scope) {
  // The types callbacks are keyed by name/type too: clean what goes in
  // and what comes back, so a spelled lookup cannot miss its entry.
  const rawTypes = scope.types;
  const wrappedTypes = {
    ...rawTypes,
    resolve: (t: Json) => printNameValue(rawTypes.resolve(printNameValue(t) as Json)) as Json,
    fields: (r: Json) => printNameValue(rawTypes.fields(printNameValue(r) as Json)) as ReturnType<Types["fields"]>,
    named: (t: Json, kind: string) => printNameValue(rawTypes.named(printNameValue(t) as Json, printNameText(kind) as never)) as ReturnType<Types["named"]>,
    ownerOf: (name: string) => printNameValue(rawTypes.ownerOf(printNameText(name))) as ReturnType<Types["ownerOf"]>,
    payload: (f: Json) => printNameValue(rawTypes.payload(printNameValue(f) as Json)) as Json,
    typeName: (t: Json) => printNameText(rawTypes.typeName(printNameValue(t) as Json)),
    tsType: (t: Json) => printNameText(rawTypes.tsType(printNameValue(t) as Json)),
    storedKey: (t: Json, key: string) => printNameText(rawTypes.storedKey(printNameValue(t) as Json, key)),
    keyOf: (t: Json) => printNameText(rawTypes.keyOf(printNameValue(t) as Json)),
    isSecret: (t: Json) => rawTypes.isSecret(printNameValue(t) as Json),
    tagged: (t: Json) => rawTypes.tagged(printNameValue(t) as Json),
    isWideInt: (t: Json) => rawTypes.isWideInt(printNameValue(t) as Json),
    isScalar: (t: Json) => rawTypes.isScalar(printNameValue(t) as Json),
    holdsSet: (t: Json) => rawTypes.holdsSet(printNameValue(t) as Json),
  };
  scope = { ...scope, types: wrappedTypes as Types, variants: new Set([...scope.variants].map((entry) => printNameText(entry))), definitions: new Set([...scope.definitions].map((entry) => printNameText(entry))), simulatorOnly: new Set([...scope.simulatorOnly].map((entry) => printNameText(entry))), ref: (name: string) => scope.ref(printNameText(name)), helper: (which: string) => scope.helper(printNameText(which)), bind: (name: string) => scope.bind(printNameText(name)), importedConstantType: (name: string) => scope.importedConstantType(printNameText(name)), inferred: (id: number) => printNameValue(scope.inferred(id)) as Json | undefined };
  const impl = new ExprPrinter(scope);
  return {
    ex: (e: Json, min?: number) => impl.ex(printNameValue(e) as Json, min),
    constant: (e: Json, slot?: Json) => impl.constantEx(printNameValue(e) as Json, slot === undefined ? undefined : printNameValue(slot) as Json),
    body: (e: Json, params?: Json[], resultSlot?: Json) => impl.body(printNameValue(e) as Json, params === undefined ? undefined : printNameValue(params) as Json[], resultSlot === undefined ? undefined : printNameValue(resultSlot) as Json),
    prepare: (defs: { vals: Json[]; funs: Json[]; sig: (d: Json) => { params: Param[]; result: Json } }) => impl.prepare({ vals: printNameValue(defs.vals) as Json[], funs: printNameValue(defs.funs) as Json[], sig: (d: Json) => printNameValue(defs.sig(printNameValue(d) as Json)) as { params: Param[]; result: Json } }),
    helpers: impl.helpers,
    lookups: impl.lookups,
    nthOrs: impl.nthOrs,
    removeAts: impl.removeAts,
    unions: impl.unions,
    typings: impl.typings,
    proof: scope.proof,
    get usesBigInt() { return impl.usesBigInt; },
  };
}
export type Printer = ReturnType<typeof printer>;
