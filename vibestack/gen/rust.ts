import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type { Opaque, Roles, Transition } from "./classify.ts";
import { SENDER } from "./classify.ts";
import { BUILTIN, LIST_HELPERS, OPERATORS } from "./print.ts";
import { sealing, type Sealing } from "./secrecy.ts";
import { fail, type Json, type NumericKind, type Types } from "./types.ts";
import { cargoWorkspaceMemberDirs, isRecord } from "../config.ts";
import type { Model } from "../gen.ts";
import type { EmitContext, EmitResult, EmittedFile, EvaluatedKindInstance, ModuleIR } from "../targets/types.ts";
import { discoverCargoWorkspaceMembers } from "../util.ts";

// eslint-disable-next-line no-control-regex
export function rustText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function rustSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const rustValueIdFields = new Set(["name", "kind", "type", "namespace", "module"])
const rustValueSourceFields = new Set([])
export function rustValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (rustValueIdFields.has(field)) return rustText(value)
    if (rustValueSourceFields.has(field)) return rustSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(rustValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = rustText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (rustValueIdFields.has(field) || rustValueSourceFields.has(field)) ? field : clean
      const cleaned = rustValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function rustName(value: unknown): string {
  return typeof value === "string" ? rustText(value) : ""
}

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
  "extern", "false", "fn", "for", "gen", "if", "impl", "in", "let", "loop", "match",
  "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct",
  "super", "trait", "true", "type", "unsafe", "use", "where", "while",
  "abstract", "become", "box", "do", "final", "macro", "override", "priv", "try",
  "typeof", "unsized", "virtual", "yield",
]);

const NON_RAW_KEYWORDS = new Set(["self", "Self", "super", "crate"]);

const I64_MIN_BIG = -(1n << 63n);
const I128_MIN_BIG = -(1n << 127n);
const SAFE_INT_MIN_BIG = -9007199254740991n;
const SAFE_INT_MAX_BIG = 9007199254740991n;

const NUM_RANK: Record<NumericKind, number> = {
  int: 0,
  SafeInt: 1,
  I64: 2,
  U64: 3,
  I128: 4,
  U128: 5,
  I256: 6,
  U256: 7,
  BigInt: 8,
};

export function toSnakeCase(name: string): string {
  const s = rustText(name)
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]/g, "_")
    .toLowerCase();
  return s || "item";
}

export function toPascalCase(name: string): string {
  const parts = rustText(name).split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 1 && /^[A-Z]/.test(parts[0])) return parts[0];
  return parts
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("") || "Item";
}

export function rustIdent(name: string): string {
  const snake = toSnakeCase(name);
  if (NON_RAW_KEYWORDS.has(snake)) return `${snake}_`;
  if (RUST_KEYWORDS.has(snake)) return `r#${snake}`;
  if (/^[0-9]/.test(snake)) return `_${snake}`;
  return snake;
}

export function rustTypeIdent(name: string): string {
  const clean = rustText(name).replace(/[^A-Za-z0-9_]/g, "_");
  const ident = /^[0-9]/.test(clean) ? `T_${clean}` : clean;
  if (NON_RAW_KEYWORDS.has(ident)) return `${ident}_`;
  if (RUST_KEYWORDS.has(ident)) return `r#${ident}`;
  return ident;
}

export function rustCrateName(namespace: string): string {
  const base = rustText(namespace)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefix = base && /^[a-z]/.test(base) ? base : `vs_${base || "spec"}`;
  return prefix.endsWith("_gen") ? prefix : `${prefix}_gen`;
}

function generatedPackageName(ctx: EmitContext): string {
  const genDir = path.resolve(ctx.ownerDir, "gen");
  const names = new Set<string>();
  const table = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
  for (const member of new Set([".", ...cargoWorkspaceMemberDirs(ctx.ownerDir)])) {
    const dir = path.resolve(ctx.ownerDir, member);
    const file = path.join(dir, "Cargo.toml");
    if (!fs.existsSync(file)) continue;
    const manifest = parseToml(fs.readFileSync(file, "utf8"));
    for (const scope of [manifest, table(manifest.workspace), ...Object.values(table(manifest.target)).map(table)]) {
      for (const key of ["dependencies", "dev-dependencies", "build-dependencies"]) {
        for (const [alias, dep] of Object.entries(table(scope[key]))) {
          if (!isRecord(dep) || typeof dep.path !== "string" || path.resolve(dir, dep.path) !== genDir) continue;
          const name = typeof dep.package === "string" ? dep.package : alias;
          if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) || NON_RAW_KEYWORDS.has(name)) {
            fail(`${file}: invalid Rust package name "${name}" for the generated crate`);
          }
          names.add(name);
        }
      }
    }
  }
  if (names.size > 1) fail(`${genDir}: conflicting Cargo package names: ${[...names].sort().join(", ")}`);
  return names.values().next().value ?? rustCrateName(ctx.namespace);
}

export function rustModName(name: string): string {
  return rustIdent(name);
}

function escapeRustStr(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

function docLines(ir: ModuleIR, def: string, indent = ""): string[] {
  const origin = ir.origin(def);
  if (!origin) return [];
  const text = origin.rule.replace(/[\r\n]+/g, " ").trim();
  return [`${indent}/// ${text} (${ir.source})`];
}

function numericRustType(kind: NumericKind): string {
  switch (kind) {
    case "int":
    case "SafeInt":
    case "I64":
      return "i64";
    case "U64":
      return "u64";
    case "I128":
      return "i128";
    case "U128":
      return "u128";
    case "I256":
      return "crate::_machine::I256";
    case "U256":
      return "ruint::aliases::U256";
    case "BigInt":
      return fail("BigInt is not supported in no_std Rust without the bigint feature; use I64, U64, I128, U128, I256, or U256");
  }
}

function numericSuffix(kind: NumericKind): string {
  switch (kind) {
    case "int":
    case "SafeInt":
      return "safe";
    case "I64":
      return "i64";
    case "U64":
      return "u64";
    case "I128":
      return "i128";
    case "U128":
      return "u128";
    case "I256":
      return "i256";
    case "U256":
      return "u256";
    case "BigInt":
      return fail("BigInt is not supported in no_std Rust without the bigint feature");
  }
}

function dominantNumeric(a: NumericKind, b: NumericKind): NumericKind {
  if (a === b) return a;
  if (a === "int") return b;
  if (b === "int") return a;
  if (a === "SafeInt") return b;
  if (b === "SafeInt") return a;
  return NUM_RANK[a] >= NUM_RANK[b] ? a : b;
}

function intLiteral(value: number | bigint, kind: NumericKind): string {
  const v = BigInt(value);
  switch (kind) {
    case "int":
    case "SafeInt": {
      if (v < SAFE_INT_MIN_BIG || v > SAFE_INT_MAX_BIG) {
        return fail(`integer literal ${v} is outside SafeInt bounds ±(2^53 - 1)`);
      }
      return `${v}_i64`;
    }
    case "I64":
      return v === I64_MIN_BIG ? "i64::MIN" : `${v}_i64`;
    case "U64":
      if (v < 0n) return fail(`negative integer literal ${v} cannot have type U64`);
      return `${v}_u64`;
    case "I128":
      return v === I128_MIN_BIG ? "i128::MIN" : `${v}_i128`;
    case "U128":
      if (v < 0n) return fail(`negative integer literal ${v} cannot have type U128`);
      return `${v}_u128`;
    case "I256":
      return `crate::_machine::parse_i256_lit(${escapeRustStr(v.toString())})`;
    case "U256":
      if (v < 0n) return fail(`negative integer literal ${v} cannot have type U256`);
      return `crate::_machine::parse_u256_lit(${escapeRustStr(v.toString())})`;
    case "BigInt":
      return fail("BigInt literal is not supported in no_std Rust without the bigint feature");
  }
}

function coerceNumeric(expr: string, from: NumericKind, to: NumericKind): string {
  if (from === to) return expr;
  const fromR = numericRustType(from);
  const toR = numericRustType(to);
  if (fromR === toR) {
    if (to === "SafeInt" || to === "int") {
      return `crate::_machine::core_ok(crate::_machine::check_safe_int(${expr}))`;
    }
    return expr;
  }
  const fn = `cast_${numericSuffix(from)}_to_${numericSuffix(to)}`;
  return `crate::_machine::core_ok(crate::_machine::${fn}(${expr}))`;
}

function scanNumericKinds(ir: ModuleIR): { usesRuint: boolean; usesBigInt: boolean } {
  if (ir.name === "num") return { usesRuint: false, usesBigInt: false };
  let usesRuint = false;
  let usesBigInt = false;
  const seen = new WeakSet<object>();
  const walkType = (t0: Json | undefined): void => {
    if (!t0 || typeof t0 !== "object" || seen.has(t0)) return;
    seen.add(t0);
    const nk = ir.types.numericKind(t0);
    if (nk === "U256" || nk === "I256") usesRuint = true;
    if (nk === "BigInt") usesBigInt = true;
    const t = ir.types.resolve(t0);
    if (t.kind === "list" || t.kind === "set") walkType(t.elem);
    else if (t.kind === "fun") { walkType(t.arg); walkType(t.res); }
    else if (t.kind === "rec") {
      for (const f of ir.types.fields(t)) walkType(f.fieldType);
    } else if (ir.types.tagged(t)) {
      for (const f of ir.types.fields(t)) {
        const p = ir.types.payload(f);
        if (p) walkType(p);
      }
    }
  };
  for (const d of ir.localTypedefs) walkType(d.type);
  for (const d of ir.vals) { walkType(d.typeAnnotation); walkType(ir.inferred(d.id)); }
  for (const d of ir.funs) {
    const s = ir.sig(d);
    for (const p of s.params) walkType(p.type);
    walkType(d.typeAnnotation?.res ?? s.result);
    for (const p of d.expr?.params ?? []) walkType(p.typeAnnotation);
  }
  for (const c of ir.consts) {
    for (const a of c.typeAnnotation?.args ?? []) walkType(a);
    walkType(c.typeAnnotation?.res);
  }
  return { usesRuint, usesBigInt };
}

function isStdNumAlias(d: Json): boolean {
  return d.module === "num" && ["SafeInt", "I64", "U64", "I128", "U128", "I256", "U256", "BigInt"].includes(d.base ?? d.name);
}

interface RustModuleEnv {
  readonly ir: ModuleIR;
  readonly types: Types;
  readonly uniffi: boolean;
  readonly usesRuint: boolean;
  readonly anonRecords: Map<string, { name: string; type: Json }>;
  readonly secretContaining: Set<string>;
  readonly opaqueCallers: Set<string>;
  readonly sealingInfo: Sealing;
  readonly valTypes: Map<string, Json>;
  readonly funSigs: Map<string, { params: { name: string; type: Json }[]; result: Json }>;
  readonly rustType: (t: Json) => string;
  readonly isCopy: (t: Json) => boolean;
  readonly paramType: (t: Json) => string;
  readonly wireCodec: (t: Json) => string;
  readonly needsCustomWire: (t: Json) => boolean;
  readonly hasSecretIn: (t: Json) => boolean;
  readonly numericOf: (t: Json | undefined) => NumericKind;
}

function computeOpaqueCallers(ir: ModuleIR): Set<string> {
  const callers = new Set<string>(ir.roles.opaques.map((o) => o.name));
  if (!callers.size) return callers;
  const directDeps = new Map<string, Set<string>>();
  const collect = (e: Json, into: Set<string>): void => {
    if (!e || typeof e !== "object") return;
    if (e.kind === "app") {
      into.add(e.opcode);
      for (const arg of e.args) collect(arg, into);
    } else if (e.kind === "name") {
      into.add(e.name);
    } else if (e.kind === "let") {
      collect(e.opdef.expr, into);
      collect(e.expr, into);
    } else if (e.kind === "lambda") {
      collect(e.expr, into);
    }
  };
  for (const d of ir.funs) {
    const deps = new Set<string>();
    collect(d.expr.expr, deps);
    directDeps.set(d.name, deps);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [fn, deps] of directDeps) {
      if (callers.has(fn)) continue;
      for (const dep of deps) {
        if (callers.has(dep)) {
          callers.add(fn);
          changed = true;
          break;
        }
      }
    }
  }
  return callers;
}

function buildModuleEnv(ir: ModuleIR, uniffi: boolean, usesRuint: boolean, externalCrate?: string): RustModuleEnv {
  const { types } = ir;
  const cratePrefix = externalCrate ?? "crate";
  const allocPrefix = externalCrate ? "std" : "alloc";
  const numberType = (kind: NumericKind) => numericRustType(kind).replace(/^crate::/, `${cratePrefix}::`);
  const anonRecords = new Map<string, { name: string; type: Json }>();
  let anonIdx = 0;

  if (ir.roles.output && !types.named(ir.roles.output.type, "rec")) {
    anonRecords.set(types.shape(ir.roles.output.type), {
      name: "StepOutput",
      type: types.resolve(ir.roles.output.type),
    });
  }

  const ensureAnonRec = (t: Json): string => {
    const sh = types.shape(t);
    const existing = anonRecords.get(sh);
    if (existing) return existing.name;
    const name = `AnonRecord${anonIdx++}`;
    anonRecords.set(sh, { name, type: types.resolve(t) });
    return name;
  };

  const numericOf = (t: Json | undefined): NumericKind => types.numericKind(t) ?? "int";

  const rustTypeRef = (d: Json): string => {
    if (isStdNumAlias(d)) {
      const base = (d.base ?? d.name) as NumericKind;
      return numberType(base);
    }
    const baseName = rustTypeIdent(d.base ?? d.name);
    if (!externalCrate && d.module === ir.name) return baseName;
    return `${cratePrefix}::${rustModName(d.module)}::${baseName}`;
  };

  const hasSecretCache = new WeakMap<object, boolean>();
  const hasSecretIn = (t0: Json): boolean => {
    if (!t0 || typeof t0 !== "object") return false;
    const cached = hasSecretCache.get(t0);
    if (cached !== undefined) return cached;
    hasSecretCache.set(t0, false);
    let found = false;
    if (types.isSecret(t0)) found = true;
    else {
      const t = types.resolve(t0);
      if (t.kind === "list" || t.kind === "set") found = hasSecretIn(t.elem);
      else if (t.kind === "fun") found = hasSecretIn(t.arg) || hasSecretIn(t.res);
      else if (t.kind === "rec") {
        const decl = t0.kind === "rec" ? types.named(t0, "rec") : undefined;
        const rec = decl ? types.resolve(decl.type) : t;
        found = types.fields(rec).some((f) => hasSecretIn(f.fieldType));
      } else if (types.tagged(t)) {
        const decl = t0.kind === "sum" ? types.named(t0, "sum") : undefined;
        const sum = decl ? types.resolve(decl.type) : t;
        found = types.fields(sum).some((f) => { const p = types.payload(f); return Boolean(p && hasSecretIn(p)); });
      }
    }
    hasSecretCache.set(t0, found);
    return found;
  };

  const secretContaining = new Set<string>();
  for (const d of ir.localTypedefs) {
    if (types.isSecret({ kind: "const", name: d.name }) || hasSecretIn(d.type)) {
      secretContaining.add(d.name);
    }
  }

  const rustType = (t0: Json): string => {
    if (types.isSecret(t0)) return rustTypeRef(types.typedef(t0.name));
    const nk = types.numericKind(t0);
    if (nk !== undefined) return numberType(nk);
    if (t0.kind === "const") {
      const d = types.typedef(t0.name);
      if (d.type.kind === "bool") return "bool";
      if (d.type.kind === "str") return `${allocPrefix}::string::String`;
      return rustTypeRef(d);
    }
    const t = types.resolve(t0);
    if (t.kind === "bool") return "bool";
    if (t.kind === "str") return `${allocPrefix}::string::String`;
    if (t.kind === "int") return "i64";
    if (t.kind === "list") return `${allocPrefix}::vec::Vec<${rustType(t.elem)}>`;
    if (t.kind === "set") return `${allocPrefix}::collections::BTreeSet<${rustType(types.setElem(t))}>`;
    if (t.kind === "fun") return `${allocPrefix}::collections::BTreeMap<${rustType(t.arg)}, ${rustType(t.res)}>`;
    if (t.kind === "rec") {
      const d = types.named(t0, "rec");
      if (d) return rustTypeRef(d);
      const anonName = ensureAnonRec(t);
      return externalCrate ? `${cratePrefix}::${rustModName(ir.name)}::${anonName}` : anonName;
    }
    if (t.kind === "sum") {
      const d = types.named(t0, "sum");
      return d ? rustTypeRef(d) : fail("anonymous sum type is not supported in Rust");
    }
    return fail(`unsupported Quint type kind ${t.kind} in Rust emitter`);
  };

  const isCopy = (t0: Json): boolean => {
    if (types.isSecret(t0)) return false;
    const nk = types.numericKind(t0);
    if (nk !== undefined) return nk !== "BigInt";
    const t = types.resolve(t0);
    return t.kind === "bool" || t.kind === "int" || (t.kind === "sum" && !types.tagged(t));
  };

  const paramType = (t0: Json): string => (isCopy(t0) ? rustType(t0) : `&${rustType(t0)}`);

  const wireCodec = (t0: Json): string => {
    if (types.isSecret(t0)) return `${cratePrefix}::_machine::WPass<${rustType(t0)}>`;
    const nk = types.numericKind(t0);
    if (nk === "int" || nk === "SafeInt") return `${cratePrefix}::_machine::WSafeInt`;
    if (nk !== undefined) return `${cratePrefix}::_machine::WDec<${numberType(nk)}>`;
    const t = types.resolve(t0);
    if (t.kind === "list") return `${cratePrefix}::_machine::WVec<${wireCodec(t.elem)}>`;
    if (t.kind === "set") return `${cratePrefix}::_machine::WSet<${wireCodec(types.setElem(t))}>`;
    if (t.kind === "fun") {
      const keyNk = types.numericKind(t.arg);
      const keyCodec = keyNk === "int" || keyNk === "SafeInt"
        ? `${cratePrefix}::_machine::WSafeIntKey`
        : keyNk !== undefined
          ? `${cratePrefix}::_machine::WDecKey<${numberType(keyNk)}>`
          : types.resolve(t.arg).kind === "str"
            ? `${cratePrefix}::_machine::WStrKey`
            : `${cratePrefix}::_machine::WEnumKey<${rustType(t.arg)}>`;
      return `${cratePrefix}::_machine::WMap<${keyCodec}, ${wireCodec(t.res)}>`;
    }
    return `${cratePrefix}::_machine::WPass<${rustType(t0)}>`;
  };

  const needsCustomWire = (t0: Json): boolean => {
    if (types.isSecret(t0)) return false;
    const nk = types.numericKind(t0);
    if (nk !== undefined) return true;
    const t = types.resolve(t0);
    if (t.kind === "set" || t.kind === "fun") return true;
    if (t.kind === "list") return needsCustomWire(t.elem);
    return false;
  };

  const valTypes = new Map<string, Json>();
  for (const v of ir.vals) {
    valTypes.set(v.name, v.typeAnnotation ?? ir.typeOf(v.id));
  }
  const funSigs = new Map<string, { params: { name: string; type: Json }[]; result: Json }>();
  for (const f of ir.funs) {
    const s = ir.sig(f);
    const params = f.expr.params.map((p: Json, i: number) => ({
      name: p.name as string,
      type: p.typeAnnotation ?? s.params[i].type,
    }));
    const result = f.typeAnnotation?.res ?? s.result;
    funSigs.set(f.name, { params, result });
  }

  const opaqueCallers = computeOpaqueCallers(ir);
  const sealingInfo = sealing({
    funs: [...ir.funs],
    vals: [...ir.vals],
    sig: ir.sig,
    inferred: ir.inferred,
    variants: new Set(ir.variants),
  }, types);

  return {
    ir, types, uniffi, usesRuint, anonRecords, secretContaining, opaqueCallers, sealingInfo, valTypes, funSigs,
    rustType, isCopy, paramType, wireCodec, needsCustomWire, hasSecretIn, numericOf,
  };
}

function serdeFieldAttrs(env: RustModuleEnv, origName: string, fieldType: Json, canSerialize: boolean): string[] {
  const attrs: string[] = [];
  const rustField = rustIdent(origName);
  if (rustField !== origName) attrs.push(`#[serde(rename = ${escapeRustStr(origName)})]`);
  if (!env.needsCustomWire(fieldType)) return attrs;
  const nk = env.types.numericKind(fieldType);
  if (nk === "int" || nk === "SafeInt") {
    if (canSerialize) attrs.push(`#[serde(with = "crate::_machine::serde_safe_int")]`);
    else attrs.push(`#[serde(deserialize_with = "crate::_machine::serde_safe_int::deserialize")]`);
    return attrs;
  }
  if (nk !== undefined && nk !== "BigInt") {
    if (canSerialize) attrs.push(`#[serde(with = "crate::_machine::serde_decimal_str")]`);
    else attrs.push(`#[serde(deserialize_with = "crate::_machine::serde_decimal_str::deserialize")]`);
    return attrs;
  }
  const codec = env.wireCodec(fieldType);
  const parts: string[] = [];
  if (canSerialize) parts.push(`serialize_with = "crate::_machine::wire_ser::<${codec}, _>"`);
  parts.push(`deserialize_with = "crate::_machine::wire_de::<${codec}, _>"`);
  attrs.push(`#[serde(${parts.join(", ")})]`);
  return attrs;
}

function emitSecretTypedef(env: RustModuleEnv, d: Json, out: string[]): void {
  const name = rustTypeIdent(d.name);
  const innerType = env.rustType(d.type);
  const copyInner = env.isCopy(d.type);
  const codec = env.wireCodec(d.type);
  out.push(...docLines(env.ir, d.name));
  out.push(`#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]`);
  out.push(`pub struct ${name}(crate::_machine::Secret<${innerType}>);`);
  out.push(`impl ${name} {`);
  out.push(`    pub(crate) fn new(value: ${innerType}) -> Self { Self(crate::_machine::Secret::new(value)) }`);
  out.push(`    pub(crate) fn reveal(&self) -> ${copyInner ? innerType : `&${innerType}`} { ${copyInner ? "*self.0.reveal()" : "self.0.reveal()"} }`);
  out.push(`}`);
  out.push(`impl core::fmt::Debug for ${name} {`);
  out.push(`    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {`);
  out.push(`        f.write_str(${escapeRustStr(`<Secret:${name}>`)})`);
  out.push(`    }`);
  out.push(`}`);
  out.push(`impl<'de> serde::Deserialize<'de> for ${name} {`);
  out.push(`    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {`);
  out.push(`        let value = crate::_machine::wire_de::<${codec}, D>(deserializer)?;`);
  out.push(`        Ok(Self::new(value))`);
  out.push(`    }`);
  out.push(`}`);
  out.push("");
}

function emitRecordStruct(env: RustModuleEnv, structName: string, recType: Json, canSerialize: boolean, docDef?: string): string[] {
  const out: string[] = [];
  if (docDef) out.push(...docLines(env.ir, docDef));
  const derives = ["Debug", "Clone", "PartialEq", "Eq", "PartialOrd", "Ord", "Hash", ...(canSerialize ? ["serde::Serialize"] : []), "serde::Deserialize"];
  out.push(`#[derive(${derives.join(", ")})]`);
  if (env.uniffi && canSerialize) out.push(`#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]`);
  out.push(`#[serde(deny_unknown_fields)]`);
  out.push(`pub struct ${structName} {`);
  for (const f of env.types.fields(recType)) {
    for (const attr of serdeFieldAttrs(env, f.fieldName, f.fieldType, canSerialize)) out.push(`    ${attr}`);
    out.push(`    pub ${rustIdent(f.fieldName)}: ${env.rustType(f.fieldType)},`);
  }
  out.push(`}`);
  out.push("");
  return out;
}

function emitTypedef(env: RustModuleEnv, d: Json, out: string[]): void {
  if (env.types.isSecret({ kind: "const", name: d.name })) {
    emitSecretTypedef(env, d, out);
    return;
  }
  const name = rustTypeIdent(d.name);
  const t = d.type;
  const canSer = !env.hasSecretIn(t);

  if (env.types.tagged(t)) {
    out.push(...docLines(env.ir, d.name));
    const derives = ["Debug", "Clone", "PartialEq", "Eq", "PartialOrd", "Ord", "Hash", ...(canSer ? ["serde::Serialize"] : []), "serde::Deserialize"];
    out.push(`#[derive(${derives.join(", ")})]`);
    if (env.uniffi && canSer) out.push(`#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]`);
    out.push(`#[serde(tag = "tag", deny_unknown_fields)]`);
    out.push(`pub enum ${name} {`);
    for (const f of env.types.fields(t)) {
      const vName = rustTypeIdent(f.fieldName);
      if (vName !== f.fieldName) out.push(`    #[serde(rename = ${escapeRustStr(f.fieldName)})]`);
      const carried = env.types.payload(f);
      if (carried) {
        out.push(`    ${vName} {`);
        for (const cf of env.types.fields(carried)) {
          for (const attr of serdeFieldAttrs(env, cf.fieldName, cf.fieldType, canSer)) out.push(`        ${attr}`);
          out.push(`        ${rustIdent(cf.fieldName)}: ${env.rustType(cf.fieldType)},`);
        }
        out.push(`    },`);
      } else {
        out.push(`    ${vName},`);
      }
    }
    out.push(`}`);
    out.push("");
    return;
  }

  if (t.kind === "sum") {
    out.push(...docLines(env.ir, d.name));
    out.push(`#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize)]`);
    if (env.uniffi) out.push(`#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]`);
    out.push(`pub enum ${name} {`);
    for (const f of env.types.fields(t)) {
      const vName = rustTypeIdent(f.fieldName);
      if (vName !== f.fieldName) out.push(`    #[serde(rename = ${escapeRustStr(f.fieldName)})]`);
      out.push(`    ${vName},`);
    }
    out.push(`}`);
    out.push("");
    return;
  }

  if (t.kind === "rec") {
    out.push(...emitRecordStruct(env, name, t, canSer, d.name));
    return;
  }

  out.push(...docLines(env.ir, d.name));
  out.push(`pub type ${name} = ${env.rustType(t)};`);
  out.push("");
}

interface ExprState {
  locals: Map<string, { ident: string; type: Json; isRef: boolean }>;
  matchFields: Map<string, Map<string, { ident: string; type: Json }>>;
  matchTag: Map<string, string>;
  hasOpaqueParam: boolean;
  tmpId: number;
}

interface ExprHelpers {
  readonly env: RustModuleEnv;
  readonly emitExpr: (e: Json, state: ExprState, slot?: Json) => string;
  readonly borrowList: (e: Json, state: ExprState) => string | undefined;
  readonly emitArg: (e: Json, state: ExprState, paramTypeJson: Json) => string;
  readonly declaredRec: (e: Json, slot?: Json) => Json | undefined;
  readonly fieldTypeOf: (rec: Json | undefined, name: string) => Json | undefined;
  readonly ownerVariantPath: (variantName: string) => { enumPath: string; variantIdent: string; owner: Json };
  readonly refTarget: (name: string) => string;
}

function emitListMapSetOp(h: ExprHelpers, e: Json, state: ExprState, slot?: Json): string | undefined {
  const { env, emitExpr } = h;
  const { ir, types } = env;
  const op: string = e.opcode;
  const a: Json[] = e.args;

  if (op === "List") {
    const listT = slot && types.resolve(slot).kind === "list" ? types.resolve(slot) : types.resolve(ir.typeOf(e.id));
    if (!a.length) return `alloc::vec::Vec::<${env.rustType(listT.elem)}>::new()`;
    return `alloc::vec![${a.map((x) => emitExpr(x, state, listT.elem)).join(", ")}]`;
  }
  if (op === "append") {
    const listT = slot && types.resolve(slot).kind === "list" ? types.resolve(slot) : types.resolve(ir.typeOf(e.id));
    const tmp = `__v${state.tmpId++}`;
    return `{ let mut ${tmp} = ${emitExpr(a[0], state, listT)}; ${tmp}.push(${emitExpr(a[1], state, listT.elem)}); ${tmp} }`;
  }
  if (op === "concat") {
    const listT = slot && types.resolve(slot).kind === "list" ? types.resolve(slot) : types.resolve(ir.typeOf(e.id));
    const tmp = `__v${state.tmpId++}`;
    return `{ let mut ${tmp} = ${emitExpr(a[0], state, listT)}; ${tmp}.extend(${emitExpr(a[1], state, listT)}); ${tmp} }`;
  }
  if (op === "length" || op === "select") {
    const list = op === "length" ? a[0] : e;
    if (list.kind !== "app" || list.opcode !== "select") return `((${h.borrowList(list, state) ?? emitExpr(list, state)}).len() as i64)`;
    const [source, predicate] = list.args;
    const elemT = types.resolve(ir.typeOf(source.id)).elem;
    const borrowed = h.borrowList(source, state);
    const xs = borrowed ?? emitExpr(source, state);
    const pIdent = `__it${state.tmpId++}`;
    const nextLocals = new Map(state.locals);
    nextLocals.set(predicate.params[0].name, { ident: pIdent, type: elemT, isRef: true });
    const body = emitExpr(predicate.expr, { ...state, locals: nextLocals });
    const selected = `(${xs}).${borrowed ? "iter" : "into_iter"}().filter(|${borrowed ? "&" : ""}${pIdent}| ${body})`;
    return op === "length" ? `(${selected}.count() as i64)`
      : `${selected}${borrowed ? ".cloned()" : ""}.collect::<alloc::vec::Vec<${env.rustType(elemT)}>>()`;
  }
  if (op === "nth") return `crate::_machine::core_ok(crate::_machine::list_nth(&(${emitExpr(a[0], state)}), ${emitExpr(a[1], state, { kind: "int" })}))`;
  if (op === "head") return `crate::_machine::core_ok(crate::_machine::list_nth(&(${emitExpr(a[0], state)}), 0_i64))`;
  if (op === "tail") return `crate::_machine::list_tail(&(${emitExpr(a[0], state)}))`;
  if (op === "foldl") {
    const elemT = types.resolve(ir.typeOf(a[0].id)).elem;
    const [accP, itemP] = a[2].kind === "lambda" ? a[2].params : [];
    const helperMatch = accP?.name.match(new RegExp(`^std_(${Object.keys(LIST_HELPERS).join("|")})_`));
    const which = helperMatch?.[1] ?? "";
    const borrowed = ["every", "some", "includes"].includes(which) ? h.borrowList(a[0], state) : undefined;
    const xs = borrowed ?? emitExpr(a[0], state);
    const inner = a[2].expr?.args?.[1];
    if (which === "every" || which === "some") {
      const pIdent = `__it${state.tmpId++}`;
      const nextLocals = new Map(state.locals);
      nextLocals.set(itemP.name, { ident: pIdent, type: elemT, isRef: true });
      const body = emitExpr(inner, { ...state, locals: nextLocals });
      return `(${xs}).iter().${which === "every" ? "all" : "any"}(|${pIdent}| ${body})`;
    }
    if (which === "listMap") {
      const outT = slot && types.resolve(slot).kind === "list" ? types.resolve(slot).elem : types.resolve(ir.typeOf(e.id)).elem;
      const pIdent = `__it${state.tmpId++}`;
      const nextLocals = new Map(state.locals);
      nextLocals.set(itemP.name, { ident: pIdent, type: elemT, isRef: false });
      const body = emitExpr(inner, { ...state, locals: nextLocals }, outT);
      return `(${xs}).into_iter().map(|${pIdent}| ${body}).collect::<alloc::vec::Vec<${env.rustType(outT)}>>()`;
    }
    if (which === "includes") {
      const targetVal = emitExpr(inner.args[1], state, elemT);
      return `(${xs}).iter().any(|__x| __x == &(${targetVal}))`;
    }
    const accT = slot ?? ir.typeOf(e.id);
    const initCode = emitExpr(a[1], state, accT);
    const accIdent = `__acc${state.tmpId++}`;
    const itemIdent = `__it${state.tmpId++}`;
    const nextLocals = new Map(state.locals);
    nextLocals.set(accP.name, { ident: accIdent, type: accT, isRef: false });
    nextLocals.set(itemP.name, { ident: itemIdent, type: elemT, isRef: false });
    const body = emitExpr(a[2].expr, { ...state, locals: nextLocals }, accT);
    return `(${xs}).into_iter().fold(${initCode}, |${accIdent}, ${itemIdent}| ${body})`;
  }
  if (op === "Map") {
    const mapT = slot && types.resolve(slot).kind === "fun" ? types.resolve(slot) : types.resolve(ir.typeOf(e.id));
    const kTy = env.rustType(mapT.arg);
    const vTy = env.rustType(mapT.res);
    if (!a.length) return `alloc::collections::BTreeMap::<${kTy}, ${vTy}>::new()`;
    const tmp = `__m${state.tmpId++}`;
    const inserts = a.map((pair) => `${tmp}.insert(${emitExpr(pair.args[0], state, mapT.arg)}, ${emitExpr(pair.args[1], state, mapT.res)});`);
    return `{ let mut ${tmp} = alloc::collections::BTreeMap::<${kTy}, ${vTy}>::new(); ${inserts.join(" ")} ${tmp} }`;
  }
  if (op === "put" || op === "set") {
    const mapT = slot && types.resolve(slot).kind === "fun" ? types.resolve(slot) : types.resolve(ir.typeOf(a[0].id));
    const tmp = `__m${state.tmpId++}`;
    return `{ let mut ${tmp} = ${emitExpr(a[0], state, mapT)}; ${tmp}.insert(${emitExpr(a[1], state, mapT.arg)}, ${emitExpr(a[2], state, mapT.res)}); ${tmp} }`;
  }
  if (op === "get") {
    const mapT = types.resolve(ir.typeOf(a[0].id));
    return `crate::_machine::core_ok(crate::_machine::map_get(&(${emitExpr(a[0], state)}), &(${emitExpr(a[1], state, mapT.arg)})))`;
  }
  if (op === "keys") return fail("a map cannot be listed or iterated; use `m.keys().contains(k)`");
  if (op === "contains" || op === "in") {
    const [col, elem] = op === "in" ? [a[1], a[0]] : [a[0], a[1]];
    if (col.kind === "app" && col.opcode === "keys") {
      const mapExpr = col.args[0];
      const mapT = types.resolve(ir.typeOf(mapExpr.id));
      return `(${emitExpr(mapExpr, state)}).contains_key(&(${emitExpr(elem, state, mapT.arg)}))`;
    }
    const setT = types.resolve(ir.typeOf(col.id));
    return `(${emitExpr(col, state)}).contains(&(${emitExpr(elem, state, setT.elem)}))`;
  }
  if (op === "Set") {
    const setT = slot && types.resolve(slot).kind === "set" ? types.resolve(slot) : types.resolve(ir.typeOf(e.id));
    const elTy = env.rustType(types.setElem(setT));
    if (!a.length) return `alloc::collections::BTreeSet::<${elTy}>::new()`;
    const tmp = `__s${state.tmpId++}`;
    const inserts = a.map((x) => `${tmp}.insert(${emitExpr(x, state, setT.elem)});`);
    return `{ let mut ${tmp} = alloc::collections::BTreeSet::<${elTy}>::new(); ${inserts.join(" ")} ${tmp} }`;
  }
  if (op === "size") return `((${emitExpr(a[0], state)}).len() as i64)`;
  if (op === "union" || op === "intersect" || op === "exclude") {
    const elTy = env.rustType(types.setElem(types.resolve(ir.typeOf(a[0].id))));
    const method = op === "union" ? "union" : op === "intersect" ? "intersection" : "difference";
    return `(${emitExpr(a[0], state)}).${method}(&(${emitExpr(a[1], state)})).cloned().collect::<alloc::collections::BTreeSet<${elTy}>>()`;
  }
  if (op === "subseteq") return `(${emitExpr(a[0], state)}).is_subset(&(${emitExpr(a[1], state)}))`;
  if (op === "filter" || op === "forall" || op === "exists") {
    const elemT = types.setElem(types.resolve(ir.typeOf(a[0].id)));
    const s = emitExpr(a[0], state);
    const pIdent = `__it${state.tmpId++}`;
    const nextLocals = new Map(state.locals);
    nextLocals.set(a[1].params[0].name, { ident: pIdent, type: elemT, isRef: true });
    const body = emitExpr(a[1].expr, { ...state, locals: nextLocals });
    if (op === "filter") return `(${s}).into_iter().filter(|${pIdent}| ${body}).collect::<alloc::collections::BTreeSet<${env.rustType(elemT)}>>()`;
    return `(${s}).iter().${op === "forall" ? "all" : "any"}(|${pIdent}| ${body})`;
  }
  if (op === "map") {
    const inElemT = types.setElem(types.resolve(ir.typeOf(a[0].id)));
    const outElemT = types.setElem(types.resolve(ir.typeOf(e.id)));
    const s = emitExpr(a[0], state);
    const pIdent = `__it${state.tmpId++}`;
    const nextLocals = new Map(state.locals);
    nextLocals.set(a[1].params[0].name, { ident: pIdent, type: inElemT, isRef: false });
    const body = emitExpr(a[1].expr, { ...state, locals: nextLocals }, outElemT);
    return `(${s}).into_iter().map(|${pIdent}| ${body}).collect::<alloc::collections::BTreeSet<${env.rustType(outElemT)}>>()`;
  }
  return undefined;
}

