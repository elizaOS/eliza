// Direct Quint IR -> Dafny 4.11 proof emitter.
// Consumes `Model.ir` without routing spec proofs through TypeScript or LemmaScript,
// while preserving exact Dafny naming, datatype, expression, and lemma header conventions
// so all existing `.proof.dfy` files verify unchanged.
import type { Model } from "../gen.ts";
import type { ModuleIR } from "../targets/types.ts";
import { refinedTarget, SENDER, type Param, type Transition } from "./classify.ts";
import { BUILTIN, LIST_HELPERS, OPERATORS } from "./print.ts";
import { fail, type Json } from "./types.ts";

// eslint-disable-next-line no-control-regex
export function dafnyText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

export function dafnySource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "")
}

const DAFNY_FIELDS = new Set(["name", "fieldName", "module", "base", "kind", "guard", "fn", "op", "tag", "prefix", "localNames"]);

export function dafnyValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && DAFNY_FIELDS.has(field) ? dafnyText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(dafnyValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = dafnyText(key);
      if (Object.hasOwn(plain, name)) continue;
      Object.defineProperty(plain, name, { value: dafnyValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function dafnyName(value: unknown): string {
  return typeof value === "string" ? dafnyText(value) : ""
}

export const DAFNY_KEYWORDS: ReadonlySet<string> = new Set([
  "seq", "set", "map", "multiset", "iset", "imap",
  "var", "method", "function", "predicate", "lemma",
  "class", "trait", "module", "import", "export",
  "if", "then", "else", "while", "for", "in",
  "match", "case", "return", "break", "continue",
  "requires", "ensures", "invariant", "decreases",
  "forall", "exists", "old", "fresh", "allocated",
  "true", "false", "null", "new",
  "datatype", "type", "const", "ghost", "static",
  "reads", "modifies", "assert", "assume", "print",
  "by", "calc", "reveal",
  "bool", "char", "int", "nat", "real", "string", "object", "array",
  "as", "is", "label", "modify", "expect", "yield", "yields", "returns",
  "unchanged", "witness", "constructor", "iterator", "abstract", "extends",
  "refines", "opened", "provides", "reveals", "include", "newtype",
  "codatatype", "nameonly", "twostate", "opaque", "replaceable", "colemma",
  "copredicate", "inductive",
]);

export function escapeDafny(name: string): string {
  name = dafnyText(name);
  if (DAFNY_KEYWORDS.has(name)) return `${name}_`;
  if (name.startsWith("_")) return `i${name}`;
  return name;
}

function escapeDafnyString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = value.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (code === 0) out += "\\0";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      out += `\\U{${code.toString(16).toUpperCase().padStart(4, "0")}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const dafnyCtorName = (raw: string): string => escapeDafny(raw.replace(/[^A-Za-z0-9_'?]/g, "_"));

const BINARY_OP: Record<string, string> = {
  iadd: "+", isub: "-", imul: "*",
  ilt: "<", ilte: "<=", igt: ">", igte: ">=",
  eq: "==", neq: "!=",
};

const PRIMITIVE: Record<string, string> = { int: "int", bool: "bool", str: "string" };
const SET_OPS_SET = new Set(["contains", "in", "size", "union", "intersect", "exclude", "subseteq", "filter", "forall", "exists", "map"]);
const LIST_HELPER_RE = new RegExp(`^std_(${Object.keys(LIST_HELPERS).join("|")})_`);

const negative = (e: Json): Json | undefined => {
  if (e.kind !== "app" || e.opcode !== "iuminus" || e.args[0].kind !== "int") return undefined;
  const v = e.args[0].value;
  return { kind: "int", id: e.id, value: typeof v === "bigint" ? -v : v === 0 ? 0 : -v };
};

const flatOp = (e: Json, op: string): Json[] =>
  e.kind === "app" && e.opcode === op ? e.args.flatMap((x: Json) => flatOp(x, op)) : [e];

const members = (op: string, a: Json[]): [Json, Json] => (op === "in" ? [a[1], a[0]] : [a[0], a[1]]);

const restore = <V>(m: Map<string, V>, k: string, v: V | undefined) => (v === undefined ? m.delete(k) : m.set(k, v));

const intern = <T>(list: T[], index: Map<string, number>, key: string, value: T): number => {
  let i = index.get(key);
  if (i === undefined) { i = list.push(value) - 1; index.set(key, i); }
  return i;
};

function usesIdent(e: Json, target: string): boolean {
  if (!e || typeof e !== "object") return false;
  switch (e.kind) {
    case "name": return e.name === target;
    case "let":
      return usesIdent(e.opdef.expr, target) || (e.opdef.name !== target && usesIdent(e.expr, target));
    case "lambda":
      return !e.params.some((p: Json) => p.name === target) && usesIdent(e.expr, target);
    case "app":
      return e.opcode === target || e.args.some((arg: Json) => usesIdent(arg, target));
    default:
      return false;
  }
}

const freshLocal = (base: string, isTaken: (n: string) => boolean): string => {
  let name = base;
  for (let n = 2; isTaken(name); n++) name = `${base}${n}`;
  return name;
};

export interface DafnyEmitOptions {
  prefix?: string;
  includeObligations?: boolean;
  ambiguousCtors?: ReadonlySet<string>;
  userNames?: ReadonlySet<string>;
}

interface EmittedModuleParts {
  externs: string[];
  datatypes: string[];
  functions: string[];
  consts: string[];
  helpers: string[];
  prelude: Set<string>;
}

interface EmitCtx {
  ir: ModuleIR;
  prefix: string;
  includeObligations: boolean;
  ambiguousCtors: ReadonlySet<string>;
  userNames: ReadonlySet<string>;
  local: (n: string) => string;
  helperName: (which: string) => string;
  ref: (n: string) => string;
  dafnyTypeName: (d: Json) => string;
  dafnyType: (t: Json) => string;
  qualifyCtor: (variantName: string, owner: Json) => string;
  ctorFieldRenames: Map<string, string>;
  prelude: Set<string>;
  neededHelpers: Set<string>;
  lookups: { key: string; val: string }[];
  lookupIndex: Map<string, number>;
  nthOrs: string[];
  nthOrIndex: Map<string, number>;
  removeAts: string[];
  removeAtIndex: Map<string, number>;
}

/** Two declarations whose names plain-read (and escape) to the same
 * Dafny name are a genuine clash: fail naming both original spellings
 * instead of emitting duplicate declarations. */
function assertNoDafnyNameCollisions(ir: ModuleIR, prefix: string): void {
  const seen = new Map<string, string>();
  const declarations = [...(ir.localTypedefs ?? []), ...(ir.vals ?? []), ...(ir.funs ?? []), ...(ir.consts ?? [])];
  for (const d of declarations) {
    const emitted = escapeDafny(prefix + dafnyText(d.name));
    const earlier = seen.get(emitted);
    if (earlier !== undefined && earlier !== d.name)
      throw new Error(`Dafny declarations collide after canonicalisation: ${JSON.stringify(earlier)} and ${JSON.stringify(d.name)} both emit as ${emitted}`);
    seen.set(emitted, d.name);
  }
}

function collectModuleNames(ir: ModuleIR, prefix: string, ctorCounts: Map<string, number>, userNames: Set<string>) {
  const local = (n: string) => prefix + n;
  const { fields, tagged } = ir.types;
  for (const d of ir.localTypedefs) {
    userNames.add(escapeDafny(local(d.name)));
    if (d.type.kind === "sum") {
      for (const f of fields(d.type)) {
        const c = dafnyCtorName(f.fieldName);
        ctorCounts.set(c, (ctorCounts.get(c) ?? 0) + 1);
      }
      if (tagged(d.type)) {
        for (const f of fields(d.type)) {
          const p = ir.types.payload(f);
          if (p) for (const pf of fields(p)) userNames.add(escapeDafny(pf.fieldName));
        }
      }
    }
  }
  if (ir.roles.stateType) {
    userNames.add(escapeDafny(local("Event")));
    for (const t of ir.roles.transitions) {
      const c = dafnyCtorName(t.name);
      ctorCounts.set(c, (ctorCounts.get(c) ?? 0) + 1);
    }
  }
  for (const d of ir.vals) userNames.add(escapeDafny(local(d.name)));
  for (const d of ir.funs) {
    userNames.add(escapeDafny(local(d.name)));
    for (const p of d.expr.params) userNames.add(escapeDafny(p.name));
  }
  for (const d of ir.consts) userNames.add(escapeDafny(local(d.name)));
}

function buildEmitContext(ir: ModuleIR, options: DafnyEmitOptions): EmitCtx {
  const prefix = options.prefix ?? "";
  const includeObligations = options.includeObligations ?? true;
  const ambiguousCtors = options.ambiguousCtors ?? new Set<string>();
  const userNames = options.userNames ?? new Set<string>();
  const { types, localNames, cameFrom, name: modName } = ir;
  const { fields, typedef, resolve, payload, tagged, setElem, keyOf, named } = types;

  const local = (n: string) => escapeDafny(prefix + n);
  const helperName = (which: string) => escapeDafny(`${prefix}${which}_${modName}`);
  const ref = (n: string) =>
    localNames.has(n) ? local(n)
    : cameFrom.has(n) ? escapeDafny(`${cameFrom.get(n)}_${n.split("::").pop()}`)
    : escapeDafny(n);
  const dafnyTypeName = (d: Json): string => escapeDafny(d.module === modName ? prefix + d.name : `${d.module}_${d.base}`);
  const dafnyType = (t: Json): string => {
    const r = resolve(t);
    if (PRIMITIVE[r.kind]) return PRIMITIVE[r.kind];
    if (r.kind === "list") return `seq<${dafnyType(r.elem)}>`;
    if (r.kind === "set") return `seq<${dafnyType(setElem(r))}>`;
    if (r.kind === "fun") return `map<${dafnyType(keyOf(r))}, ${dafnyType(r.res)}>`;
    if (t.kind === "const") return dafnyTypeName(typedef(t.name));
    const d = named(t);
    return d ? dafnyTypeName(d) : fail(`unsupported Dafny type kind ${t.kind}`);
  };

  const ctorFieldRenames = new Map<string, string>();
  for (const d of ir.typedefs) {
    if (!tagged(d.type)) continue;
    const owner = dafnyTypeName(d);
    const typesByField = new Map<string, Set<string>>();
    for (const f of fields(d.type)) {
      const carried = payload(f);
      if (!carried) continue;
      for (const pf of fields(carried)) {
        let s = typesByField.get(pf.fieldName);
        if (!s) typesByField.set(pf.fieldName, s = new Set());
        s.add(dafnyType(pf.fieldType));
      }
    }
    const collides = new Set([...typesByField].filter(([, s]) => s.size > 1).map(([n]) => n));
    for (const f of fields(d.type)) {
      const carried = payload(f);
      if (!carried) continue;
      for (const pf of fields(carried)) {
        if (collides.has(pf.fieldName)) {
          ctorFieldRenames.set(`${owner}.${f.fieldName}.${pf.fieldName}`, `${pf.fieldName}_${f.fieldName.replace(/[^A-Za-z0-9_'?]/g, "_")}`);
        }
      }
    }
  }

  const qualifyCtor = (variantName: string, owner: Json): string => {
    const raw = variantName.split("::").pop()!;
    const ctor = dafnyCtorName(raw);
    const ownerName = dafnyTypeName(owner);
    return ambiguousCtors.has(ctor) || userNames.has(ctor) ? `${ownerName}.${ctor}` : ctor;
  };

  return {
    ir, prefix, includeObligations, ambiguousCtors, userNames,
    local, helperName, ref, dafnyTypeName, dafnyType, qualifyCtor, ctorFieldRenames,
    prelude: new Set(), neededHelpers: new Set(),
    lookups: [], lookupIndex: new Map(),
    nthOrs: [], nthOrIndex: new Map(),
    removeAts: [], removeAtIndex: new Map(),
  };
}

interface ExprState {
  renamed: Map<string, string>;
  matchedAs: Map<string, { owner: string; tag: string }>;
  locals: Map<string, string>;
  localId: number;
  inConst: boolean;
}

function unrollWith(e: Json): { base: Json; updates: [string, Json][] } {
  const updates: [string, Json][] = [];
  for (; e.kind === "app" && e.opcode === "with"; e = e.args[0]) {
    updates.unshift([e.args[1].value as string, e.args[2]]);
  }
  return { base: e, updates };
}

function withScope<T>(st: ExprState, names: string[], render: () => T): T {
  const outer = st.locals;
  st.locals = new Map([...outer, ...names.map((n) => [n, escapeDafny(n)] as const)]);
  try { return render(); } finally { st.locals = outer; }
}

function emitLambdaExpr(ctx: EmitCtx, st: ExprState, emitExpr: (e: Json) => string, params: Json[], body: Json, paramTypes?: (Json | undefined)[]): string {
  const hidden = params.map((p) => [p.name, st.renamed.get(p.name), st.matchedAs.get(p.name)] as const);
  for (const [n] of hidden) { st.renamed.delete(n); st.matchedAs.delete(n); }
  const ps = params.map((p, i) => {
    const pt = paramTypes?.[i] ?? ctx.ir.inferred(p.id);
    return `${escapeDafny(p.name)}: ${pt ? ctx.dafnyType(pt) : "int"}`;
  }).join(", ");
  const text = withScope(st, params.map((p) => p.name), () => emitExpr(body));
  for (const [n, r, m] of hidden) { restore(st.renamed, n, r); restore(st.matchedAs, n, m); }
  return `(${ps}) => ${text}`;
}

function emitQuantExpr(
  st: ExprState,
  emitExpr: (e: Json) => string,
  negateExpr: (e: Json) => string,
  seqNode: Json,
  lam: Json,
  negate: boolean,
): string {
  const seqText = emitExpr(seqNode);
  if (lam.kind === "lambda" && lam.params.length === 1) {
    const raw = lam.params[0].name as string;
    const hidden = [st.renamed.get(raw), st.matchedAs.get(raw)] as const;
    st.renamed.delete(raw);
    st.matchedAs.delete(raw);
    let binder = escapeDafny(raw);
    let bodyText: string;
    if (usesIdent(seqNode, raw)) {
      let fresh = `${raw}'`;
      while (usesIdent(seqNode, fresh) || usesIdent(lam.expr, fresh)) fresh += "'";
      binder = escapeDafny(fresh);
      const outer = st.locals;
      st.locals = new Map([...outer, [raw, binder]]);
      try { bodyText = negate ? negateExpr(lam.expr) : emitExpr(lam.expr); } finally { st.locals = outer; }
    } else {
      bodyText = withScope(st, [raw], () => (negate ? negateExpr(lam.expr) : emitExpr(lam.expr)));
    }
    restore(st.renamed, raw, hidden[0]);
    restore(st.matchedAs, raw, hidden[1]);
    return `(exists ${binder} :: ${binder} in ${seqText} && ${bodyText})`;
  }
  const fnText = emitExpr(lam);
  const binder = freshLocal("x", (n) => usesIdent(seqNode, n) || usesIdent(lam, n));
  const call = `${fnText}(${binder})`;
  return `(exists ${binder} :: ${binder} in ${seqText} && ${negate ? `!(${call})` : call})`;
}

function emitFoldlExpr(
  ctx: EmitCtx,
  st: ExprState,
  emitExpr: (e: Json) => string,
  negateExpr: (e: Json) => string,
  comparable: (e: Json) => void,
  e: Json,
  a: Json[],
): string {
  const { ir, dafnyType } = ctx;
  const { resolve } = ir.types;
  const [acc, item] = a[2].kind === "lambda" ? a[2].params : [];
  const which = acc?.name.match(LIST_HELPER_RE)?.[1] ?? "";
  const inner = a[2].expr?.args?.[1];
  const elemType = resolve(ir.typeOf(a[0].id)).elem;
  if (which === "every") return `!(${emitQuantExpr(st, emitExpr, negateExpr, a[0], { kind: "lambda", params: [item], expr: inner }, true)})`;
  if (which === "some") return emitQuantExpr(st, emitExpr, negateExpr, a[0], { kind: "lambda", params: [item], expr: inner }, false);
  if (which === "includes") {
    const valNode = inner.args[1];
    comparable(valNode);
    return `(${emitExpr(valNode)} in ${emitExpr(a[0])})`;
  }
  if (which === "listMap") {
    const outElem = resolve(ir.typeOf(e.id)).elem;
    if (st.inConst) {
      const accName = escapeDafny(acc.name);
      const itemName = escapeDafny(item.name);
      const mappedBody = withScope(st, [item.name], () => emitExpr(inner));
      return `Std.Collections.Seq.FoldLeft((${accName}: seq<${dafnyType(outElem)}>, ${itemName}: ${dafnyType(elemType)}) => (${accName} + [${mappedBody}]), [], ${emitExpr(a[0])})`;
    }
    const isSimpleVar = a[0].kind === "name" && !ir.variants.has(a[0].name);
    const xsText = emitExpr(a[0]);
    const taken = (n: string) => usesIdent(a[0], n) || usesIdent(inner, n) || item.name === n;
    const sVar = isSimpleVar ? xsText : freshLocal("s_map", taken);
    const iVar = freshLocal("i_map", (n) => taken(n) || n === sVar);
    const pName = escapeDafny(item.name);
    const mappedBody = withScope(st, [item.name], () => emitExpr(inner));
    const comp = `seq(|${sVar}|, ${iVar} requires 0 <= ${iVar} < |${sVar}| => var ${pName} := ${sVar}[${iVar}]; ${mappedBody})`;
    return isSimpleVar ? comp : `(var ${sVar} := ${xsText}; ${comp})`;
  }
  const accType = ir.typeOf(e.id);
  const reducer = a[2].kind === "lambda" ? emitLambdaExpr(ctx, st, emitExpr, a[2].params, a[2].expr, [accType, elemType]) : emitExpr(a[2]);
  return `Std.Collections.Seq.FoldLeft(${reducer}, ${emitExpr(a[1])}, ${emitExpr(a[0])})`;
}

function emitSetOpExpr(
  ctx: EmitCtx,
  st: ExprState,
  emitExpr: (e: Json) => string,
  negateExpr: (e: Json) => string,
  op: string,
  e: Json,
  x: Json,
  y: Json,
): string {
  const { ir, dafnyType } = ctx;
  const { resolve, setElem } = ir.types;
  const t = resolve(ir.typeOf(x.id));
  if (t.kind !== "set") fail(`\`${op}\` is supported on sets only`);
  const elemType = setElem(t);
  const el = dafnyType(elemType);
  const aText = emitExpr(x);
  switch (op) {
    case "contains": case "in": return `(${emitExpr(y)} in ${aText})`;
    case "size": return `|${aText}|`;
    case "union": return `(${aText} + Std.Collections.Seq.Filter((set_x: ${el}) => !((set_x in ${aText})), ${emitExpr(y)}))`;
    case "intersect": return `Std.Collections.Seq.Filter((set_x: ${el}) => (set_x in ${emitExpr(y)}), ${aText})`;
    case "exclude": return `Std.Collections.Seq.Filter((set_x: ${el}) => !((set_x in ${emitExpr(y)})), ${aText})`;
    case "subseteq": return `!((exists set_x :: set_x in ${aText} && !((set_x in ${emitExpr(y)}))))`;
    case "filter": {
      const pred = y.kind === "lambda" ? emitLambdaExpr(ctx, st, emitExpr, y.params, y.expr, [elemType]) : emitExpr(y);
      return `Std.Collections.Seq.Filter(${pred}, ${aText})`;
    }
    case "forall": return `!(${emitQuantExpr(st, emitExpr, negateExpr, x, y, true)})`;
    case "exists": return emitQuantExpr(st, emitExpr, negateExpr, x, y, false);
    case "map": {
      const out = dafnyType(setElem(resolve(ir.typeOf(e.id))));
      let mapped: string;
      if (y.kind === "lambda" && y.params.length === 1) {
        const p = y.params[0];
        const isSimpleVar = x.kind === "name" && !ir.variants.has(x.name);
        const taken = (n: string) => usesIdent(x, n) || usesIdent(y.expr, n) || p.name === n;
        const sVar = isSimpleVar ? aText : freshLocal("s_map", taken);
        const iVar = freshLocal("i_map", (n) => taken(n) || n === sVar);
        const body = withScope(st, [p.name], () => emitExpr(y.expr));
        const comp = `seq(|${sVar}|, ${iVar} requires 0 <= ${iVar} < |${sVar}| => var ${escapeDafny(p.name)} := ${sVar}[${iVar}]; ${body})`;
        mapped = isSimpleVar ? comp : `(var ${sVar} := ${aText}; ${comp})`;
      } else {
        const fnText = emitExpr(y);
        mapped = `(var s_map := ${aText}; seq(|s_map|, i_map requires 0 <= i_map < |s_map| => (${fnText})(s_map[i_map])))`;
      }
      return `Std.Collections.Seq.FoldLeft((set_acc: seq<${out}>, set_x: ${out}) => (if (set_x in set_acc) then set_acc else (set_acc + [set_x])), [], ${mapped})`;
    }
    default: return fail(`unsupported set operator ${op}`);
  }
}

function emitVariantExpr(ctx: EmitCtx, st: ExprState, emitExpr: (e: Json) => string, op: string, a: Json[]): string {
  const { fields, payload, ownerOf } = ctx.ir.types;
  const owner = ownerOf(op);
  const tagName = op.split("::").pop()!;
  const ownerName = ctx.dafnyTypeName(owner);
  const variantField = fields(owner.type).find((f: Json) => f.fieldName === tagName);
  const carried = variantField ? payload(variantField) : undefined;
  const { base, updates } = unrollWith(a[0]);
  if (base.kind === "name" && st.matchedAs.get(base.name)?.tag === tagName) {
    const subject = st.renamed.get(base.name)!;
    if (!updates.length) return subject;
    const updStr = updates.map(([f, v]) => {
      const renamedField = ctx.ctorFieldRenames.get(`${ownerName}.${tagName}.${f}`);
      return `${escapeDafny(renamedField ?? f)} := ${emitExpr(v)}`;
    }).join(", ");
    return `${subject}.(${updStr})`;
  }
  if (a[0].kind !== "app" || a[0].opcode !== "Rec") fail(`${op}(...): give the record field by field, or update the matched value`);
  const provided = new Map<string, Json>();
  for (let i = 0; i < a[0].args.length; i += 2) provided.set(a[0].args[i].value as string, a[0].args[i + 1]);
  const valsInOrder = carried ? fields(carried).map((f) => emitExpr(provided.get(f.fieldName)!)) : [];
  const head = ctx.qualifyCtor(op, owner);
  return valsInOrder.length ? `${head}(${valsInOrder.join(", ")})` : head;
}

function emitMatchVariantExpr(ctx: EmitCtx, st: ExprState, emitExpr: (e: Json) => string, a: Json[]): string {
  if (a[0].kind !== "name") fail("`match` must be on a name; bind the value with `val` first");
  const subject = emitExpr(a[0]);
  const subjType = ctx.ir.typeOf(a[0].id);
  const sumDecl = ctx.ir.types.tagged(ctx.ir.types.resolve(subjType))
    ? (subjType.kind === "const" ? ctx.ir.types.typedef(subjType.name) : ctx.ir.types.named(subjType, "sum"))
    : undefined;
  const ownerName = sumDecl ? ctx.dafnyTypeName(sumDecl) : "";
  const arms: { test?: string; body: string }[] = [];
  for (let i = 1; i < a.length; i += 2) {
    const tagVal = a[i].value as string;
    const binder = a[i + 1].params[0]?.name as string | undefined;
    const bound = !!binder && binder !== "_";
    const outer = bound ? [st.renamed.get(binder), st.matchedAs.get(binder)] as const : undefined;
    if (bound) {
      st.renamed.set(binder, subject);
      st.matchedAs.set(binder, { owner: ownerName, tag: tagVal });
    }
    const body = emitExpr(a[i + 1].expr);
    if (bound && outer) { restore(st.renamed, binder, outer[0]); restore(st.matchedAs, binder, outer[1]); }
    arms.push({ test: tagVal === "_" ? undefined : `${subject}.${dafnyCtorName(tagVal)}?`, body });
  }
  const last = arms.pop()!;
  return arms.reduceRight((rest, arm) => {
    if (arm.body === "true" && rest === "false") return arm.test!;
    if (arm.body === "false" && rest === "true") return `(!${arm.test!})`;
    return `(if ${arm.test} then ${arm.body} else ${rest})`;
  }, last.body);
}

function createExprEmitter(ctx: EmitCtx) {
  const { ir, ref, helperName, dafnyTypeName, dafnyType, qualifyCtor, ctorFieldRenames } = ctx;
  const { types, typeOf, variants, localNames, cameFrom, simulatorOnly } = ir;
  const { fields, resolve, keyOf, holdsSet, named, ownerOf } = types;
  const st: ExprState = { renamed: new Map(), matchedAs: new Map(), locals: new Map(), localId: 0, inConst: false };

  const comparable = (e: Json) => {
    if (holdsSet(typeOf(e.id))) fail("== and includes on a value that holds a set are not supported: in the proof a set is a sequence, compared in order; compare sets with subseteq both ways");
  };
  const isBareVarOrBool = (e: Json): boolean => e.kind === "bool" || (e.kind === "name" && !variants.has(e.name));
  const negateExpr = (e: Json): string => {
    const rendered = emitExpr(e);
    return isBareVarOrBool(e) ? `!${rendered}` : `!(${rendered})`;
  };
  const isBareNullaryVariant = (e: Json): boolean => e.kind === "name" && variants.has(e.name) && !st.locals.has(e.name);

  const emitConcatParts = (e: Json): (string | string[])[] => {
    if (e.kind === "app" && e.opcode === "append") return [...emitConcatParts(e.args[0]), [emitExpr(e.args[1])]];
    if (e.kind === "app" && e.opcode === "concat") return [...emitConcatParts(e.args[0]), ...emitConcatParts(e.args[1])];
    return [emitExpr(e)];
  };

  const emitJoined = (e: Json): string => {
    const [first, ...rest] = emitConcatParts(e);
    const pieces: (string | string[])[] = [];
    for (const p of rest) {
      const prev = pieces.at(-1);
      if (Array.isArray(p) && Array.isArray(prev)) prev.push(...p);
      else pieces.push(Array.isArray(p) ? [...p] : p);
    }
    return pieces.reduce<string>(
      (acc, piece) => `(${acc} + ${Array.isArray(piece) ? `[${piece.join(", ")}]` : piece})`,
      first as string,
    );
  };

  const emitCoreOp = (e: Json, op: string, a: Json[]): string | undefined => {
    switch (op) {
      case "iuminus": return `(-(${emitExpr(a[0])}))`;
      case "idiv":
        ctx.neededHelpers.add("quotient");
        return `${helperName("quotient")}(${emitExpr(a[0])}, ${emitExpr(a[1])})`;
      case "imod":
        ctx.neededHelpers.add("quotient").add("remainder");
        return `${helperName("remainder")}(${emitExpr(a[0])}, ${emitExpr(a[1])})`;
      case "not": return negateExpr(a[0]);
      case "and": return flatOp(e, "and").map(emitExpr).reduce((acc, x) => `(${acc} && ${x})`);
      case "or": return flatOp(e, "or").map(emitExpr).reduce((acc, x) => `(${acc} || ${x})`);
      case "implies": return `(${negateExpr(a[0])} || ${emitExpr(a[1])})`;
      case "iff": return `(${emitExpr(a[0])} == ${emitExpr(a[1])})`;
      case "ite": return `(if ${emitExpr(a[0])} then ${emitExpr(a[1])} else ${emitExpr(a[2])})`;
      case "field": {
        const objExpr = a[0];
        const fieldName = a[1].value as string;
        if (objExpr.kind === "name" && st.renamed.has(objExpr.name)) {
          const m = st.matchedAs.get(objExpr.name);
          const renamedField = m ? ctorFieldRenames.get(`${m.owner}.${m.tag}.${fieldName}`) : undefined;
          return `${st.renamed.get(objExpr.name)!}.${escapeDafny(renamedField ?? fieldName)}`;
        }
        return `${emitExpr(objExpr)}.${escapeDafny(fieldName)}`;
      }
      case "Rec": {
        const decl = named(typeOf(e.id), "rec") ?? fail("record literal has no declared type name");
        const provided = new Map<string, Json>();
        for (let i = 0; i < a.length; i += 2) provided.set(a[i].value as string, a[i + 1]);
        const valsInOrder = fields(resolve(decl.type)).map((f) => emitExpr(provided.get(f.fieldName)!));
        return `${dafnyTypeName(decl)}(${valsInOrder.join(", ")})`;
      }
      case "with": {
        const { base, updates } = unrollWith(e);
        return `${emitExpr(base)}.(${updates.map(([f, v]) => `${escapeDafny(f)} := ${emitExpr(v)}`).join(", ")})`;
      }
      case "Map": return a.length ? `map[${a.map((pair) => `${emitExpr(pair.args[0])} := ${emitExpr(pair.args[1])}`).join(", ")}]` : "map[]";
      case "put": case "set": return `${emitExpr(a[0])}[${emitExpr(a[1])} := ${emitExpr(a[2])}]`;
      case "get": return `${emitExpr(a[0])}[${emitExpr(a[1])}]`;
      case "keys": return fail("a map cannot be listed or iterated, only asked about one key: write `m.keys().contains(k)`");
      case "List": return `[${a.map(emitExpr).join(", ")}]`;
      case "append": case "concat": return emitJoined(e);
      case "length": return `|${emitExpr(a[0])}|`;
      case "nth": return `${emitExpr(a[0])}[${emitExpr(a[1])}]`;
      case "head": return `${emitExpr(a[0])}[0]`;
      case "tail": return `${emitExpr(a[0])}[1..]`;
      case "select": {
        const elem = resolve(typeOf(a[0].id)).elem;
        const pred = a[1].kind === "lambda" ? emitLambdaExpr(ctx, st, emitExpr, a[1].params, a[1].expr, [elem]) : emitExpr(a[1]);
        return `Std.Collections.Seq.Filter(${pred}, ${emitExpr(a[0])})`;
      }
      case "foldl": return emitFoldlExpr(ctx, st, emitExpr, negateExpr, comparable, e, a);
      default: return undefined;
    }
  };

  const emitExpr = (e: Json): string => {
    switch (e.kind) {
      case "int": return String(e.value);
      case "bool": return e.value ? "true" : "false";
      case "str": return `"${escapeDafnyString(e.value)}"`;
      case "name": {
        if (!st.locals.has(e.name) && simulatorOnly.has(e.name)) fail(`\`${e.name}\` is for the simulator only and cannot be used in a definition`);
        if (st.renamed.has(e.name)) fail(`\`${e.name}\` is what a match arm carries; use its fields (${e.name}.field), or rebuild the variant`);
        if (st.locals.has(e.name)) return st.locals.get(e.name)!;
        if (variants.has(e.name)) return qualifyCtor(e.name, ownerOf(e.name));
        return ref(e.name);
      }
      case "let": {
        if (e.opdef.expr.kind === "lambda") fail(`local def ${e.opdef.name} is not supported`);
        const name = `local_${st.localId++}`;
        const rhs = emitExpr(e.opdef.expr);
        const outer = st.locals;
        st.locals = new Map([...outer, [e.opdef.name, name]]);
        try { return `(var ${name} := ${rhs}; ${emitExpr(e.expr)})`; } finally { st.locals = outer; }
      }
      case "lambda": return emitLambdaExpr(ctx, st, emitExpr, e.params, e.expr);
      case "app": break;
      default: return fail(`unsupported expression kind ${e.kind}`);
    }

    const a: Json[] = e.args;
    const op: string = e.opcode;
    const neg = negative(e);
    if (neg) return String(neg.value);

    const builtin = op.match(BUILTIN)?.[1];
    if (builtin === "getOr") {
      const mType = resolve(typeOf(a[0].id));
      const key = dafnyType(keyOf(mType));
      const val = dafnyType(mType.res);
      const i = intern(ctx.lookups, ctx.lookupIndex, `${key}\0${val}`, { key, val });
      return `${helperName(`lookup${i}`)}(${emitExpr(a[0])}, ${emitExpr(a[1])}, ${emitExpr(a[2])})`;
    }
    if (builtin === "nthOr") {
      const elem = dafnyType(resolve(typeOf(a[0].id)).elem);
      const i = intern(ctx.nthOrs, ctx.nthOrIndex, elem, elem);
      return `${helperName(`nthOr${i}`)}(${emitExpr(a[0])}, ${emitExpr(a[1])}, ${emitExpr(a[2])})`;
    }
    if (builtin === "removeAt") {
      const elem = dafnyType(resolve(typeOf(a[0].id)).elem);
      const i = intern(ctx.removeAts, ctx.removeAtIndex, elem, elem);
      return `${helperName(`removeAt${i}`)}(${emitExpr(a[0])}, ${emitExpr(a[1])})`;
    }

    if (BINARY_OP[op]) {
      const compares = op === "eq" || op === "neq";
      if (compares) {
        const bareIdx = a.findIndex(isBareNullaryVariant);
        if (bareIdx >= 0) {
          const pred = `${emitExpr(a[1 - bareIdx])}.${dafnyCtorName(a[bareIdx].name.split("::").pop()!)}?`;
          return op === "neq" ? `(!${pred})` : pred;
        }
        comparable(a[0]);
      }
      return `(${emitExpr(a[0])} ${BINARY_OP[op]} ${emitExpr(a[1])})`;
    }

    const core = emitCoreOp(e, op, a);
    if (core !== undefined) return core;
    if (variants.has(op)) return emitVariantExpr(ctx, st, emitExpr, op, a);
    if (op === "matchVariant") return emitMatchVariantExpr(ctx, st, emitExpr, a);

    const [x, y] = members(op, a);
    if ((op === "contains" || op === "in") && x.kind === "app" && x.opcode === "keys") {
      return `(${emitExpr(y)} in ${emitExpr(x.args[0])})`;
    }
    if (op === "Set") {
      const seen = new Set<string>();
      const items: string[] = [];
      for (const item of a) {
        const s = emitExpr(item);
        if (!seen.has(s)) { seen.add(s); items.push(s); }
      }
      return `[${items.join(", ")}]`;
    }
    if (SET_OPS_SET.has(op)) return emitSetOpExpr(ctx, st, emitExpr, negateExpr, op, e, x, y);
    if (!OPERATORS.has(op) && !variants.has(op) && !localNames.has(op) && !cameFrom.has(op)) {
      fail(`\`${op}\` is not in the supported Quint subset`);
    }
    return `${ref(op)}(${a.map(emitExpr).join(", ")})`;
  };

  const emitBodyLines = (e: Json, params: Param[]): string[] =>
    withScope(st, params.map((p) => p.name), () => {
      const lines: string[] = [];
      let cur = e;
      for (; cur.kind === "let"; cur = cur.expr) {
        if (cur.opdef.expr.kind === "lambda") fail(`local def ${cur.opdef.name} is not supported`);
        const name = `local_${st.localId++}`;
        lines.push(`  var ${name} := ${emitExpr(cur.opdef.expr)};`);
        st.locals.set(cur.opdef.name, name);
      }
      if (cur.kind === "app" && cur.opcode === "ite") {
        lines.push(`  if ${emitExpr(cur.args[0])} then`, `    ${emitExpr(cur.args[1])}`, `  else`, `    ${emitExpr(cur.args[2])}`);
      } else {
        lines.push(`  ${emitExpr(cur)}`);
      }
      return lines;
    });

  const emitConstExpr = (e: Json): string => {
    st.inConst = true;
    try { return emitExpr(e); } finally { st.inConst = false; }
  };

  return { emitBodyLines, emitConstExpr };
}

function emitDatatypes(ctx: EmitCtx): string[] {
  const { ir, local, dafnyTypeName, dafnyType, ctorFieldRenames } = ctx;
  const { fields, payload, tagged } = ir.types;
  const { transitions, stateType } = ir.roles;
  const datatypes: string[] = [];

  for (const d of ir.localTypedefs) {
    const name = local(d.name);
    const t = d.type;
    if (t.kind === "rec") {
      const fs = fields(t).map((f) => `${escapeDafny(f.fieldName)}: ${dafnyType(f.fieldType)}`).join(", ");
      datatypes.push(`datatype ${name} = ${name}(${fs})`);
    } else if (t.kind === "sum" && !tagged(t)) {
      datatypes.push(`datatype ${name} = ${fields(t).map((f) => dafnyCtorName(f.fieldName)).join(" | ")}`);
    } else if (t.kind === "sum") {
      const owner = dafnyTypeName(d);
      const ctors = fields(t).map((f) => {
        const c = dafnyCtorName(f.fieldName);
        const carried = payload(f);
        if (!carried) return c;
        const fs = fields(carried).map((pf) => {
          const renamedField = ctorFieldRenames.get(`${owner}.${f.fieldName}.${pf.fieldName}`);
          return `${escapeDafny(renamedField ?? pf.fieldName)}: ${dafnyType(pf.fieldType)}`;
        }).join(", ");
        return `${c}(${fs})`;
      }).join(" | ");
      datatypes.push(`datatype ${name} = ${ctors}`);
    } else {
      datatypes.push(`type ${name} = ${dafnyType(t)}`);
    }
  }

  if (stateType) {
    const paramTypes = new Map<string, Set<string>>();
    for (const t of transitions) {
      for (const p of t.params) {
        if (p.name === SENDER) continue;
        const name = escapeDafny(p.name);
        const seen = paramTypes.get(name) ?? new Set<string>();
        seen.add(dafnyType(p.type));
        paramTypes.set(name, seen);
      }
    }
    const ctors = transitions.map((t) => {
      const ps = t.params.filter((p) => p.name !== SENDER);
      const c = dafnyCtorName(t.name);
      return ps.length
        ? `${c}(${ps.map((p) => {
            const base = escapeDafny(p.name);
            const dt = dafnyType(p.type);
            const field = (paramTypes.get(base)?.size ?? 0) > 1 ? escapeDafny(`${t.name}_${p.name}`) : base;
            return `${field}: ${dt}`;
          }).join(", ")})`
        : c;
    }).join(" | ");
    datatypes.push(`datatype ${local("Event")} = ${ctors}`);
  }
  return datatypes;
}

function emitFunctions(ctx: EmitCtx, emitBodyLines: (e: Json, params: Param[]) => string[]): string[] {
  const { ir, prefix, includeObligations, local, dafnyType } = ctx;
  const { transitions, always, steps, laws, sender, output, refines, stateType } = ir.roles;
  const emitParams = (ps: Param[]) => ps.map((p) => `${escapeDafny(p.name)}: ${dafnyType(p.type)}`).join(", ");
  const state = stateType ? dafnyType(stateType) : undefined;
  const carried = (t: Transition) => t.params.filter((p) => p.name !== SENDER);
  const byParam = sender ? `, ${escapeDafny(SENDER)}: ${dafnyType(sender)}` : "";
  const outputCtor = output ? dafnyType(output.type) : undefined;
  const outputs = (s: string) => (outputCtor ? `${outputCtor}(${s}, [])` : s);

  const functions: string[] = [];
  if (state) {
    const invBody = always.length ? always.map((a) => `${local(a)}(current)`).reduce((acc, x) => `(${acc} && ${x})`) : "true";
    functions.push(`function ${local("inv")}(current: ${state}): bool\n{\n  ${invBody}\n}`);
  }

  const abstractName = (n: string) => escapeDafny(`${refines!.of.module}_${n}`);
  const refinedClause = (t: Transition, before: string, after: string): string => {
    const from = `${local(refines!.fn)}(${before})`;
    const to = `${local(refines!.fn)}(${after})`;
    const u = refinedTarget(refines!, t.name);
    if (!u) return `(${to} == ${from})`;
    const uCall = `${abstractName(u.name)}(${[from, ...u.params.map((p) => escapeDafny(p.name))].join(", ")})${u.emits ? ".state" : ""}`;
    const stepEq = `(${to} == ${uCall})`;
    if (!u.guard) return `((${to} == ${from}) || ${stepEq})`;
    const gCall = `${abstractName(u.guard)}(${[from, ...u.guardParams.map(escapeDafny)].join(", ")})`;
    return `((${to} == ${from}) || (${gCall} && ${stepEq}))`;
  };

  for (const d of ir.funs) {
    const { params, result } = ir.sig(d);
    const fnName = local(d.name);
    const fnParams = emitParams(params);
    functions.push(`function ${fnName}(${fnParams}): ${dafnyType(result)}\n{\n${emitBodyLines(d.expr.expr, params).join("\n")}\n}`);

    if (!includeObligations) continue;
    const t = transitions.find((tr) => tr.name === d.name);
    if (t) {
      const pNames = params.map((p) => escapeDafny(p.name));
      const stateParam = pNames[0];
      const callExpr = `${fnName}(${pNames.join(", ")})`;
      const after = t.emits ? `${callExpr}.state` : callExpr;
      const premises = [
        `${local("inv")}(${stateParam})`,
        ...(t.guard ? [`${local(t.guard)}(${[stateParam, ...t.guardParams.map(escapeDafny)].join(", ")})`] : []),
      ];
      const ensure = (conclusion: string) => `  ensures (${[...premises, conclusion].join(" ==> ")})`;
      const clauses: string[] = [
        ...(refines ? [ensure(refinedClause(t, stateParam, after))] : []),
        ...always.map((a) => ensure(`${local(a)}(${after})`)),
        ...steps.map((r) => ensure(`${local(r.name)}(${[
          stateParam,
          ...(r.via ? [`"${escapeDafnyString(t.name)}"`] : []),
          after,
          ...(r.out ? [t.emits ? `${callExpr}.out` : "[]"] : []),
        ].join(", ")})`)),
      ];
      if (clauses.length) {
        functions.push(`lemma ${escapeDafny(`${prefix}${d.name}_ensures`)}(${fnParams})\n${clauses.join("\n")}\n{\n}`);
      }
    } else if (laws.some((l) => l.name === d.name)) {
      const pNames = params.map((p) => escapeDafny(p.name));
      functions.push(`lemma ${escapeDafny(`${prefix}${d.name}_ensures`)}(${fnParams})\n  ensures (${fnName}(${pNames.join(", ")}) == true)\n{\n}`);
    }
  }

  if (state) {
    const enabledArms = transitions.map((t) => {
      const ps = carried(t);
      const c = dafnyCtorName(t.name);
      const pat = ps.length ? `${c}(${ps.map((p) => `i_event_${p.name}`).join(", ")})` : c;
      const guardCall = t.guard
        ? `${local(t.guard)}(${["current", ...t.guardParams.map((p) => (p === SENDER ? escapeDafny(SENDER) : `i_event_${p}`))].join(", ")})`
        : "true";
      return `    case ${pat} =>\n      ${guardCall}`;
    });
    functions.push(`function ${local("enabled")}(current: ${state}, event: ${local("Event")}${byParam}): bool\n{\n  match event {\n${enabledArms.join("\n")}\n  }\n}`);

    const stepRet = output ? dafnyType(output.type) : state;
    const stepArms = transitions.map((t) => {
      const ps = carried(t);
      const c = dafnyCtorName(t.name);
      const pat = ps.length ? `${c}(${ps.map((p) => `i_event_${p.name}`).join(", ")})` : c;
      const callArgs = ["current", ...t.params.map((p) => (p.name === SENDER ? escapeDafny(SENDER) : `i_event_${p.name}`))].join(", ");
      const applied = `${local(t.name)}(${callArgs})`;
      const result = t.emits ? applied : outputs(applied);
      if (!t.guard) return `    case ${pat} =>\n      ${result}`;
      const guardArgs = ["current", ...t.guardParams.map((p) => (p === SENDER ? escapeDafny(SENDER) : `i_event_${p}`))].join(", ");
      return `    case ${pat} =>\n      if ${local(t.guard)}(${guardArgs}) then\n        ${result}\n      else\n        ${outputs("current")}`;
    });
    functions.push(`function ${local("step")}(current: ${state}, event: ${local("Event")}${byParam}): ${stepRet}\n  requires ${local("inv")}(current)\n{\n  match event {\n${stepArms.join("\n")}\n  }\n}`);

    if (includeObligations) {
      const stepArgs = sender ? `current, event, ${escapeDafny(SENDER)}` : "current, event";
      functions.push(`lemma ${escapeDafny(`${prefix}step_ensures`)}(current: ${state}, event: ${local("Event")}${byParam})\n  requires ${local("inv")}(current)\n  ensures ${local("inv")}(${local("step")}(${stepArgs})${output ? ".state" : ""})\n{\n}`);
    }

    functions.push(`function ${local("initialHolds")}(): ${state}\n{\n  ${local("initial")}\n}`);
    if (includeObligations) {
      const initEnsures = [
        `  ensures ${local("inv")}(${local("initialHolds")}())`,
        ...(refines ? [`  ensures (${local(refines.fn)}(${local("initialHolds")}()) == ${abstractName("initial")})`] : []),
      ];
      functions.push(`lemma ${escapeDafny(`${prefix}initialHolds_ensures`)}()\n${initEnsures.join("\n")}\n{\n}`);
    }
  }
  return functions;
}

function emitHelpers(ctx: EmitCtx): string[] {
  const { helperName, prelude, lookups, nthOrs, removeAts, neededHelpers } = ctx;
  const helpers: string[] = [];
  lookups.forEach(({ key, val }, i) => {
    const h = helperName(`lookup${i}`);
    prelude.add(h);
    helpers.push(`function ${h}(m: map<${key}, ${val}>, k: ${key}, otherwise: ${val}): ${val}\n{\n  if (k in m) then\n    m[k]\n  else\n    otherwise\n}`);
  });
  nthOrs.forEach((elem, i) => {
    const h = helperName(`nthOr${i}`);
    prelude.add(h);
    helpers.push(`function ${h}(xs: seq<${elem}>, i: int, otherwise: ${elem}): ${elem}\n{\n  if ((0 <= i) && (i < |xs|)) then\n    xs[i]\n  else\n    otherwise\n}`);
  });
  removeAts.forEach((elem, i) => {
    const h = helperName(`removeAt${i}`);
    prelude.add(h);
    helpers.push(`function ${h}(xs: seq<${elem}>, i: int): seq<${elem}>\n{\n  if ((0 <= i) && (i < |xs|)) then\n    (xs[0..i] + xs[(i + 1)..])\n  else\n    xs\n}`);
  });
  if (neededHelpers.has("quotient")) {
    const h = helperName("quotient");
    prelude.add(h);
    helpers.push(`function ${h}(a: int, b: int): int\n  requires b != 0\n{\n  if ((a < 0) == (b < 0)) then\n    ((if (a < 0) then (-a) else a) / (if (b < 0) then (-b) else b))\n  else\n    (-(((if (a < 0) then (-a) else a) / (if (b < 0) then (-b) else b))))\n}`);
  }
  if (neededHelpers.has("remainder")) {
    const h = helperName("remainder");
    prelude.add(h);
    helpers.push(`function ${h}(a: int, b: int): int\n  requires b != 0\n{\n  (a - (b * ${helperName("quotient")}(a, b)))\n}`);
  }
  return helpers;
}

function emitModuleParts(ir: ModuleIR, options: DafnyEmitOptions = {}): EmittedModuleParts {
  const ctx = buildEmitContext(ir, options);
  const { emitBodyLines, emitConstExpr } = createExprEmitter(ctx);
  const externs = ir.roles.opaques.map((o) =>
    `function {:axiom} ${ctx.local(o.name)}(${o.params.map((p) => `${escapeDafny(p.name)}: ${ctx.dafnyType(p.type)}`).join(", ")}): ${ctx.dafnyType(o.result)}`,
  );
  const datatypes = emitDatatypes(ctx);
  const functions = emitFunctions(ctx, emitBodyLines);
  const consts = ir.vals.map((v) => {
    const t = v.typeAnnotation ?? ir.typeOf(v.id);
    return `const ${ctx.local(v.name)}: ${ctx.dafnyType(t)} := ${emitConstExpr(v.expr)}`;
  });
  const helpers = emitHelpers(ctx);
  return { externs, datatypes, functions, consts, helpers, prelude: ctx.prelude };
}

function formatParts(header: string, partsList: EmittedModuleParts[]): string {
  const sections: string[] = [
    ...partsList.flatMap((p) => p.externs),
    ...partsList.flatMap((p) => p.datatypes),
    ...partsList.flatMap((p) => p.functions),
    ...partsList.flatMap((p) => p.helpers),
    ...partsList.flatMap((p) => p.consts),
  ];
  return `${header}\n\n${sections.join("\n\n")}\n`;
}

export function emitDafnyModule(ir: ModuleIR, options: DafnyEmitOptions = {}): string {
  assertNoDafnyNameCollisions(ir, options.prefix ?? "");
  ir = dafnyValue(ir) as ModuleIR;
  options = dafnyValue(options) as DafnyEmitOptions;
  const ctorCounts = new Map<string, number>();
  const userNames = new Set<string>(options.userNames);
  collectModuleNames(ir, options.prefix ?? "", ctorCounts, userNames);
  const ambiguousCtors = new Set<string>(options.ambiguousCtors);
  for (const [c, n] of ctorCounts) if (n > 1) ambiguousCtors.add(c);
  const parts = emitModuleParts(ir, { ...options, ambiguousCtors, userNames });
  return formatParts(`// Generated directly from ${ir.source} by vibestack/gen/dafny.ts`, [parts]);
}

export interface DafnyBundle {
  readonly dfy: string;
  readonly importedDfy: string;
  readonly prelude: ReadonlySet<string>;
}

/**
 * Emit a complete direct-Dafny proof bundle for `target` and its transitive dependencies (`deps`).
 * Dependencies are prefixed `<dep>_` without their own obligations in `dfy`, and with their
 * obligations in `importedDfy` so `importedAxioms` can extract their `_ensures` lemma headers.
 */
export function emitDafnyBundle(deps: readonly Model[], target: Model): DafnyBundle {
  for (const dep of deps) assertNoDafnyNameCollisions(dep.ir, `${dep.name}_`);
  assertNoDafnyNameCollisions(target.ir, "");
  deps = dafnyValue(deps) as Model[];
  target = dafnyValue(target) as Model;
  const ctorCounts = new Map<string, number>();
  const userNames = new Set<string>();
  for (const dep of deps) collectModuleNames(dep.ir, `${dep.name}_`, ctorCounts, userNames);
  collectModuleNames(target.ir, "", ctorCounts, userNames);
  const ambiguousCtors = new Set<string>();
  for (const [c, n] of ctorCounts) if (n > 1) ambiguousCtors.add(c);

  const bundleParts: EmittedModuleParts[] = [];
  const importedParts: EmittedModuleParts[] = [];
  const prelude = new Set<string>();
  for (const dep of deps) {
    const depPart = emitModuleParts(dep.ir, { prefix: `${dep.name}_`, includeObligations: false, ambiguousCtors, userNames });
    bundleParts.push(depPart);
    for (const h of depPart.prelude) prelude.add(h);
    importedParts.push(emitModuleParts(dep.ir, { prefix: `${dep.name}_`, includeObligations: true, ambiguousCtors, userNames }));
  }
  const targetPart = emitModuleParts(target.ir, { prefix: "", includeObligations: true, ambiguousCtors, userNames });
  bundleParts.push(targetPart);
  for (const h of targetPart.prelude) prelude.add(h);

  return {
    dfy: formatParts(`// Generated directly from ${target.source} by vibestack/gen/dafny.ts`, bundleParts),
    importedDfy: importedParts.length ? formatParts(`// Imported obligations for ${target.source}`, importedParts) : "",
    prelude,
  };
}
