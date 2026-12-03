// Quint expressions as TypeScript. Anything outside the supported subset throws with the name of the construct.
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
  union: ({ a, b, el }) => `${a}.concat(${b}.filter((set_x: ${el}) => !${a}.includes(set_x)))`, // not a literal: see `joined`
  intersect: ({ a, b, el }) => `${a}.filter((set_x: ${el}) => ${b}.includes(set_x))`,
  exclude: ({ a, b, el }) => `${a}.filter((set_x: ${el}) => !${b}.includes(set_x))`,
  subseteq: ({ a, b, el }) => `!${a}.some((set_x: ${el}) => !${b}.includes(set_x))`,
  filter: ({ a, b }) => `${a}.filter(${b})`,
  forall: ({ a, not }) => `!${a}.some(${not()})`, // as `every` (LIST_HELPERS)
  exists: ({ a, b }) => `${a}.some(${b})`,
  map: ({ a, b, out }) => `${a}.map(${b}).reduce((set_acc: ${out}[], set_x: ${out}) => set_acc.includes(set_x) ? set_acc : [...set_acc, set_x], ([] as ${out}[]))`,
};

/** Every Quint operator a spec may use, beside the list helpers and builtins below: `print` refuses any other. */
export const OPERATORS = new Set([
  ...Object.keys(BINARY), ...Object.keys(SET_OPS), "Set", "iuminus", "idiv", "imod", "not", "and", "or", "implies", "iff", "ite",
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

/**
 * What LemmaScript knows of the type expected where an expression stands. It reads a literal's type from where the
 * literal stands, never from `as T`, which it drops: `typed` where the type is known (a definition's result, an
 * argument, a field of a record whose type is known), `strings` beside `==`, where a string literal takes the type of
 * the other side but a record or variant literal takes none, and `none` anywhere else (an element tested for, a value
 * put in a map, a fold's start, what a field is read from). There a variant literal reads as a string or a tuple, so
 * the prover's code passes it through a typed identity (`typed<i>_<module>`) that states its type. `fields` is a field
 * of a variant updated in place (`{ ...x, f: v }` without its tag), whose type LemmaScript does not look up: a variant
 * literal with a tag reads as the field's type there, but one without a tag reads as a string, so it states its type.
 */
type Expected = "typed" | "strings" | "none" | "fields";

/**
 * `every`, `some`, `includes` and `listMap` are not Quint: the tangler expands them into Quint's built-in `foldl`
 * (expandListHelpers in parse.ts), marking the accumulator `std_<helper>_<n>` so that `print` writes `method`, the
 * native array method, or `includes`. They cannot be Quint definitions that take a lambda, because Quint evaluates such
 * a definition wrongly when it is used inside its own argument, as in `tasks.some(t => t.parents.some(...))`.
 * `every`, like a set's `forall` and `subseteq`, is printed as `!xs.some(x => !p)`: LemmaScript gives `some` and
 * `includes` to Dafny as quantifiers over the members, and `every` as `Std.Collections.Seq.All`, a function over
 * indexes that a proof has to unfold before it meets either.
 */
export const LIST_HELPERS: Record<string, { init: string; step: (acc: string, body: string) => string; method?: string }> = {
  every: { init: "true", step: (acc, body) => `${acc} and (${body})` },
  some: { init: "false", step: (acc, body) => `${acc} or (${body})`, method: "some" },
  listMap: { init: "List()", step: (acc, body) => `${acc}.append(${body})`, method: "map" },
  includes: { init: "false", step: (acc, body) => `${acc} or ${body}` },
};
const LIST_HELPER = new RegExp(`^std_(${Object.keys(LIST_HELPERS).join("|")})_`);

/**
 * `m.getOr(k, d)`, `xs.nthOr(i, d)` and `xs.removeAt(i)` are not Quint either. The tangler renames each call to
 * `std_<name>_<module>` and defines that, in Quint, below the module's last line (expandBuiltins in parse.ts), so that a
 * module and one it imports never define the same name; `print` writes the TypeScript the prover follows.
 */
export const BUILTINS: Record<string, string> = {
  getOr: "(std_m: a -> b, std_k: a, std_d: b): b = if (std_m.keys().contains(std_k)) std_m.get(std_k) else std_d",
  nthOr: "(std_xs: List[a], std_i: int, std_d: a): a = if (0 <= std_i and std_i < std_xs.length()) std_xs.nth(std_i) else std_d",
  removeAt: "(std_xs: List[a], std_i: int): List[a] = if (0 <= std_i and std_i < std_xs.length()) std_xs.slice(0, std_i).concat(std_xs.slice(std_i + 1, std_xs.length())) else std_xs",
};
export const BUILTIN = new RegExp(`^std_(${Object.keys(BUILTINS).join("|")})_`);

/** The set and the value of a membership test, whichever way round it is written. */
const members = (op: string, a: Json[]): [Json, Json] => (op === "in" ? [a[1], a[0]] : [a[0], a[1]]);

/** `-1` arrives as `iuminus(1)`: the literal it is, or undefined. */
const negative = (e: Json): Json | undefined => (e.kind === "app" && e.opcode === "iuminus" && e.args[0].kind === "int" ? { kind: "int", value: -e.args[0].value } : undefined);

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
function seal(sealing: Sealing, id: number, printed: [string, number], call: (which: "reveal" | "conceal", inner: string, typeArg?: string) => string, tsType: (t: Json) => string): [string, number] {
  const operand = ([text, prec]: [string, number]) => (prec < ATOM ? `(${text})` : text);
  const each = sealing.concealEach.get(id);
  let out = printed;
  if (sealing.reveal.has(id)) out = [call("reveal", out[0]), ATOM];
  if (sealing.revealEach.has(id)) out = [`${operand(out)}.map((x) => ${call("reveal", "x")})`, ATOM];
  if (each) out = [`${operand(out)}.map((x) => ${call("conceal", "x", `<${tsType(each)}>`)})`, ATOM];
  if (sealing.conceal.has(id)) out = [call("conceal", out[0]), ATOM];
  return out;
}

export function printer({ types, inferred, importedConstantType, ref, helper, bind, variants, definitions, simulatorOnly, proof, sealing }: Scope) {
  const { isSecret, resolve, tagged, isScalar, setElem, keyOf, storedKey, holdsSet, named, ownerOf, typeName, tsType } = types;
  const typeOf = typeOfIn(inferred);
  const forSimulator = (n: string): never => fail(`\`${n}\` is for the simulator only (a sample set or a weight_, fair_ or within_ setting) and cannot be used in a definition`);
  const helpers = new Set<string>();
  const lookups: { map: string; key: string; of: string; stored: string }[] = [];
  const lookupIndex = new Map<string, number>();
  const nthOrs: string[] = [];
  const nthOrIndex = new Map<string, number>();
  const removeAts: string[] = [];
  const removeAtIndex = new Map<string, number>();
  const renamed = new Map<string, string>();
  const matchedAs = new Map<string, string>();
  let locals = new Map<string, string>();
  let localId = 0;
  let nesting = 0;
  let expected: Expected = "typed";
  let constant = false;
  const at = <T>(where: Expected, render: () => T): T => {
    const outer = expected;
    expected = where;
    try { return render(); } finally { expected = outer; }
  };
  const within = () => (expected === "typed" || expected === "fields" ? "typed" : "none");
  const typings: string[] = [];
  const typingIndex = new Map<string, number>();
  const ascribe = (text: string, type: string) => `${helper(`typed${intern(typings, typingIndex, type, type)}`)}(${text})`;
  const variant = (text: string, owner: Json): [string, number] =>
    [proof && (expected === "none" || (expected === "strings" && tagged(owner.type)) || (expected === "fields" && !tagged(owner.type))) ? ascribe(text, typeName(owner)) : text, ATOM];
  const reference = (name: string) => locals.get(name) ?? ref(name);
  const scoped = <T>(names: string[], render: () => T): T => {
    const outer = locals;
    locals = new Map([...outer, ...names.map((name) => [name, name] as const)]);
    try { return render(); } finally { locals = outer; }
  };

  /** An expression whose type the sealed module changes (Scope.sealing), through the helper of that name. */
  const sealed = (e: Json, printed: [string, number]) => (sealing ? seal(sealing, e.id, printed, (which, inner, typeArg = "") => `${helper(which)}${typeArg}(${(helpers.add(which), inner)})`, tsType) : printed);


  const ex = (e: Json, min = ARROW): string => {
    nesting++;
    const [text, prec] = sealed(e, print(e));
    nesting--;
    return prec < min ? `(${text})` : text;
  };
  const flat = flatOp;
  const tag = tagOf;
  const mapKey = (m: Json, k: Json) => storedKey(typeOf(m.id), ex(k, ADD + 1));
  const put = (m: string, t: Json, key: string, value: string) => `({ ...${m}, [${key}]: ${value} } as ${tsType(t)})`;
  const lookup = (m: Json, k: Json, d: Json): [string, number] => {
    const t = resolve(typeOf(m.id));
    const entry = { map: tsType(t), key: tsType(keyOf(t)), of: tsType(t.res), stored: storedKey(t, "k") };
    const i = intern(lookups, lookupIndex, entry.map, entry);
    return [`${helper(`lookup${i}`)}(${at("typed", () => [m, k, d].map((x) => ex(x, TERNARY)).join(", "))})`, ATOM];
  };
  const nthOrHelper = (xs: Json, idx: Json, d: Json): [string, number] => {
    const elem = tsType(resolve(typeOf(xs.id)).elem);
    const i = intern(nthOrs, nthOrIndex, elem, elem);
    return [`${helper(`nthOr${i}`)}(${at("typed", () => [xs, idx, d].map((x) => ex(x, TERNARY)).join(", "))})`, ATOM];
  };
  const removeAtHelper = (xs: Json, idx: Json): [string, number] => {
    const elem = tsType(resolve(typeOf(xs.id)).elem);
    const i = intern(removeAts, removeAtIndex, elem, elem);
    return [`${helper(`removeAt${i}`)}(${at("typed", () => [xs, idx].map((x) => ex(x, TERNARY)).join(", "))})`, ATOM];
  };
  const exact = (text: string, prec: number): [string, number] => (proof ? [text, prec] : [`${helper("exact")}(${(helpers.add("exact"), text)})`, ATOM]);
  const partial = (which: "nth" | "get", from: string, index: string): [string, number] =>
    [proof ? `${from}[${index}]${which === "get" ? "!" : ""}` : `${helper(which)}(${(helpers.add(which), from)}, ${index})`, ATOM];
  const comparable = (e: Json) => !holdsSet(typeOf(e.id)) || fail("== and includes on a value that holds a set are not supported: in the proof a set is a sequence, compared in order; compare sets with subseteq both ways");
  const equal = (a: string, b: string) => `${helper("equal")}(${(helpers.add("equal"), a)}, ${b})`;
  const typed = (text: string, e: Json): string => {
    const d = nesting > 1 ? named(typeOf(e.id), "rec") : undefined;
    if (sealing && d && isSecret({ kind: "const", name: d.name })) return text;
    return !d ? text : proof && expected === "strings" ? ascribe(text, typeName(d)) : `(${text} as ${typeName(d)})`;
  };
  const pairs = (args: Json[]) => at(within(), () => args.flatMap((_, i) => (i % 2 ? [] : [`${args[i].value}: ${ex(args[i + 1], TERNARY)}`])));
  /** `{ ...x, a: 1, b: 2 }` arrives as nested updates; this is what is updated, and the updates in order, printed `where`. */
  const unroll = (e: Json, where: Expected = "typed"): { base: Json; updates: string[] } => {
    const updates: string[] = [];
    for (; e.kind === "app" && e.opcode === "with"; e = e.args[0]) updates.unshift(`${e.args[1].value}: ${at(where, () => ex(e.args[2], TERNARY))}`);
    return { base: e, updates };
  };
  /**
   * `a.append(x).append(y).concat(b)` as one call, `a.concat([x, y], b)`, rather than calls nested in calls. Not an
   * array literal: LemmaScript knows what `concat` returns, but not what a literal is, if a list method is called on it.
   */
  const parts = (e: Json): (string | string[])[] =>
    e.kind === "app" && e.opcode === "append" ? [...parts(e.args[0]), [at(within(), () => ex(e.args[1], TERNARY))]]
    : e.kind === "app" && e.opcode === "concat" ? [...parts(e.args[0]), ...parts(e.args[1])]
    : [ex(e, ATOM)];
  const joined = (e: Json): string => formatJoined(parts(e));
  /** A lambda, or with `not` its negation. Its parameters carry their types, which LemmaScript cannot always infer. */
  const arrow = (params: Json[], result: Json, not = false): string => {
    // A parameter hides an enclosing match arm's binder of the same name: inside the lambda the name is the parameter.
    const hidden = params.map((p) => [p.name, renamed.get(p.name), matchedAs.get(p.name)] as const);
    for (const [n] of hidden) { renamed.delete(n); matchedAs.delete(n); }
    const text = scoped(params.map((p) => p.name), () => not ? `!${ex(result, ATOM)}` : ex(result, TERNARY));
    for (const [n, r, m] of hidden) { restore(renamed, n, r); restore(matchedAs, n, m); }
    const param = (p: Json) => (inferred(p.id) ? `${bind(p.name)}: ${tsType(sealing?.params.get(p.id) ?? typeOf(p.id))}` : bind(p.name));
    return `(${params.map(param).join(", ")}) => ${text.startsWith("{") ? `(${text})` : text}`;
  };

  const print = (e: Json): [string, number] => {
    switch (e.kind) {
      case "int":
        if (!Number.isSafeInteger(e.value)) fail(`integer literal ${e.value} is beyond 2^53 and would lose precision in TypeScript`);
        return [String(e.value), e.value < 0 ? UNARY : ATOM];
      case "bool": return [String(e.value), ATOM];
      case "str": return [JSON.stringify(e.value), ATOM];
      case "name": {
        if (!locals.has(e.name) && simulatorOnly.has(e.name)) return forSimulator(e.name);
        if (renamed.has(e.name)) return fail(`\`${e.name}\` is what a match arm carries; use its fields (${e.name}.field), or rebuild the variant, rather than the value as a whole`);
        // Inside a module-level value, the prover knows another one's type only where it is expected (Expected).
        if (!variants.has(e.name)) {
          const name = reference(e.name);
          return [proof && constant && expected !== "typed" && expected !== "fields" && !locals.has(e.name)
            ? ascribe(name, importedConstantType(e.name) ?? tsType(typeOf(e.id))) : name, ATOM];
        }
        const owner = ownerOf(e.name);
        return variant(tagged(owner.type) ? `({ tag: ${tag(e.name)} } as ${typeName(owner)})` : tag(e.name), owner);
      }
      case "let": return fail(`\`val ${e.opdef.name}\` must be at the top of a definition, not inside an expression`);
      case "lambda": return [arrow(e.params, e.expr), ARROW];
      case "app": break;
      default: return fail(`unsupported expression kind ${e.kind}`);
    }
    const a: Json[] = e.args;
    const op: string = e.opcode;
    if (!OPERATORS.has(op) && !BUILTIN.test(op) && !variants.has(op) && !definitions.has(op))
      return simulatorOnly.has(op) ? forSimulator(op) : fail(`\`${op}\` is not in the Quint a spec may use (SPEC.md, "Supported Quint"); write it with the operators listed there`);
    if (negative(e)) return print(negative(e));
    if (BINARY[op]) {
      const [symbol, prec] = BINARY[op];
      const compares = op === "eq" || op === "neq";
      // A variant that carries nothing is the value that has its tag: the prover compares the tag with the constructor.
      const bare = (x: Json) => x.kind === "name" && variants.has(x.name) && !locals.has(x.name) && tagged(ownerOf(x.name).type);
      const lone = compares ? a.findIndex(bare) : -1;
      if (lone >= 0) return [`${ex(a[1 - lone], ATOM)}.tag ${symbol} ${tag(a[lone].name)}`, EQ];
      const side = (x: Json, min: number) => (compares ? at("strings", () => ex(x, min)) : ex(x, min));
      const structural = compares && !isScalar(typeOf(a[0].id)) && comparable(a[0]);
      if (structural && !proof) return op === "eq" ? [equal(side(a[0], TERNARY), side(a[1], TERNARY)), ATOM] : [`!${equal(side(a[0], TERNARY), side(a[1], TERNARY))}`, UNARY];
      const text = `${side(a[0], prec)} ${symbol} ${side(a[1], prec + 1)}`;
      return prec === ADD || prec === MULTIPLY ? exact(text, prec) : [text, prec];
    }
    const recv = () => at("none", () => ex(a[0], ATOM));
    const builtin = op.match(BUILTIN)?.[1];
    // Outside the list, nthOr gives the default and removeAt the list as it is, as their Quint does (BUILTINS).
    if (builtin === "getOr") return lookup(a[0], a[1], a[2]);
    if (builtin === "nthOr") return nthOrHelper(a[0], a[1], a[2]);
    if (builtin === "removeAt") return removeAtHelper(a[0], a[1]);
    switch (op) {
      case "iuminus": return exact(`0 - ${ex(a[0], ADD + 1)}`, ADD); // not -x: in JavaScript that gives -0 for 0
      // Quint divides towards zero, and its remainder takes the sign of the dividend. JavaScript's floor and Dafny's
      // division do neither for negative numbers, so both go through helpers that are exact in all three.
      case "idiv": helpers.add("quotient"); return [`${helper("quotient")}(${ex(a[0], TERNARY)}, ${ex(a[1], TERNARY)})`, ATOM];
      case "imod": helpers.add("quotient").add("remainder"); return [`${helper("remainder")}(${ex(a[0], TERNARY)}, ${ex(a[1], TERNARY)})`, ATOM];
      // A map is an object. Looking a key up is only safe where the same definition has tested for it.
      // An empty object has no type for the prover, wherever it stands; a new Map has the one it is given.
      case "Map": {
        const [t, map] = [resolve(typeOf(e.id)), tsType(typeOf(e.id))];
        const empty = proof ? `(new Map<${tsType(keyOf(t))}, ${tsType(t.res)}>() as unknown as ${map})` : `({} as ${map})`;
        return [at("none", () => a.reduce((m, pair) => put(m, typeOf(e.id), mapKey(e, pair.args[0]), ex(pair.args[1], TERNARY)), empty)), ATOM];
      }
      case "put": case "set": return [put(recv(), typeOf(a[0].id), ...at("none", () => [mapKey(a[0], a[1]), ex(a[2], TERNARY)] as const)), ATOM];
      case "get": return partial("get", recv(), at("none", () => mapKey(a[0], a[1])));
      case "keys": return fail("a map cannot be listed or iterated, only asked about one key: write `m.keys().contains(k)`, and keep a list of keys beside the map if you need to go through them");
      case "not": return [`!${ex(a[0], ATOM)}`, UNARY];
      case "and": return [flat(e, "and").map((x) => ex(x, AND + 1)).join(" && "), AND];
      case "or": return [flat(e, "or").map((x) => ex(x, AND + 1)).join(" || "), OR];
      case "implies": return [`!${ex(a[0], ATOM)} || ${ex(a[1], AND + 1)}`, OR];
      case "iff": return [`${ex(a[0], EQ + 1)} === ${ex(a[1], EQ + 1)}`, EQ];
      case "ite": return [`${ex(a[0], OR)} ? ${ex(a[1], OR)} : ${ex(a[2], OR)}`, TERNARY];
      case "field": return [`${a[0].kind === "name" && renamed.has(a[0].name) ? renamed.get(a[0].name) : recv()}.${a[1].value}`, ATOM];
      case "Rec": return [typed(`{ ${pairs(a).join(", ")} }`, e), ATOM];
      case "with": {
        const { base, updates } = unroll(e);
        return [typed(`{ ...${ex(base, ATOM)}, ${updates.join(", ")} }`, e), ATOM];
      }
      // Empty lists and lists inside another expression carry their inferred type.
      case "List": {
        const items = `[${at(within(), () => a.map((x) => ex(x, TERNARY))).join(", ")}]`;
        return [sealing?.literals.has(e.id) ? `(${items} as ${tsType(sealing.literals.get(e.id)!)}[])` : a.length && nesting <= 1 ? items : `(${items} as ${tsType(typeOf(e.id))})`, ATOM];
      }
      case "append": case "concat": return [joined(e), ATOM];
      case "length": return [`${recv()}.length`, ATOM];
      case "nth": return partial("nth", recv(), ex(a[1]));
      case "head": return partial("nth", recv(), "0");
      case "tail": return [`${recv()}.slice(1)`, ATOM];
      case "select": return [`${recv()}.filter(${ex(a[1])})`, ATOM];
      case "foldl": {
        // A fold whose accumulator is marked is one of the list helpers, expanded by the tangler.
        const [acc, item] = a[2].kind === "lambda" ? a[2].params : [];
        const which = acc?.name.match(LIST_HELPER)?.[1] ?? "";
        const method = LIST_HELPERS[which]?.method;
        const inner = a[2].expr?.args?.[1];
        if (which === "every") return [`!${recv()}.some(${arrow([item], inner, true)})`, UNARY];
        // Dafny 4.11 crashes on a sequence comprehension inside a module-level constant, so there a mapped list stays a fold.
        // LemmaScript gives the literals in what is mapped the type of what the map makes, so there the list states its own.
        const mapped = () => (proof && method === "map" && holdsLiteral(a[0]) ? ascribe(recv(), tsType(typeOf(a[0].id))) : recv());
        if (method && !(proof && constant && method === "map")) return [`${mapped()}.${method}(${at(within(), () => arrow([item], inner))})`, ATOM];
        if (which === "includes") {
          const [v, t] = [inner.args[1], typeOf(inner.args[1].id)];
          const value = at("none", () => ex(v, TERNARY));
          return [isScalar(t) || (comparable(v) && proof) ? `${recv()}.includes(${value})` : `${recv()}.some((x0: ${tsType(t)}) => ${equal("x0", value)})`, ATOM];
        }
        const into = sealing?.folds.get(e.id);
        return [`${recv()}.reduce${into ? `<${tsType(into)}>` : ""}(${at("typed", () => ex(a[2]))}, ${at("none", () => ex(a[1], TERNARY))})`, ATOM];
      }
    }
    if (variants.has(op)) {
      // A variant that carries a record: Paid({ receipt: 7 }) is { tag: "Paid", receipt: 7 }.
      const owner = ownerOf(op);
      // Updating the matched value in place: Packed({ ...x, labels: … }) inside the Packed arm keeps the tag it has.
      const { base, updates } = unroll(a[0], "fields");
      if (base.kind === "name" && matchedAs.get(base.name) === op.split("::").pop())
        return [updates.length ? `({ ...${renamed.get(base.name)}, ${updates.join(", ")} } as ${typeName(owner)})` : renamed.get(base.name)!, ATOM];
      if (a[0].kind !== "app" || a[0].opcode !== "Rec") fail(`${op}(…): give the record field by field, or update the value matched in the ${op} arm`);
      return variant(`({ ${[`tag: ${tag(op)}`, ...at("typed", () => pairs(a[0].args))].join(", ")} } as ${typeName(owner)})`, owner);
    }
    if (op === "matchVariant") {
      // match o { | Draft(d) => … | _ => … } becomes a chain of tests on the tag, with d standing for o itself.
      if (a[0].kind !== "name") fail("`match` must be on a name; bind the value with `val` first");
      const subject = ex(a[0], ATOM);
      const isTagged = tagged(resolve(typeOf(a[0].id)));
      const arms: { test?: string; result: string }[] = [];
      for (let i = 1; i < a.length; i += 2) {
        const binder = a[i + 1].params[0]?.name;
        // Inside the arm the binder stands for the matched value; an outer arm's binder of the same name comes back after.
        const bound = binder && binder !== "_";
        const outer = bound ? [renamed.get(binder), matchedAs.get(binder)] : [];
        if (bound) { renamed.set(binder, subject); matchedAs.set(binder, a[i].value); }
        const result = ex(a[i + 1].expr, OR);
        if (bound) { restore(renamed, binder, outer[0]); restore(matchedAs, binder, outer[1]); }
        arms.push({ test: a[i].value === "_" ? undefined : `${subject}${isTagged ? ".tag" : ""} === ${JSON.stringify(a[i].value)}`, result });
      }
      const last = arms.pop()!;
      return [arms.reduceRight((rest, arm) => `${arm.test} ? ${arm.result} : ${rest}`, last.result), arms.length ? TERNARY : OR];
    }
    const [x, y] = members(op, a);
    if ((op === "contains" || op === "in") && x.opcode === "keys") return [at("none", () => `(${mapKey(x.args[0], y)}) in ${ex(x.args[0], COMPARE + 1)}`), COMPARE];
    if (SET_OPS[op]) {
      // A set is an array that never holds the same value twice. Only simple values can be in one.
      const t = resolve(typeOf(x.id));
      if (t.kind !== "set") return fail(`\`${op}\` is supported on sets only`);
      const el = tsType(setElem(t));
      // What `map` makes is a set too, so it is held to the same rule as what it maps.
      const not = () => (y.kind === "lambda" ? arrow(y.params, y.expr, true) : `(set_x: ${el}) => !${ex(y, ATOM)}(set_x)`);
      const text = at("none", () => SET_OPS[op]({ a: ex(x, ATOM), b: y && ex(y, y.kind === "lambda" ? ARROW : ATOM), el, out: op === "map" ? tsType(setElem(resolve(typeOf(e.id)))) : el, not }));
      return [text, text.startsWith("!") ? UNARY : ATOM];
    }
    if (op === "Set") {
      const el = setElem(resolve(typeOf(e.id)));
      const distinct = [...new Set(at(within(), () => a.map((x) => ex(x, TERNARY))))];
      const literal = (x: Json) => ["int", "str", "bool"].includes(x.kind) || !!negative(x) || (x.kind === "name" && variants.has(x.name));
      if (a.length > 1 && !a.every(literal)) fail("Set(…) with several members that are not literals could hold the same value twice; write Set(a).union(Set(b))");
      // Keep variant sets typed where TypeScript would otherwise infer string[]. LemmaScript reads the original literals.
      const items = `[${distinct.join(", ")}]`;
      return [sealing?.literals.has(e.id) ? `(${items} as ${tsType(sealing.literals.get(e.id)!)}[])` : distinct.length && nesting <= 1 && (proof || resolve(el).kind !== "sum") ? items : `(${items} as ${tsType(el)}[])`, ATOM];
    }
    return [`${reference(op)}(${at("typed", () => a.map((x) => ex(x, TERNARY))).join(", ")})`, ATOM];
  };

  /** A definition body: leading `val`s become `const`s, the rest is returned. */
  const body = (e: Json, params: Json[] = []): string[] => scoped(params.map((p) => p.name), () => {
    const lines: string[] = [];
    for (; e.kind === "let"; e = e.expr) {
      if (e.opdef.expr.kind === "lambda") fail(`local def ${e.opdef.name} is not supported`);
      const t = typeOf(e.opdef.expr.id);
      const record = named(t, "rec");
      const annotation = resolve(t).kind === "sum" ? `: ${tsType(t)}` : record ? `: ${typeName(record)}` : "";
      const name = bind(e.opdef.name);
      const local = `local_${localId++}`;
      lines.push(`const ${local}${annotation} = ${ex(e.opdef.expr)};`);
      locals.set(name, local);
    }
    return [...lines, `return ${ex(e)};`];
  });

  /** A module-level value's expression. */
  const constantEx = (e: Json): string => { constant = true; try { return ex(e); } finally { constant = false; } };

  return { ex, constant: constantEx, body, helpers, lookups, nthOrs, removeAts, typings, proof };
}
export type Printer = ReturnType<typeof printer>;