function emitRecordVariantCallOp(h: ExprHelpers, e: Json, state: ExprState, slot?: Json): string {
  const { env, emitExpr, emitArg, declaredRec, fieldTypeOf, ownerVariantPath, refTarget } = h;
  const { ir, types } = env;
  const op: string = e.opcode;
  const a: Json[] = e.args;

  if (op === "field") {
    const fieldName: string = a[1].value;
    if (a[0].kind === "name" && state.matchFields.has(a[0].name)) {
      const entry = state.matchFields.get(a[0].name)!.get(fieldName);
      if (!entry) return fail(`match binder \`${a[0].name}\` has no field \`${fieldName}\``);
      return env.isCopy(entry.type) ? `*${entry.ident}` : `${entry.ident}.clone()`;
    }
    const local = a[0].kind === "name" ? state.locals.get(a[0].name) : undefined;
    const base = local && !types.isSecret(local.type) ? local.ident : emitExpr(a[0], state);
    const rec = declaredRec(a[0]);
    const ft = fieldTypeOf(rec, fieldName) ?? ir.inferred(e.id);
    const access = `(${base}).${rustIdent(fieldName)}`;
    return ft && env.isCopy(ft) ? access : `${access}.clone()`;
  }
  if (op === "Rec") {
    const rec = declaredRec(e, slot);
    const typeName = env.rustType(slot && types.resolve(slot).kind === "rec" ? slot : ir.typeOf(e.id));
    const parts: string[] = [];
    for (let i = 0; i < a.length; i += 2) {
      const fn: string = a[i].value;
      parts.push(`${rustIdent(fn)}: ${emitExpr(a[i + 1], state, fieldTypeOf(rec, fn))}`);
    }
    return `${typeName} { ${parts.join(", ")} }`;
  }
  if (op === "with") {
    const rec = declaredRec(e, slot);
    const updates: { field: string; expr: Json }[] = [];
    let cur = e;
    while (cur.kind === "app" && cur.opcode === "with") {
      updates.unshift({ field: cur.args[1].value, expr: cur.args[2] });
      cur = cur.args[0];
    }
    const typeName = env.rustType(slot && types.resolve(slot).kind === "rec" ? slot : ir.typeOf(e.id));
    const allFields = rec ? types.fields(rec).length : 0;
    const dedup = new Map<string, Json>();
    for (const u of updates) dedup.set(u.field, u.expr);
    const fieldAssigns = [...dedup.entries()].map(([fn, expr]) => `${rustIdent(fn)}: ${emitExpr(expr, state, fieldTypeOf(rec, fn))}`);
    if (allFields > 0 && dedup.size === allFields) return `${typeName} { ${fieldAssigns.join(", ")} }`;
    const base = cur.kind === "name" ? state.locals.get(cur.name) : undefined;
    if (base && rec && !types.isSecret(base.type)) {
      const fields = types.fields(rec);
      if (fields.some((f) => dedup.has(f.fieldName) && !env.isCopy(f.fieldType))) {
        for (const f of fields) {
          if (dedup.has(f.fieldName)) continue;
          const name = rustIdent(f.fieldName);
          fieldAssigns.push(`${name}: (${base.ident}).${name}${env.isCopy(f.fieldType) ? "" : ".clone()"}`);
        }
        return `${typeName} { ${fieldAssigns.join(", ")} }`;
      }
    }
    return `${typeName} { ${fieldAssigns.join(", ")}, ..(${emitExpr(cur, state, slot)}) }`;
  }
  if (ir.variants.has(op)) {
    const { enumPath, variantIdent, owner } = ownerVariantPath(op);
    const tagName = op.split("::").pop()!;
    const variantField = types.fields(owner.type).find((f: Json) => f.fieldName === tagName);
    const carried = variantField ? types.payload(variantField) : undefined;
    if (!carried) return `${enumPath}::${variantIdent}`;
    const updates = new Map<string, Json>();
    let base = a[0];
    while (base.kind === "app" && base.opcode === "with") {
      updates.set(base.args[1].value, base.args[2]);
      base = base.args[0];
    }
    if (base.kind === "name" && state.matchTag.get(base.name) === tagName) {
      const boundFields = state.matchFields.get(base.name)!;
      const fieldsInit = types.fields(carried).map((cf) => {
        const upd = updates.get(cf.fieldName);
        if (upd) return `${rustIdent(cf.fieldName)}: ${emitExpr(upd, state, cf.fieldType)}`;
        const bf = boundFields.get(cf.fieldName)!;
        return `${rustIdent(cf.fieldName)}: ${env.isCopy(bf.type) ? `*${bf.ident}` : `${bf.ident}.clone()`}`;
      });
      return `${enumPath}::${variantIdent} { ${fieldsInit.join(", ")} }`;
    }
    if (a[0].kind !== "app" || a[0].opcode !== "Rec") {
      return fail(`${op}(...): expected record literal or matched variant update`);
    }
    const parts: string[] = [];
    for (let i = 0; i < a[0].args.length; i += 2) {
      const fn: string = a[0].args[i].value;
      parts.push(`${rustIdent(fn)}: ${emitExpr(a[0].args[i + 1], state, fieldTypeOf(carried, fn))}`);
    }
    return `${enumPath}::${variantIdent} { ${parts.join(", ")} }`;
  }
  if (op === "matchVariant") {
    if (a[0].kind !== "name") return fail("`match` must be on a name; bind with `val` first");
    const subjType = types.resolve(ir.typeOf(a[0].id));
    const ownerDecl = types.named(subjType, "sum") ?? fail("match subject must be a named sum type");
    const enumBase = rustTypeIdent(ownerDecl.base ?? ownerDecl.name);
    const enumPath = ownerDecl.module === ir.name ? enumBase : `crate::${rustModName(ownerDecl.module)}::${enumBase}`;
    const subj = emitExpr(a[0], state);
    const arms: string[] = [];
    for (let i = 1; i < a.length; i += 2) {
      const tagVal: string = a[i].value;
      const lam = a[i + 1];
      const binder: string | undefined = lam.params[0]?.name;
      const bound = binder && binder !== "_";
      if (tagVal === "_") {
        arms.push(`_ => ${emitExpr(lam.expr, state, slot)}`);
        continue;
      }
      const vf = types.fields(ownerDecl.type).find((f: Json) => f.fieldName === tagVal);
      const carried = vf ? types.payload(vf) : undefined;
      const vIdent = rustTypeIdent(tagVal);
      if (!carried) {
        arms.push(`${enumPath}::${vIdent} => ${emitExpr(lam.expr, state, slot)}`);
      } else {
        const nextFields = new Map(state.matchFields);
        const nextTags = new Map(state.matchTag);
        const fieldBindings = new Map<string, { ident: string; type: Json }>();
        const patParts: string[] = [];
        for (const cf of types.fields(carried)) {
          const rf = rustIdent(cf.fieldName);
          const bIdent = `__m${state.tmpId++}_${rf}`;
          fieldBindings.set(cf.fieldName, { ident: bIdent, type: cf.fieldType });
          patParts.push(`${rf}: ${bIdent}`);
        }
        if (bound) {
          nextFields.set(binder, fieldBindings);
          nextTags.set(binder, tagVal);
        }
        const body = emitExpr(lam.expr, { ...state, matchFields: nextFields, matchTag: nextTags }, slot);
        arms.push(`${enumPath}::${vIdent} { ${patParts.join(", ")} } => ${body}`);
      }
    }
    return `match &(${subj}) { ${arms.join(", ")} }`;
  }
  const opaqueEntry = ir.roles.opaques.find((o) => o.name === op);
  if (opaqueEntry) {
    const argCodes = a.map((arg, i) => emitArg(arg, state, opaqueEntry.params[i].type));
    return `opaque.${rustIdent(opaqueEntry.name)}(${argCodes.join(", ")})`;
  }
  if (!OPERATORS.has(op) && !BUILTIN.test(op) && !ir.localNames.has(op) && !ir.cameFrom.has(op)) {
    return fail(`\`${op}\` is not supported in Rust emitter`);
  }
  const localSig = env.funSigs.get(op);
  const target = refTarget(op);
  const argCodes = a.map((arg, i) => {
    const pt = localSig?.params[i]?.type ?? ir.inferred(arg.id);
    return pt ? emitArg(arg, state, pt) : emitExpr(arg, state);
  });
  if (env.opaqueCallers.has(op)) argCodes.push("opaque");
  return `${target}(${argCodes.join(", ")})`;
}

function emitBorrowExpr(e: Json, state: ExprState): string | undefined {
  if (e.kind === "name") {
    const loc = state.locals.get(e.name);
    if (!loc) return undefined;
    return loc.isRef ? loc.ident : `&${loc.ident}`;
  }
  if (e.kind === "app" && e.opcode === "field") {
    const fieldName: string = e.args[1].value;
    if (e.args[0].kind === "name" && state.matchFields.has(e.args[0].name)) {
      return state.matchFields.get(e.args[0].name)!.get(fieldName)?.ident;
    }
    const base = emitBorrowExpr(e.args[0], state);
    if (base) return `&((${base}).${rustIdent(fieldName)})`;
  }
  return undefined;
}

function makeExprPrinter(env: RustModuleEnv) {
  const { ir, types } = env;

  const negative = (e: Json): Json | undefined => {
    if (e.kind !== "app" || e.opcode !== "iuminus" || e.args[0].kind !== "int") return undefined;
    const v = e.args[0].value;
    return { kind: "int", id: e.id, value: typeof v === "bigint" ? -v : v === 0 ? 0 : -v };
  };

  const declaredRec = (e: Json, slot?: Json): Json | undefined => {
    if (slot) {
      if (slot.kind === "const" && types.resolve(slot).kind === "rec") return types.resolve(slot);
      const sd = types.named(slot, "rec");
      if (sd) return types.resolve(sd.type);
      if (types.resolve(slot).kind === "rec") return types.resolve(slot);
    }
    const inf = ir.inferred(e.id);
    if (!inf) return undefined;
    const d = types.named(inf, "rec");
    if (d) return types.resolve(d.type);
    const r = types.resolve(inf);
    return r.kind === "rec" ? r : undefined;
  };

  const fieldTypeOf = (rec: Json | undefined, name: string): Json | undefined =>
    rec && rec.kind === "rec" ? types.fields(rec).find((f) => f.fieldName === name)?.fieldType : undefined;

  const inferType = (e: Json, state: ExprState, slot?: Json): Json | undefined => {
    if (e.kind === "name") {
      const loc = state.locals.get(e.name);
      if (loc) return loc.type;
      const vt = env.valTypes.get(e.name);
      if (vt) return vt;
    }
    if (slot && types.isWideInt(slot)) return slot;
    return ir.inferred(e.id) ?? slot;
  };

  const inferNumKind = (e: Json, state: ExprState, slot?: Json): NumericKind => {
    if (e.kind === "name") {
      const loc = state.locals.get(e.name);
      if (loc) return env.numericOf(loc.type);
      const vt = env.valTypes.get(e.name);
      if (vt) return env.numericOf(vt);
    }
    if (e.kind === "app" && e.opcode === "field") {
      const rec = declaredRec(e.args[0]);
      const ft = fieldTypeOf(rec, e.args[1].value);
      if (ft && types.numericKind(ft)) return env.numericOf(ft);
    }
    if (e.kind === "app" && env.funSigs.has(e.opcode)) {
      const sig = env.funSigs.get(e.opcode)!;
      if (types.numericKind(sig.result)) return env.numericOf(sig.result);
    }
    const inf = ir.inferred(e.id);
    const infNk = types.numericKind(inf);
    if (infNk && infNk !== "int") return infNk;
    if (slot && types.numericKind(slot)) return env.numericOf(slot);
    return infNk ?? "int";
  };

  const refTarget = (name: string): string => {
    if (ir.localNames.has(name)) return rustIdent(name);
    const fromMod = ir.cameFrom.get(name);
    if (fromMod) return `crate::${rustModName(fromMod)}::${rustIdent(name.split("::").pop()!)}`;
    return rustIdent(name);
  };

  const ownerVariantPath = (variantName: string): { enumPath: string; variantIdent: string; owner: Json } => {
    const owner = types.ownerOf(variantName);
    const base = variantName.split("::").pop()!;
    const enumBase = rustTypeIdent(owner.base ?? owner.name);
    const enumPath = owner.module === ir.name ? enumBase : `crate::${rustModName(owner.module)}::${enumBase}`;
    return { enumPath, variantIdent: rustTypeIdent(base), owner };
  };

  const exprSecretType = (e: Json, state: ExprState, slot: Json | undefined): Json | undefined => {
    if (e.kind === "name") {
      const loc = state.locals.get(e.name);
      if (loc) return types.isSecret(loc.type) ? loc.type : undefined;
      const vt = env.valTypes.get(e.name);
      if (vt) return types.isSecret(vt) ? vt : undefined;
      return undefined;
    }
    if (e.kind === "app") {
      const op: string = e.opcode;
      if (op === "field") {
        if (e.args[0].kind === "name" && state.matchFields.has(e.args[0].name)) {
          const entry = state.matchFields.get(e.args[0].name)!.get(e.args[1].value);
          return entry && types.isSecret(entry.type) ? entry.type : undefined;
        }
        const ft = fieldTypeOf(declaredRec(e.args[0]), e.args[1].value);
        return ft && types.isSecret(ft) ? ft : undefined;
      }
      if (env.funSigs.has(op)) {
        const res = env.funSigs.get(op)!.result;
        return types.isSecret(res) ? res : undefined;
      }
      if (op === "ite" || op === "matchVariant") {
        return slot && types.isSecret(slot) ? slot : undefined;
      }
      if (op === "get" || /^std_getOr_/.test(op)) {
        const mt = types.resolve(ir.typeOf(e.args[0].id));
        return types.isSecret(mt.res) ? mt.res : undefined;
      }
      if (op === "nth" || op === "head" || /^std_nthOr_/.test(op)) {
        const lt = types.resolve(ir.typeOf(e.args[0].id));
        return types.isSecret(lt.elem) ? lt.elem : undefined;
      }
    }
    return undefined;
  };

  const applySealing = (e: Json, code: string, state: ExprState, slot: Json | undefined): string => {
    let out = code;
    const heldSecret = exprSecretType(e, state, slot);
    const wantedSecret = Boolean(slot && types.isSecret(slot));
    if (heldSecret && !wantedSecret) {
      const inner = heldSecret.kind === "const" ? types.typedef(heldSecret.name).type : undefined;
      out = inner && env.isCopy(inner) ? `(${out}).reveal()` : `(${out}).reveal().clone()`;
    } else if (!heldSecret && wantedSecret) {
      out = `${env.rustType(slot!)}::new(${out})`;
    }
    return out;
  };

  const emitExpr = (e: Json, state: ExprState, slot?: Json): string => applySealing(e, emitRaw(e, state, slot), state, slot);
  const emitArg = (e: Json, state: ExprState, paramTypeJson: Json): string => {
    if (env.isCopy(paramTypeJson)) return emitExpr(e, state, paramTypeJson);
    const borrowed = !exprSecretType(e, state, paramTypeJson) && !types.isSecret(paramTypeJson)
      ? emitBorrowExpr(e, state)
      : undefined;
    return borrowed ?? `&(${emitExpr(e, state, paramTypeJson)})`;
  };

  const borrowList = (e: Json, state: ExprState) =>
    exprSecretType(e, state, undefined) ? undefined : emitBorrowExpr(e, state);
  const helpers: ExprHelpers = { env, emitExpr, emitArg, borrowList, declaredRec, fieldTypeOf, ownerVariantPath, refTarget };

  const emitNumericBin = (op: string, lhs: Json, rhs: Json, state: ExprState, slot?: Json): string => {
    const slotNk = slot ? types.numericKind(slot) : undefined;
    const lk = inferNumKind(lhs, state, slotNk ? slot : undefined);
    const rk = inferNumKind(rhs, state, slotNk ? slot : undefined);
    const target = slotNk ? dominantNumeric(slotNk, dominantNumeric(lk, rk)) : dominantNumeric(lk, rk);
    const targetSlot = target === "int" ? undefined : { kind: "const", name: target };
    const lCode = coerceNumeric(emitExpr(lhs, state, targetSlot), inferNumKind(lhs, state, targetSlot), target);
    const rCode = coerceNumeric(emitExpr(rhs, state, targetSlot), inferNumKind(rhs, state, targetSlot), target);
    const fnMap: Record<string, string> = {
      iadd: "checked_add",
      isub: "checked_sub",
      imul: "checked_mul",
      idiv: "checked_div",
      imod: "checked_rem",
    };
    const cmpMap: Record<string, string> = { ilt: "<", ilte: "<=", igt: ">", igte: ">=" };
    if (fnMap[op]) {
      const res = `crate::_machine::core_ok(crate::_machine::${fnMap[op]}_${numericSuffix(target)}(${lCode}, ${rCode}))`;
      return slotNk && slotNk !== target ? coerceNumeric(res, target, slotNk) : res;
    }
    return `((${lCode}) ${cmpMap[op]} (${rCode}))`;
  };

  const emitRaw = (e: Json, state: ExprState, slot?: Json): string => {
    if (e.kind === "int") {
      const nk = slot && types.numericKind(slot) ? env.numericOf(slot) : inferNumKind(e, state, slot);
      return intLiteral(e.value, nk);
    }
    if (e.kind === "bool") return e.value ? "true" : "false";
    if (e.kind === "str") return `alloc::string::String::from(${escapeRustStr(e.value)})`;
    if (e.kind === "name") {
      if (!state.locals.has(e.name) && ir.simulatorOnly.has(e.name)) return fail(`\`${e.name}\` is simulator-only and cannot be used in Rust`);
      const loc = state.locals.get(e.name);
      if (loc) return env.isCopy(loc.type) ? (loc.isRef ? `*${loc.ident}` : loc.ident) : `${loc.ident}.clone()`;
      if (ir.variants.has(e.name)) {
        const { enumPath, variantIdent } = ownerVariantPath(e.name);
        return `${enumPath}::${variantIdent}`;
      }
      return `${refTarget(e.name)}()`;
    }
    if (e.kind !== "app") return fail(`unsupported Quint expression kind ${e.kind} in Rust emitter`);

    const op: string = e.opcode;
    const a: Json[] = e.args;
    const neg = negative(e);
    if (neg) return intLiteral(neg.value, slot && types.numericKind(slot) ? env.numericOf(slot) : inferNumKind(e, state, slot));
    if (["iadd", "isub", "imul", "idiv", "imod", "ilt", "ilte", "igt", "igte"].includes(op)) return emitNumericBin(op, a[0], a[1], state, slot);
    if (op === "iuminus") {
      const nk = inferNumKind(a[0], state, slot);
      const res = `crate::_machine::core_ok(crate::_machine::checked_neg_${numericSuffix(nk)}(${emitExpr(a[0], state, slot)}))`;
      const slotNk = slot ? types.numericKind(slot) : undefined;
      return slotNk && slotNk !== nk ? coerceNumeric(res, nk, slotNk) : res;
    }
    if (op === "eq" || op === "neq") {
      const lhsT = inferType(a[0], state);
      const rhsT = inferType(a[1], state);
      const sym = op === "eq" ? "==" : "!=";
      if (lhsT && types.resolve(lhsT).kind === "int") {
        const target = dominantNumeric(inferNumKind(a[0], state), inferNumKind(a[1], state));
        const targetSlot = target === "int" ? undefined : { kind: "const", name: target };
        const l = coerceNumeric(emitExpr(a[0], state, targetSlot), inferNumKind(a[0], state, targetSlot), target);
        const r = coerceNumeric(emitExpr(a[1], state, targetSlot), inferNumKind(a[1], state, targetSlot), target);
        return `((${l}) ${sym} (${r}))`;
      }
      return `((${emitExpr(a[0], state, rhsT)}) ${sym} (${emitExpr(a[1], state, lhsT)}))`;
    }
    if (op === "not") return `!(${emitExpr(a[0], state)})`;
    if (op === "and") return `(${a.map((x) => `(${emitExpr(x, state)})`).join(" && ")})`;
    if (op === "or") return `(${a.map((x) => `(${emitExpr(x, state)})`).join(" || ")})`;
    if (op === "implies") return `(!(${emitExpr(a[0], state)}) || (${emitExpr(a[1], state)}))`;
    if (op === "iff") return `((${emitExpr(a[0], state)}) == (${emitExpr(a[1], state)}))`;
    if (op === "ite") return `if ${emitExpr(a[0], state)} { ${emitExpr(a[1], state, slot)} } else { ${emitExpr(a[2], state, slot)} }`;

    const builtin = op.match(BUILTIN)?.[1];
    if (builtin === "getOr") {
      const mapT = types.resolve(ir.typeOf(a[0].id));
      return `(${emitExpr(a[0], state)}).get(&(${emitExpr(a[1], state, mapT.arg)})).cloned().unwrap_or_else(|| ${emitExpr(a[2], state, mapT.res)})`;
    }
    if (builtin === "nthOr") {
      const listT = types.resolve(ir.typeOf(a[0].id));
      return `crate::_machine::list_nth_or(&(${emitExpr(a[0], state)}), ${emitExpr(a[1], state, { kind: "int" })}, ${emitExpr(a[2], state, listT.elem)})`;
    }
    if (builtin === "removeAt") {
      return `crate::_machine::list_remove_at(&(${emitExpr(a[0], state)}), ${emitExpr(a[1], state, { kind: "int" })})`;
    }

    const col = emitListMapSetOp(helpers, e, state, slot);
    if (col !== undefined) return col;
    return emitRecordVariantCallOp(helpers, e, state, slot);
  };

  const emitBody = (expr: Json, params: { name: string; type: Json }[], resultSlot: Json, hasOpaqueParam: boolean): string[] => {
    const locals = new Map<string, { ident: string; type: Json; isRef: boolean }>();
    for (const p of params) locals.set(p.name, { ident: rustIdent(p.name), type: p.type, isRef: !env.isCopy(p.type) });
    const state: ExprState = { locals, matchFields: new Map(), matchTag: new Map(), hasOpaqueParam, tmpId: 0 };
    const lines: string[] = [];
    let cur = expr;
    let letId = 0;
    while (cur.kind === "let") {
      if (cur.opdef.expr.kind === "lambda") return fail(`local def ${cur.opdef.name} is not supported`);
      const t = cur.opdef.typeAnnotation && types.hasWideInt(cur.opdef.typeAnnotation)
        ? cur.opdef.typeAnnotation
        : cur.opdef.typeAnnotation ?? ir.typeOf(cur.opdef.expr.id);
      const ident = `local_${letId++}_${rustIdent(cur.opdef.name).replace(/^r#/, "")}`;
      lines.push(`let ${ident}: ${env.rustType(t)} = ${emitExpr(cur.opdef.expr, state, t)};`);
      state.locals.set(cur.opdef.name, { ident, type: t, isRef: false });
      cur = cur.expr;
    }
    lines.push(emitExpr(cur, state, resultSlot));
    return lines;
  };

  const emitConstExpr = (expr: Json, slot: Json): string =>
    emitExpr(expr, { locals: new Map(), matchFields: new Map(), matchTag: new Map(), hasOpaqueParam: false, tmpId: 0 }, slot);

  return { emitBody, emitConstExpr };
}

function emitStdNumModule(usesRuint: boolean): string {
  const lines = [
    `// GENERATED from std/num.md by vibestack. Do not edit.`,
    `#![allow(dead_code, unused_variables, clippy::too_many_arguments)]`,
    ``,
    `pub type SafeInt = i64;`,
    `pub type I64 = i64;`,
    `pub type U64 = u64;`,
    `pub type I128 = i128;`,
    `pub type U128 = u128;`,
    ...(usesRuint ? [`pub type I256 = crate::_machine::I256;`, `pub type U256 = ruint::aliases::U256;`] : []),
    ``,
    `pub fn min_safe_int() -> i64 { crate::_machine::SAFE_INT_MIN }`,
    `pub fn max_safe_int() -> i64 { crate::_machine::SAFE_INT_MAX }`,
    `pub fn min_i64() -> i64 { i64::MIN }`,
    `pub fn max_i64() -> i64 { i64::MAX }`,
    `pub fn max_u64() -> u64 { u64::MAX }`,
    `pub fn min_i128() -> i128 { i128::MIN }`,
    `pub fn max_i128() -> i128 { i128::MAX }`,
    `pub fn max_u128() -> u128 { u128::MAX }`,
    ...(usesRuint ? [
      `pub fn min_i256() -> crate::_machine::I256 { crate::_machine::I256::MIN }`,
      `pub fn max_i256() -> crate::_machine::I256 { crate::_machine::I256::MAX }`,
      `pub fn max_u256() -> ruint::aliases::U256 { ruint::aliases::U256::MAX }`,
    ] : []),
    ``,
    `pub trait NumRange: Copy {`,
    `    fn in_safe_int(self) -> bool;`,
    `    fn in_i64(self) -> bool;`,
    `    fn in_u64(self) -> bool;`,
    `    fn in_i128(self) -> bool;`,
    `    fn in_u128(self) -> bool;`,
    `    fn in_i256(self) -> bool;`,
    `    fn in_u256(self) -> bool;`,
    `}`,
    `impl NumRange for i64 {`,
    `    fn in_safe_int(self) -> bool { (crate::_machine::SAFE_INT_MIN..=crate::_machine::SAFE_INT_MAX).contains(&self) }`,
    `    fn in_i64(self) -> bool { true }`,
    `    fn in_u64(self) -> bool { self >= 0 }`,
    `    fn in_i128(self) -> bool { true }`,
    `    fn in_u128(self) -> bool { self >= 0 }`,
    `    fn in_i256(self) -> bool { true }`,
    `    fn in_u256(self) -> bool { self >= 0 }`,
    `}`,
    `impl NumRange for u64 {`,
    `    fn in_safe_int(self) -> bool { self <= (crate::_machine::SAFE_INT_MAX as u64) }`,
    `    fn in_i64(self) -> bool { self <= (i64::MAX as u64) }`,
    `    fn in_u64(self) -> bool { true }`,
    `    fn in_i128(self) -> bool { true }`,
    `    fn in_u128(self) -> bool { true }`,
    `    fn in_i256(self) -> bool { true }`,
    `    fn in_u256(self) -> bool { true }`,
    `}`,
    `impl NumRange for i128 {`,
    `    fn in_safe_int(self) -> bool { (crate::_machine::SAFE_INT_MIN as i128..=crate::_machine::SAFE_INT_MAX as i128).contains(&self) }`,
    `    fn in_i64(self) -> bool { (i64::MIN as i128..=i64::MAX as i128).contains(&self) }`,
    `    fn in_u64(self) -> bool { 0 <= self && self <= (u64::MAX as i128) }`,
    `    fn in_i128(self) -> bool { true }`,
    `    fn in_u128(self) -> bool { self >= 0 }`,
    `    fn in_i256(self) -> bool { true }`,
    `    fn in_u256(self) -> bool { self >= 0 }`,
    `}`,
    `impl NumRange for u128 {`,
    `    fn in_safe_int(self) -> bool { self <= (crate::_machine::SAFE_INT_MAX as u128) }`,
    `    fn in_i64(self) -> bool { self <= (i64::MAX as u128) }`,
    `    fn in_u64(self) -> bool { self <= (u64::MAX as u128) }`,
    `    fn in_i128(self) -> bool { self <= (i128::MAX as u128) }`,
    `    fn in_u128(self) -> bool { true }`,
    `    fn in_i256(self) -> bool { true }`,
    `    fn in_u256(self) -> bool { true }`,
    `}`,
    ...(usesRuint ? [
      `impl NumRange for crate::_machine::I256 {`,
      `    fn in_safe_int(self) -> bool { self >= crate::_machine::I256::from_i64(crate::_machine::SAFE_INT_MIN) && self <= crate::_machine::I256::from_i64(crate::_machine::SAFE_INT_MAX) }`,
      `    fn in_i64(self) -> bool { self >= crate::_machine::I256::from_i64(i64::MIN) && self <= crate::_machine::I256::from_i64(i64::MAX) }`,
      `    fn in_u64(self) -> bool { !self.is_negative() && self.abs_u256() <= ruint::aliases::U256::from(u64::MAX) }`,
      `    fn in_i128(self) -> bool { self >= crate::_machine::I256::from_i128(i128::MIN) && self <= crate::_machine::I256::from_i128(i128::MAX) }`,
      `    fn in_u128(self) -> bool { !self.is_negative() && self.abs_u256() <= ruint::aliases::U256::from(u128::MAX) }`,
      `    fn in_i256(self) -> bool { true }`,
      `    fn in_u256(self) -> bool { !self.is_negative() }`,
      `}`,
      `impl NumRange for ruint::aliases::U256 {`,
      `    fn in_safe_int(self) -> bool { self <= ruint::aliases::U256::from(crate::_machine::SAFE_INT_MAX as u64) }`,
      `    fn in_i64(self) -> bool { self <= ruint::aliases::U256::from(i64::MAX as u64) }`,
      `    fn in_u64(self) -> bool { self <= ruint::aliases::U256::from(u64::MAX) }`,
      `    fn in_i128(self) -> bool { self <= ruint::aliases::U256::from(i128::MAX as u128) }`,
      `    fn in_u128(self) -> bool { self <= ruint::aliases::U256::from(u128::MAX) }`,
      `    fn in_i256(self) -> bool { self < crate::_machine::I256::SIGN_BIT }`,
      `    fn in_u256(self) -> bool { true }`,
      `}`,
    ] : []),
    `pub fn is_safe_int<T: NumRange>(x: T) -> bool { x.in_safe_int() }`,
    `pub fn is_i64<T: NumRange>(x: T) -> bool { x.in_i64() }`,
    `pub fn is_u64<T: NumRange>(x: T) -> bool { x.in_u64() }`,
    `pub fn is_i128<T: NumRange>(x: T) -> bool { x.in_i128() }`,
    `pub fn is_u128<T: NumRange>(x: T) -> bool { x.in_u128() }`,
    `pub fn is_i256<T: NumRange>(x: T) -> bool { x.in_i256() }`,
    `pub fn is_u256<T: NumRange>(x: T) -> bool { x.in_u256() }`,
    ``,
  ];
  return lines.join("\n");
}

function emitEventEnum(env: RustModuleEnv, roles: Roles, out: string[]): { eventCanSer: boolean } {
  const carried = (t: Transition) => t.params.filter((p) => p.name !== SENDER);
  const eventCanSer = roles.transitions.every((t) => carried(t).every((p) => !env.hasSecretIn(p.type)));
  const derives = ["Debug", "Clone", "PartialEq", "Eq", ...(eventCanSer ? ["serde::Serialize"] : []), "serde::Deserialize"];
  out.push(`#[derive(${derives.join(", ")})]`);
  if (!eventCanSer && roles.transitions.length > 1) out.push(`#[repr(${roles.transitions.length <= 256 ? "u8" : "u32"})]`);
  if (env.uniffi && eventCanSer) out.push(`#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]`);
  out.push(`#[serde(tag = "type")]`);
  out.push(`pub enum Event {`);
  for (const t of roles.transitions) {
    const vName = toPascalCase(t.name);
    out.push(`    #[serde(rename = ${escapeRustStr(t.name)})]`);
    const ps = carried(t);
    if (!ps.length) {
      out.push(`    ${vName},`);
    } else {
      out.push(`    ${vName} {`);
      for (const p of ps) {
        for (const attr of serdeFieldAttrs(env, p.name, p.type, eventCanSer)) out.push(`        ${attr}`);
        out.push(`        ${rustIdent(p.name)}: ${env.rustType(p.type)},`);
      }
      out.push(`    },`);
    }
  }
  out.push(`}`);
  out.push("");
  out.push(`impl Event {`);
  out.push(`    pub const fn event_type(&self) -> &'static str {`);
  if (!roles.transitions.length) {
    out.push(`        match *self {}`);
  } else {
    out.push(`        match self {`);
    for (const t of roles.transitions) {
      const vName = toPascalCase(t.name);
      const ps = carried(t);
      const pat = ps.length ? `Self::${vName} { .. }` : `Self::${vName}`;
      out.push(`            ${pat} => ${escapeRustStr(t.name)},`);
    }
    out.push(`        }`);
  }
  out.push(`    }`);
  out.push(`}`);
  out.push("");
  return { eventCanSer };
}

function emitOpaqueTrait(env: RustModuleEnv, opaques: Opaque[], out: string[]): void {
  if (!opaques.length) return;
  out.push(`pub trait Opaque {`);
  for (const o of opaques) {
    out.push(`    ${opaqueSignature(env, o).signature};`);
  }
  out.push(`}`);
  out.push("");
}

function emitValidAndAdmits(env: RustModuleEnv, roles: Roles, out: string[]): void {
  for (const c of roles.checks) {
    const innerTy = env.rustType(c.of);
    const vName = rustTypeIdent(c.name);
    const predNeedsOpaque = env.opaqueCallers.has(c.predicate);
    const predArg = env.isCopy(c.of) ? "value" : "&value";
    const canSer = !env.hasSecretIn(c.of);
    const codec = env.wireCodec(c.of);
    out.push(`#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]`);
    out.push(`pub struct ${vName}(${innerTy});`);
    out.push(`impl ${vName} {`);
    out.push(`    pub fn as_inner(&self) -> &${innerTy} { &self.0 }`);
    out.push(`    pub fn into_inner(self) -> ${innerTy} { self.0 }`);
    if (predNeedsOpaque) {
      out.push(`    pub fn try_new(value: ${innerTy}, opaque: &impl Opaque) -> Result<Self, crate::_machine::CoreError> {`);
      out.push(`        if ${rustIdent(c.predicate)}(${predArg}, opaque) { Ok(Self(value)) } else { Err(crate::_machine::CoreError::InvalidInput) }`);
      out.push(`    }`);
    }
    out.push(`}`);
    out.push(`impl core::convert::AsRef<${innerTy}> for ${vName} {`);
    out.push(`    fn as_ref(&self) -> &${innerTy} { &self.0 }`);
    out.push(`}`);
    if (!predNeedsOpaque) {
      out.push(`impl core::convert::TryFrom<${innerTy}> for ${vName} {`);
      out.push(`    type Error = crate::_machine::CoreError;`);
      out.push(`    fn try_from(value: ${innerTy}) -> Result<Self, Self::Error> {`);
      out.push(`        if ${rustIdent(c.predicate)}(${predArg}) { Ok(Self(value)) } else { Err(crate::_machine::CoreError::InvalidInput) }`);
      out.push(`    }`);
      out.push(`}`);
    }
    if (canSer) {
      out.push(`impl serde::Serialize for ${vName} {`);
      out.push(`    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {`);
      out.push(`        crate::_machine::wire_ser::<${codec}, S>(&self.0, serializer)`);
      out.push(`    }`);
      out.push(`}`);
    }
    if (!predNeedsOpaque) {
      out.push(`impl<'de> serde::Deserialize<'de> for ${vName} {`);
      out.push(`    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {`);
      out.push(`        let value = crate::_machine::wire_de::<${codec}, D>(deserializer)?;`);
      out.push(`        Self::try_from(value).map_err(|_| serde::de::Error::custom(${escapeRustStr(`value violates ${c.predicate}`)}))`);
      out.push(`    }`);
      out.push(`}`);
    }
    out.push("");
  }

  if (roles.admits) {
    out.push(`pub mod role_markers {`);
    for (const s of roles.admits.senders) out.push(`    #[derive(Debug, Clone, Copy)] pub struct ${rustTypeIdent(s)};`);
    out.push(`}`);
    out.push(`pub mod event_markers {`);
    for (const st of roles.admits.steps) out.push(`    #[derive(Debug, Clone, Copy)] pub struct ${toPascalCase(st.name)};`);
    out.push(`}`);
    for (const st of roles.admits.steps) {
      for (const admitted of st.admitted) {
        out.push(`impl crate::_machine::AdmittedBy<event_markers::${toPascalCase(st.name)}> for role_markers::${rustTypeIdent(admitted)} {}`);
      }
    }
    out.push("");
  }
}

function stateTypeOf(env: RustModuleEnv, roles: Roles): Json {
  return env.valTypes.get("initial") ?? roles.stateType!;
}

function emitMachineApi(env: RustModuleEnv, roles: Roles, eventCanSer: boolean, out: string[]): void {
  const stateType = stateTypeOf(env, roles);
  const stateTy = env.rustType(stateType);
  const stateCanSer = !env.hasSecretIn(stateType);
  const stateCopy = env.isCopy(stateType);
  const hasOpaques = roles.opaques.length > 0;
  const senderTy = roles.sender ? env.paramType(roles.sender) : undefined;
  const senderCopy = roles.sender ? env.isCopy(roles.sender) : true;
  const byParam = senderTy ? `, ${rustIdent(SENDER)}: ${senderTy}` : "";
  const opaqueParam = hasOpaques ? ", opaque: &impl Opaque" : "";
  const invNeedsOpaque = roles.always.some((a) => env.opaqueCallers.has(a));
  const invOpaqueParam = invNeedsOpaque ? ", opaque: &impl Opaque" : "";

  out.push(`pub const SPEC_NAME: &str = ${escapeRustStr(env.ir.name)};`);
  out.push(`#[derive(Debug, Clone, Copy, PartialEq, Eq)]`);
  out.push(`pub struct Spec;`);
  out.push(`impl crate::_machine::SpecMeta for Spec {`);
  out.push(`    const NAME: &'static str = SPEC_NAME;`);
  out.push(`}`);
  out.push("");

  out.push(`pub fn inv(current: &${stateTy}${invOpaqueParam}) -> bool {`);
  if (!roles.always.length) {
    out.push(`    let _ = current;`);
    out.push(`    true`);
  } else {
    const arg = stateCopy ? "*current" : "current";
    const checks = roles.always.map((a) => `${rustIdent(a)}(${arg}${env.opaqueCallers.has(a) ? ", opaque" : ""})`);
    out.push(`    ${checks.join(" && ")}`);
  }
  out.push(`}`);
  out.push("");

  const simpleSteps = roles.steps.filter((s) => !s.via && !s.out);
  const stepInvNeedsOpaque = simpleSteps.some((s) => env.opaqueCallers.has(s.name));
  const stepInvOpaqueParam = stepInvNeedsOpaque ? ", opaque: &impl Opaque" : "";
  out.push(`pub fn step_inv(prev: &${stateTy}, next: &${stateTy}${stepInvOpaqueParam}) -> bool {`);
  if (!simpleSteps.length) {
    out.push(`    let _ = (prev, next);`);
    out.push(`    true`);
  } else {
    const prevArg = stateCopy ? "*prev" : "prev";
    const nextArg = stateCopy ? "*next" : "next";
    const checks = simpleSteps.map((s) => `${rustIdent(s.name)}(${prevArg}, ${nextArg}${env.opaqueCallers.has(s.name) ? ", opaque" : ""})`);
    out.push(`    ${checks.join(" && ")}`);
  }
  out.push(`}`);
  out.push("");

  if (roles.steps.some((s) => s.via || s.out)) {
    const allStepNeedsOpaque = roles.steps.some((s) => env.opaqueCallers.has(s.name));
    const allStepOpaqueParam = allStepNeedsOpaque ? ", opaque: &impl Opaque" : "";
    const outParam = roles.output ? `, out: &${env.rustType(roles.output.out)}` : "";
    const usesVia = roles.steps.some((s) => s.via);
    out.push(`pub fn step_inv_with_context(prev: &${stateTy}, via: &str, next: &${stateTy}${outParam}${allStepOpaqueParam}) -> bool {`);
    const prevArg = stateCopy ? "*prev" : "prev";
    const nextArg = stateCopy ? "*next" : "next";
    if (usesVia) out.push(`    let via_owned = alloc::string::String::from(via);`);
    else out.push(`    let _ = via;`);
    if (roles.output && !roles.steps.some((s) => s.out)) out.push(`    let _ = out;`);
    const checks = roles.steps.map((s) => {
      const args = [prevArg];
      if (s.via) args.push("&via_owned");
      args.push(nextArg);
      if (s.out) args.push("out");
      if (env.opaqueCallers.has(s.name)) args.push("opaque");
      return `${rustIdent(s.name)}(${args.join(", ")})`;
    });
    out.push(`    ${checks.join(" && ")}`);
    out.push(`}`);
    out.push("");
  }

  const carried = (t: Transition) => t.params.filter((p) => p.name !== SENDER);
  const bindArg = (name: string, t: Json) => (env.isCopy(t) ? `*${rustIdent(name)}` : rustIdent(name));
  const senderArg = () => (senderCopy ? rustIdent(SENDER) : rustIdent(SENDER));

  out.push(`pub fn enabled(current: &${stateTy}, event: &Event${byParam}${opaqueParam}) -> bool {`);
  out.push(`    match event {`);
  for (const t of roles.transitions) {
    const vName = toPascalCase(t.name);
    const ps = carried(t);
    const pat = ps.length ? `Event::${vName} { ${ps.map((p) => rustIdent(p.name)).join(", ")} }` : `Event::${vName}`;
    if (!t.guard) {
      out.push(`        ${pat} => true,`);
    } else {
      const gArgs = [stateCopy ? "*current" : "current"];
      for (const gp of t.guardParams) {
        if (gp === SENDER) gArgs.push(senderArg());
        else {
          const pDef = ps.find((p) => p.name === gp)!;
          gArgs.push(bindArg(pDef.name, pDef.type));
        }
      }
      if (env.opaqueCallers.has(t.guard)) gArgs.push("opaque");
      out.push(`        ${pat} => ${rustIdent(t.guard)}(${gArgs.join(", ")}),`);
    }
  }
  out.push(`    }`);
  out.push(`}`);
  out.push("");

  const stepRetTy = roles.output ? env.rustType(roles.output.type) : stateTy;
  const wrapNoOut = (stExpr: string) => (roles.output ? `${stepRetTy} { state: ${stExpr}, out: alloc::vec::Vec::new() }` : stExpr);

  out.push(`fn step_unchecked(current: &${stateTy}, event: &Event${byParam}${opaqueParam}) -> ${stepRetTy} {`);
  out.push(`    match event {`);
  for (const t of roles.transitions) {
    const vName = toPascalCase(t.name);
    const ps = carried(t);
    const pat = ps.length ? `Event::${vName} { ${ps.map((p) => rustIdent(p.name)).join(", ")} }` : `Event::${vName}`;
    const callArgs = [stateCopy ? "*current" : "current"];
    for (const p of t.params) {
      if (p.name === SENDER) callArgs.push(senderArg());
      else callArgs.push(bindArg(p.name, p.type));
    }
    if (env.opaqueCallers.has(t.name)) callArgs.push("opaque");
    const applied = `${rustIdent(t.name)}(${callArgs.join(", ")})`;
    const body = t.emits ? applied : wrapNoOut(applied);
    out.push(`        ${pat} => ${body},`);
  }
  out.push(`    }`);
  out.push(`}`);
  out.push("");

  const pass = `${senderTy ? `, ${rustIdent(SENDER)}` : ""}${hasOpaques ? ", opaque" : ""}`;
  const params = `current: &${stateTy}, event: &Event${byParam}${opaqueParam}`;
  out.push(`fn step_after_guard(${params}, allowed: bool) -> ${stepRetTy} {`);
  out.push(`    if allowed { step_unchecked(current, event${pass}) } else { ${wrapNoOut("current.clone()")} }`);
  out.push(`}`);
  out.push("");
  out.push(`pub fn step(${params}) -> ${stepRetTy} {`);
  out.push(`    step_after_guard(current, event${pass}, enabled(current, event${pass}))`);
  out.push(`}`);
  out.push("");
  out.push(`#[cfg(kani)]`);
  out.push(`pub fn prove_step_case(${params}, expected: bool) -> ${stepRetTy} {`);
  out.push(`    assert!(enabled(current, event${pass}) == expected);`);
  out.push(`    step_after_guard(current, event${pass}, expected)`);
  out.push(`}`);
  out.push("");

  const senderCapParam = roles.sender ? `, sender: &crate::_machine::Sender<${env.rustType(roles.sender)}>` : "";
  const senderCapPass = roles.sender ? (senderCopy ? `, *sender.role()` : `, sender.role()`) : "";
  const opaquePass = hasOpaques ? ", opaque" : "";
  out.push(`pub fn accept(current: &${stateTy}, event: &Event${senderCapParam}${opaqueParam}) -> Result<(${stepRetTy}, crate::_machine::Accepted<Spec, Event>), crate::_machine::CoreError> {`);
  out.push(`    if !enabled(current, event${senderCapPass}${opaquePass}) {`);
  out.push(`        return Err(crate::_machine::CoreError::Rejected);`);
  out.push(`    }`);
  out.push(`    let next = step_unchecked(current, event${senderCapPass}${opaquePass});`);
  out.push(`    Ok((next, crate::_machine::Accepted::new(SPEC_NAME, event.event_type(), event.clone())))`);
  out.push(`}`);
  out.push("");

  const stateCodec = env.wireCodec(stateType);
  out.push(`#[cfg(feature = "json")]`);
  out.push(`pub fn parse_state(input: &serde_json::Value${invOpaqueParam}) -> Option<${stateTy}> {`);
  out.push(`    let parsed: ${stateTy} = crate::_machine::wire_de::<${stateCodec}, _>(input).ok()?;`);
  out.push(`    if inv(&parsed${invNeedsOpaque ? ", opaque" : ""}) { Some(parsed) } else { None }`);
  out.push(`}`);
  out.push("");
  out.push(`#[cfg(feature = "json")]`);
  out.push(`pub fn parse_state_str(input: &str${invOpaqueParam}) -> Option<${stateTy}> {`);
  out.push(`    let mut de = serde_json::Deserializer::from_str(input);`);
  out.push(`    let parsed: ${stateTy} = crate::_machine::wire_de::<${stateCodec}, _>(&mut de).ok()?;`);
  out.push(`    de.end().ok()?;`);
  out.push(`    if inv(&parsed${invNeedsOpaque ? ", opaque" : ""}) { Some(parsed) } else { None }`);
  out.push(`}`);
  out.push("");
  if (stateCanSer) {
    out.push(`#[cfg(feature = "json")]`);
    out.push(`pub fn encode_state_value(state: &${stateTy}) -> Result<serde_json::Value, serde_json::Error> {`);
    out.push(`    crate::_machine::wire_to_value::<${stateCodec}>(state)`);
    out.push(`}`);
    out.push("");
    out.push(`#[cfg(feature = "json")]`);
    out.push(`pub fn encode_state_str(state: &${stateTy}) -> Result<alloc::string::String, serde_json::Error> {`);
    out.push(`    crate::_machine::wire_to_string::<${stateCodec}>(state)`);
    out.push(`}`);
    out.push("");
  }
  out.push(`#[cfg(feature = "json")]`);
  out.push(`pub fn parse_event(input: &serde_json::Value) -> Option<Event> {`);
  out.push(`    <Event as serde::Deserialize>::deserialize(input).ok()`);
  out.push(`}`);
  out.push("");
  out.push(`#[cfg(feature = "json")]`);
  out.push(`pub fn parse_event_str(input: &str) -> Option<Event> {`);
  out.push(`    serde_json::from_str::<Event>(input).ok()`);
  out.push(`}`);
  out.push("");
  if (eventCanSer) {
    out.push(`#[cfg(feature = "json")]`);
    out.push(`pub fn encode_event_value(event: &Event) -> Result<serde_json::Value, serde_json::Error> {`);
    out.push(`    crate::_machine::wire_to_value::<crate::_machine::WPass<Event>>(event)`);
    out.push(`}`);
    out.push("");
    out.push(`#[cfg(feature = "json")]`);
    out.push(`pub fn encode_event_str(event: &Event) -> Result<alloc::string::String, serde_json::Error> {`);
    out.push(`    crate::_machine::wire_to_string::<crate::_machine::WPass<Event>>(event)`);
    out.push(`}`);
    out.push("");
  }
  if (roles.sender) {
    const senderCodec = env.wireCodec(roles.sender);
    const senderOwned = env.rustType(roles.sender);
    out.push(`#[cfg(feature = "json")]`);
    out.push(`pub fn parse_sender(input: &serde_json::Value) -> Option<${senderOwned}> {`);
    out.push(`    crate::_machine::wire_de::<${senderCodec}, _>(input).ok()`);
    out.push(`}`);
    out.push("");
    if (!env.hasSecretIn(roles.sender)) {
      out.push(`#[cfg(feature = "json")]`);
      out.push(`pub fn encode_sender_value(sender: &${senderOwned}) -> Result<serde_json::Value, serde_json::Error> {`);
      out.push(`    crate::_machine::wire_to_value::<${senderCodec}>(sender)`);
      out.push(`}`);
      out.push("");
    }
  }
}

export function emitRustModule(ir: ModuleIR, options: { uniffi?: boolean; usesRuint?: boolean } = {}): { code: string; stateCanSer: boolean; eventCanSer: boolean } {
  if (ir.name === "num") {
    return { code: emitStdNumModule(Boolean(options.usesRuint)), stateCanSer: true, eventCanSer: true };
  }
  const env = buildModuleEnv(ir, Boolean(options.uniffi), Boolean(options.usesRuint));
  const { roles } = ir;
  const out: string[] = [
    `// GENERATED from ${ir.source} by vibestack. Do not edit: change the spec and run \`vibestack gen\`.`,
    `#![allow(dead_code, unused_variables, unused_parens, clippy::double_parens, clippy::redundant_field_names, clippy::collapsible_if, clippy::too_many_arguments, clippy::too_many_lines, clippy::clone_on_copy, clippy::needless_borrow, clippy::ptr_arg, clippy::nonminimal_bool, clippy::cmp_owned)]`,
    ``,
  ];

  for (const d of ir.localTypedefs) emitTypedef(env, d, out);

  const exprPrinter = makeExprPrinter(env);
  const bodyBlocks: string[] = [];

  if (roles.opaques.length) emitOpaqueTrait(env, roles.opaques, bodyBlocks);

  for (const v of ir.vals) {
    const vt = env.valTypes.get(v.name)!;
    bodyBlocks.push(...docLines(ir, v.name));
    bodyBlocks.push(`pub fn ${rustIdent(v.name)}() -> ${env.rustType(vt)} {`);
    bodyBlocks.push(`    ${exprPrinter.emitConstExpr(v.expr, vt)}`);
    bodyBlocks.push(`}`);
    bodyBlocks.push("");
  }

  for (const f of ir.funs) {
    const sig = env.funSigs.get(f.name)!;
    const needsOpaque = env.opaqueCallers.has(f.name);
    const ps = sig.params.map((p) => `${rustIdent(p.name)}: ${env.paramType(p.type)}`);
    if (needsOpaque) ps.push(`opaque: &impl Opaque`);
    bodyBlocks.push(...docLines(ir, f.name));
    bodyBlocks.push(`pub fn ${rustIdent(f.name)}(${ps.join(", ")}) -> ${env.rustType(sig.result)} {`);
    const lines = exprPrinter.emitBody(f.expr.expr, sig.params, sig.result, needsOpaque);
    for (const l of lines) bodyBlocks.push(`    ${l}`);
    bodyBlocks.push(`}`);
    bodyBlocks.push("");
  }

  let eventCanSer = true;
  if (roles.stateType) {
    eventCanSer = emitEventEnum(env, roles, bodyBlocks).eventCanSer;
    emitMachineApi(env, roles, eventCanSer, bodyBlocks);
  }
  emitValidAndAdmits(env, roles, bodyBlocks);
  emitKaniProofsMod(env, roles, bodyBlocks);

  for (const anon of env.anonRecords.values()) {
    const canSer = !env.hasSecretIn(anon.type);
    out.push(...emitRecordStruct(env, anon.name, anon.type, canSer));
  }

  out.push(...bodyBlocks);
  const stateCanSer = roles.stateType ? !env.hasSecretIn(stateTypeOf(env, roles)) : true;
  return { code: out.join("\n"), stateCanSer, eventCanSer };
}

function buildKaniAnyExpr(env: RustModuleEnv, t0: Json, modPrefix: string, depth = 0): string {
  const types = env.types;
  const qualify = (ty: string): string => {
    if (ty.startsWith("crate::") || ty.startsWith("alloc::") || ty.startsWith("ruint::") || ty.startsWith("core::") || ty.startsWith("super::")) return ty;
    if (["i64", "u64", "i128", "u128", "bool", "()"].includes(ty)) return ty;
    return `${modPrefix}::${ty}`;
  };
  const qRustType = (t: Json): string => {
    const resolved = types.resolve(t);
    if (resolved.kind === "list") return `alloc::vec::Vec<${qRustType(resolved.elem)}>`;
    if (resolved.kind === "set") return `alloc::collections::BTreeSet<${qRustType(types.setElem(resolved))}>`;
    if (resolved.kind === "fun") return `alloc::collections::BTreeMap<${qRustType(resolved.arg)}, ${qRustType(resolved.res)}>`;
    return qualify(env.rustType(t));
  };

  if (depth > 3) {
    const resolved = types.resolve(t0);
    if (resolved.kind === "list") return `alloc::vec::Vec::<${qRustType(resolved.elem)}>::new()`;
    if (resolved.kind === "set") return `alloc::collections::BTreeSet::<${qRustType(types.setElem(resolved))}>::new()`;
    if (resolved.kind === "fun") return `alloc::collections::BTreeMap::<${qRustType(resolved.arg)}, ${qRustType(resolved.res)}>::new()`;
  }

  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    const secTy = qRustType(t0);
    const inner = buildKaniAnyExpr(env, d.type, modPrefix, depth + 1);
    return `${secTy}::new(${inner})`;
  }

  const nk = types.numericKind(t0);
  if (nk) {
    switch (nk) {
      case "int":
      case "SafeInt":
        return `{ let v: i64 = kani::any(); kani::assume(crate::_machine::check_safe_int(v).is_ok()); v }`;
      case "I64":
      case "U64":
      case "I128":
      case "U128":
        return `kani::any::<${numericRustType(nk)}>()`;
      case "I256":
        return `crate::_machine::I256(ruint::aliases::U256::from_limbs(kani::any()))`;
      case "U256":
        return `ruint::aliases::U256::from_limbs(kani::any())`;
      case "BigInt":
        return fail("BigInt is not supported in Rust Kani harnesses");
    }
  }

  const t = types.resolve(t0);
  if (t.kind === "bool") return `kani::any::<bool>()`;
  if (t.kind === "str") {
    return `{ let tag: u8 = kani::any(); kani::assume(tag < 3); match tag { 0 => alloc::string::String::new(), 1 => alloc::string::String::from("a"), _ => alloc::string::String::from("b") } }`;
  }
  if (t.kind === "list") {
    const elemTy = qRustType(t.elem);
    const elemExpr = buildKaniAnyExpr(env, t.elem, modPrefix, depth + 1);
    return `{ let mut out: alloc::vec::Vec<${elemTy}> = alloc::vec::Vec::new(); if kani::any::<bool>() { out.push(${elemExpr}); } out }`;
  }
  if (t.kind === "set") {
    const elemTy = qRustType(types.setElem(t));
    const elemExpr = buildKaniAnyExpr(env, types.setElem(t), modPrefix, depth + 1);
    return `{ let mut out: alloc::collections::BTreeSet<${elemTy}> = alloc::collections::BTreeSet::new(); if kani::any::<bool>() { out.insert(${elemExpr}); } out }`;
  }
  if (t.kind === "fun") {
    const kTy = qRustType(t.arg);
    const vTy = qRustType(t.res);
    const kExpr = buildKaniAnyExpr(env, t.arg, modPrefix, depth + 1);
    const vExpr = buildKaniAnyExpr(env, t.res, modPrefix, depth + 1);
    return `{ let mut out: alloc::collections::BTreeMap<${kTy}, ${vTy}> = alloc::collections::BTreeMap::new(); if kani::any::<bool>() { out.insert(${kExpr}, ${vExpr}); } out }`;
  }
  if (t.kind === "sum") {
    const ty = qRustType(t0);
    const decl = t0.kind === "sum" ? types.named(t0, "sum") : t0.kind === "const" ? types.typedef(t0.name) : undefined;
    const sum = decl ? types.resolve(decl.type) : t;
    const fields = types.fields(sum);
    const tagged = types.tagged(t);
    const arms = fields.map((f, i) => {
      const vName = rustTypeIdent(f.fieldName);
      const pat = i === fields.length - 1 ? "_" : `${i}`;
      const carried = tagged ? types.payload(f) : undefined;
      if (!carried) return `${pat} => ${ty}::${vName}`;
      const assigns = types.fields(carried).map((cf) => `${rustIdent(cf.fieldName)}: ${buildKaniAnyExpr(env, cf.fieldType, modPrefix, depth + 1)}`);
      return `${pat} => ${ty}::${vName} { ${assigns.join(", ")} }`;
    });
    const tag = fields.length <= 256 ? "u8" : "usize";
    return `{ let tag: ${tag} = kani::any(); kani::assume((tag as usize) < ${fields.length}); match tag { ${arms.join(", ")} } }`;
  }
  if (t.kind === "rec") {
    const ty = qRustType(t0);
    const decl = t0.kind === "rec" ? types.named(t0, "rec") : t0.kind === "const" ? types.typedef(t0.name) : undefined;
    const rec = decl ? types.resolve(decl.type) : t;
    const assigns = types.fields(rec).map((f) => `${rustIdent(f.fieldName)}: ${buildKaniAnyExpr(env, f.fieldType, modPrefix, depth + 1)}`);
    return `${ty} { ${assigns.join(", ")} }`;
  }
  return `()`;
}

function isKaniFlatType(env: RustModuleEnv, t0: Json, depth = 0): boolean {
  if (depth > 4) return false;
  const types = env.types;
  if (types.isSecret(t0)) return isKaniFlatType(env, types.typedef(t0.name).type, depth + 1);
  if (types.numericKind(t0) !== undefined) return true;
  const t = types.resolve(t0);
  if (t.kind === "bool") return true;
  if (t.kind === "list" || t.kind === "set" || t.kind === "fun") return false;
  if (t.kind === "sum" && !types.tagged(t)) return true;
  if (types.tagged(t)) {
    return types.fields(t).every((f) => {
      const p = types.payload(f);
      return !p || types.fields(p).every((cf) => isKaniFlatType(env, cf.fieldType, depth + 1));
    });
  }
  if (t.kind === "rec") return types.fields(t).every((f) => isKaniFlatType(env, f.fieldType, depth + 1));
  return false;
}

function opaqueSignature(env: RustModuleEnv, o: Opaque) {
  const name = rustIdent(o.name);
  const params = o.params.map((p) => `${rustIdent(p.name)}: ${env.paramType(p.type)}`).join(", ");
  const tuple = (items: string[]) => `(${items.join(", ")}${items.length === 1 ? "," : ""})`;
  return {
    name,
    signature: `fn ${name}(&self${params ? `, ${params}` : ""}) -> ${env.rustType(o.result)}`,
    keyType: tuple(o.params.map((p) => env.rustType(p.type))),
    key: tuple(o.params.map((p) => env.isCopy(p.type) ? rustIdent(p.name) : `${rustIdent(p.name)}.clone()`)),
  };
}

function emitKaniOpaque(env: RustModuleEnv, opaques: Opaque[], out: string[]): void {
  out.push("    use super::*;", "    #[derive(Default)]", "    struct SymbolicOpaque {");
  for (const o of opaques) {
    const { name, keyType } = opaqueSignature(env, o);
    out.push(`        ${name}: core::cell::RefCell<[Option<(${keyType}, ${env.rustType(o.result)})>; 32]>,`);
  }
  out.push("    }", "    impl super::Opaque for SymbolicOpaque {");
  for (const o of opaques) {
    const { name, signature, key } = opaqueSignature(env, o);
    out.push(`        ${signature} {`);
    out.push(`            let key = ${key};`);
    out.push(`            let mut rows = self.${name}.borrow_mut();`);
    out.push("            for row in rows.iter_mut() {");
    out.push("                if let Some((args, value)) = row {");
    out.push("                    if *args == key { return value.clone(); }");
    out.push("                } else {");
    out.push(`                    let value = ${buildKaniAnyExpr(env, o.result, "super")};`);
    out.push("                    *row = Some((key, value.clone()));", "                    return value;", "                }", "            }");
    out.push(`            panic!("Kani: ${o.name} exceeded 32 distinct opaque calls")`, "        }");
  }
  out.push("    }", "");
}

function kaniProofName(kind: "initial" | "transition" | "law", name: string): string {
  if (kind === "initial") return "initial_satisfies_inv";
  return rustIdent(name).replace(/^r#/, "") + (kind === "transition" ? "_preserves_inv" : "");
}

export function rustKaniOrigins(ownerDir: string, models: ReadonlyMap<string, Model>): Map<string, string> {
  const origins = new Map<string, string>();
  for (const model of models.values()) {
    if (model.kind || model.name === "num" || (!model.stateType && !model.laws.length)) continue;
    const mod = rustModName(model.name).replace(/^r#/, "");
    if (!fs.existsSync(path.join(ownerDir, "gen", "src", `${mod}.rs`))) continue;
    const add = (kind: "initial" | "transition" | "law", def: string) => {
      const origin = model.ir.origin(def);
      const source = origin ? `${model.source}:${origin.line} (${origin.rule})` : model.source;
      origins.set(`${mod}::kani_proofs::proof_${kaniProofName(kind, def)}`, `${source} · ${def}`);
    };
    if (model.stateType) add("initial", "initial");
    for (const transition of model.transitions) add("transition", transition.name);
    for (const law of model.laws) add("law", law.name);
  }
  return origins;
}

function emitKaniProofsMod(env: RustModuleEnv, roles: Roles, out: string[]): void {
  if (!roles.stateType && !roles.laws.length) return;
  const opaque = roles.opaques.length ? ", &opaque" : "";
  const invArg = roles.always.some((a) => env.opaqueCallers.has(a)) ? opaque : "";
  const stepArg = roles.steps.some((s) => !s.via && !s.out && env.opaqueCallers.has(s.name)) ? opaque : "";
  const contextArg = roles.steps.some((s) => env.opaqueCallers.has(s.name)) ? opaque : "";
  const hasContextStepInv = roles.steps.some((s) => s.via || s.out);

  const proof = (name: string, needsOpaque: boolean) => {
    const unwind = Math.max(opaque ? 33 : 32, env.ir.name.length + 1, name.length + 1);
    out.push(`    #[kani::proof]`);
    out.push(`    #[kani::unwind(${unwind})]`);
    out.push(`    fn proof_${name}() {`);
    if (needsOpaque) out.push("        let opaque = SymbolicOpaque::default();");
  };
  out.push(`#[cfg(kani)]`);
  out.push(`mod kani_proofs {`);
  out.push(``);
  if (opaque) emitKaniOpaque(env, roles.opaques, out);
  if (roles.stateType) {
    proof(kaniProofName("initial", "initial"), Boolean(invArg));
    out.push(`        let state = super::initial();`);
    out.push(`        assert!(super::inv(&state${invArg}));`);
    out.push(`    }`);
    out.push(``);
    const stateType = stateTypeOf(env, roles);
    const inductiveState = isKaniFlatType(env, stateType);
    const hasSender = Boolean(roles.sender);
    const senderCopy = roles.sender ? env.isCopy(roles.sender) : true;
    const byPass = hasSender ? (senderCopy ? ", by" : ", &by") : "";
    for (const t of roles.transitions) {
      const vName = toPascalCase(t.name);
      const carried = t.params.filter((p) => p.name !== SENDER);
      const evExpr = carried.length
        ? `super::Event::${vName} { ${carried.map((p) => `${rustIdent(p.name)}: ${buildKaniAnyExpr(env, p.type, "super")}`).join(", ")} }`
        : `super::Event::${vName}`;
      proof(kaniProofName("transition", t.name), Boolean(opaque));
      const arbitrary = buildKaniAnyExpr(env, stateType, "super");
      out.push(`        let state = ${inductiveState ? arbitrary : `if kani::any::<bool>() { super::initial() } else { ${arbitrary} }`};`);
      out.push(`        kani::assume(super::inv(&state${invArg}));`);
      out.push(`        let event = ${evExpr};`);
      if (hasSender && roles.sender) {
        out.push(`        let by = ${buildKaniAnyExpr(env, roles.sender, "super")};`);
      }
      out.push(`        let enabled = super::enabled(&state, &event${byPass}${opaque});`);
      out.push(`        let next = super::step(&state, &event${byPass}${opaque});`);
      const sender = hasSender ? ", &crate::_machine::Sender::authenticated(by)" : "";
      out.push(`        let result = super::accept(&state, &event${sender}${opaque});`);
      out.push(`        if enabled {`);
      out.push(`            assert!(matches!(result, Ok((applied, receipt)) if applied == next && receipt.spec() == super::SPEC_NAME && receipt.step() == event.event_type() && receipt.event() == &event));`);
      if (roles.output) {
        out.push(`            assert!(super::inv(&next.state${invArg}));`);
        out.push(`            assert!(super::step_inv(&state, &next.state${stepArg}));`);
        if (hasContextStepInv) {
          out.push(`            assert!(super::step_inv_with_context(&state, event.event_type(), &next.state, &next.out${contextArg}));`);
        }
      } else {
        out.push(`            assert!(super::inv(&next${invArg}));`);
        out.push(`            assert!(super::step_inv(&state, &next${stepArg}));`);
        if (hasContextStepInv) {
          out.push(`            assert!(super::step_inv_with_context(&state, event.event_type(), &next${contextArg}));`);
        }
      }
      out.push(`        } else {`);
      out.push(`            assert!(matches!(result, Err(crate::_machine::CoreError::Rejected)));`);
      out.push(`            assert!(${roles.output ? "next.state == state && next.out.is_empty()" : "next == state"});`);
      out.push(`        }`);
      out.push(`    }`);
      out.push(``);
    }
  }
  for (const law of roles.laws) {
    const needsOpaque = env.opaqueCallers.has(law.name);
    proof(kaniProofName("law", law.name), needsOpaque);
    const args: string[] = [];
    for (let i = 0; i < law.params.length; i++) {
      const p = law.params[i]!;
      out.push(`        let p_${i} = ${buildKaniAnyExpr(env, p.type, "super")};`);
      args.push(env.isCopy(p.type) ? `p_${i}` : `&p_${i}`);
    }
    if (needsOpaque) args.push("&opaque");
    out.push(`        assert!(super::${rustIdent(law.name)}(${args.join(", ")}));`);
    out.push(`    }`);
    out.push(``);
  }
  out.push(`}`);
  out.push(``);
}

const MACHINE_RUINT_RS = `
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct I256(pub(crate) ruint::aliases::U256);

impl I256 {
    pub const SIGN_BIT: ruint::aliases::U256 = ruint::aliases::U256::from_limbs([0, 0, 0, 1u64 << 63]);
    pub const ZERO: Self = Self(ruint::aliases::U256::ZERO);
    pub const MIN: Self = Self(Self::SIGN_BIT);
    pub const MAX: Self = Self(ruint::aliases::U256::from_limbs([u64::MAX, u64::MAX, u64::MAX, i64::MAX as u64]));

    #[inline]
    pub fn is_negative(self) -> bool { self.0.bit(255) }

    #[inline]
    pub fn abs_u256(self) -> ruint::aliases::U256 {
        if self.is_negative() { self.0.wrapping_neg() } else { self.0 }
    }

    pub fn from_i64(v: i64) -> Self {
        if v < 0 {
            Self(ruint::aliases::U256::from(v.unsigned_abs()).wrapping_neg())
        } else {
            Self(ruint::aliases::U256::from(v as u64))
        }
    }

    pub fn from_u64(v: u64) -> Self { Self(ruint::aliases::U256::from(v)) }

    pub fn from_i128(v: i128) -> Self {
        if v < 0 {
            Self(ruint::aliases::U256::from(v.unsigned_abs()).wrapping_neg())
        } else {
            Self(ruint::aliases::U256::from(v as u128))
        }
    }

    pub fn from_u128(v: u128) -> Self { Self(ruint::aliases::U256::from(v)) }

    pub fn checked_add(self, rhs: Self) -> Option<Self> {
        let sum = self.0.wrapping_add(rhs.0);
        let sa = self.is_negative();
        let sb = rhs.is_negative();
        let sr = sum.bit(255);
        if sa == sb && sr != sa { None } else { Some(Self(sum)) }
    }

    pub fn checked_sub(self, rhs: Self) -> Option<Self> {
        let diff = self.0.wrapping_sub(rhs.0);
        let sa = self.is_negative();
        let sb = rhs.is_negative();
        let sr = diff.bit(255);
        if sa != sb && sr != sa { None } else { Some(Self(diff)) }
    }

    pub fn checked_neg(self) -> Option<Self> {
        if self == Self::MIN { None } else { Some(Self(self.0.wrapping_neg())) }
    }

    pub fn checked_mul(self, rhs: Self) -> Option<Self> {
        if self == Self::ZERO || rhs == Self::ZERO { return Some(Self::ZERO); }
        let neg = self.is_negative() != rhs.is_negative();
        let prod = self.abs_u256().checked_mul(rhs.abs_u256())?;
        if neg {
            if prod > Self::SIGN_BIT { None } else { Some(Self(prod.wrapping_neg())) }
        } else if prod >= Self::SIGN_BIT {
            None
        } else {
            Some(Self(prod))
        }
    }

    pub fn checked_div(self, rhs: Self) -> Option<Self> {
        if rhs == Self::ZERO { return None; }
        if self == Self::MIN && rhs == Self(ruint::aliases::U256::MAX) { return None; }
        let q = self.abs_u256().checked_div(rhs.abs_u256())?;
        if self.is_negative() != rhs.is_negative() {
            Some(Self(q.wrapping_neg()))
        } else {
            Some(Self(q))
        }
    }

    pub fn checked_rem(self, rhs: Self) -> Option<Self> {
        if rhs == Self::ZERO { return None; }
        if self == Self::MIN && rhs == Self(ruint::aliases::U256::MAX) { return None; }
        let r = self.abs_u256().checked_rem(rhs.abs_u256())?;
        if self.is_negative() {
            Some(Self(r.wrapping_neg()))
        } else {
            Some(Self(r))
        }
    }
}

impl core::cmp::Ord for I256 {
    fn cmp(&self, other: &Self) -> core::cmp::Ordering {
        (self.0 ^ Self::SIGN_BIT).cmp(&(other.0 ^ Self::SIGN_BIT))
    }
}

impl core::cmp::PartialOrd for I256 {
    fn partial_cmp(&self, other: &Self) -> Option<core::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl core::fmt::Display for I256 {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        if self.is_negative() {
            f.write_str("-")?;
            core::fmt::Display::fmt(&self.abs_u256(), f)
        } else {
            core::fmt::Display::fmt(&self.0, f)
        }
    }
}

impl core::fmt::Debug for I256 {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        core::fmt::Display::fmt(self, f)
    }
}

impl core::str::FromStr for I256 {
    type Err = CoreError;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        if let Some(rest) = s.strip_prefix('-') {
            let mag = rest.parse::<ruint::aliases::U256>().map_err(|_| CoreError::Overflow)?;
            if mag > Self::SIGN_BIT { return Err(CoreError::Overflow); }
            Ok(Self(mag.wrapping_neg()))
        } else {
            let mag = s.parse::<ruint::aliases::U256>().map_err(|_| CoreError::Overflow)?;
            if mag >= Self::SIGN_BIT { return Err(CoreError::Overflow); }
            Ok(Self(mag))
        }
    }
}

pub fn parse_i256_lit(s: &str) -> I256 {
    let parsed = s.parse::<I256>().map_err(|_| CoreError::Overflow);
    core_ok(parsed)
}

pub fn parse_u256_lit(s: &str) -> ruint::aliases::U256 {
    let parsed = s.parse::<ruint::aliases::U256>().map_err(|_| CoreError::Overflow);
    core_ok(parsed)
}

pub fn checked_add_i256(a: I256, b: I256) -> Result<I256, CoreError> {
    a.checked_add(b).ok_or(CoreError::Overflow)
}
pub fn checked_sub_i256(a: I256, b: I256) -> Result<I256, CoreError> {
    a.checked_sub(b).ok_or(CoreError::Overflow)
}
pub fn checked_mul_i256(a: I256, b: I256) -> Result<I256, CoreError> {
    a.checked_mul(b).ok_or(CoreError::Overflow)
}
pub fn checked_div_i256(a: I256, b: I256) -> Result<I256, CoreError> {
    if b == I256::ZERO { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_i256(a: I256, b: I256) -> Result<I256, CoreError> {
    if b == I256::ZERO { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_i256(a: I256) -> Result<I256, CoreError> {
    a.checked_neg().ok_or(CoreError::Overflow)
}

pub fn checked_add_u256(a: ruint::aliases::U256, b: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    a.checked_add(b).ok_or(CoreError::Overflow)
}
pub fn checked_sub_u256(a: ruint::aliases::U256, b: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    a.checked_sub(b).ok_or(CoreError::Overflow)
}
pub fn checked_mul_u256(a: ruint::aliases::U256, b: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    a.checked_mul(b).ok_or(CoreError::Overflow)
}
pub fn checked_div_u256(a: ruint::aliases::U256, b: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    if b == ruint::aliases::U256::ZERO { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_u256(a: ruint::aliases::U256, b: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    if b == ruint::aliases::U256::ZERO { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_u256(a: ruint::aliases::U256) -> Result<ruint::aliases::U256, CoreError> {
    if a == ruint::aliases::U256::ZERO { Ok(ruint::aliases::U256::ZERO) } else { Err(CoreError::Overflow) }
}

impl DecimalInt for I256 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}
impl DecimalInt for ruint::aliases::U256 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) || s.starts_with('-') { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}

pub fn cast_safe_to_i256(v: i64) -> Result<I256, CoreError> { Ok(I256::from_i64(v)) }
pub fn cast_i64_to_i256(v: i64) -> Result<I256, CoreError> { Ok(I256::from_i64(v)) }
pub fn cast_u64_to_i256(v: u64) -> Result<I256, CoreError> { Ok(I256::from_u64(v)) }
pub fn cast_i128_to_i256(v: i128) -> Result<I256, CoreError> { Ok(I256::from_i128(v)) }
pub fn cast_u128_to_i256(v: u128) -> Result<I256, CoreError> { Ok(I256::from_u128(v)) }
pub fn cast_safe_to_u256(v: i64) -> Result<ruint::aliases::U256, CoreError> { if v < 0 { return Err(CoreError::Overflow); } Ok(ruint::aliases::U256::from(v as u64)) }
pub fn cast_i64_to_u256(v: i64) -> Result<ruint::aliases::U256, CoreError> { if v < 0 { return Err(CoreError::Overflow); } Ok(ruint::aliases::U256::from(v as u64)) }
pub fn cast_u64_to_u256(v: u64) -> Result<ruint::aliases::U256, CoreError> { Ok(ruint::aliases::U256::from(v)) }
pub fn cast_i128_to_u256(v: i128) -> Result<ruint::aliases::U256, CoreError> { if v < 0 { return Err(CoreError::Overflow); } Ok(ruint::aliases::U256::from(v as u128)) }
pub fn cast_u128_to_u256(v: u128) -> Result<ruint::aliases::U256, CoreError> { Ok(ruint::aliases::U256::from(v)) }
pub fn cast_i256_to_u256(v: I256) -> Result<ruint::aliases::U256, CoreError> {
    if v.is_negative() { Err(CoreError::Overflow) } else { Ok(v.0) }
}
pub fn cast_u256_to_i256(v: ruint::aliases::U256) -> Result<I256, CoreError> {
    if v >= I256::SIGN_BIT { Err(CoreError::Overflow) } else { Ok(I256(v)) }
}
`;

const MACHINE_BASE_RS = `// GENERATED by vibestack. Do not edit.
#![allow(dead_code)]

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;
use core::marker::PhantomData;
use serde::de::{self, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{SerializeMap, SerializeSeq, Serializer};
use serde::{Deserialize, Serialize};

pub const SAFE_INT_MIN: i64 = -9_007_199_254_740_991;
pub const SAFE_INT_MAX: i64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreError {
    SafeIntRange,
    Overflow,
    DivisionByZero,
    IndexOutOfBounds,
    MissingKey,
    InvalidInput,
    Rejected,
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::SafeIntRange => f.write_str("integer result outside SafeInt bounds ±(2^53 - 1)"),
            Self::Overflow => f.write_str("integer arithmetic overflow"),
            Self::DivisionByZero => f.write_str("division or remainder by zero"),
            Self::IndexOutOfBounds => f.write_str("list index out of bounds"),
            Self::MissingKey => f.write_str("map does not contain key"),
            Self::InvalidInput => f.write_str("invalid input value"),
            Self::Rejected => f.write_str("event rejected by transition guard"),
        }
    }
}

impl core::error::Error for CoreError {}

#[allow(clippy::panic)]
pub(crate) fn core_ok<T>(result: Result<T, CoreError>) -> T {
    match result {
        Ok(v) => v,
        Err(e) => panic!("vibestack core invariant defect: {}", e),
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Secret<T>(T);

impl<T> Secret<T> {
    pub(crate) fn new(value: T) -> Self { Self(value) }
    pub(crate) fn reveal(&self) -> &T { &self.0 }
    pub(crate) fn into_inner(self) -> T { self.0 }
}

impl<T> fmt::Debug for Secret<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<Secret>")
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Valid<T, Tag = ()> {
    value: T,
    _tag: PhantomData<Tag>,
}

impl<T, Tag> Valid<T, Tag> {
    pub(crate) fn new(value: T) -> Self { Self { value, _tag: PhantomData } }
    pub fn as_inner(&self) -> &T { &self.value }
    pub fn into_inner(self) -> T { self.value }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sender<R>(R);

impl<R> Sender<R> {
    #[doc(hidden)]
    pub fn authenticated(role: R) -> Self { Self(role) }
    pub fn role(&self) -> &R { &self.0 }
    pub fn into_role(self) -> R { self.0 }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TypedSender<R, Marker> {
    sender: Sender<R>,
    _marker: PhantomData<Marker>,
}

impl<R, Marker> TypedSender<R, Marker> {
    #[doc(hidden)]
    pub fn authenticated(role: R) -> Self {
        Self { sender: Sender::authenticated(role), _marker: PhantomData }
    }
    pub fn sender(&self) -> &Sender<R> { &self.sender }
    pub fn role(&self) -> &R { self.sender.role() }
    pub fn into_sender(self) -> Sender<R> { self.sender }
}

pub trait SpecMeta {
    const NAME: &'static str;
}

pub trait AdmittedBy<E> {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accepted<M, E> {
    spec: &'static str,
    step: &'static str,
    event: E,
    _m: PhantomData<M>,
}

impl<M, E> Accepted<M, E> {
    pub(crate) fn new(spec: &'static str, step: &'static str, event: E) -> Self {
        Self { spec, step, event, _m: PhantomData }
    }
    pub fn spec(&self) -> &'static str { self.spec }
    pub fn step(&self) -> &'static str { self.step }
    pub fn event(&self) -> &E { &self.event }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "json", derive(serde::Serialize, serde::Deserialize))]
pub struct FiledReceipt<Eff, Ev> {
    pub spec: alloc::string::String,
    pub effect: Eff,
    pub step: Option<alloc::string::String>,
    pub event: Ev,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt<M, Eff, Ev = ()> {
    spec: &'static str,
    step: Option<&'static str>,
    event: Ev,
    effect: Eff,
    is_debt: bool,
    _m: PhantomData<M>,
}

impl<M, Eff, Ev> Receipt<M, Eff, Ev> {
    pub fn spec(&self) -> &'static str { self.spec }
    pub fn step(&self) -> Option<&'static str> { self.step }
    pub fn event(&self) -> &Ev { &self.event }
    pub fn effect(&self) -> &Eff { &self.effect }
    pub fn into_effect(self) -> Eff { self.effect }
    pub fn is_debt(&self) -> bool { self.is_debt }
    pub fn into_filed(self) -> FiledReceipt<Eff, Ev> {
        FiledReceipt {
            spec: alloc::string::String::from(self.spec),
            effect: self.effect,
            step: if self.is_debt { None } else { self.step.map(alloc::string::String::from) },
            event: self.event,
        }
    }
}

pub fn file_receipt<M, E: Clone, Eff>(accepted: &Accepted<M, E>, effect: Eff) -> Receipt<M, Eff, E> {
    Receipt {
        spec: accepted.spec,
        step: Some(accepted.step),
        event: accepted.event.clone(),
        effect,
        is_debt: false,
        _m: PhantomData,
    }
}

pub fn file_debt<M: SpecMeta, E, Eff>(event: E, effect: Eff) -> Receipt<M, Eff, E> {
    Receipt {
        spec: M::NAME,
        step: None,
        event,
        effect,
        is_debt: true,
        _m: PhantomData,
    }
}

pub fn check_safe_int(v: i64) -> Result<i64, CoreError> {
    if (SAFE_INT_MIN..=SAFE_INT_MAX).contains(&v) { Ok(v) } else { Err(CoreError::SafeIntRange) }
}

pub fn checked_add_safe(a: i64, b: i64) -> Result<i64, CoreError> {
    a.checked_add(b).ok_or(CoreError::Overflow).and_then(check_safe_int)
}
pub fn checked_sub_safe(a: i64, b: i64) -> Result<i64, CoreError> {
    a.checked_sub(b).ok_or(CoreError::Overflow).and_then(check_safe_int)
}
pub fn checked_mul_safe(a: i64, b: i64) -> Result<i64, CoreError> {
    a.checked_mul(b).ok_or(CoreError::Overflow).and_then(check_safe_int)
}
pub fn checked_div_safe(a: i64, b: i64) -> Result<i64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow).and_then(check_safe_int)
}
pub fn checked_rem_safe(a: i64, b: i64) -> Result<i64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow).and_then(check_safe_int)
}
pub fn checked_neg_safe(a: i64) -> Result<i64, CoreError> {
    a.checked_neg().ok_or(CoreError::Overflow).and_then(check_safe_int)
}

pub fn checked_add_i64(a: i64, b: i64) -> Result<i64, CoreError> { a.checked_add(b).ok_or(CoreError::Overflow) }
pub fn checked_sub_i64(a: i64, b: i64) -> Result<i64, CoreError> { a.checked_sub(b).ok_or(CoreError::Overflow) }
pub fn checked_mul_i64(a: i64, b: i64) -> Result<i64, CoreError> { a.checked_mul(b).ok_or(CoreError::Overflow) }
pub fn checked_div_i64(a: i64, b: i64) -> Result<i64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_i64(a: i64, b: i64) -> Result<i64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_i64(a: i64) -> Result<i64, CoreError> { a.checked_neg().ok_or(CoreError::Overflow) }

pub fn checked_add_u64(a: u64, b: u64) -> Result<u64, CoreError> { a.checked_add(b).ok_or(CoreError::Overflow) }
pub fn checked_sub_u64(a: u64, b: u64) -> Result<u64, CoreError> { a.checked_sub(b).ok_or(CoreError::Overflow) }
pub fn checked_mul_u64(a: u64, b: u64) -> Result<u64, CoreError> { a.checked_mul(b).ok_or(CoreError::Overflow) }
pub fn checked_div_u64(a: u64, b: u64) -> Result<u64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_u64(a: u64, b: u64) -> Result<u64, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_u64(a: u64) -> Result<u64, CoreError> { if a == 0 { Ok(0) } else { Err(CoreError::Overflow) } }

pub fn checked_add_i128(a: i128, b: i128) -> Result<i128, CoreError> { a.checked_add(b).ok_or(CoreError::Overflow) }
pub fn checked_sub_i128(a: i128, b: i128) -> Result<i128, CoreError> { a.checked_sub(b).ok_or(CoreError::Overflow) }
pub fn checked_mul_i128(a: i128, b: i128) -> Result<i128, CoreError> { a.checked_mul(b).ok_or(CoreError::Overflow) }
pub fn checked_div_i128(a: i128, b: i128) -> Result<i128, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_i128(a: i128, b: i128) -> Result<i128, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_i128(a: i128) -> Result<i128, CoreError> { a.checked_neg().ok_or(CoreError::Overflow) }

pub fn checked_add_u128(a: u128, b: u128) -> Result<u128, CoreError> { a.checked_add(b).ok_or(CoreError::Overflow) }
pub fn checked_sub_u128(a: u128, b: u128) -> Result<u128, CoreError> { a.checked_sub(b).ok_or(CoreError::Overflow) }
pub fn checked_mul_u128(a: u128, b: u128) -> Result<u128, CoreError> { a.checked_mul(b).ok_or(CoreError::Overflow) }
pub fn checked_div_u128(a: u128, b: u128) -> Result<u128, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_div(b).ok_or(CoreError::Overflow)
}
pub fn checked_rem_u128(a: u128, b: u128) -> Result<u128, CoreError> {
    if b == 0 { return Err(CoreError::DivisionByZero); }
    a.checked_rem(b).ok_or(CoreError::Overflow)
}
pub fn checked_neg_u128(a: u128) -> Result<u128, CoreError> { if a == 0 { Ok(0) } else { Err(CoreError::Overflow) } }

pub fn cast_safe_to_u64(v: i64) -> Result<u64, CoreError> { u64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_i64_to_u64(v: i64) -> Result<u64, CoreError> { u64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u64_to_i64(v: u64) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u64_to_safe(v: u64) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow).and_then(check_safe_int) }
pub fn cast_safe_to_i128(v: i64) -> Result<i128, CoreError> { Ok(i128::from(v)) }
pub fn cast_i64_to_i128(v: i64) -> Result<i128, CoreError> { Ok(i128::from(v)) }
pub fn cast_u64_to_i128(v: u64) -> Result<i128, CoreError> { Ok(i128::from(v)) }
pub fn cast_i128_to_i64(v: i128) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_i128_to_safe(v: i128) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow).and_then(check_safe_int) }
pub fn cast_i128_to_u64(v: i128) -> Result<u64, CoreError> { u64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_safe_to_u128(v: i64) -> Result<u128, CoreError> { u128::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_i64_to_u128(v: i64) -> Result<u128, CoreError> { u128::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u64_to_u128(v: u64) -> Result<u128, CoreError> { Ok(u128::from(v)) }
pub fn cast_i128_to_u128(v: i128) -> Result<u128, CoreError> { u128::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u128_to_i128(v: u128) -> Result<i128, CoreError> { i128::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u128_to_i64(v: u128) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u128_to_u64(v: u128) -> Result<u64, CoreError> { u64::try_from(v).map_err(|_| CoreError::Overflow) }
pub fn cast_u128_to_safe(v: u128) -> Result<i64, CoreError> { i64::try_from(v).map_err(|_| CoreError::Overflow).and_then(check_safe_int) }

pub fn list_nth<T: Clone>(xs: &[T], i: i64) -> Result<T, CoreError> {
    if i < 0 { return Err(CoreError::IndexOutOfBounds); }
    let idx = usize::try_from(i).map_err(|_| CoreError::IndexOutOfBounds)?;
    xs.get(idx).cloned().ok_or(CoreError::IndexOutOfBounds)
}

pub fn list_nth_or<T: Clone>(xs: &[T], i: i64, otherwise: T) -> T {
    list_nth(xs, i).unwrap_or(otherwise)
}

pub fn list_tail<T: Clone>(xs: &[T]) -> Vec<T> {
    xs.get(1..).map(|s| s.to_vec()).unwrap_or_default()
}

pub fn list_remove_at<T: Clone>(xs: &[T], i: i64) -> Vec<T> {
    if i < 0 { return xs.to_vec(); }
    let Ok(idx) = usize::try_from(i) else { return xs.to_vec(); };
    if idx >= xs.len() { return xs.to_vec(); }
    let mut out = Vec::with_capacity(xs.len().saturating_sub(1));
    if let Some(left) = xs.get(..idx) { out.extend_from_slice(left); }
    if let Some(right) = xs.get(idx + 1..) { out.extend_from_slice(right); }
    out
}

pub fn map_get<K: Ord, V: Clone>(m: &BTreeMap<K, V>, k: &K) -> Result<V, CoreError> {
    m.get(k).cloned().ok_or(CoreError::MissingKey)
}

pub fn is_canonical_decimal(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() { return false; }
    if bytes == b"0" { return true; }
    let digits = if bytes[0] == b'-' { &bytes[1..] } else { bytes };
    if digits.is_empty() { return false; }
    if !(b'1'..=b'9').contains(&digits[0]) { return false; }
    digits[1..].iter().all(|b| b.is_ascii_digit())
}

pub trait DecimalInt: Sized {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError>;
    fn to_canonical_decimal(&self) -> String;
}

impl DecimalInt for i64 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}
impl DecimalInt for u64 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) || s.starts_with('-') { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}
impl DecimalInt for i128 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}
impl DecimalInt for u128 {
    fn from_canonical_decimal(s: &str) -> Result<Self, CoreError> {
        if !is_canonical_decimal(s) || s.starts_with('-') { return Err(CoreError::InvalidInput); }
        s.parse::<Self>().map_err(|_| CoreError::Overflow)
    }
    fn to_canonical_decimal(&self) -> String { alloc::format!("{}", self) }
}

pub mod serde_safe_int {
    use super::{check_safe_int, SAFE_INT_MAX, SAFE_INT_MIN};
    use core::fmt;
    use serde::de::{self, Deserializer, Visitor};
    use serde::ser::{Error as SerError, Serializer};

    pub fn serialize<S: Serializer>(value: &i64, serializer: S) -> Result<S::Ok, S::Error> {
        if !(SAFE_INT_MIN..=SAFE_INT_MAX).contains(value) {
            return Err(S::Error::custom("SafeInt value out of ±(2^53 - 1) range"));
        }
        serializer.serialize_i64(*value)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
        struct SafeIntVisitor;
        impl<'de> Visitor<'de> for SafeIntVisitor {
            type Value = i64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a SafeInt integer within ±(2^53 - 1)")
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<i64, E> {
                check_safe_int(v).map_err(|_| E::custom("integer out of SafeInt bounds ±(2^53 - 1)"))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<i64, E> {
                let n = i64::try_from(v).map_err(|_| E::custom("integer out of SafeInt bounds ±(2^53 - 1)"))?;
                check_safe_int(n).map_err(|_| E::custom("integer out of SafeInt bounds ±(2^53 - 1)"))
            }
        }
        deserializer.deserialize_any(SafeIntVisitor)
    }
}

pub mod serde_decimal_str {
    use super::DecimalInt;
    use core::fmt;
    use core::marker::PhantomData;
    use serde::de::{self, Deserializer, Visitor};
    use serde::ser::Serializer;

    pub fn serialize<T: DecimalInt, S: Serializer>(value: &T, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&value.to_canonical_decimal())
    }

    pub fn deserialize<'de, T: DecimalInt, D: Deserializer<'de>>(deserializer: D) -> Result<T, D::Error> {
        struct DecVisitor<T>(PhantomData<T>);
        impl<'de, T: DecimalInt> Visitor<'de> for DecVisitor<T> {
            type Value = T;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a canonical base-10 decimal integer string")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<T, E> {
                T::from_canonical_decimal(v).map_err(|_| E::custom("invalid or out-of-range canonical decimal string"))
            }
        }
        deserializer.deserialize_str(DecVisitor(PhantomData))
    }
}

pub trait WireCodec {
    type Target;
    fn serialize<S: Serializer>(val: &Self::Target, s: S) -> Result<S::Ok, S::Error>;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Self::Target, D::Error>;
}

pub trait WireDeCodec {
    type Target;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Self::Target, D::Error>;
}

pub trait WireKeyCodec {
    type Key: Ord;
    fn to_key(k: &Self::Key) -> Result<String, CoreError>;
    fn from_key(s: &str) -> Result<Self::Key, CoreError>;
}

pub fn wire_ser<C: WireCodec, S: Serializer>(val: &C::Target, s: S) -> Result<S::Ok, S::Error> {
    C::serialize(val, s)
}

pub fn wire_de<'de, C: WireDeCodec, D: Deserializer<'de>>(d: D) -> Result<C::Target, D::Error> {
    C::deserialize(d)
}

#[cfg(feature = "json")]
pub fn wire_to_value<C: WireCodec>(val: &C::Target) -> Result<serde_json::Value, serde_json::Error> {
    serde_json::to_value(SerWrap::<C>(val, PhantomData))
}

#[cfg(feature = "json")]
pub fn wire_to_string<C: WireCodec>(val: &C::Target) -> Result<String, serde_json::Error> {
    serde_json::to_string(&SerWrap::<C>(val, PhantomData))
}

pub struct WSafeInt;
impl WireCodec for WSafeInt {
    type Target = i64;
    fn serialize<S: Serializer>(val: &i64, s: S) -> Result<S::Ok, S::Error> { serde_safe_int::serialize(val, s) }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> { serde_safe_int::deserialize(d) }
}
impl WireDeCodec for WSafeInt {
    type Target = i64;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<i64, D::Error> { serde_safe_int::deserialize(d) }
}

pub struct WDec<T>(PhantomData<T>);
impl<T: DecimalInt> WireCodec for WDec<T> {
    type Target = T;
    fn serialize<S: Serializer>(val: &T, s: S) -> Result<S::Ok, S::Error> { serde_decimal_str::serialize(val, s) }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> { serde_decimal_str::deserialize(d) }
}
impl<T: DecimalInt> WireDeCodec for WDec<T> {
    type Target = T;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> { serde_decimal_str::deserialize(d) }
}

pub struct WPass<T>(PhantomData<T>);
impl<T: Serialize + for<'de> Deserialize<'de>> WireCodec for WPass<T> {
    type Target = T;
    fn serialize<S: Serializer>(val: &T, s: S) -> Result<S::Ok, S::Error> { val.serialize(s) }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> { T::deserialize(d) }
}
impl<T: for<'de> Deserialize<'de>> WireDeCodec for WPass<T> {
    type Target = T;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<T, D::Error> { T::deserialize(d) }
}

struct SerWrap<'a, C: WireCodec>(&'a C::Target, PhantomData<C>);
impl<C: WireCodec> Serialize for SerWrap<'_, C> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> { C::serialize(self.0, s) }
}

struct DeWrap<C: WireDeCodec>(C::Target, PhantomData<C>);
impl<'de, C: WireDeCodec> Deserialize<'de> for DeWrap<C> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> { Ok(Self(C::deserialize(d)?, PhantomData)) }
}

pub struct WVec<E>(PhantomData<E>);
impl<E: WireCodec> WireCodec for WVec<E> {
    type Target = Vec<E::Target>;
    fn serialize<S: Serializer>(val: &Vec<E::Target>, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(val.len()))?;
        for item in val { seq.serialize_element(&SerWrap::<E>(item, PhantomData))?; }
        seq.end()
    }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<E::Target>, D::Error> {
        struct VecVisitor<E>(PhantomData<E>);
        impl<'de, E: WireCodec> Visitor<'de> for VecVisitor<E> {
            type Value = Vec<E::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON array") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<E::Target>, A::Error> {
                let mut out = Vec::new();
                while let Some(elem) = seq.next_element::<DeWrap<WPassOrCodec<E>>>()? {
                    out.push(elem.0);
                }
                Ok(out)
            }
        }
        d.deserialize_seq(VecVisitor::<E>(PhantomData))
    }
}

struct WPassOrCodec<E>(PhantomData<E>);
impl<E: WireCodec> WireDeCodec for WPassOrCodec<E> {
    type Target = E::Target;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<E::Target, D::Error> { E::deserialize(d) }
}

impl<E: WireDeCodec> WireDeCodec for WVec<E> {
    type Target = Vec<E::Target>;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<E::Target>, D::Error> {
        struct VecDeVisitor<E>(PhantomData<E>);
        impl<'de, E: WireDeCodec> Visitor<'de> for VecDeVisitor<E> {
            type Value = Vec<E::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON array") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<E::Target>, A::Error> {
                let mut out = Vec::new();
                while let Some(elem) = seq.next_element::<DeWrap<E>>()? {
                    out.push(elem.0);
                }
                Ok(out)
            }
        }
        d.deserialize_seq(VecDeVisitor::<E>(PhantomData))
    }
}

pub struct WSet<E>(PhantomData<E>);
impl<E: WireCodec> WireCodec for WSet<E> where E::Target: Ord {
    type Target = BTreeSet<E::Target>;
    fn serialize<S: Serializer>(val: &BTreeSet<E::Target>, s: S) -> Result<S::Ok, S::Error> {
        let mut seq = s.serialize_seq(Some(val.len()))?;
        for item in val { seq.serialize_element(&SerWrap::<E>(item, PhantomData))?; }
        seq.end()
    }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeSet<E::Target>, D::Error> {
        struct SetVisitor<E>(PhantomData<E>);
        impl<'de, E: WireCodec> Visitor<'de> for SetVisitor<E> where E::Target: Ord {
            type Value = BTreeSet<E::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON array of unique set elements") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<BTreeSet<E::Target>, A::Error> {
                let mut out = BTreeSet::new();
                while let Some(elem) = seq.next_element::<DeWrap<WPassOrCodec<E>>>()? {
                    if !out.insert(elem.0) { return Err(de::Error::custom("duplicate element in set")); }
                }
                Ok(out)
            }
        }
        d.deserialize_seq(SetVisitor::<E>(PhantomData))
    }
}
impl<E: WireDeCodec> WireDeCodec for WSet<E> where E::Target: Ord {
    type Target = BTreeSet<E::Target>;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeSet<E::Target>, D::Error> {
        struct SetDeVisitor<E>(PhantomData<E>);
        impl<'de, E: WireDeCodec> Visitor<'de> for SetDeVisitor<E> where E::Target: Ord {
            type Value = BTreeSet<E::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON array of unique set elements") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<BTreeSet<E::Target>, A::Error> {
                let mut out = BTreeSet::new();
                while let Some(elem) = seq.next_element::<DeWrap<E>>()? {
                    if !out.insert(elem.0) { return Err(de::Error::custom("duplicate element in set")); }
                }
                Ok(out)
            }
        }
        d.deserialize_seq(SetDeVisitor::<E>(PhantomData))
    }
}

pub struct WStrKey;
impl WireKeyCodec for WStrKey {
    type Key = String;
    fn to_key(k: &String) -> Result<String, CoreError> { Ok(k.clone()) }
    fn from_key(s: &str) -> Result<String, CoreError> { Ok(String::from(s)) }
}

pub struct WSafeIntKey;
impl WireKeyCodec for WSafeIntKey {
    type Key = i64;
    fn to_key(k: &i64) -> Result<String, CoreError> {
        check_safe_int(*k)?;
        Ok(alloc::format!("{}", k))
    }
    fn from_key(s: &str) -> Result<i64, CoreError> {
        let n = i64::from_canonical_decimal(s)?;
        check_safe_int(n)
    }
}

pub struct WDecKey<T>(PhantomData<T>);
impl<T: DecimalInt + Ord> WireKeyCodec for WDecKey<T> {
    type Key = T;
    fn to_key(k: &T) -> Result<String, CoreError> { Ok(k.to_canonical_decimal()) }
    fn from_key(s: &str) -> Result<T, CoreError> { T::from_canonical_decimal(s) }
}

pub struct WEnumKey<T>(PhantomData<T>);
impl<T: Ord + Serialize + for<'de> Deserialize<'de>> WireKeyCodec for WEnumKey<T> {
    type Key = T;
    fn to_key(k: &T) -> Result<String, CoreError> {
        let mut s = String::new();
        k.serialize(StrKeySerializer(&mut s)).map_err(|_| CoreError::InvalidInput)?;
        Ok(s)
    }
    fn from_key(s: &str) -> Result<T, CoreError> {
        T::deserialize(de::value::StrDeserializer::<de::value::Error>::new(s)).map_err(|_| CoreError::InvalidInput)
    }
}

struct StrKeySerializer<'a>(&'a mut String);
#[derive(Debug)]
struct StrKeyError;
impl fmt::Display for StrKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("key must serialize as string") }
}
impl core::error::Error for StrKeyError {}
impl serde::ser::Error for StrKeyError {
    fn custom<T: fmt::Display>(_msg: T) -> Self { Self }
}

impl Serializer for StrKeySerializer<'_> {
    type Ok = ();
    type Error = StrKeyError;
    type SerializeSeq = serde::ser::Impossible<(), StrKeyError>;
    type SerializeTuple = serde::ser::Impossible<(), StrKeyError>;
    type SerializeTupleStruct = serde::ser::Impossible<(), StrKeyError>;
    type SerializeTupleVariant = serde::ser::Impossible<(), StrKeyError>;
    type SerializeMap = serde::ser::Impossible<(), StrKeyError>;
    type SerializeStruct = serde::ser::Impossible<(), StrKeyError>;
    type SerializeStructVariant = serde::ser::Impossible<(), StrKeyError>;
    fn serialize_str(self, v: &str) -> Result<(), StrKeyError> { self.0.push_str(v); Ok(()) }
    fn serialize_unit_variant(self, _name: &'static str, _idx: u32, variant: &'static str) -> Result<(), StrKeyError> { self.0.push_str(variant); Ok(()) }
    fn serialize_bool(self, _: bool) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_i8(self, _: i8) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_i16(self, _: i16) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_i32(self, _: i32) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_i64(self, _: i64) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_u8(self, _: u8) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_u16(self, _: u16) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_u32(self, _: u32) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_u64(self, _: u64) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_f32(self, _: f32) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_f64(self, _: f64) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_char(self, _: char) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_bytes(self, _: &[u8]) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_none(self) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_some<T: ?Sized + Serialize>(self, _: &T) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_unit(self) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_unit_struct(self, _: &'static str) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_newtype_struct<T: ?Sized + Serialize>(self, _: &'static str, _: &T) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_newtype_variant<T: ?Sized + Serialize>(self, _: &'static str, _: u32, _: &'static str, _: &T) -> Result<(), StrKeyError> { Err(StrKeyError) }
    fn serialize_seq(self, _: Option<usize>) -> Result<Self::SerializeSeq, StrKeyError> { Err(StrKeyError) }
    fn serialize_tuple(self, _: usize) -> Result<Self::SerializeTuple, StrKeyError> { Err(StrKeyError) }
    fn serialize_tuple_struct(self, _: &'static str, _: usize) -> Result<Self::SerializeTupleStruct, StrKeyError> { Err(StrKeyError) }
    fn serialize_tuple_variant(self, _: &'static str, _: u32, _: &'static str, _: usize) -> Result<Self::SerializeTupleVariant, StrKeyError> { Err(StrKeyError) }
    fn serialize_map(self, _: Option<usize>) -> Result<Self::SerializeMap, StrKeyError> { Err(StrKeyError) }
    fn serialize_struct(self, _: &'static str, _: usize) -> Result<Self::SerializeStruct, StrKeyError> { Err(StrKeyError) }
    fn serialize_struct_variant(self, _: &'static str, _: u32, _: &'static str, _: usize) -> Result<Self::SerializeStructVariant, StrKeyError> { Err(StrKeyError) }
}

pub struct WMap<K, V>(PhantomData<(K, V)>);
impl<K: WireKeyCodec, V: WireCodec> WireCodec for WMap<K, V> {
    type Target = BTreeMap<K::Key, V::Target>;
    fn serialize<S: Serializer>(val: &BTreeMap<K::Key, V::Target>, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(val.len()))?;
        for (k, v) in val {
            let ks = K::to_key(k).map_err(serde::ser::Error::custom)?;
            map.serialize_entry(&ks, &SerWrap::<V>(v, PhantomData))?;
        }
        map.end()
    }
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeMap<K::Key, V::Target>, D::Error> {
        struct MapVisitor<K, V>(PhantomData<(K, V)>);
        impl<'de, K: WireKeyCodec, V: WireCodec> Visitor<'de> for MapVisitor<K, V> {
            type Value = BTreeMap<K::Key, V::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON object map") }
            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<BTreeMap<K::Key, V::Target>, A::Error> {
                let mut out = BTreeMap::new();
                while let Some((ks, v)) = access.next_entry::<String, DeWrap<WPassOrCodec<V>>>()? {
                    let k = K::from_key(&ks).map_err(|_| de::Error::custom("invalid map key"))?;
                    out.insert(k, v.0);
                }
                Ok(out)
            }
        }
        d.deserialize_map(MapVisitor::<K, V>(PhantomData))
    }
}
impl<K: WireKeyCodec, V: WireDeCodec> WireDeCodec for WMap<K, V> {
    type Target = BTreeMap<K::Key, V::Target>;
    fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeMap<K::Key, V::Target>, D::Error> {
        struct MapDeVisitor<K, V>(PhantomData<(K, V)>);
        impl<'de, K: WireKeyCodec, V: WireDeCodec> Visitor<'de> for MapDeVisitor<K, V> {
            type Value = BTreeMap<K::Key, V::Target>;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { f.write_str("a JSON object map") }
            fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<BTreeMap<K::Key, V::Target>, A::Error> {
                let mut out = BTreeMap::new();
                while let Some((ks, v)) = access.next_entry::<String, DeWrap<V>>()? {
                    let k = K::from_key(&ks).map_err(|_| de::Error::custom("invalid map key"))?;
                    out.insert(k, v.0);
                }
                Ok(out)
            }
        }
        d.deserialize_map(MapDeVisitor::<K, V>(PhantomData))
    }
}

#[cfg(feature = "std")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MachineError<StoreErr = core::convert::Infallible> {
    Rejected,
    NotAnEvent,
    NotAState,
    NotASender,
    NotAdmitted,
    Poisoned,
    SecretStateNotPersistable,
    Serialize(String),
    Store(StoreErr),
}

#[cfg(feature = "std")]
impl<StoreErr: fmt::Display> fmt::Display for MachineError<StoreErr> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected => f.write_str("event rejected by transition guard"),
            Self::NotAnEvent => f.write_str("payload is not a valid event"),
            Self::NotAState => f.write_str("stored payload is not a valid state"),
            Self::NotASender => f.write_str("payload is not a valid sender"),
            Self::NotAdmitted => f.write_str("sender role is not admitted for this event"),
            Self::Poisoned => f.write_str("machine lock was poisoned"),
            Self::SecretStateNotPersistable => f.write_str("state contains Secret values and cannot be persisted to a store"),
            Self::Serialize(err) => write!(f, "failed to serialize state: {}", err),
            Self::Store(err) => write!(f, "store error: {}", err),
        }
    }
}

#[cfg(feature = "std")]
impl<StoreErr: fmt::Debug + fmt::Display> core::error::Error for MachineError<StoreErr> {}

#[cfg(feature = "std")]
pub trait MachineStore {
    type Error: fmt::Debug + fmt::Display;
    fn load(&self, key: &str) -> Result<Option<String>, Self::Error>;
    fn save(&self, key: &str, value: &str) -> Result<(), Self::Error>;
    fn load_checked(&self, key: &str) -> Result<Option<String>, MachineError<Self::Error>> {
        self.load(key).map_err(MachineError::Store)
    }
    fn save_checked(&self, key: &str, value: &str) -> Result<(), MachineError<Self::Error>> {
        self.save(key, value).map_err(MachineError::Store)
    }
}

#[cfg(feature = "std")]
#[derive(Debug, Default)]
pub struct MemoryStore {
    entries: std::sync::Mutex<BTreeMap<String, String>>,
}

#[cfg(feature = "std")]
impl MemoryStore {
    pub fn new() -> Self { Self::default() }
    pub fn try_load(&self, key: &str) -> Result<Option<String>, MachineError> {
        let map = self.entries.lock().map_err(|_| MachineError::Poisoned)?;
        Ok(map.get(key).cloned())
    }
    pub fn try_save(&self, key: &str, value: &str) -> Result<(), MachineError> {
        let mut map = self.entries.lock().map_err(|_| MachineError::Poisoned)?;
        map.insert(String::from(key), String::from(value));
        Ok(())
    }
}

#[cfg(feature = "std")]
impl MachineStore for MemoryStore {
    type Error = core::convert::Infallible;
    fn load(&self, key: &str) -> Result<Option<String>, Self::Error> {
        let map = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(map.get(key).cloned())
    }
    fn save(&self, key: &str, value: &str) -> Result<(), Self::Error> {
        let mut map = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        map.insert(String::from(key), String::from(value));
        Ok(())
    }
    fn load_checked(&self, key: &str) -> Result<Option<String>, MachineError<Self::Error>> {
        self.try_load(key)
    }
    fn save_checked(&self, key: &str, value: &str) -> Result<(), MachineError<Self::Error>> {
        self.try_save(key, value)
    }
}

#[cfg(feature = "std")]
#[derive(Debug, Clone)]
pub struct JsonFileStore {
    dir: std::path::PathBuf,
}

#[cfg(feature = "std")]
impl JsonFileStore {
    pub fn new(dir: impl Into<std::path::PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    fn path_for(&self, key: &str) -> std::path::PathBuf {
        let mut safe = String::with_capacity(key.len());
        for ch in key.chars() {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
                safe.push(ch);
            } else {
                safe.push('_');
            }
        }
        if safe.is_empty() || safe == "." || safe == ".." {
            safe = String::from("default");
        }
        self.dir.join(alloc::format!("{}.json", safe))
    }
}

#[cfg(feature = "std")]
impl MachineStore for JsonFileStore {
    type Error = std::io::Error;

    fn load(&self, key: &str) -> Result<Option<String>, Self::Error> {
        let target = self.path_for(key);
        match std::fs::read_to_string(&target) {
            Ok(contents) => Ok(Some(contents)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        }
    }

    fn save(&self, key: &str, value: &str) -> Result<(), Self::Error> {
        use std::io::Write;
        std::fs::create_dir_all(&self.dir)?;
        let target = self.path_for(key);
        static SEQ: core::sync::atomic::AtomicU64 = core::sync::atomic::AtomicU64::new(0);
        let n = SEQ.fetch_add(1, core::sync::atomic::Ordering::Relaxed);
        let tmp = self.dir.join(alloc::format!(".tmp.{}.{}.json", std::process::id(), n));
        {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(value.as_bytes())?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, &target)?;
        Ok(())
    }
}

#[cfg(feature = "tokio")]
pub trait AsyncMachineStore: Send + Sync {
    type Error: fmt::Debug + fmt::Display + Send + Sync + 'static;
    fn load(&self, key: &str) -> impl core::future::Future<Output = Result<Option<String>, Self::Error>> + Send;
    fn save(&self, key: &str, value: &str) -> impl core::future::Future<Output = Result<(), Self::Error>> + Send;
}

#[cfg(feature = "tokio")]
#[derive(Debug, Default)]
pub struct AsyncMemoryStore {
    entries: tokio::sync::Mutex<BTreeMap<String, String>>,
}

#[cfg(feature = "tokio")]
impl AsyncMemoryStore {
    pub fn new() -> Self { Self::default() }
}

#[cfg(feature = "tokio")]
impl AsyncMachineStore for AsyncMemoryStore {
    type Error = core::convert::Infallible;
    async fn load(&self, key: &str) -> Result<Option<String>, Self::Error> {
        let map = self.entries.lock().await;
        Ok(map.get(key).cloned())
    }
    async fn save(&self, key: &str, value: &str) -> Result<(), Self::Error> {
        let mut map = self.entries.lock().await;
        map.insert(String::from(key), String::from(value));
        Ok(())
    }
}

#[cfg(feature = "tokio")]
impl AsyncMachineStore for JsonFileStore {
    type Error = std::io::Error;
    async fn load(&self, key: &str) -> Result<Option<String>, Self::Error> {
        <Self as MachineStore>::load(self, key)
    }
    async fn save(&self, key: &str, value: &str) -> Result<(), Self::Error> {
        <Self as MachineStore>::save(self, key, value)
    }
}
`;

function emitMachineRs(usesRuint: boolean): string {
  return usesRuint ? `${MACHINE_BASE_RS}${MACHINE_RUINT_RS}\n` : MACHINE_BASE_RS;
}

const CONFORMANCE_RS = `// GENERATED by vibestack. Do not edit.
#![allow(dead_code, clippy::too_many_lines)]

use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;
use std::io::{self, BufRead, Write};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DriverOutcome {
    Applied,
    Refused { code: String, reason: String },
}

impl DriverOutcome {
    pub fn accepted() -> Self {
        Self::Applied
    }

    pub fn refused(code: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::Refused {
            code: code.into(),
            reason: reason.into(),
        }
    }

    pub fn is_applied(&self) -> bool {
        matches!(self, Self::Applied)
    }

    pub fn as_wire_str(&self) -> &'static str {
        match self {
            Self::Applied => "accepted",
            Self::Refused { .. } => "refused",
        }
    }
}

#[derive(Debug, Clone)]
pub struct StepResult {
    pub state: serde_json::Value,
    pub outcome: DriverOutcome,
    pub out: Option<serde_json::Value>,
    pub receipts: Option<Vec<serde_json::Value>>,
}

impl StepResult {
    pub fn applied(state: serde_json::Value) -> Self {
        Self {
            state,
            outcome: DriverOutcome::Applied,
            out: None,
            receipts: None,
        }
    }

    pub fn refused(
        state: serde_json::Value,
        code: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            state,
            outcome: DriverOutcome::refused(code, reason),
            out: None,
            receipts: None,
        }
    }

    pub fn with_out(mut self, out: serde_json::Value) -> Self {
        self.out = Some(out);
        self
    }

    pub fn with_receipts(mut self, receipts: Vec<serde_json::Value>) -> Self {
        self.receipts = Some(receipts);
        self
    }
}

#[derive(Debug, Clone)]
pub struct TypedStepResult<St, Out = ()> {
    pub state: St,
    pub outcome: DriverOutcome,
    pub out: Option<Out>,
    pub receipts: Option<Vec<serde_json::Value>>,
}

impl<St, Out> TypedStepResult<St, Out> {
    pub fn applied(state: St) -> Self {
        Self {
            state,
            outcome: DriverOutcome::Applied,
            out: None,
            receipts: None,
        }
    }

    pub fn refused(
        state: St,
        code: impl Into<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            state,
            outcome: DriverOutcome::refused(code, reason),
            out: None,
            receipts: None,
        }
    }

    pub fn with_out(mut self, out: Out) -> Self {
        self.out = Some(out);
        self
    }

    pub fn with_receipts(mut self, receipts: Vec<serde_json::Value>) -> Self {
        self.receipts = Some(receipts);
        self
    }

    pub fn with_filed_receipts<Eff: serde::Serialize, Ev: serde::Serialize>(
        mut self,
        receipts: &[crate::_machine::FiledReceipt<Eff, Ev>],
    ) -> Result<Self, serde_json::Error> {
        let mut encoded = Vec::with_capacity(receipts.len());
        for receipt in receipts {
            encoded.push(serde_json::to_value(receipt)?);
        }
        self.receipts = Some(encoded);
        Ok(self)
    }
}

#[derive(serde::Serialize)]
struct WireResponse<'a> {
    state: &'a serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    out: Option<&'a serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    receipts: Option<&'a [serde_json::Value]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<&'static str>,
}

enum ParsedRequest {
    Init { keys: Option<Vec<String>> },
    Step { key: String, event: serde_json::Value, by: Option<serde_json::Value> },
    Raw { key: String, raw: serde_json::Value, by: Option<serde_json::Value> },
    Close,
}

fn parse_request_line(line: &str) -> io::Result<ParsedRequest> {
    let value: serde_json::Value = serde_json::from_str(line)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    let Some(obj) = value.as_object() else {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "driver request must be a JSON object"));
    };
    let op = obj.get("op").and_then(|v| v.as_str());
    if op == Some("close") || obj.get("close").and_then(|v| v.as_bool()) == Some(true) {
        return Ok(ParsedRequest::Close);
    }
    if obj.is_empty()
        || op == Some("init")
        || op == Some("reset")
        || obj.get("reset").and_then(|v| v.as_bool()) == Some(true)
    {
        let keys = obj.get("keys").and_then(|v| v.as_array()).map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(String::from))
                .collect::<Vec<_>>()
        });
        return Ok(ParsedRequest::Init { keys });
    }
    let key = obj
        .get("key")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(|| String::from("default"));
    let by = obj.get("by").cloned();
    if let Some(raw) = obj.get("raw") {
        return Ok(ParsedRequest::Raw { key, raw: raw.clone(), by });
    }
    if let Some(event) = obj.get("event") {
        return Ok(ParsedRequest::Step { key, event: event.clone(), by });
    }
    Err(io::Error::new(io::ErrorKind::InvalidData, "unrecognized JSONL v2 conformance request"))
}

fn format_init_response(state: &serde_json::Value) -> io::Result<String> {
    let resp = WireResponse {
        state,
        out: None,
        receipts: None,
        outcome: None,
    };
    serde_json::to_string(&resp).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn format_step_response(res: &StepResult, fallback: &serde_json::Value) -> io::Result<String> {
    let state = if res.state.is_null() && !fallback.is_null() {
        fallback
    } else {
        &res.state
    };
    let resp = WireResponse {
        state,
        out: res.out.as_ref(),
        receipts: res.receipts.as_deref(),
        outcome: Some(res.outcome.as_wire_str()),
    };
    serde_json::to_string(&resp).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub trait ConformanceDriver {
    fn init(&mut self, keys: Option<&[String]>) -> serde_json::Value;

    fn step(
        &mut self,
        key: &str,
        event: serde_json::Value,
        by: Option<serde_json::Value>,
    ) -> StepResult;

    fn raw(
        &mut self,
        key: &str,
        raw: serde_json::Value,
        by: Option<serde_json::Value>,
    ) -> StepResult {
        let _ = (raw, by);
        let state = self.observe(key).unwrap_or(serde_json::Value::Null);
        StepResult::refused(state, "not_an_event", "malformed raw input")
    }

    fn observe(&mut self, _key: &str) -> Option<serde_json::Value> {
        None
    }

    fn close(&mut self) {}
}

pub fn run_jsonl_v2_io<D: ConformanceDriver, R: BufRead, W: Write>(
    driver: &mut D,
    reader: R,
    mut writer: W,
) -> io::Result<()> {
    let mut last_states: BTreeMap<String, serde_json::Value> = BTreeMap::new();
    for line_res in reader.lines() {
        let line = line_res?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match parse_request_line(trimmed)? {
            ParsedRequest::Close => {
                driver.close();
                break;
            }
            ParsedRequest::Init { keys } => {
                let state = driver.init(keys.as_deref());
                last_states.clear();
                last_states.insert(String::from("default"), state.clone());
                if let Some(ks) = &keys {
                    for k in ks {
                        last_states.insert(k.clone(), state.clone());
                    }
                }
                let encoded = format_init_response(&state)?;
                writeln!(writer, "{}", encoded)?;
                writer.flush()?;
            }
            ParsedRequest::Step { key, event, by } => {
                let fallback = last_states.get(&key).cloned().unwrap_or(serde_json::Value::Null);
                let res = driver.step(&key, event, by);
                if !res.state.is_null() {
                    last_states.insert(key, res.state.clone());
                }
                let encoded = format_step_response(&res, &fallback)?;
                writeln!(writer, "{}", encoded)?;
                writer.flush()?;
            }
            ParsedRequest::Raw { key, raw, by } => {
                let fallback = last_states.get(&key).cloned().unwrap_or(serde_json::Value::Null);
                let res = driver.raw(&key, raw, by);
                if !res.state.is_null() {
                    last_states.insert(key, res.state.clone());
                }
                let encoded = format_step_response(&res, &fallback)?;
                writeln!(writer, "{}", encoded)?;
                writer.flush()?;
            }
        }
    }
    Ok(())
}

pub fn run_jsonl_v2<D: ConformanceDriver>(driver: &mut D) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_jsonl_v2_io(driver, stdin.lock(), stdout.lock())
}

#[cfg(feature = "tokio")]
pub trait AsyncConformanceDriver: Send {
    fn init(
        &mut self,
        keys: Option<&[String]>,
    ) -> impl core::future::Future<Output = serde_json::Value> + Send;

    fn step(
        &mut self,
        key: &str,
        event: serde_json::Value,
        by: Option<serde_json::Value>,
    ) -> impl core::future::Future<Output = StepResult> + Send;

    fn raw(
        &mut self,
        key: &str,
        raw: serde_json::Value,
        by: Option<serde_json::Value>,
    ) -> impl core::future::Future<Output = StepResult> + Send {
        let _ = (raw, by);
        async move {
            let state = self.observe(key).await.unwrap_or(serde_json::Value::Null);
            StepResult::refused(state, "not_an_event", "malformed raw input")
        }
    }

    fn observe(
        &mut self,
        _key: &str,
    ) -> impl core::future::Future<Output = Option<serde_json::Value>> + Send {
        async { None }
    }

    fn close(&mut self) -> impl core::future::Future<Output = ()> + Send {
        async {}
    }
}

#[cfg(feature = "tokio")]
pub async fn run_jsonl_v2_async_io<D, R, W>(
    driver: &mut D,
    reader: R,
    mut writer: W,
) -> io::Result<()>
where
    D: AsyncConformanceDriver,
    R: tokio::io::AsyncBufRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let mut lines = reader.lines();
    let mut last_states: BTreeMap<String, serde_json::Value> = BTreeMap::new();
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match parse_request_line(trimmed)? {
            ParsedRequest::Close => {
                driver.close().await;
                break;
            }
            ParsedRequest::Init { keys } => {
                let state = driver.init(keys.as_deref()).await;
                last_states.clear();
                last_states.insert(String::from("default"), state.clone());
                if let Some(ks) = &keys {
                    for k in ks {
                        last_states.insert(k.clone(), state.clone());
                    }
                }
                let encoded = format_init_response(&state)?;
                writer.write_all(encoded.as_bytes()).await?;
                writer.write_all(b"\\n").await?;
                writer.flush().await?;
            }
            ParsedRequest::Step { key, event, by } => {
                let fallback = last_states.get(&key).cloned().unwrap_or(serde_json::Value::Null);
                let res = driver.step(&key, event, by).await;
                if !res.state.is_null() {
                    last_states.insert(key, res.state.clone());
                }
                let encoded = format_step_response(&res, &fallback)?;
                writer.write_all(encoded.as_bytes()).await?;
                writer.write_all(b"\\n").await?;
                writer.flush().await?;
            }
            ParsedRequest::Raw { key, raw, by } => {
                let fallback = last_states.get(&key).cloned().unwrap_or(serde_json::Value::Null);
                let res = driver.raw(&key, raw, by).await;
                if !res.state.is_null() {
                    last_states.insert(key, res.state.clone());
                }
                let encoded = format_step_response(&res, &fallback)?;
                writer.write_all(encoded.as_bytes()).await?;
                writer.write_all(b"\\n").await?;
                writer.flush().await?;
            }
        }
    }
    Ok(())
}

#[cfg(feature = "tokio")]
pub async fn run_jsonl_v2_async<D: AsyncConformanceDriver>(driver: &mut D) -> io::Result<()> {
    let reader = tokio::io::BufReader::new(tokio::io::stdin());
    let writer = tokio::io::stdout();
    run_jsonl_v2_async_io(driver, reader, writer).await
}
`;

function emitRustMachineAsyncBlock(cfg: {
  mPath: string;
  stateFull: string;
  stepRetFull: string;
  stateCanSer: boolean;
  hasOpaques: boolean;
  hasSender: boolean;
  senderParam: string;
  senderPass: string;
  opaquePass: string;
  nextStateExpr: string;
  openAsyncBlock: readonly string[];
  persistAsyncBlock: readonly string[];
  typedMethods: readonly string[];
}): string[] {
  const { mPath, stateFull, stepRetFull, stateCanSer, hasOpaques, hasSender, senderParam, senderPass, opaquePass, nextStateExpr, openAsyncBlock, persistAsyncBlock, typedMethods } = cfg;
  const asyncGenDecl = hasOpaques
    ? `<O: ${mPath}::Opaque + Send + Sync, S: AsyncMachineStore = AsyncMemoryStore>`
    : `<S: AsyncMachineStore = AsyncMemoryStore>`;
  const asyncGenImpl = hasOpaques
    ? `<O: ${mPath}::Opaque + Send + Sync, S: AsyncMachineStore>`
    : `<S: AsyncMachineStore>`;
  const asyncTypeArgs = hasOpaques ? `<O, S>` : `<S>`;

  const withStoreAsyncBlock = stateCanSer
    ? [
        `    pub fn with_store(store: S, key: impl Into<String>${hasOpaques ? ", opaque: O" : ""}) -> Self {`,
        `        let (events, _) = tokio::sync::broadcast::channel(64);`,
        `        Self { state: tokio::sync::Mutex::new(${mPath}::initial()), store, key: key.into(), events${hasOpaques ? ", opaque" : ""} }`,
        `    }`,
      ]
    : [
        `    pub fn with_store(_store: S, _key: impl Into<String>${hasOpaques ? ", _opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        Err(MachineError::SecretStateNotPersistable)`,
        `    }`,
      ];

  return [
    `#[cfg(feature = "tokio")]`,
    `pub struct AsyncMachine${asyncGenDecl} {`,
    `    state: tokio::sync::Mutex<${stateFull}>,`,
    `    store: S,`,
    `    key: String,`,
    `    events: tokio::sync::broadcast::Sender<${stateFull}>,`,
    ...(hasOpaques ? [`    opaque: O,`] : []),
    `}`,
    ``,
    ...(!hasOpaques
      ? [
          `#[cfg(feature = "tokio")]`,
          `impl Default for AsyncMachine<AsyncMemoryStore> {`,
          `    fn default() -> Self { Self::new() }`,
          `}`,
          ``,
          `#[cfg(feature = "tokio")]`,
          `impl AsyncMachine<AsyncMemoryStore> {`,
          `    pub fn new() -> Self {`,
          `        let (events, _) = tokio::sync::broadcast::channel(64);`,
          `        Self { state: tokio::sync::Mutex::new(${mPath}::initial()), store: AsyncMemoryStore::new(), key: String::from("default"), events }`,
          `    }`,
          `}`,
        ]
      : [
          `#[cfg(feature = "tokio")]`,
          `impl<O: ${mPath}::Opaque + Send + Sync> AsyncMachine<O, AsyncMemoryStore> {`,
          `    pub fn new(opaque: O) -> Self {`,
          `        let (events, _) = tokio::sync::broadcast::channel(64);`,
          `        Self { state: tokio::sync::Mutex::new(${mPath}::initial()), store: AsyncMemoryStore::new(), key: String::from("default"), events, opaque }`,
          `    }`,
          `}`,
        ]),
    ``,
    `#[cfg(feature = "tokio")]`,
    `impl${asyncGenImpl} AsyncMachine${asyncTypeArgs} {`,
    ...withStoreAsyncBlock,
    ...openAsyncBlock,
    ...persistAsyncBlock,
    `    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<${stateFull}> { self.events.subscribe() }`,
    `    pub async fn get(&self) -> Result<${stateFull}, MachineError<S::Error>> { Ok(self.state.lock().await.clone()) }`,
    `    pub async fn can(&self, event: &${mPath}::Event${senderParam}) -> Result<bool, MachineError<S::Error>> {`,
    `        let guard = self.state.lock().await;`,
    `        Ok(${mPath}::enabled(&guard, event${senderPass}${opaquePass}))`,
    `    }`,
    `    pub async fn send_accepted(&self, event: &${mPath}::Event${senderParam}) -> AcceptedResult<S::Error> {`,
    `        let mut guard = self.state.lock().await;`,
    `        let (next, accepted) = ${mPath}::accept(&guard, event${hasSender ? ", sender" : ""}${opaquePass}).map_err(|_| MachineError::Rejected)?;`,
    `        let next_state = ${nextStateExpr};`,
    `        self.persist_state(&next_state).await?;`,
    `        if self.events.receiver_count() > 0 {`,
    `            let _ = self.events.send(next_state.clone());`,
    `        }`,
    `        *guard = next_state;`,
    `        Ok((next, accepted))`,
    `    }`,
    `    pub async fn send(&self, event: &${mPath}::Event${senderParam}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
    `        self.send_accepted(event${hasSender ? ", sender" : ""}).await.map(|(next, _)| next)`,
    `    }`,
    `    #[cfg(feature = "json")]`,
    `    pub async fn receive_accepted(&self, raw: &serde_json::Value${senderParam}) -> AcceptedResult<S::Error> {`,
    `        let event = ${mPath}::parse_event(raw).ok_or(MachineError::NotAnEvent)?;`,
    `        self.send_accepted(&event${hasSender ? ", sender" : ""}).await`,
    `    }`,
    `    #[cfg(feature = "json")]`,
    `    pub async fn receive(&self, raw: &serde_json::Value${senderParam}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
    `        self.receive_accepted(raw${hasSender ? ", sender" : ""}).await.map(|(next, _)| next)`,
    `    }`,
    ...typedMethods,
    `}`,
  ];
}

function emitRustMachineTypedSendMethods(cfg: {
  roles: Roles;
  mPath: string;
  stepRetFull: string;
  hasSender: boolean;
  senderFull: string;
  admittedSteps: ReadonlySet<string>;
  qType: (t: Json) => string;
  isAsync: boolean;
}): string[] {
  const { roles, mPath, stepRetFull, hasSender, senderFull, admittedSteps, qType, isAsync } = cfg;
  const out: string[] = [];
  const kw = isAsync ? "pub async fn" : "pub fn";
  const awaitSuffix = isAsync ? ".await" : "";
  for (const t of roles.transitions) {
    const baseName = rustIdent(t.name).replace(/^r#/, "");
    const fnName = `send_${baseName}`;
    const accFnName = `send_${baseName}_accepted`;
    const vName = toPascalCase(t.name);
    const carried = t.params.filter((p) => p.name !== SENDER);
    const paramDecls = carried.map((p) => `${rustIdent(p.name)}: ${qType(p.type)}`);
    const paramNames = carried.map((p) => rustIdent(p.name));
    const eventConstruct = carried.length
      ? `${mPath}::Event::${vName} { ${paramNames.join(", ")} }`
      : `${mPath}::Event::${vName}`;
    const usesAdmits = Boolean(roles.admits && t.params.some((p) => p.name === SENDER) && admittedSteps.has(t.name));
    if (usesAdmits) {
      const args = [`sender: &crate::_machine::TypedSender<${senderFull}, R>`, ...paramDecls].join(", ");
      const pass = ["sender", ...paramNames].join(", ");
      out.push(
        `    ${kw} ${accFnName}<R: crate::_machine::AdmittedBy<${mPath}::event_markers::${vName}>>(&self, ${args}) -> AcceptedResult<S::Error> {`,
        `        let event = ${eventConstruct};`,
        `        self.send_accepted(&event, sender.sender())${awaitSuffix}`,
        `    }`,
        `    ${kw} ${fnName}<R: crate::_machine::AdmittedBy<${mPath}::event_markers::${vName}>>(&self, ${args}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
        `        self.${accFnName}(${pass})${awaitSuffix}.map(|(next, _)| next)`,
        `    }`,
      );
    } else if (hasSender) {
      const args = [`sender: &crate::_machine::Sender<${senderFull}>`, ...paramDecls].join(", ");
      const pass = ["sender", ...paramNames].join(", ");
      out.push(
        `    ${kw} ${accFnName}(&self, ${args}) -> AcceptedResult<S::Error> {`,
        `        let event = ${eventConstruct};`,
        `        self.send_accepted(&event, sender)${awaitSuffix}`,
        `    }`,
        `    ${kw} ${fnName}(&self, ${args}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
        `        self.${accFnName}(${pass})${awaitSuffix}.map(|(next, _)| next)`,
        `    }`,
      );
    } else {
      const args = paramDecls.join(", ");
      const pass = paramNames.join(", ");
      out.push(
        `    ${kw} ${accFnName}(&self${args ? `, ${args}` : ""}) -> AcceptedResult<S::Error> {`,
        `        let event = ${eventConstruct};`,
        `        self.send_accepted(&event)${awaitSuffix}`,
        `    }`,
        `    ${kw} ${fnName}(&self${args ? `, ${args}` : ""}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
        `        self.${accFnName}(${pass})${awaitSuffix}.map(|(next, _)| next)`,
        `    }`,
      );
    }
  }
  return out;
}

function emitMachineWrapperRs(model: Model, usesRuint: boolean, stateCanSer: boolean): string {
  const ir = model.ir;
  const env = buildModuleEnv(ir, false, usesRuint);
  const roles = ir.roles;
  const modName = rustModName(model.name);
  const stateType = stateTypeOf(env, roles);
  const qualifyLocal = (ty: string): string => {
    if (ty.startsWith("crate::") || ty.startsWith("alloc::") || ty.startsWith("ruint::") || ty.startsWith("core::")) return ty;
    if (["i64", "u64", "i128", "u128", "bool", "()"].includes(ty)) return ty;
    return `super::${modName}::${ty}`;
  };
  const qType = (t: Json): string => {
    const resolved = ir.types.resolve(t);
    if (resolved.kind === "list") return `alloc::vec::Vec<${qType(resolved.elem)}>`;
    if (resolved.kind === "set") return `alloc::collections::BTreeSet<${qType(ir.types.setElem(resolved))}>`;
    if (resolved.kind === "fun") return `alloc::collections::BTreeMap<${qType(resolved.arg)}, ${qType(resolved.res)}>`;
    return qualifyLocal(env.rustType(t));
  };
  const stateFull = qType(stateType);
  const stepRetFull = roles.output ? qType(roles.output.type) : stateFull;
  const hasSender = Boolean(roles.sender);
  const senderFull = roles.sender ? qType(roles.sender) : "";
  const senderCopy = roles.sender ? env.isCopy(roles.sender) : true;
  const hasOpaques = roles.opaques.length > 0;
  const senderParam = hasSender ? `, sender: &crate::_machine::Sender<${senderFull}>` : "";
  const senderPass = hasSender ? (senderCopy ? ", *sender.role()" : ", sender.role()") : "";
  const opaquePass = hasOpaques ? ", &self.opaque" : "";
  const invNeedsOpaque = roles.always.some((a) => env.opaqueCallers.has(a));
  const admittedSteps = new Set(roles.admits?.steps.map((s) => s.name) ?? []);
  const mPath = `super::${modName}`;
  const syncGenDecl = hasOpaques ? `<O: ${mPath}::Opaque, S: MachineStore = MemoryStore>` : `<S: MachineStore = MemoryStore>`;
  const syncGenImpl = hasOpaques ? `<O: ${mPath}::Opaque, S: MachineStore>` : `<S: MachineStore>`;
  const syncTypeArgs = hasOpaques ? `<O, S>` : `<S>`;

  const emitTypedSendMethods = (isAsync: boolean): string[] =>
    emitRustMachineTypedSendMethods({ roles, mPath, stepRetFull, hasSender, senderFull, admittedSteps, qType, isAsync });

  const persistSyncBlock = stateCanSer
    ? [
        `    #[cfg(feature = "json")]`,
        `    fn persist_state(&self, state: &${stateFull}) -> Result<(), MachineError<S::Error>> {`,
        `        let encoded = ${mPath}::encode_state_str(state).map_err(|err| MachineError::Serialize(alloc::string::ToString::to_string(&err)))?;`,
        `        self.store.save_checked(&self.key, &encoded)`,
        `    }`,
        `    #[cfg(not(feature = "json"))]`,
        `    fn persist_state(&self, _state: &${stateFull}) -> Result<(), MachineError<S::Error>> { Ok(()) }`,
      ]
    : [`    fn persist_state(&self, _state: &${stateFull}) -> Result<(), MachineError<S::Error>> { Ok(()) }`];

  const persistAsyncBlock = stateCanSer
    ? [
        `    #[cfg(feature = "json")]`,
        `    async fn persist_state(&self, state: &${stateFull}) -> Result<(), MachineError<S::Error>> {`,
        `        let encoded = ${mPath}::encode_state_str(state).map_err(|err| MachineError::Serialize(alloc::string::ToString::to_string(&err)))?;`,
        `        self.store.save(&self.key, &encoded).await.map_err(MachineError::Store)`,
        `    }`,
        `    #[cfg(not(feature = "json"))]`,
        `    async fn persist_state(&self, _state: &${stateFull}) -> Result<(), MachineError<S::Error>> { Ok(()) }`,
      ]
    : [`    async fn persist_state(&self, _state: &${stateFull}) -> Result<(), MachineError<S::Error>> { Ok(()) }`];

  const withStoreSyncBlock = stateCanSer
    ? [
        `    pub fn with_store(store: S, key: impl Into<String>${hasOpaques ? ", opaque: O" : ""}) -> Self {`,
        `        Self {`,
        `            state: std::sync::Mutex::new(${mPath}::initial()),`,
        `            store,`,
        `            key: key.into(),`,
        `            listeners: std::sync::Mutex::new(alloc::vec::Vec::new()),`,
        `            next_listener_id: core::sync::atomic::AtomicU64::new(1),`,
        ...(hasOpaques ? [`            opaque,`] : []),
        `        }`,
        `    }`,
      ]
    : [
        `    pub fn with_store(_store: S, _key: impl Into<String>${hasOpaques ? ", _opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        Err(MachineError::SecretStateNotPersistable)`,
        `    }`,
      ];

  const openSyncBlock = stateCanSer
    ? [
        `    #[cfg(feature = "json")]`,
        `    pub fn open(store: S, key: impl Into<String>${hasOpaques ? ", opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        let key = key.into();`,
        `        let initial_state = match store.load_checked(&key)? {`,
        `            Some(raw) => ${mPath}::parse_state_str(&raw${invNeedsOpaque ? ", &opaque" : ""}).ok_or(MachineError::NotAState)?,`,
        `            None => ${mPath}::initial(),`,
        `        };`,
        `        Ok(Self {`,
        `            state: std::sync::Mutex::new(initial_state),`,
        `            store,`,
        `            key,`,
        `            listeners: std::sync::Mutex::new(alloc::vec::Vec::new()),`,
        `            next_listener_id: core::sync::atomic::AtomicU64::new(1),`,
        ...(hasOpaques ? [`            opaque,`] : []),
        `        })`,
        `    }`,
      ]
    : [
        `    #[cfg(feature = "json")]`,
        `    pub fn open(_store: S, _key: impl Into<String>${hasOpaques ? ", _opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        Err(MachineError::SecretStateNotPersistable)`,
        `    }`,
      ];

  const openAsyncBlock = stateCanSer
    ? [
        `    #[cfg(feature = "json")]`,
        `    pub async fn open(store: S, key: impl Into<String>${hasOpaques ? ", opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        let key = key.into();`,
        `        let initial_state = match store.load(&key).await.map_err(MachineError::Store)? {`,
        `            Some(raw) => ${mPath}::parse_state_str(&raw${invNeedsOpaque ? ", &opaque" : ""}).ok_or(MachineError::NotAState)?,`,
        `            None => ${mPath}::initial(),`,
        `        };`,
        `        let (events, _) = tokio::sync::broadcast::channel(64);`,
        `        Ok(Self { state: tokio::sync::Mutex::new(initial_state), store, key, events${hasOpaques ? ", opaque" : ""} })`,
        `    }`,
      ]
    : [
        `    #[cfg(feature = "json")]`,
        `    pub async fn open(_store: S, _key: impl Into<String>${hasOpaques ? ", _opaque: O" : ""}) -> Result<Self, MachineError<S::Error>> {`,
        `        Err(MachineError::SecretStateNotPersistable)`,
        `    }`,
      ];

  const nextStateExpr = roles.output ? "next.state.clone()" : "next.clone()";
  const asyncLines = emitRustMachineAsyncBlock({
    mPath, stateFull, stepRetFull, stateCanSer, hasOpaques, hasSender, senderParam, senderPass, opaquePass, nextStateExpr,
    openAsyncBlock, persistAsyncBlock, typedMethods: emitTypedSendMethods(true),
  });

  return [
    `// GENERATED from ${ir.source} by vibestack. Do not edit.`,
    `#![allow(dead_code, clippy::too_many_arguments, clippy::too_many_lines, clippy::clone_on_copy, clippy::type_complexity)]`,
    ``,
    `use alloc::boxed::Box;`,
    `use alloc::string::String;`,
    `use alloc::vec::Vec;`,
    ``,
    `pub use crate::_machine::{JsonFileStore, MachineError, MachineStore, MemoryStore};`,
    `#[cfg(feature = "tokio")]`,
    `pub use crate::_machine::{AsyncMachineStore, AsyncMemoryStore};`,
    ``,
    `pub type AcceptedStep = (${stepRetFull}, crate::_machine::Accepted<${mPath}::Spec, ${mPath}::Event>);`,
    `pub type AcceptedResult<StoreErr> = Result<AcceptedStep, MachineError<StoreErr>>;`,
    `type Listener = Box<dyn Fn(&${stateFull}) + Send + Sync>;`,
    ``,
    `pub struct Machine${syncGenDecl} {`,
    `    state: std::sync::Mutex<${stateFull}>,`,
    `    store: S,`,
    `    key: String,`,
    `    listeners: std::sync::Mutex<Vec<(u64, Listener)>>,`,
    `    next_listener_id: core::sync::atomic::AtomicU64,`,
    ...(hasOpaques ? [`    opaque: O,`] : []),
    `}`,
    ``,
    ...(!hasOpaques
      ? [
          `impl Default for Machine<MemoryStore> { fn default() -> Self { Self::new() } }`,
          `impl Machine<MemoryStore> {`,
          `    pub fn new() -> Self {`,
          `        Self {`,
          `            state: std::sync::Mutex::new(${mPath}::initial()),`,
          `            store: MemoryStore::new(),`,
          `            key: String::from("default"),`,
          `            listeners: std::sync::Mutex::new(Vec::new()),`,
          `            next_listener_id: core::sync::atomic::AtomicU64::new(1),`,
          `        }`,
          `    }`,
          `}`,
        ]
      : [
          `impl<O: ${mPath}::Opaque> Machine<O, MemoryStore> {`,
          `    pub fn new(opaque: O) -> Self {`,
          `        Self {`,
          `            state: std::sync::Mutex::new(${mPath}::initial()),`,
          `            store: MemoryStore::new(),`,
          `            key: String::from("default"),`,
          `            listeners: std::sync::Mutex::new(Vec::new()),`,
          `            next_listener_id: core::sync::atomic::AtomicU64::new(1),`,
          `            opaque,`,
          `        }`,
          `    }`,
          `}`,
        ]),
    ``,
    `impl${syncGenImpl} Machine${syncTypeArgs} {`,
    ...withStoreSyncBlock,
    ...openSyncBlock,
    ...persistSyncBlock,
    `    pub fn subscribe<F>(&self, listener: F) -> Result<u64, MachineError<S::Error>>`,
    `    where`,
    `        F: Fn(&${stateFull}) + Send + Sync + 'static,`,
    `    {`,
    `        let id = self.next_listener_id.fetch_add(1, core::sync::atomic::Ordering::Relaxed);`,
    `        let mut list = self.listeners.lock().map_err(|_| MachineError::Poisoned)?;`,
    `        list.push((id, Box::new(listener)));`,
    `        Ok(id)`,
    `    }`,
    `    pub fn unsubscribe(&self, id: u64) -> Result<bool, MachineError<S::Error>> {`,
    `        let mut list = self.listeners.lock().map_err(|_| MachineError::Poisoned)?;`,
    `        let before = list.len();`,
    `        list.retain(|(lid, _)| *lid != id);`,
    `        Ok(list.len() < before)`,
    `    }`,
    `    pub fn get(&self) -> Result<${stateFull}, MachineError<S::Error>> {`,
    `        let guard = self.state.lock().map_err(|_| MachineError::Poisoned)?;`,
    `        Ok(guard.clone())`,
    `    }`,
    `    pub fn can(&self, event: &${mPath}::Event${senderParam}) -> Result<bool, MachineError<S::Error>> {`,
    `        let guard = self.state.lock().map_err(|_| MachineError::Poisoned)?;`,
    `        Ok(${mPath}::enabled(&guard, event${senderPass}${opaquePass}))`,
    `    }`,
    `    pub fn send_accepted(&self, event: &${mPath}::Event${senderParam}) -> AcceptedResult<S::Error> {`,
    `        let (next, next_state, accepted) = {`,
    `            let mut guard = self.state.lock().map_err(|_| MachineError::Poisoned)?;`,
    `            let (next, accepted) = ${mPath}::accept(&guard, event${hasSender ? ", sender" : ""}${opaquePass}).map_err(|_| MachineError::Rejected)?;`,
    `            let next_state = ${nextStateExpr};`,
    `            self.persist_state(&next_state)?;`,
    `            *guard = next_state.clone();`,
    `            (next, next_state, accepted)`,
    `        };`,
    `        if let Ok(list) = self.listeners.lock() {`,
    `            for (_, cb) in list.iter() {`,
    `                cb(&next_state);`,
    `            }`,
    `        }`,
    `        Ok((next, accepted))`,
    `    }`,
    `    pub fn send(&self, event: &${mPath}::Event${senderParam}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
    `        self.send_accepted(event${hasSender ? ", sender" : ""}).map(|(next, _)| next)`,
    `    }`,
    `    #[cfg(feature = "json")]`,
    `    pub fn receive_accepted(&self, raw: &serde_json::Value${senderParam}) -> AcceptedResult<S::Error> {`,
    `        let event = ${mPath}::parse_event(raw).ok_or(MachineError::NotAnEvent)?;`,
    `        self.send_accepted(&event${hasSender ? ", sender" : ""})`,
    `    }`,
    `    #[cfg(feature = "json")]`,
    `    pub fn receive(&self, raw: &serde_json::Value${senderParam}) -> Result<${stepRetFull}, MachineError<S::Error>> {`,
    `        self.receive_accepted(raw${hasSender ? ", sender" : ""}).map(|(next, _)| next)`,
    `    }`,
    ...emitTypedSendMethods(false),
    `}`,
    ``,
    ...asyncLines,
    ``,
  ].join("\n");
}

function collectKindInstances(ctx: EmitContext, name: string, model: Model): readonly EvaluatedKindInstance[] {
  if (model.ir.evaluatedInstances && model.ir.evaluatedInstances.length > 0) {
    return model.ir.evaluatedInstances;
  }
  const held = ctx.held?.get(name);
  if (!held || !held.evaluated.length) return [];
  return held.evaluated.map((entry) => ({
    name: entry.instance.name,
    kind: entry.kind.spec.name,
    typeName: entry.instance.type.split("::").pop() ?? entry.instance.type,
    value: entry.value,
  }));
}

function toAxumPath(specPath: string): string {
  return specPath.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

function toConstIdent(name: string): string {
  const upper = toSnakeCase(name).toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /^[0-9]/.test(upper) ? `_${upper}` : upper || "INSTANCE";
}

function emitKindsRs(model: Model, instances: readonly EvaluatedKindInstance[]): string {
  const endpoints = instances.filter((inst) => inst.typeName === "Endpoint" || inst.kind === "endpoint");
  const others = instances.filter((inst) => !(inst.typeName === "Endpoint" || inst.kind === "endpoint"));
  const lines: string[] = [
    `// GENERATED from ${model.source} by vibestack. Do not edit.`,
    `#![allow(dead_code)]`,
    ``,
  ];

  if (endpoints.length > 0) {
    lines.push(
      `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
      `pub enum HttpMethod { Get, Post, Put, Patch, Delete }`,
      ``,
      `impl HttpMethod {`,
      `    pub const fn as_str(self) -> &'static str {`,
      `        match self {`,
      `            Self::Get => "GET",`,
      `            Self::Post => "POST",`,
      `            Self::Put => "PUT",`,
      `            Self::Patch => "PATCH",`,
      `            Self::Delete => "DELETE",`,
      `        }`,
      `    }`,
      `}`,
      ``,
      `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
      `pub struct EndpointDef {`,
      `    pub name: &'static str,`,
      `    pub method: HttpMethod,`,
      `    pub path: &'static str,`,
      `    pub axum_path: &'static str,`,
      `    pub action: &'static str,`,
      `    pub role: &'static str,`,
      `}`,
      ``,
    );

    const constNames: string[] = [];
    for (const ep of endpoints) {
      const val = (ep.value && typeof ep.value === "object" ? ep.value : {}) as Record<string, unknown>;
      const rawMethod = String(val.method ?? "Get");
      const methodVariant = ["Get", "Post", "Put", "Patch", "Delete"].includes(rawMethod) ? rawMethod : "Get";
      const rawPath = String(val.path ?? "/");
      const axumPath = toAxumPath(rawPath);
      const action = String(val.does ?? "");
      const role = String(val.as ?? "");
      const constName = toConstIdent(ep.name);
      constNames.push(constName);
      if (ep.doc) lines.push(`/// ${ep.doc.replace(/[\r\n]+/g, " ").trim()}`);
      lines.push(
        `pub const ${constName}: EndpointDef = EndpointDef {`,
        `    name: ${escapeRustStr(ep.name)},`,
        `    method: HttpMethod::${methodVariant},`,
        `    path: ${escapeRustStr(rawPath)},`,
        `    axum_path: ${escapeRustStr(axumPath)},`,
        `    action: ${escapeRustStr(action)},`,
        `    role: ${escapeRustStr(role)},`,
        `};`,
        ``,
      );
    }

    lines.push(
      `pub const ALL_ENDPOINTS: &[EndpointDef] = &[${constNames.join(", ")}];`,
      ``,
      `pub fn assert_all_endpoints_registered(registered: &[&str]) -> Result<(), &'static str> {`,
      `    for ep in ALL_ENDPOINTS {`,
      `        if !registered.contains(&ep.name) {`,
      `            return Err(ep.name);`,
      `        }`,
      `    }`,
      `    Ok(())`,
      `}`,
      ``,
      `#[cfg(feature = "axum")]`,
      `pub struct EndpointRouter<S = ()> {`,
      `    router: axum::Router<S>,`,
      `    registered: alloc::vec::Vec<&'static str>,`,
      `}`,
      ``,
      `#[cfg(feature = "axum")]`,
      `impl<S> Default for EndpointRouter<S>`,
      `where`,
      `    S: Clone + Send + Sync + 'static,`,
      `{`,
      `    fn default() -> Self { Self::new() }`,
      `}`,
      ``,
      `#[cfg(feature = "axum")]`,
      `impl<S> EndpointRouter<S>`,
      `where`,
      `    S: Clone + Send + Sync + 'static,`,
      `{`,
      `    pub fn new() -> Self {`,
      `        Self {`,
      `            router: axum::Router::new(),`,
      `            registered: alloc::vec::Vec::new(),`,
      `        }`,
      `    }`,
      ``,
      `    pub fn route(mut self, def: EndpointDef, handler: axum::routing::MethodRouter<S>) -> Self {`,
      `        self.registered.push(def.name);`,
      `        self.router = self.router.route(def.axum_path, handler);`,
      `        self`,
      `    }`,
      ``,
      `    pub fn finish(self) -> Result<axum::Router<S>, &'static str> {`,
      `        assert_all_endpoints_registered(&self.registered)?;`,
      `        Ok(self.router)`,
      `    }`,
      `}`,
      ``,
    );
  }

  if (others.length > 0) {
    lines.push(
      `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
      `pub struct KindInstanceDef {`,
      `    pub name: &'static str,`,
      `    pub kind: &'static str,`,
      `    pub type_name: &'static str,`,
      `    pub json: &'static str,`,
      `}`,
      ``,
      `pub const KIND_INSTANCES: &[KindInstanceDef] = &[`,
    );
    for (const inst of others) {
      lines.push(
        `    KindInstanceDef {`,
        `        name: ${escapeRustStr(inst.name)},`,
        `        kind: ${escapeRustStr(inst.kind)},`,
        `        type_name: ${escapeRustStr(inst.typeName)},`,
        `        json: ${escapeRustStr(JSON.stringify(inst.value))},`,
        `    },`,
      );
    }
    lines.push(`];`, ``);
  }

  return lines.join("\n");
}

interface ManifestEmulateEntry {
  readonly service: string;
  readonly kind: string;
  readonly baseUrlEnv: string;
}

function readEmulateManifestEntries(root: string): readonly ManifestEmulateEntry[] | undefined {
  const manifestPath = path.join(root, "emulators", "manifest.json");
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { entries?: unknown[] };
    if (!Array.isArray(raw?.entries)) return [];
    return raw.entries
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => ({
        service: String(e.service ?? ""),
        kind: String(e.kind ?? "http"),
        baseUrlEnv: String(e.baseUrlEnv ?? ""),
      }))
      .filter((e) => e.service.length > 0);
  } catch {
    return [];
  }
}

function emulateEnvVarName(service: string): string {
  const slug = service.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "SERVICE";
  return `VIBESTACK_EMULATE_${slug}_URL`;
}

function emitEmulateRs(entries: readonly ManifestEmulateEntry[]): string {
  const lines: string[] = [
    `// GENERATED from emulators/manifest.json by vibestack. Do not edit.`,
    `#![allow(dead_code)]`,
    ``,
    `use alloc::string::String;`,
    ``,
    `pub const NAMESPACE_HEADER: &str = "x-vibestack-namespace";`,
    ``,
    `#[derive(Debug, Clone, Copy, PartialEq, Eq)]`,
    `pub struct EmulatedService {`,
    `    pub service: &'static str,`,
    `    pub kind: &'static str,`,
    `    pub env_var: &'static str,`,
    `    pub base_url_env: &'static str,`,
    `}`,
    ``,
    `pub const SERVICES: &[EmulatedService] = &[`,
  ];
  for (const entry of entries) {
    lines.push(
      `    EmulatedService {`,
      `        service: ${escapeRustStr(entry.service)},`,
      `        kind: ${escapeRustStr(entry.kind)},`,
      `        env_var: ${escapeRustStr(emulateEnvVarName(entry.service))},`,
      `        base_url_env: ${escapeRustStr(entry.baseUrlEnv)},`,
      `    },`,
    );
  }
  lines.push(
    `];`,
    ``,
    `pub fn resolve_service_url(service: &str, fallback_base_url: &str) -> String {`,
    `    for entry in SERVICES {`,
    `        if entry.service == service {`,
    `            if let Ok(url) = std::env::var(entry.env_var) && !url.is_empty() {`,
    `                return url;`,
    `            }`,
    `            if !entry.base_url_env.is_empty()`,
    `                && let Ok(url) = std::env::var(entry.base_url_env)`,
    `                && !url.is_empty()`,
    `            {`,
    `                return url;`,
    `            }`,
    `        }`,
    `    }`,
    `    String::from(fallback_base_url)`,
    `}`,
    ``,
  );
  for (const entry of entries) {
    const fnName = `${rustIdent(entry.service).replace(/^r#/, "")}_url`;
    lines.push(
      `pub fn ${fnName}(fallback_base_url: &str) -> String {`,
      `    resolve_service_url(${escapeRustStr(entry.service)}, fallback_base_url)`,
      `}`,
      ``,
    );
  }
  lines.push(...EMULATE_CLIENT_LINES);
  return lines.join("\n");
}

const EMULATE_CLIENT_LINES: readonly string[] = [
    `#[cfg(feature = "json")]`,
    `#[derive(Debug)]`,
    `pub enum EmulateError {`,
    `    InvalidUrl(String),`,
    `    Io(std::io::Error),`,
    `    Json(serde_json::Error),`,
    `    HttpStatus { status: u16, body: String },`,
    `    Protocol(String),`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `impl core::fmt::Display for EmulateError {`,
    `    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {`,
    `        match self {`,
    `            Self::InvalidUrl(url) => write!(f, "invalid emulator base url: {}", url),`,
    `            Self::Io(err) => write!(f, "emulator I/O error: {}", err),`,
    `            Self::Json(err) => write!(f, "emulator JSON error: {}", err),`,
    `            Self::HttpStatus { status, body } => write!(f, "emulator HTTP {}: {}", status, body),`,
    `            Self::Protocol(msg) => write!(f, "emulator HTTP protocol error: {}", msg),`,
    `        }`,
    `    }`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `impl core::error::Error for EmulateError {}`,
    ``,
    `#[cfg(feature = "json")]`,
    `#[derive(Debug, Clone)]`,
    `pub struct EmulateClient {`,
    `    base_url: String,`,
    `    namespace: String,`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `fn has_http_forbidden_chars(value: &str) -> bool {`,
    `    value.bytes().any(|b| b <= 0x20 || b == 0x7f)`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {`,
    `    if needle.is_empty() || haystack.len() < needle.len() {`,
    `        return None;`,
    `    }`,
    `    haystack.windows(needle.len()).position(|window| window == needle)`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `fn parse_http_base_url(base_url: &str) -> Result<(String, String, String), EmulateError> {`,
    `    if has_http_forbidden_chars(base_url) || base_url.contains('?') || base_url.contains('#') {`,
    `        return Err(EmulateError::InvalidUrl(String::from(base_url)));`,
    `    }`,
    `    let rest = base_url`,
    `        .strip_prefix("http://")`,
    `        .ok_or_else(|| EmulateError::InvalidUrl(String::from(base_url)))?;`,
    `    let (authority, prefix) = match rest.find('/') {`,
    `        Some(idx) => (&rest[..idx], rest[idx..].trim_end_matches('/')),`,
    `        None => (rest, ""),`,
    `    };`,
    `    if authority.is_empty() || authority.contains('@') {`,
    `        return Err(EmulateError::InvalidUrl(String::from(base_url)));`,
    `    }`,
    `    let has_port = if let Some(after_bracket) = authority.strip_prefix('[') {`,
    `        after_bracket.contains("]:")`,
    `    } else {`,
    `        authority.contains(':')`,
    `    };`,
    `    let addr = if has_port {`,
    `        String::from(authority)`,
    `    } else {`,
    `        alloc::format!("{}:80", authority)`,
    `    };`,
    `    Ok((addr, String::from(authority), String::from(prefix)))`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `fn decode_chunked_body(raw: &[u8]) -> Result<alloc::vec::Vec<u8>, EmulateError> {`,
    `    let mut out = alloc::vec::Vec::new();`,
    `    let mut cursor = raw;`,
    `    loop {`,
    `        let Some(crlf) = find_subslice(cursor, b"\\r\\n") else {`,
    `            return Err(EmulateError::Protocol(String::from("incomplete chunk header")));`,
    `        };`,
    `        let header_line = core::str::from_utf8(&cursor[..crlf])`,
    `            .map_err(|_| EmulateError::Protocol(String::from("invalid chunk header encoding")))?;`,
    `        let size_token = header_line.split(';').next().unwrap_or("").trim();`,
    `        let size = usize::from_str_radix(size_token, 16)`,
    `            .map_err(|_| EmulateError::Protocol(String::from("invalid chunk size")))?;`,
    `        cursor = &cursor[crlf + 2..];`,
    `        if size == 0 {`,
    `            break;`,
    `        }`,
    `        let Some(end) = size.checked_add(2) else {`,
    `            return Err(EmulateError::Protocol(String::from("chunk size overflow")));`,
    `        };`,
    `        if cursor.len() < end {`,
    `            return Err(EmulateError::Protocol(String::from("truncated chunk body")));`,
    `        }`,
    `        if &cursor[size..end] != b"\\r\\n" {`,
    `            return Err(EmulateError::Protocol(String::from("missing CRLF after chunk body")));`,
    `        }`,
    `        out.extend_from_slice(&cursor[..size]);`,
    `        cursor = &cursor[end..];`,
    `    }`,
    `    Ok(out)`,
    `}`,
    ``,
    `#[cfg(feature = "json")]`,
    `impl EmulateClient {`,
    `    pub fn new(base_url: impl Into<String>) -> Self {`,
    `        Self::with_namespace(base_url, "default")`,
    `    }`,
    ``,
    `    pub fn with_namespace(base_url: impl Into<String>, namespace: impl Into<String>) -> Self {`,
    `        let raw = base_url.into();`,
    `        Self {`,
    `            base_url: String::from(raw.trim_end_matches('/')),`,
    `            namespace: namespace.into(),`,
    `        }`,
    `    }`,
    ``,
    `    pub fn base_url(&self) -> &str {`,
    `        &self.base_url`,
    `    }`,
    ``,
    `    pub fn namespace(&self) -> &str {`,
    `        &self.namespace`,
    `    }`,
    ``,
    `    pub fn headers(&self) -> alloc::collections::BTreeMap<String, String> {`,
    `        let mut map = alloc::collections::BTreeMap::new();`,
    `        map.insert(String::from(NAMESPACE_HEADER), self.namespace.clone());`,
    `        map`,
    `    }`,
    ``,
    `    fn request(`,
    `        &self,`,
    `        method: &str,`,
    `        endpoint: &str,`,
    `        body: Option<&serde_json::Value>,`,
    `    ) -> Result<Option<serde_json::Value>, EmulateError> {`,
    `        use std::io::{Read, Write};`,
    `        let (addr, host, prefix) = parse_http_base_url(&self.base_url)?;`,
    `        if self.namespace.bytes().any(|b| b < 0x20 || b == 0x7f) {`,
    `            return Err(EmulateError::Protocol(String::from("invalid namespace header value")));`,
    `        }`,
    `        if has_http_forbidden_chars(endpoint) {`,
    `            return Err(EmulateError::Protocol(String::from("invalid request path")));`,
    `        }`,
    `        let payload = match body {`,
    `            Some(val) => Some(serde_json::to_string(val).map_err(EmulateError::Json)?),`,
    `            None => None,`,
    `        };`,
    `        let body_bytes = payload.as_deref().unwrap_or("");`,
    `        let path = alloc::format!("{}{}", prefix, endpoint);`,
    `        let req = alloc::format!(`,
    `            "{} {} HTTP/1.1\\r\\nHost: {}\\r\\n{}: {}\\r\\nContent-Type: application/json\\r\\nContent-Length: {}\\r\\nConnection: close\\r\\n\\r\\n{}",`,
    `            method,`,
    `            path,`,
    `            host,`,
    `            NAMESPACE_HEADER,`,
    `            self.namespace,`,
    `            body_bytes.len(),`,
    `            body_bytes,`,
    `        );`,
    `        let mut stream = std::net::TcpStream::connect(&addr).map_err(EmulateError::Io)?;`,
    `        let timeout = Some(core::time::Duration::from_secs(5));`,
    `        let _ = stream.set_read_timeout(timeout);`,
    `        let _ = stream.set_write_timeout(timeout);`,
    `        stream.write_all(req.as_bytes()).map_err(EmulateError::Io)?;`,
    `        stream.flush().map_err(EmulateError::Io)?;`,
    `        let mut raw_resp = alloc::vec::Vec::new();`,
    `        stream.read_to_end(&mut raw_resp).map_err(EmulateError::Io)?;`,
    `        let Some(split_idx) = find_subslice(&raw_resp, b"\\r\\n\\r\\n") else {`,
    `            return Err(EmulateError::Protocol(String::from("missing HTTP header terminator")));`,
    `        };`,
    `        let head = core::str::from_utf8(&raw_resp[..split_idx])`,
    `            .map_err(|_| EmulateError::Protocol(String::from("non-UTF-8 HTTP response headers")))?;`,
    `        let raw_body = &raw_resp[split_idx + 4..];`,
    `        let status_line = head.lines().next().unwrap_or("");`,
    `        let status: u16 = status_line`,
    `            .split_whitespace()`,
    `            .nth(1)`,
    `            .and_then(|s| s.parse::<u16>().ok())`,
    `            .ok_or_else(|| EmulateError::Protocol(String::from("invalid HTTP status line")))?;`,
    `        let is_chunked = head`,
    `            .lines()`,
    `            .skip(1)`,
    `            .any(|line| line.to_ascii_lowercase().starts_with("transfer-encoding:") && line.to_ascii_lowercase().contains("chunked"));`,
    `        let decoded_body = if is_chunked { decode_chunked_body(raw_body)? } else { raw_body.to_vec() };`,
    `        let body_text = String::from_utf8(decoded_body)`,
    `            .map_err(|_| EmulateError::Protocol(String::from("non-UTF-8 HTTP response body")))?;`,
    `        if !(200..300).contains(&status) {`,
    `            return Err(EmulateError::HttpStatus { status, body: body_text });`,
    `        }`,
    `        let trimmed = body_text.trim();`,
    `        if trimmed.is_empty() {`,
    `            return Ok(None);`,
    `        }`,
    `        serde_json::from_str(trimmed).map(Some).map_err(EmulateError::Json)`,
    `    }`,
    ``,
    `    pub fn reset(&self) -> Result<Option<serde_json::Value>, EmulateError> {`,
    `        self.request("POST", "/__control/reset", Some(&serde_json::json!({})))`,
    `    }`,
    ``,
    `    pub fn inject_fault(&self, fault: &serde_json::Value) -> Result<Option<serde_json::Value>, EmulateError> {`,
    `        self.request("POST", "/__control/fault", Some(fault))`,
    `    }`,
    ``,
    `    pub fn recorded_requests(&self) -> Result<Option<serde_json::Value>, EmulateError> {`,
    `        self.request("GET", "/__control/requests", None)`,
    `    }`,
    `}`,
    ``,
];

function emitReplayJsonlHelpersRs(
  modPath: string,
  roles: Roles,
  stateCodec: string,
  outCodec: string,
  invNeedsOpaque: boolean,
): string[] {
  const parseExpectedState = invNeedsOpaque
    ? `crate::_machine::wire_de::<${stateCodec}, _>(st_val).map_err(|err| alloc::format!("line {}: invalid expected state: {}", line_no, err))?`
    : `${modPath}::parse_state(st_val).ok_or_else(|| alloc::format!("line {}: invalid expected state", line_no))?`;
  return [
    `pub fn replay_jsonl_trace<D: Driver>(driver: &mut D, jsonl: &str) -> Result<usize, String> {`,
    `    let mut executed = 0usize;`,
    `    for (line_idx, raw_line) in jsonl.lines().enumerate() {`,
    `        let trimmed = raw_line.trim();`,
    `        if trimmed.is_empty() {`,
    `            continue;`,
    `        }`,
    `        let line_no = line_idx + 1;`,
    `        let val: serde_json::Value = serde_json::from_str(trimmed)`,
    `            .map_err(|err| alloc::format!("line {}: invalid JSON: {}", line_no, err))?;`,
    `        let Some(obj) = val.as_object() else {`,
    `            return Err(alloc::format!("line {}: trace entry must be a JSON object", line_no));`,
    `        };`,
    `        let op = obj.get("op").and_then(|v| v.as_str());`,
    `        if op == Some("close") || obj.get("close").and_then(|v| v.as_bool()) == Some(true) {`,
    `            driver.close();`,
    `            break;`,
    `        }`,
    `        let is_init = obj.is_empty()`,
    `            || op == Some("init")`,
    `            || op == Some("reset")`,
    `            || obj.get("reset").and_then(|v| v.as_bool()) == Some(true)`,
    `            || (obj.contains_key("state") && !obj.contains_key("event") && !obj.contains_key("raw"));`,
    `        if is_init {`,
    `            let keys = obj.get("keys").and_then(|v| v.as_array()).map(|arr| {`,
    `                arr.iter().filter_map(|item| item.as_str().map(String::from)).collect::<alloc::vec::Vec<_>>()`,
    `            });`,
    `            let st = driver`,
    `                .reset_keys(keys.as_deref())`,
    `                .map_err(|err| alloc::format!("line {}: reset failed: {}", line_no, err))?;`,
    ...(!invNeedsOpaque
      ? [
          `            if !${modPath}::inv(&st) {`,
          `                return Err(alloc::format!("line {}: initial state violates inv", line_no));`,
          `            }`,
        ]
      : []),
    `            if let Some(st_val) = obj.get("state").filter(|v| !v.is_null()) {`,
    `                let expected: State = ${parseExpectedState};`,
    `                if st != expected {`,
    `                    return Err(alloc::format!("line {}: init state mismatch: got {:?}, expected {:?}", line_no, st, expected));`,
    `                }`,
    `            }`,
    `            continue;`,
    `        }`,
    `        let key = obj.get("key").and_then(|v| v.as_str()).unwrap_or("default");`,
    `        if let Some(ev_val) = obj.get("event").filter(|v| !v.is_null()) {`,
    `            let ev = ${modPath}::parse_event(ev_val)`,
    `                .ok_or_else(|| alloc::format!("line {}: invalid event payload", line_no))?;`,
    ...(roles.sender
      ? [
          `            let raw_by = obj.get(${escapeRustStr(SENDER)}).or_else(|| ev_val.get(${escapeRustStr(SENDER)}));`,
          `            let by = match raw_by {`,
          `                Some(v) if !v.is_null() => Some(${modPath}::parse_sender(v).ok_or_else(|| alloc::format!("line {}: invalid sender payload", line_no))?),`,
          `                _ => None,`,
          `            };`,
        ]
      : [
          `            let by: Option<Sender> = None;`,
        ]),
    `            let res = driver`,
    `                .step_for(key, ev, by)`,
    `                .map_err(|err| alloc::format!("line {}: step failed: {}", line_no, err))?;`,
    `            if let Some(exp_outcome) = obj.get("outcome").and_then(|v| v.as_str()) {`,
    `                let got = res.outcome.as_wire_str();`,
    `                if got != exp_outcome {`,
    `                    return Err(alloc::format!("line {}: outcome mismatch: got {}, expected {}", line_no, got, exp_outcome));`,
    `                }`,
    `            }`,
    `            if let Some(st_val) = obj.get("state").filter(|v| !v.is_null()) {`,
    `                let expected: State = ${parseExpectedState};`,
    `                if res.state != expected {`,
    `                    return Err(alloc::format!("line {}: state mismatch: got {:?}, expected {:?}", line_no, res.state, expected));`,
    `                }`,
    `            }`,
    ...(roles.output
      ? [
          `            if let Some(out_val) = obj.get("out").filter(|v| !v.is_null()) {`,
          `                let expected_out: Out = crate::_machine::wire_de::<${outCodec}, _>(out_val)`,
          `                    .map_err(|err| alloc::format!("line {}: invalid expected out: {}", line_no, err))?;`,
          `                if res.out.as_ref() != Some(&expected_out) {`,
          `                    return Err(alloc::format!("line {}: out mismatch: got {:?}, expected {:?}", line_no, res.out, expected_out));`,
          `                }`,
          `            }`,
        ]
      : []),
    `            executed += 1;`,
    `        } else if let Some(raw_val) = obj.get("raw") {`,
    `            let raw_ok = ${modPath}::parse_event(raw_val).is_some();`,
    `            if let Some(exp_outcome) = obj.get("outcome").and_then(|v| v.as_str()) && exp_outcome == "refused" && raw_ok {`,
    `                let ev = ${modPath}::parse_event(raw_val).ok_or_else(|| alloc::format!("line {}: invalid raw event", line_no))?;`,
    `                let res = driver`,
    `                    .step_for(key, ev, None)`,
    `                    .map_err(|err| alloc::format!("line {}: raw step failed: {}", line_no, err))?;`,
    `                if res.outcome.as_wire_str() != "refused" {`,
    `                    return Err(alloc::format!("line {}: expected raw payload to be refused", line_no));`,
    `                }`,
    `            }`,
    `            executed += 1;`,
    `        }`,
    `    }`,
    `    Ok(executed)`,
    `}`,
    ``,
    `pub fn replay_jsonl_file<D: Driver>(driver: &mut D, path: impl AsRef<std::path::Path>) -> Result<usize, String> {`,
    `    let content = std::fs::read_to_string(path.as_ref())`,
    `        .map_err(|err| alloc::format!("failed to read {}: {}", path.as_ref().display(), err))?;`,
    `    replay_jsonl_trace(driver, &content)`,
    `}`,
    ``,
  ];
}

function emitTypedConformanceRs(model: Model, usesRuint: boolean): string {
  const ir = model.ir;
  const env = buildModuleEnv(ir, false, usesRuint, "crate");
  const roles = ir.roles;
  const modPath = `crate::${rustModName(model.name)}`;
  const stateType = stateTypeOf(env, roles);
  const stateTy = env.rustType(stateType);
  const stateCodec = env.wireCodec(stateType);
  const senderTy = roles.sender ? env.rustType(roles.sender) : "()";
  const outTy = roles.output ? env.rustType(roles.output.out) : "()";
  const outCanSer = Boolean(roles.output && !env.hasSecretIn(roles.output.out));
  const outCodec = roles.output ? env.wireCodec(roles.output.out) : "";
  const invNeedsOpaque = roles.always.some((a) => env.opaqueCallers.has(a));

  const lines: string[] = [
    `// GENERATED from ${ir.source} by vibestack. Do not edit.`,
    `#![allow(dead_code, unused_variables, clippy::too_many_lines)]`,
    ``,
    `use alloc::string::String;`,
    `use core::fmt;`,
    ``,
    `pub use crate::_conformance::{DriverOutcome, StepResult, TypedStepResult};`,
    ``,
    `pub type State = ${stateTy};`,
    `pub type Event = ${modPath}::Event;`,
    `pub type Sender = ${senderTy};`,
    `pub type Out = ${outTy};`,
    ``,
    `pub trait Driver {`,
    `    type Error: fmt::Display;`,
    ``,
    `    fn reset(&mut self) -> Result<State, Self::Error>;`,
    ``,
    `    fn step(`,
    `        &mut self,`,
    `        event: Event,`,
    `        by: Option<Sender>,`,
    `    ) -> Result<TypedStepResult<State, Out>, Self::Error>;`,
    ``,
    `    fn state(&self) -> Result<State, Self::Error>;`,
    ``,
    `    fn reset_keys(&mut self, _keys: Option<&[String]>) -> Result<State, Self::Error> {`,
    `        self.reset()`,
    `    }`,
    ``,
    `    fn step_for(`,
    `        &mut self,`,
    `        _key: &str,`,
    `        event: Event,`,
    `        by: Option<Sender>,`,
    `    ) -> Result<TypedStepResult<State, Out>, Self::Error> {`,
    `        self.step(event, by)`,
    `    }`,
    ``,
    `    fn state_for(&self, _key: &str) -> Result<State, Self::Error> {`,
    `        self.state()`,
    `    }`,
    ``,
    `    fn close(&mut self) {}`,
    `}`,
    ``,
    `pub struct TypedDriverAdapter<D> {`,
    `    driver: D,`,
    `}`,
    ``,
    `impl<D> TypedDriverAdapter<D> {`,
    `    pub fn new(driver: D) -> Self { Self { driver } }`,
    `    pub fn inner(&self) -> &D { &self.driver }`,
    `    pub fn inner_mut(&mut self) -> &mut D { &mut self.driver }`,
    `    pub fn into_inner(self) -> D { self.driver }`,
    `}`,
    ``,
    `impl<D: Driver> TypedDriverAdapter<D> {`,
    `    fn observe_or_null(&self, key: &str) -> serde_json::Value {`,
    `        self.driver`,
    `            .state_for(key)`,
    `            .ok()`,
    `            .and_then(|st| ${modPath}::encode_state_value(&st).ok())`,
    `            .unwrap_or(serde_json::Value::Null)`,
    `    }`,
    `}`,
    ``,
    `impl<D: Driver> crate::_conformance::ConformanceDriver for TypedDriverAdapter<D> {`,
    `    fn init(&mut self, keys: Option<&[String]>) -> serde_json::Value {`,
    `        match self.driver.reset_keys(keys) {`,
    `            Ok(st) => ${modPath}::encode_state_value(&st).unwrap_or(serde_json::Value::Null),`,
    `            Err(_) => serde_json::Value::Null,`,
    `        }`,
    `    }`,
    ``,
    `    fn step(`,
    `        &mut self,`,
    `        key: &str,`,
    `        event: serde_json::Value,`,
    `        by: Option<serde_json::Value>,`,
    `    ) -> StepResult {`,
    `        let Some(ev) = ${modPath}::parse_event(&event) else {`,
    `            return StepResult::refused(self.observe_or_null(key), "not_an_event", "invalid event payload");`,
    `        };`,
    ...(roles.sender
      ? [
          `        let parsed_by = match by {`,
          `            Some(raw_by) => match ${modPath}::parse_sender(&raw_by) {`,
          `                Some(s) => Some(s),`,
          `                None => return StepResult::refused(self.observe_or_null(key), "not_a_sender", "invalid sender payload"),`,
          `            },`,
          `            None => None,`,
          `        };`,
        ]
      : [
          `        let _ = by;`,
          `        let parsed_by: Option<Sender> = None;`,
        ]),
    `        match self.driver.step_for(key, ev, parsed_by) {`,
    `            Ok(res) => {`,
    `                let state = ${modPath}::encode_state_value(&res.state).unwrap_or(serde_json::Value::Null);`,
    ...(outCanSer
      ? [
          `                let out = res.out.as_ref().and_then(|o| crate::_machine::wire_to_value::<${outCodec}>(o).ok());`,
        ]
      : [
          `                let out: Option<serde_json::Value> = None;`,
        ]),
    `                StepResult {`,
    `                    state,`,
    `                    outcome: res.outcome,`,
    `                    out,`,
    `                    receipts: res.receipts,`,
    `                }`,
    `            }`,
    `            Err(err) => StepResult::refused(`,
    `                self.observe_or_null(key),`,
    `                "driver_error",`,
    `                alloc::format!("{}", err),`,
    `            ),`,
    `        }`,
    `    }`,
    ``,
    `    fn raw(`,
    `        &mut self,`,
    `        key: &str,`,
    `        raw: serde_json::Value,`,
    `        by: Option<serde_json::Value>,`,
    `    ) -> StepResult {`,
    `        self.step(key, raw, by)`,
    `    }`,
    ``,
    `    fn observe(&mut self, key: &str) -> Option<serde_json::Value> {`,
    `        self.driver`,
    `            .state_for(key)`,
    `            .ok()`,
    `            .and_then(|st| ${modPath}::encode_state_value(&st).ok())`,
    `    }`,
    ``,
    `    fn close(&mut self) {`,
    `        self.driver.close();`,
    `    }`,
    `}`,
    ``,
    `pub fn run_typed_jsonl_v2<D: Driver>(driver: D) -> std::io::Result<()> {`,
    `    let mut adapter = TypedDriverAdapter::new(driver);`,
    `    crate::_conformance::run_jsonl_v2(&mut adapter)`,
    `}`,
    ``,
    ...emitReplayJsonlHelpersRs(modPath, roles, stateCodec, outCodec, invNeedsOpaque),
  ];
  return lines.join("\n");
}

export function isWorkspaceManifest(manifestPath: string): boolean {
  try {
    return /^\s*\[workspace\]/m.test(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
}

function parseWorkspaceArrayEntries(manifestPath: string, key: "members" | "exclude"): string[] {
  let text: string;
  try {
    text = fs.readFileSync(manifestPath, "utf8");
  } catch {
    return [];
  }
  const wsHeader = /^\s*\[workspace\][^\n]*/m.exec(text);
  if (!wsHeader) return [];
  const rest = text.slice(wsHeader.index + wsHeader[0].length);
  const nextSection = /\n\s*\[/.exec(rest);
  const body = nextSection ? rest.slice(0, nextSection.index) : rest;
  const match = new RegExp(`\\b${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(body);
  if (!match) return [];
  return [...match[1]!.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]!);
}

function matchesSingleSegmentPattern(pattern: string, target: string): boolean {
  const norm = pattern.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!norm || norm.includes("/")) return false;
  if (!norm.includes("*")) return norm === target;
  const re = new RegExp(`^${norm.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);
  return re.test(target);
}

export function parseWorkspaceMemberDirs(ownerDir: string, manifestPath: string): string[] {
  const rels = discoverCargoWorkspaceMembers(ownerDir, {
    manifestPath,
    includeGen: true,
    requireCargoToml: true,
  });
  const rootAbs = path.resolve(ownerDir);
  return rels.map((rel) => (rel === "." ? rootAbs : path.resolve(rootAbs, rel))).sort();
}

export function isGenInWorkspace(ownerDir: string, ownerManifest: string): boolean {
  if (!isWorkspaceManifest(ownerManifest)) return false;
  const genDir = path.resolve(ownerDir, "gen");
  const excludes = parseWorkspaceArrayEntries(ownerManifest, "exclude");
  if (excludes.some((pat) => matchesSingleSegmentPattern(pat, "gen"))) {
    return false;
  }
  const members = parseWorkspaceArrayEntries(ownerManifest, "members");
  if (members.some((pat) => matchesSingleSegmentPattern(pat, "gen"))) {
    return true;
  }
  return parseWorkspaceMemberDirs(ownerDir, ownerManifest).some((d) => path.resolve(d) === genDir);
}

function emitCargoToml(
  crateName: string,
  usesRuint: boolean,
  uniffi: boolean,
  emitProptest: boolean,
  standaloneWorkspace = false,
): string {
  const deps = [
    `serde = { version = "1", default-features = false, features = ["derive", "alloc"] }`,
    `serde_json = { version = "1", default-features = false, features = ["alloc"], optional = true }`,
    `tokio = { version = "1", features = ["sync", "io-util", "rt"], optional = true }`,
    `axum = { version = "0.8", optional = true }`,
  ];
  if (usesRuint) {
    deps.push(`ruint = { version = "1", default-features = false, features = ["alloc"] }`);
  }
  if (uniffi) {
    deps.push(`uniffi = { version = "0.29", optional = true }`);
  }
  if (emitProptest) {
    deps.push(`proptest = { version = "1", optional = true }`);
  }
  const features = [
    `default = ["std", "json"]`,
    `std = ["serde/std", "serde_json?/std"]`,
    `json = ["dep:serde_json"]`,
    `tokio = ["std", "dep:tokio"]`,
    `axum = ["std", "json", "dep:axum"]`,
    uniffi ? `uniffi = ["dep:uniffi"]` : `uniffi = []`,
    ...(emitProptest ? [`proptest = ["std", "json", "dep:proptest"]`] : []),
  ];
  const devDeps = [
    `serde_json = "1"`,
    ...(emitProptest ? [`proptest = "1"`] : []),
  ];
  return [
    `# GENERATED by vibestack. Do not edit.`,
    `[package]`,
    `name = ${escapeRustStr(crateName)}`,
    `version = "0.1.0"`,
    `edition = "2024"`,
    ``,
    `[features]`,
    ...features,
    ``,
    `[dependencies]`,
    ...deps,
    ``,
    `[dev-dependencies]`,
    ...devDeps,
    ``,
    `[lints.rust]`,
    `unexpected_cfgs = { level = "warn", check-cfg = ['cfg(kani)'] }`,
    ...(standaloneWorkspace ? [``, `[workspace]`] : []),
    ``,
  ].join("\n");
}

function emitLibRs(
  modNames: string[],
  machineModNames: string[],
  conformanceModNames: string[],
  strategyModNames: string[],
  kindsModNames: string[],
  hasEmulate: boolean,
  uniffi: boolean,
): string {
  return [
    `// GENERATED by vibestack. Do not edit.`,
    `#![no_std]`,
    `#![forbid(unsafe_code)]`,
    `#![allow(clippy::nonminimal_bool)]`,
    ``,
    `extern crate alloc;`,
    `#[cfg(feature = "std")]`,
    `extern crate std;`,
    ``,
    `pub mod _machine;`,
    `#[cfg(all(feature = "std", feature = "json"))]`,
    `pub mod _conformance;`,
    ...(hasEmulate ? [`#[cfg(feature = "std")]`, `pub mod _emulate;`] : []),
    ...modNames.map((m) => `pub mod ${rustModName(m)};`),
    ...machineModNames.flatMap((m) => [`#[cfg(feature = "std")]`, `pub mod ${rustModName(m).replace(/^r#/, "")}_machine;`]),
    ...conformanceModNames.flatMap((m) => [`#[cfg(all(feature = "std", feature = "json"))]`, `pub mod ${rustModName(m).replace(/^r#/, "")}_conformance;`]),
    ...strategyModNames.flatMap((m) => [`#[cfg(all(feature = "std", feature = "json", any(test, feature = "proptest")))]`, `pub mod ${rustModName(m).replace(/^r#/, "")}_strategies;`]),
    ...kindsModNames.map((m) => `pub mod ${rustModName(m).replace(/^r#/, "")}_kinds;`),
    ...(uniffi ? [``, `#[cfg(feature = "uniffi")]`, `uniffi::setup_scaffolding!();`] : []),
    ``,
  ].join("\n");
}

interface ReplayModMeta {
  readonly model: Model;
  readonly stateCanSer: boolean;
  readonly eventCanSer: boolean;
  readonly usesRuint: boolean;
}

function emitReplayObservations(crateName: string, env: RustModuleEnv, model: Model, lines: string[]): void {
  const mod = `${crateName}::${rustModName(model.name)}`;
  const decode = (type: Json, value: string, what: string) =>
    `${crateName}::_machine::wire_de::<${env.wireCodec(type)}, _>(&${value}).map_err(|_| format!("step {}: invalid ${what}", idx))?`;
  for (const kind of ["evaluated", "law"] as const) {
    const defs = kind === "evaluated" ? model.evals : model.laws;
    if (!defs.length) {
      lines.push(`        if !step_val["${kind}"].is_null() { return Err(format!("step {}: unexpected ${kind}", idx)); }`);
      continue;
    }
    lines.push(`        if let Some(info) = step_val.get("${kind}").filter(|v| !v.is_null()) {`);
    lines.push(`            match info["name"].as_str() {`);
    for (const def of defs) {
      const sig = env.funSigs.get(def.name)!;
      const args = def.params.map((p, i) => {
        const type = sig.params[i]!.type;
        const source = "from" in p ? p.from : "pick";
        const value = source === "state" ? "current" : source === "prev" ? "_before" : source === "emitted" ? "_emitted"
          : decode(type, `info["${kind === "evaluated" ? "picks" : "args"}"][${escapeRustStr(p.name)}]`, `${def.name} argument ${p.name}`);
        return env.isCopy(type) ? value : `&${value}`;
      });
      if (env.opaqueCallers.has(def.name)) args.push("&opaque");
      const expected = decode(sig.result, kind === "evaluated" ? 'info["result"]' : 'step_val["lawsHold"]', `${def.name} result`);
      lines.push(`                Some(${escapeRustStr(def.name)}) => {`);
      lines.push(`                    let actual = ${mod}::${rustIdent(def.name)}(${args.join(", ")});`);
      lines.push(`                    let expected = ${expected};`);
      lines.push(`                    if actual != expected { return Err(format!("step {}: ${kind} ${def.name} disagrees with Quint", idx)); }`);
      lines.push(`                }`);
    }
    lines.push(`                _ => return Err(format!("step {}: unknown ${kind} definition", idx)),`);
    lines.push(`            }`);
    lines.push(`        }`);
  }
}

function emitReplayFnForModel(crateName: string, meta: ReplayModMeta): string {
  const { model, stateCanSer, eventCanSer, usesRuint } = meta;
  const ir = model.ir;
  const mod = `${crateName}::${rustModName(model.name)}`;
  const env = buildModuleEnv(ir, false, usesRuint, crateName);
  const roles = ir.roles;
  const fnName = `replay_${rustModName(model.name).replace(/^r#/, "")}`;
  const hasOpaques = roles.opaques.length > 0;
  const lines: string[] = [];

  if (hasOpaques) {
    lines.push(`struct OpaqueTable_${rustModName(model.name).replace(/^r#/, "")} {`);
    for (const o of roles.opaques) {
      const { name, keyType } = opaqueSignature(env, o);
      lines.push(`    ${name}_rows: Vec<(${keyType}, ${env.rustType(o.result)})>,`);
      lines.push(`    ${rustIdent(o.name)}_else: ${env.rustType(o.result)},`);
    }
    lines.push(`}`);
    lines.push(`impl ${mod}::Opaque for OpaqueTable_${rustModName(model.name).replace(/^r#/, "")} {`);
    for (const o of roles.opaques) {
      const { signature, key } = opaqueSignature(env, o);
      lines.push(`    ${signature} {`);
      lines.push(`        let key = ${key};`);
      lines.push(`        for (k, v) in &self.${rustIdent(o.name)}_rows { if *k == key { return v.clone(); } }`);
      lines.push(`        self.${rustIdent(o.name)}_else.clone()`);
      lines.push(`    }`);
    }
    lines.push(`}`);
    lines.push("");
  }

  lines.push(`fn ${fnName}(trace: &[serde_json::Value], wire_roundtrip: bool) -> Result<(), String> {`);
  lines.push(`    let _ = wire_roundtrip;`);
  if (hasOpaques) {
    lines.push(`    let tables_obj = trace.first().and_then(|s| s.get("tables")).and_then(|v| v.as_object());`);
    for (const o of roles.opaques) {
      const rn = rustIdent(o.name);
      const { keyType } = opaqueSignature(env, o);
      lines.push(`    let mut ${rn}_rows: Vec<(${keyType}, ${env.rustType(o.result)})> = Vec::new();`);
      lines.push(`    let ${rn}_entry = tables_obj.and_then(|m| m.get(${escapeRustStr(o.name)})).ok_or_else(|| format!("missing opaque table for ${o.name}"))?;`);
      lines.push(`    let ${rn}_else: ${env.rustType(o.result)} = ${crateName}::_machine::wire_de::<${env.wireCodec(o.result)}, _>(${rn}_entry.get("otherwise").ok_or_else(|| String::from("missing otherwise"))?).map_err(|e| format!("bad otherwise: {}", e))?;`);
      lines.push(`    if let Some(arr) = ${rn}_entry.get("rows").and_then(|v| v.as_array()) {`);
      lines.push(`        for row in arr {`);
      lines.push(`            let pair = row.as_array().ok_or_else(|| String::from("bad row"))?;`);
      lines.push(`            let args = pair.first().and_then(|v| v.as_array()).ok_or_else(|| String::from("bad row args"))?;`);
      for (let i = 0; i < o.params.length; i++) {
        lines.push(`            let a_${i}: ${env.rustType(o.params[i].type)} = ${crateName}::_machine::wire_de::<${env.wireCodec(o.params[i].type)}, _>(args.get(${i}).ok_or_else(|| String::from("missing arg"))?).map_err(|e| format!("bad arg: {}", e))?;`);
      }
      lines.push(`            let res_v: ${env.rustType(o.result)} = ${crateName}::_machine::wire_de::<${env.wireCodec(o.result)}, _>(pair.get(1).ok_or_else(|| String::from("missing res"))?).map_err(|e| format!("bad res: {}", e))?;`);
      lines.push(`            ${rn}_rows.push(((${o.params.map((_, i) => `a_${i}`).join(", ")}${o.params.length === 1 ? "," : ""}), res_v));`);
      lines.push(`        }`);
      lines.push(`    }`);
    }
    lines.push(`    let opaque = OpaqueTable_${rustModName(model.name).replace(/^r#/, "")} { ${roles.opaques.map((o) => `${rustIdent(o.name)}_rows, ${rustIdent(o.name)}_else`).join(", ")} };`);
  }

  const invNeedsOpaque = roles.always.some((a) => env.opaqueCallers.has(a));
  const invOpaqueArg = invNeedsOpaque ? ", &opaque" : "";
  const simpleSteps = roles.steps.filter((s) => !s.via && !s.out);
  const stepInvNeedsOpaque = simpleSteps.some((s) => env.opaqueCallers.has(s.name));
  const stepInvOpaqueArg = stepInvNeedsOpaque ? ", &opaque" : "";
  const hasContextStepInv = roles.steps.some((s) => s.via || s.out);
  const allStepNeedsOpaque = roles.steps.some((s) => env.opaqueCallers.has(s.name));
  const allStepOpaqueArg = allStepNeedsOpaque ? ", &opaque" : "";
  const opaqueArg = hasOpaques ? ", &opaque" : "";
  const needPrev = model.evals.some((ev) => ev.params.some((p) => p.from === "prev"));

  if (roles.stateType) {
    lines.push(`    let mut current = ${mod}::initial();`);
    if (needPrev) lines.push(`    let mut _before = ${mod}::initial();`);
    if (roles.output) {
      lines.push(`    let mut _emitted: ${env.rustType(roles.output.out)} = Vec::new();`);
    }
    lines.push(`    if !${mod}::inv(&current${invOpaqueArg}) { return Err(String::from("initial state violates inv")); }`);
    lines.push(`    for (idx, step_val) in trace.iter().enumerate() {`);
    lines.push(`        if let Some(ev_val) = step_val.get("event").filter(|v| !v.is_null()) {`);
    if (roles.sender) {
      lines.push(`            let by_raw = ev_val.get(${escapeRustStr(SENDER)}).ok_or_else(|| format!("step {}: missing sender", idx))?;`);
      lines.push(`            let by = ${mod}::parse_sender(by_raw).ok_or_else(|| format!("step {}: invalid sender", idx))?;`);
    }
    lines.push(`            let ev = ${mod}::parse_event(ev_val).ok_or_else(|| format!("step {}: parse_event failed on {}", idx, ev_val))?;`);
    if (eventCanSer) {
      lines.push(`            if wire_roundtrip {`);
      lines.push(`                let json = ${mod}::encode_event_str(&ev).map_err(|e| format!("step {}: serialize event failed: {}", idx, e))?;`);
      lines.push(`                let rt = ${mod}::parse_event_str(&json).ok_or_else(|| format!("step {}: event roundtrip parse failed: {}", idx, json))?;`);
      lines.push(`                if rt != ev { return Err(format!("step {}: event roundtrip mismatch", idx)); }`);
      lines.push(`            }`);
    }
    const byPass = roles.sender ? (env.isCopy(roles.sender) ? ", by" : ", &by") : "";
    lines.push(`            if !${mod}::enabled(&current, &ev${byPass}${opaqueArg}) { return Err(format!("step {}: Rust enabled() returned false for {}", idx, ev_val)); }`);
    lines.push(`            let next_res = ${mod}::step(&current, &ev${byPass}${opaqueArg});`);
    if (roles.output) {
      lines.push(`            ${needPrev ? "" : "let "}_before = core::mem::replace(&mut current, next_res.state);`);
      lines.push(`            _emitted = next_res.out;`);
      lines.push(`            if let Some(out_val) = step_val.get("out").filter(|v| !v.is_null()) {`);
      lines.push(`                let expected_out: ${env.rustType(roles.output.out)} = ${crateName}::_machine::wire_de::<${env.wireCodec(roles.output.out)}, _>(out_val).map_err(|e| format!("step {}: bad expected out: {}", idx, e))?;`);
      lines.push(`                if _emitted != expected_out { return Err(format!("step {}: output mismatch: got {:?}, expected {:?}", idx, _emitted, expected_out)); }`);
      lines.push(`            }`);
    } else {
      lines.push(`            ${needPrev ? "" : "let "}_before = core::mem::replace(&mut current, next_res);`);
    }
    lines.push(`            if !${mod}::inv(&current${invOpaqueArg}) { return Err(format!("step {}: invariant violated after step", idx)); }`);
    lines.push(`            if !${mod}::step_inv(&_before, &current${stepInvOpaqueArg}) { return Err(format!("step {}: step_inv violated after step", idx)); }`);
    if (hasContextStepInv) {
      const outArg = roles.output ? ", &_emitted" : "";
      lines.push(`            if !${mod}::step_inv_with_context(&_before, ev.event_type(), &current${outArg}${allStepOpaqueArg}) { return Err(format!("step {}: step_inv_with_context violated after step", idx)); }`);
    }
    lines.push(`        }`);
    lines.push(`        if let Some(st_val) = step_val.get("state").filter(|v| !v.is_null()) {`);
    lines.push(`            let expected_st = ${mod}::parse_state(st_val${invOpaqueArg}).ok_or_else(|| format!("step {}: parse_state failed on {}", idx, st_val))?;`);
    lines.push(`            if current != expected_st { return Err(format!("step {}: state mismatch: Rust={:?} vs Quint={:?}", idx, current, expected_st)); }`);
    if (stateCanSer) {
      lines.push(`            if wire_roundtrip {`);
      lines.push(`                let json = ${mod}::encode_state_str(&current).map_err(|e| format!("step {}: serialize state failed: {}", idx, e))?;`);
      lines.push(`                let rt = ${mod}::parse_state_str(&json${invOpaqueArg}).ok_or_else(|| format!("step {}: state roundtrip parse failed: {}", idx, json))?;`);
      lines.push(`                if rt != current { return Err(format!("step {}: state roundtrip mismatch", idx)); }`);
      lines.push(`            }`);
    }
    lines.push(`        }`);
  } else {
    lines.push(`    for (idx, step_val) in trace.iter().enumerate() {`);
    lines.push(`        if !step_val["event"].is_null() { return Err(format!("step {}: unexpected event", idx)); }`);
  }
  emitReplayObservations(crateName, env, model, lines);
  lines.push(`    }`);
  lines.push(`    Ok(())`);
  lines.push(`}`);
  lines.push("");
  return lines.join("\n");
}

function emitReplayTestRs(crateName: string, metas: ReplayModMeta[]): string {
  const fns = metas
    .filter((m) => m.model.name !== "num")
    .map((m) => emitReplayFnForModel(crateName, m));

  const dispatch = metas
    .filter((m) => m.model.name !== "num")
    .map((m) => `        ${escapeRustStr(m.model.name)} => replay_${rustModName(m.model.name).replace(/^r#/, "")}(trace, wire_roundtrip)?,`);

  return [
    `// GENERATED by vibestack. Do not edit.`,
    `#![allow(dead_code, unused_variables, non_camel_case_types, clippy::too_many_lines, clippy::clone_on_copy, clippy::useless_format, clippy::get_first)]`,
    ``,
    ...fns,
    `#[test]`,
    `fn replay_traces() -> Result<(), String> {`,
    `    let Ok(trace_path) = std::env::var("VIBESTACK_REPLAY_TRACES") else {`,
    `        return Ok(());`,
    `    };`,
    `    let wire_roundtrip = std::env::var("VIBESTACK_WIRE_ROUNDTRIP").ok().as_deref() == Some("1");`,
    `    let content = std::fs::read_to_string(&trace_path).map_err(|e| format!("failed to read {}: {}", trace_path, e))?;`,
    `    let mut replayed = 0_usize;`,
    `    for (line_no, line) in content.lines().enumerate() {`,
    `        let trimmed = line.trim();`,
    `        if trimmed.is_empty() { continue; }`,
    `        let rec: serde_json::Value = serde_json::from_str(trimmed).map_err(|e| format!("line {}: invalid JSON: {}", line_no + 1, e))?;`,
    `        let module = rec.get("module").and_then(|v| v.as_str()).ok_or_else(|| format!("line {}: missing module", line_no + 1))?;`,
    `        let trace = rec.get("trace").and_then(|v| v.as_array()).ok_or_else(|| format!("line {}: missing trace array", line_no + 1))?;`,
    `        match module {`,
    ...dispatch,
    `            other => return Err(format!("line {}: unknown module {}", line_no + 1, other)),`,
    `        }`,
    `        replayed += 1;`,
    `    }`,
    `    if replayed == 0 { return Err("empty replay input".into()); }`,
    `    eprintln!("VibeStack replayed {replayed} traces");`,
    `    Ok(())`,
    `}`,
    ``,
  ].join("\n");
}

function buildProptestStrategy(
  crateName: string,
  env: RustModuleEnv,
  t0: Json,
  depth = 0,
  boundary = false,
): string {
  const types = env.types;
  if (depth > 4) {
    const resolved = types.resolve(t0);
    if (resolved.kind === "list") return `Just(alloc::vec::Vec::<${env.rustType(resolved.elem)}>::new()).boxed()`;
    if (resolved.kind === "set") return `Just(alloc::collections::BTreeSet::<${env.rustType(types.setElem(resolved))}>::new()).boxed()`;
    if (resolved.kind === "fun") return `Just(alloc::collections::BTreeMap::<${env.rustType(resolved.arg)}, ${env.rustType(resolved.res)}>::new()).boxed()`;
  }
  if (types.isSecret(t0)) {
    const d = types.typedef(t0.name);
    const secTy = env.rustType(t0);
    const innerStrat = buildProptestStrategy(crateName, env, d.type, depth + 1, boundary);
    const innerCodec = env.wireCodec(d.type);
    return `(${innerStrat}).prop_filter_map("secret wire", |v| { let jv = ${crateName}::_machine::wire_to_value::<${innerCodec}>(&v).ok()?; serde_json::from_value::<${secTy}>(jv).ok() }).boxed()`;
  }
  const nk = types.numericKind(t0);
  if (nk) {
    switch (nk) {
      case "int":
      case "SafeInt":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![0_i64, 1, -1, ${crateName}::_machine::SAFE_INT_MIN, ${crateName}::_machine::SAFE_INT_MAX]), 4 => -1000_i64..=1000_i64].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_i64, 1, -1]), 4 => -1000_i64..=1000_i64].boxed()`;
      case "I64":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![0_i64, 1, -1, i64::MIN, i64::MAX, ${crateName}::_machine::SAFE_INT_MIN, ${crateName}::_machine::SAFE_INT_MAX]), 4 => -1000_i64..=1000_i64].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_i64, 1, -1]), 4 => -1000_i64..=1000_i64].boxed()`;
      case "U64":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![0_u64, 1, u64::MAX]), 4 => 0_u64..=1000_u64].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_u64, 1]), 4 => 0_u64..=1000_u64].boxed()`;
      case "I128":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![0_i128, 1, -1, i128::MIN, i128::MAX]), 4 => -1000_i128..=1000_i128].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_i128, 1, -1]), 4 => -1000_i128..=1000_i128].boxed()`;
      case "U128":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![0_u128, 1, u128::MAX]), 4 => 0_u128..=1000_u128].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_u128, 1]), 4 => 0_u128..=1000_u128].boxed()`;
      case "I256":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![${crateName}::_machine::I256::from_i64(0), ${crateName}::_machine::I256::from_i64(1), ${crateName}::_machine::I256::from_i64(-1), ${crateName}::_machine::I256::from_i64(i64::MIN), ${crateName}::_machine::I256::from_i64(i64::MAX)]), 4 => (-1000_i64..=1000_i64).prop_map(${crateName}::_machine::I256::from_i64)].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_i64, 1, -1]).prop_map(${crateName}::_machine::I256::from_i64), 4 => (-1000_i64..=1000_i64).prop_map(${crateName}::_machine::I256::from_i64)].boxed()`;
      case "U256":
        return boundary
          ? `prop_oneof![1 => prop::sample::select(alloc::vec![ruint::aliases::U256::ZERO, ruint::aliases::U256::from(1_u64), ruint::aliases::U256::from(u64::MAX), ruint::aliases::U256::MAX]), 4 => (0_u64..=1000_u64).prop_map(ruint::aliases::U256::from)].boxed()`
          : `prop_oneof![1 => prop::sample::select(alloc::vec![0_u64, 1]).prop_map(ruint::aliases::U256::from), 4 => (0_u64..=1000_u64).prop_map(ruint::aliases::U256::from)].boxed()`;
      case "BigInt":
        return `(-1000_i64..=1000_i64).boxed()`;
    }
  }
  const t = types.resolve(t0);
  if (t.kind === "bool") return `any::<bool>().boxed()`;
  if (t.kind === "str") return `"[a-z0-9_-]{0,8}".boxed()`;
  if (t.kind === "list") return `proptest::collection::vec(${buildProptestStrategy(crateName, env, t.elem, depth + 1, boundary)}, 0..4).boxed()`;
  if (t.kind === "set") return `proptest::collection::btree_set(${buildProptestStrategy(crateName, env, types.setElem(t), depth + 1, boundary)}, 0..4).boxed()`;
  if (t.kind === "fun") {
    return `proptest::collection::btree_map(${buildProptestStrategy(crateName, env, t.arg, depth + 1, boundary)}, ${buildProptestStrategy(crateName, env, t.res, depth + 1, boundary)}, 0..4).boxed()`;
  }
  if (t.kind === "sum" && !types.tagged(t)) {
    const ty = env.rustType(t0);
    const arms = types.fields(t).map((f) => `Just(${ty}::${rustTypeIdent(f.fieldName)})`);
    return `prop_oneof![${arms.join(", ")}].boxed()`;
  }
  if (types.tagged(t)) {
    const ty = env.rustType(t0);
    const decl = t0.kind === "sum" ? types.named(t0, "sum") : t0.kind === "const" ? types.typedef(t0.name) : undefined;
    const sum = decl ? types.resolve(decl.type) : t;
    const arms = types.fields(sum).map((f) => {
      const vName = rustTypeIdent(f.fieldName);
      const carried = types.payload(f);
      if (!carried) return `Just(${ty}::${vName}).boxed()`;
      const fields = types.fields(carried);
      return buildStructProptest(crateName, env, `${ty}::${vName}`, fields.map((cf) => ({ name: cf.fieldName, type: cf.fieldType })), depth + 1, boundary);
    });
    return `prop_oneof![${arms.join(", ")}].boxed()`;
  }
  if (t.kind === "rec") {
    const ty = env.rustType(t0);
    const decl = t0.kind === "rec" ? types.named(t0, "rec") : t0.kind === "const" ? types.typedef(t0.name) : undefined;
    const rec = decl ? types.resolve(decl.type) : t;
    const fields = types.fields(rec);
    return buildStructProptest(crateName, env, ty, fields.map((f) => ({ name: f.fieldName, type: f.fieldType })), depth + 1, boundary);
  }
  return `Just(()).boxed()`;
}

function nestTuple<T>(items: T[]): { expr: (leaf: (x: T, i: number) => string) => string; pat: (leaf: (x: T, i: number) => string) => string } {
  const build = (slice: { item: T; idx: number }[]): { e: (leaf: (x: T, i: number) => string) => string; p: (leaf: (x: T, i: number) => string) => string } => {
    if (slice.length === 1) {
      return {
        e: (leaf) => leaf(slice[0].item, slice[0].idx),
        p: (leaf) => leaf(slice[0].item, slice[0].idx),
      };
    }
    if (slice.length <= 8) {
      return {
        e: (leaf) => `(${slice.map((s) => leaf(s.item, s.idx)).join(", ")})`,
        p: (leaf) => `(${slice.map((s) => leaf(s.item, s.idx)).join(", ")})`,
      };
    }
    const mid = Math.ceil(slice.length / 2);
    const left = build(slice.slice(0, mid));
    const right = build(slice.slice(mid));
    return {
      e: (leaf) => `(${left.e(leaf)}, ${right.e(leaf)})`,
      p: (leaf) => `(${left.p(leaf)}, ${right.p(leaf)})`,
    };
  };
  const built = build(items.map((item, idx) => ({ item, idx })));
  return { expr: built.e, pat: built.p };
}

function buildStructProptest(
  crateName: string,
  env: RustModuleEnv,
  ctor: string,
  fields: readonly { name: string; type: Json }[],
  depth: number,
  boundary = false,
): string {
  if (!fields.length) return `Just(${ctor} {}).boxed()`;
  const tup = nestTuple([...fields]);
  const stratTuple = tup.expr((f) => buildProptestStrategy(crateName, env, f.type, depth + 1, boundary));
  const patTuple = tup.pat((_f, i) => `f_${i}`);
  const assign = fields.map((f, i) => `${rustIdent(f.name)}: f_${i}`).join(", ");
  return `${stratTuple}.prop_map(|${patTuple}| ${ctor} { ${assign} }).boxed()`;
}

function buildEventStrategyExpr(
  crateName: string,
  env: RustModuleEnv,
  modPath: string,
  roles: Roles,
  boundary: boolean,
): string {
  const eventArms = roles.transitions.map((t) => {
    const vName = toPascalCase(t.name);
    const carried = t.params.filter((p) => p.name !== SENDER);
    if (!carried.length) return `Just(${modPath}::Event::${vName}).boxed()`;
    return buildStructProptest(crateName, env, `${modPath}::Event::${vName}`, carried, 0, boundary);
  });
  return `prop_oneof![${eventArms.join(", ")}].boxed()`;
}

function emitStrategiesRs(model: Model, usesRuint: boolean): string {
  const ir = model.ir;
  const env = buildModuleEnv(ir, false, usesRuint, "crate");
  const roles = ir.roles;
  const modPath = `crate::${rustModName(model.name)}`;
  const lines: string[] = [
    `// GENERATED from ${ir.source} by vibestack. Do not edit.`,
    `#![allow(dead_code, unused_imports, unused_variables, clippy::too_many_lines)]`,
    ``,
    `use proptest::prelude::*;`,
    ``,
  ];

  const emittedFns = new Set<string>();
  if (roles.stateType) {
    const stateType = stateTypeOf(env, roles);
    emittedFns.add("arb_state");
    lines.push(
      `pub fn arb_state() -> BoxedStrategy<${env.rustType(stateType)}> {`,
      `    ${buildProptestStrategy("crate", env, stateType, 0, false)}`,
      `}`,
      ``,
    );
    emittedFns.add("arb_state_wire");
    lines.push(
      `pub fn arb_state_wire() -> BoxedStrategy<${env.rustType(stateType)}> {`,
      `    ${buildProptestStrategy("crate", env, stateType, 0, true)}`,
      `}`,
      ``,
    );
    if (roles.transitions.length > 0) {
      emittedFns.add("arb_event");
      lines.push(
        `pub fn arb_event() -> BoxedStrategy<${modPath}::Event> {`,
        `    ${buildEventStrategyExpr("crate", env, modPath, roles, false)}`,
        `}`,
        ``,
      );
      emittedFns.add("arb_event_wire");
      lines.push(
        `pub fn arb_event_wire() -> BoxedStrategy<${modPath}::Event> {`,
        `    ${buildEventStrategyExpr("crate", env, modPath, roles, true)}`,
        `}`,
        ``,
      );
    }
  }
  if (roles.sender) {
    emittedFns.add("arb_sender");
    lines.push(
      `pub fn arb_sender() -> BoxedStrategy<${env.rustType(roles.sender)}> {`,
      `    ${buildProptestStrategy("crate", env, roles.sender, 0, false)}`,
      `}`,
      ``,
    );
  }
  for (const d of ir.localTypedefs) {
    const fnName = `arb_${rustIdent(d.name).replace(/^r#/, "")}`;
    if (emittedFns.has(fnName)) continue;
    emittedFns.add(fnName);
    const ref: Json = { kind: "const", name: d.name };
    lines.push(
      `pub fn ${fnName}() -> BoxedStrategy<${env.rustType(ref)}> {`,
      `    ${buildProptestStrategy("crate", env, ref, 0, true)}`,
      `}`,
      ``,
    );
  }
  for (const c of roles.checks) {
    if (env.opaqueCallers.has(c.predicate)) continue;
    const fnName = `arb_${rustIdent(c.name).replace(/^r#/, "")}`;
    if (emittedFns.has(fnName)) continue;
    emittedFns.add(fnName);
    const vName = rustTypeIdent(c.name);
    lines.push(
      `pub fn ${fnName}() -> BoxedStrategy<${modPath}::${vName}> {`,
      `    (${buildProptestStrategy("crate", env, c.of, 0, false)}).prop_filter_map(${escapeRustStr(c.predicate)}, |v| ${modPath}::${vName}::try_from(v).ok()).boxed()`,
      `}`,
      ``,
    );
  }
  return lines.join("\n");
}

function sampleWireDuplicateElement(env: RustModuleEnv, elemType: Json): string | undefined {
  const nk = env.types.numericKind(elemType);
  if (nk === "int" || nk === "SafeInt") return "serde_json::json!(1)";
  if (nk !== undefined && nk !== "BigInt") return `serde_json::json!("1")`;
  const r = env.types.resolve(elemType);
  if (r.kind === "str") return `serde_json::json!("dup")`;
  if (r.kind === "bool") return "serde_json::json!(true)";
  if (r.kind === "sum" && !env.types.tagged(r)) {
    const first = env.types.fields(r)[0];
    if (first) return `serde_json::json!(${escapeRustStr(first.fieldName)})`;
  }
  return undefined;
}

function emitMalformedWireCases(
  env: RustModuleEnv,
  roles: Roles,
  modPath: string,
  stateCanSer: boolean,
  invNeedsOpaque: boolean,
): string[] {
  const body: string[] = [];
  if (stateCanSer && !invNeedsOpaque && roles.stateType) {
    const stateType = stateTypeOf(env, roles);
    const stResolved = env.types.resolve(stateType);
    const stNk = env.types.numericKind(stateType);
    body.push(`    let init = ${modPath}::initial();`);
    body.push(`    assert!(${modPath}::parse_state(&serde_json::Value::Null).is_none());`);
    if (stNk === "int" || stNk === "SafeInt") {
      body.push(`    assert!(${modPath}::parse_state(&serde_json::json!(9_007_199_254_740_992_i64)).is_none());`);
      body.push(`    assert!(${modPath}::parse_state(&serde_json::json!(-9_007_199_254_740_992_i64)).is_none());`);
    } else if (stNk !== undefined && stNk !== "BigInt") {
      body.push(`    assert!(${modPath}::parse_state(&serde_json::json!("01")).is_none());`);
      body.push(`    assert!(${modPath}::parse_state(&serde_json::json!("+1")).is_none());`);
    } else if (stResolved.kind === "set") {
      const dup = sampleWireDuplicateElement(env, env.types.setElem(stResolved));
      if (dup) body.push(`    assert!(${modPath}::parse_state(&serde_json::json!([${dup}, ${dup}])).is_none());`);
    } else if (stResolved.kind === "rec") {
      const fields = env.types.fields(stResolved);
      body.push(
        `    if let Ok(base_val) = ${modPath}::encode_state_value(&init)`,
        `        && let Some(base_obj) = base_val.as_object()`,
        `    {`,
        `        let mut extra_obj = base_obj.clone();`,
        `        extra_obj.insert(String::from("__vibestack_unknown_field"), serde_json::json!(true));`,
        `        assert!(${modPath}::parse_state(&serde_json::Value::Object(extra_obj)).is_none());`,
      );
      if (fields.length > 0) {
        const firstName = escapeRustStr(fields[0]!.fieldName);
        body.push(
          `        let mut missing_obj = base_obj.clone();`,
          `        missing_obj.remove(${firstName});`,
          `        assert!(${modPath}::parse_state(&serde_json::Value::Object(missing_obj)).is_none());`,
          `        let mut wrong_type_obj = base_obj.clone();`,
          `        wrong_type_obj.insert(String::from(${firstName}), serde_json::Value::Null);`,
          `        assert!(${modPath}::parse_state(&serde_json::Value::Object(wrong_type_obj)).is_none());`,
        );
      }
      const safeField = fields.find((f) => {
        const nk = env.types.numericKind(f.fieldType);
        return nk === "int" || nk === "SafeInt";
      });
      if (safeField) {
        body.push(
          `        let mut overflow_obj = base_obj.clone();`,
          `        overflow_obj.insert(String::from(${escapeRustStr(safeField.fieldName)}), serde_json::json!(9_007_199_254_740_992_i64));`,
          `        assert!(${modPath}::parse_state(&serde_json::Value::Object(overflow_obj)).is_none());`,
        );
      }
      const decField = fields.find((f) => {
        const nk = env.types.numericKind(f.fieldType);
        return nk !== undefined && nk !== "int" && nk !== "SafeInt" && nk !== "BigInt";
      });
      if (decField) {
        body.push(
          `        let mut noncanon_obj = base_obj.clone();`,
          `        noncanon_obj.insert(String::from(${escapeRustStr(decField.fieldName)}), serde_json::json!("01"));`,
          `        assert!(${modPath}::parse_state(&serde_json::Value::Object(noncanon_obj)).is_none());`,
        );
      }
      const setField = fields.find((f) => env.types.resolve(f.fieldType).kind === "set");
      if (setField) {
        const dup = sampleWireDuplicateElement(env, env.types.setElem(env.types.resolve(setField.fieldType)));
        if (dup) {
          body.push(
            `        let mut dup_set_obj = base_obj.clone();`,
            `        dup_set_obj.insert(String::from(${escapeRustStr(setField.fieldName)}), serde_json::json!([${dup}, ${dup}]));`,
            `        assert!(${modPath}::parse_state(&serde_json::Value::Object(dup_set_obj)).is_none());`,
          );
        }
      }
      body.push(`    }`);
    }
  }
  body.push(
    `    assert!(${modPath}::parse_event(&serde_json::json!({"type": "__vibestack_unknown_event"})).is_none());`,
    `    assert!(${modPath}::parse_event(&serde_json::json!({})).is_none());`,
    `    assert!(${modPath}::parse_event(&serde_json::Value::Null).is_none());`,
  );
  if (roles.sender) {
    body.push(`    assert!(${modPath}::parse_sender(&serde_json::Value::Null).is_none());`);
    body.push(`    assert!(${modPath}::parse_sender(&serde_json::json!({"__vibestack_bad_sender": true})).is_none());`);
    const sr = env.types.resolve(roles.sender);
    if (sr.kind === "sum" && !env.types.tagged(sr)) {
      body.push(`    assert!(${modPath}::parse_sender(&serde_json::json!("__vibestack_invalid_sender")).is_none());`);
    }
  }
  return body;
}

function emitModuleValueProptests(
  crateName: string,
  env: RustModuleEnv,
  modIdent: string,
  modPath: string,
  lines: string[],
): boolean {
  const ir = env.ir;
  const roles = ir.roles;
  let emitted = false;

  for (const d of ir.localTypedefs) {
    if (!env.types.isSecret({ kind: "const", name: d.name })) continue;
    const innerResolved = env.types.resolve(d.type);
    const secName = rustTypeIdent(d.name);
    const secSlug = rustIdent(d.name).replace(/^r#/, "");
    emitted = true;
    if (innerResolved.kind === "str") {
      lines.push(
        `proptest! {`,
        `    #![proptest_config(vibestack_proptest_config())]`,
        `    #[test]`,
        `    fn prop_${modIdent}_secret_${secSlug}_redacted(raw in "[A-Za-z0-9_-]{4,24}") {`,
        `        let sec: ${modPath}::${secName} = serde_json::from_value(serde_json::Value::String(raw.clone()))`,
        `            .map_err(|e| TestCaseError::fail(e.to_string()))?;`,
        `        let dbg = format!("{:?}", sec);`,
        `        prop_assert_eq!(&dbg, ${escapeRustStr(`<Secret:${secName}>`)});`,
        `        prop_assert!(!dbg.contains(&raw));`,
        `    }`,
        `}`,
        ``,
      );
    } else {
      const innerStrat = buildProptestStrategy(crateName, env, d.type, 0, false);
      const innerCodec = env.wireCodec(d.type);
      lines.push(
        `proptest! {`,
        `    #![proptest_config(vibestack_proptest_config())]`,
        `    #[test]`,
        `    fn prop_${modIdent}_secret_${secSlug}_redacted(raw in ${innerStrat}) {`,
        `        let jv = ${crateName}::_machine::wire_to_value::<${innerCodec}>(&raw)`,
        `            .map_err(|e| TestCaseError::fail(e.to_string()))?;`,
        `        let sec: ${modPath}::${secName} = serde_json::from_value(jv)`,
        `            .map_err(|e| TestCaseError::fail(e.to_string()))?;`,
        `        let dbg = format!("{:?}", sec);`,
        `        prop_assert_eq!(&dbg, ${escapeRustStr(`<Secret:${secName}>`)});`,
        `    }`,
        `}`,
        ``,
      );
    }
  }

  for (const c of roles.checks) {
    if (env.opaqueCallers.has(c.predicate)) continue;
    emitted = true;
    const vName = rustTypeIdent(c.name);
    const cSlug = rustIdent(c.name).replace(/^r#/, "");
    const innerStrat = buildProptestStrategy(crateName, env, c.of, 0, false);
    const predArg = env.isCopy(c.of) ? "raw" : "&raw";
    const canSer = !env.hasSecretIn(c.of);
    const innerCodec = env.wireCodec(c.of);
    lines.push(
      `proptest! {`,
      `    #![proptest_config(vibestack_proptest_config())]`,
      `    #[test]`,
      `    fn prop_${modIdent}_valid_${cSlug}(raw in ${innerStrat}) {`,
      `        let expected_ok = ${modPath}::${rustIdent(c.predicate)}(${predArg});`,
      `        let res = ${modPath}::${vName}::try_from(raw.clone());`,
      `        prop_assert_eq!(res.is_ok(), expected_ok);`,
      ...(canSer
        ? [
            `        if let Ok(valid) = res {`,
            `            prop_assert_eq!(valid.as_ref(), &raw);`,
            `            let json = serde_json::to_string(&valid).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
            `            let rt: ${modPath}::${vName} = serde_json::from_str(&json).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
            `            prop_assert_eq!(rt, valid);`,
            `        } else {`,
            `            let json = ${crateName}::_machine::wire_to_string::<${innerCodec}>(&raw).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
            `            prop_assert!(serde_json::from_str::<${modPath}::${vName}>(&json).is_err());`,
            `        }`,
          ]
        : []),
      `    }`,
      `}`,
      ``,
    );
  }

  for (const law of roles.laws) {
    if (env.opaqueCallers.has(law.name)) continue;
    emitted = true;
    const lawSlug = rustIdent(law.name).replace(/^r#/, "");
    if (law.params.length === 0) {
      lines.push(
        `#[test]`,
        `fn test_${modIdent}_${lawSlug}() {`,
        `    assert!(${modPath}::${rustIdent(law.name)}());`,
        `}`,
        ``,
      );
    } else {
      const tup = nestTuple(law.params);
      const stratTuple = tup.expr((p) => buildProptestStrategy(crateName, env, p.type, 0, false));
      const patTuple = tup.pat((_p, i) => `p_${i}`);
      const callArgs = law.params.map((p, i) => (env.isCopy(p.type) ? `p_${i}` : `&p_${i}`)).join(", ");
      lines.push(
        `proptest! {`,
        `    #![proptest_config(vibestack_proptest_config())]`,
        `    #[test]`,
        `    fn prop_${modIdent}_${lawSlug}(${patTuple} in ${stratTuple}) {`,
        `        prop_assert!(${modPath}::${rustIdent(law.name)}(${callArgs}));`,
        `    }`,
        `}`,
        ``,
      );
    }
  }
  return emitted;
}

function emitPropertiesTestRs(crateName: string, metas: ReplayModMeta[]): string {
  const lines: string[] = [
    `// GENERATED by vibestack. Do not edit.`,
    `#![allow(dead_code, unused_imports, unused_variables, non_camel_case_types, clippy::too_many_lines, clippy::clone_on_copy)]`,
    ``,
    `extern crate alloc;`,
    ``,
    `use proptest::prelude::*;`,
    ``,
    `fn vibestack_proptest_config() -> ProptestConfig {`,
    `    let cases = std::env::var("PROPTEST_CASES")`,
    `        .ok()`,
    `        .and_then(|raw| raw.parse::<u32>().ok())`,
    `        .filter(|&n| n > 0)`,
    `        .unwrap_or(64);`,
    `    ProptestConfig::with_cases(cases)`,
    `}`,
    ``,
  ];

  let emittedAny = false;
  for (const meta of metas) {
    const { model, stateCanSer, eventCanSer, usesRuint } = meta;
    if (model.name === "num") continue;
    const ir = model.ir;
    const modIdent = rustModName(model.name).replace(/^r#/, "");
    const modPath = `${crateName}::${rustModName(model.name)}`;
    const env = buildModuleEnv(ir, false, usesRuint, crateName);
    const roles = ir.roles;

    if (emitModuleValueProptests(crateName, env, modIdent, modPath, lines)) {
      emittedAny = true;
    }

    if (!roles.stateType) continue;
    emittedAny = true;

    const hasSender = Boolean(roles.sender);
    const senderCopy = roles.sender ? env.isCopy(roles.sender) : true;
    const arbSenderFn = `arb_${modIdent}_sender`;
    if (hasSender && roles.sender) {
      lines.push(
        `fn ${arbSenderFn}() -> BoxedStrategy<${env.rustType(roles.sender)}> {`,
        `    ${buildProptestStrategy(crateName, env, roles.sender, 0, false)}`,
        `}`,
        ``,
      );
      if (!env.hasSecretIn(roles.sender)) {
        const senderCodec = env.wireCodec(roles.sender);
        lines.push(
          `proptest! {`,
          `    #![proptest_config(vibestack_proptest_config())]`,
          `    #[test]`,
          `    fn prop_${modIdent}_sender_wire_roundtrip(by in ${arbSenderFn}()) {`,
          `        let jv = ${crateName}::_machine::wire_to_value::<${senderCodec}>(&by).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
          `        prop_assert_eq!(${modPath}::parse_sender(&jv), Some(by));`,
          `    }`,
          `}`,
          ``,
        );
      }
    }

    const arbEventFn = `arb_${modIdent}_event`;
    const arbEventWireFn = `arb_${modIdent}_event_wire`;
    if (roles.transitions.length > 0) {
      lines.push(
        `fn ${arbEventFn}() -> BoxedStrategy<${modPath}::Event> {`,
        `    ${buildEventStrategyExpr(crateName, env, modPath, roles, false)}`,
        `}`,
        ``,
        `fn ${arbEventWireFn}() -> BoxedStrategy<${modPath}::Event> {`,
        `    ${buildEventStrategyExpr(crateName, env, modPath, roles, true)}`,
        `}`,
        ``,
      );

      if (eventCanSer) {
        lines.push(
          `proptest! {`,
          `    #![proptest_config(vibestack_proptest_config())]`,
          `    #[test]`,
          `    fn prop_${modIdent}_event_wire_roundtrip(ev in ${arbEventWireFn}()) {`,
          `        let json = ${modPath}::encode_event_str(&ev).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
          `        let parsed = ${modPath}::parse_event_str(&json);`,
          `        prop_assert_eq!(parsed, Some(ev));`,
          `    }`,
          `}`,
          ``,
        );
      }
    }

    const invNeedsOpaque = roles.always.some((a) => env.opaqueCallers.has(a));
    const malformedBody = emitMalformedWireCases(env, roles, modPath, stateCanSer, invNeedsOpaque);
    lines.push(
      `#[test]`,
      `fn test_${modIdent}_malformed_wire_rejected() {`,
      ...malformedBody,
      `}`,
      ``,
    );

    if (roles.opaques.length > 0 || roles.transitions.length === 0) continue;

    const hasContextStepInv = roles.steps.some((s) => s.via || s.out);
    const byPass = hasSender ? (senderCopy ? ", by" : ", &by") : "";
    const senderCapCreate = hasSender ? `let sender_cap = ${crateName}::_machine::Sender::authenticated(by.clone());` : "";
    const senderCapPass = hasSender ? ", &sender_cap" : "";
    const seqStrat = hasSender
      ? `proptest::collection::vec((${arbEventFn}(), ${arbSenderFn}()), 0..8)`
      : `proptest::collection::vec(${arbEventFn}(), 0..8)`;
    const loopBinding = hasSender ? `(ev, by)` : `ev`;

    lines.push(
      `proptest! {`,
      `    #![proptest_config(vibestack_proptest_config())]`,
      `    #[test]`,
      `    fn prop_${modIdent}_invariants_and_refusal_idempotence(steps in ${seqStrat}) {`,
      `        let mut state = ${modPath}::initial();`,
      `        prop_assert!(${modPath}::inv(&state));`,
      `        for ${loopBinding} in steps {`,
      `            ${senderCapCreate}`,
      `            if ${modPath}::enabled(&state, &ev${byPass}) {`,
      `                let prev = state.clone();`,
      `                let next = ${modPath}::step(&state, &ev${byPass});`,
      ...(roles.output
        ? [
            `                let next_out = next.out;`,
            `                let next_state = next.state;`,
          ]
        : [
            `                let next_state = next;`,
          ]),
      `                prop_assert!(${modPath}::inv(&next_state));`,
      `                prop_assert!(${modPath}::step_inv(&prev, &next_state));`,
      ...(hasContextStepInv
        ? [
            `                prop_assert!(${modPath}::step_inv_with_context(&prev, ev.event_type(), &next_state${roles.output ? ", &next_out" : ""}));`,
          ]
        : []),
      ...(stateCanSer
        ? [
            `                let json = ${modPath}::encode_state_str(&next_state).map_err(|e| TestCaseError::fail(e.to_string()))?;`,
            `                prop_assert_eq!(${modPath}::parse_state_str(&json), Some(next_state.clone()));`,
          ]
        : []),
      `                state = next_state;`,
      `            } else {`,
      `                let unchanged = ${modPath}::step(&state, &ev${byPass});`,
      `                let unchanged_state = ${roles.output ? "unchanged.state" : "unchanged"};`,
      `                prop_assert_eq!(&unchanged_state, &state);`,
      `                let rejected = ${modPath}::accept(&state, &ev${senderCapPass});`,
      `                prop_assert!(matches!(rejected, Err(${crateName}::_machine::CoreError::Rejected)));`,
      `            }`,
      `        }`,
      `    }`,
      `}`,
      ``,
    );
  }

  if (!emittedAny) {
    lines.push(
      `#[test]`,
      `fn test_properties_smoke() {`,
      `    use ${crateName}::_machine::{checked_add_safe, checked_sub_safe, SAFE_INT_MIN, SAFE_INT_MAX};`,
      `    assert_eq!(checked_add_safe(SAFE_INT_MAX - 1, 1), Ok(SAFE_INT_MAX));`,
      `    assert!(checked_add_safe(SAFE_INT_MAX, 1).is_err());`,
      `    assert_eq!(checked_sub_safe(SAFE_INT_MIN + 1, 1), Ok(SAFE_INT_MIN));`,
      `    assert!(checked_sub_safe(SAFE_INT_MIN, 1).is_err());`,
      `}`,
      ``,
    );
  }

  return lines.join("\n");
}

export function emitRustOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  const specsByName = new Map(ctx.specs.map((s) => [s.name, s]));
  const modelsToEmit = ctx.needed
    .map((name) => ({ name, spec: specsByName.get(name), model: ctx.models.get(name) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind));

  if (!modelsToEmit.length) return { files };

  let usesRuint = false;
  for (const { model } of modelsToEmit) {
    const scan = scanNumericKinds(model.ir);
    if (scan.usesBigInt) {
      fail(`${model.name}: BigInt is not supported in no_std Rust without the bigint feature; use I64, U64, I128, U128, I256, or U256`);
    }
    if (scan.usesRuint) usesRuint = true;
  }

  const packageName = generatedPackageName(ctx);
  const crateName = rustTypeIdent(packageName);
  const uniffi = ctx.owner.faces.uniffi;
  const emitProptest = ctx.owner.faces.proptest !== false;
  const emulateEntries = readEmulateManifestEntries(ctx.root);
  const hasEmulate = emulateEntries !== undefined;

  const machineModNames: string[] = [];
  const conformanceModNames: string[] = [];
  const strategyModNames: string[] = [];
  const kindsModNames: string[] = [];
  const replayMetas: ReplayModMeta[] = [];
  const extraFiles: EmittedFile[] = [];

  for (const { name, model } of modelsToEmit) {
    const { code, stateCanSer, eventCanSer } = emitRustModule(model.ir, { uniffi, usesRuint });
    const cleanMod = rustModName(name).replace(/^r#/, "");
    extraFiles.push({ path: `src/${cleanMod}.rs`, content: code });
    replayMetas.push({ model, stateCanSer, eventCanSer, usesRuint });
    if (name !== "num" && model.ir.roles.stateType) {
      machineModNames.push(name);
      extraFiles.push({
        path: `src/${cleanMod}_machine.rs`,
        content: emitMachineWrapperRs(model, usesRuint, stateCanSer),
      });
      if (stateCanSer) {
        conformanceModNames.push(name);
        extraFiles.push({
          path: `src/${cleanMod}_conformance.rs`,
          content: emitTypedConformanceRs(model, usesRuint),
        });
      }
    }
    if (emitProptest && name !== "num") {
      strategyModNames.push(name);
      extraFiles.push({
        path: `src/${cleanMod}_strategies.rs`,
        content: emitStrategiesRs(model, usesRuint),
      });
    }
    const instances = collectKindInstances(ctx, name, model);
    if (instances.length > 0) {
      kindsModNames.push(name);
      extraFiles.push({
        path: `src/${cleanMod}_kinds.rs`,
        content: emitKindsRs(model, instances),
      });
    }
  }

  const ownerManifest = path.join(ctx.ownerDir, "Cargo.toml");
  const standaloneWorkspace = isWorkspaceManifest(ownerManifest) && !isGenInWorkspace(ctx.ownerDir, ownerManifest);
  files.push({ path: "Cargo.toml", content: emitCargoToml(packageName, usesRuint, uniffi, emitProptest, standaloneWorkspace) });
  files.push({
    path: "src/lib.rs",
    content: emitLibRs(
      modelsToEmit.map((m) => m.name),
      machineModNames,
      conformanceModNames,
      strategyModNames,
      kindsModNames,
      hasEmulate,
      uniffi,
    ),
  });
  files.push({ path: "src/_machine.rs", content: emitMachineRs(usesRuint) });
  files.push({ path: "src/_conformance.rs", content: CONFORMANCE_RS });
  if (emulateEntries !== undefined) {
    files.push({ path: "src/_emulate.rs", content: emitEmulateRs(emulateEntries) });
  }
  files.push(...extraFiles);
  files.push({ path: "tests/replay.rs", content: emitReplayTestRs(crateName, replayMetas) });
  if (emitProptest) {
    files.push({ path: "tests/properties.rs", content: emitPropertiesTestRs(crateName, replayMetas) });
  }
  return { files };
}
