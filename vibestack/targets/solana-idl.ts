import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { SENDER } from "../gen/classify.ts";
import type { Json } from "../gen/types.ts";
import type { ModuleIR } from "./types.ts";

export type CodamaParityCode =
  | "invalid-idl"
  | "instruction-missing"
  | "instruction-undocumented"
  | "arg-unbounded-int"
  | "arg-missing"
  | "arg-extra"
  | "arg-type-mismatch"
  | "signer-missing"
  | "signer-ambiguous"
  | "account-missing"
  | "account-unbounded-int"
  | "account-field-missing"
  | "account-field-type-mismatch"
  | "error-missing"
  | "sdk-stale";

export interface CodamaParityIssue {
  readonly code: CodamaParityCode;
  readonly severity: "error" | "warning";
  readonly subject: string;
  readonly message: string;
}

export interface CodamaTypeNode {
  readonly kind: string;
  readonly format?: string;
  readonly name?: string;
  readonly item?: CodamaTypeNode;
  readonly type?: CodamaTypeNode;
  readonly fields?: readonly CodamaStructFieldNode[];
  readonly variants?: readonly CodamaEnumVariantNode[];
}

export interface CodamaStructFieldNode {
  readonly kind?: "structFieldTypeNode";
  readonly name: string;
  readonly type: CodamaTypeNode;
}

export interface CodamaEnumVariantNode {
  readonly kind?: string;
  readonly name: string;
  readonly struct?: CodamaTypeNode;
}

export interface CodamaInstructionAccountNode {
  readonly kind?: "instructionAccountNode";
  readonly name: string;
  readonly isWritable?: boolean;
  readonly isSigner?: boolean | "either";
  readonly isOptional?: boolean;
}

export interface CodamaInstructionArgumentNode {
  readonly kind?: "instructionArgumentNode";
  readonly name: string;
  readonly type: CodamaTypeNode;
}

export interface CodamaInstructionNode {
  readonly kind?: "instructionNode";
  readonly name: string;
  readonly accounts: readonly CodamaInstructionAccountNode[];
  readonly arguments: readonly CodamaInstructionArgumentNode[];
}

export interface CodamaAccountNode {
  readonly kind?: "accountNode";
  readonly name: string;
  readonly data: CodamaTypeNode;
}

export interface CodamaDefinedTypeNode {
  readonly kind?: "definedTypeNode";
  readonly name: string;
  readonly type: CodamaTypeNode;
}

export interface CodamaErrorNode {
  readonly kind?: "errorNode";
  readonly name: string;
  readonly code: number;
  readonly message?: string;
}

export interface CodamaProgramNode {
  readonly kind?: "programNode";
  readonly name: string;
  readonly publicKey?: string;
  readonly instructions: readonly CodamaInstructionNode[];
  readonly accounts: readonly CodamaAccountNode[];
  readonly definedTypes: readonly CodamaDefinedTypeNode[];
  readonly errors: readonly CodamaErrorNode[];
}

export interface CodamaRootNode {
  readonly kind: "rootNode";
  readonly standard?: string;
  readonly version?: string;
  readonly program: CodamaProgramNode;
}

export interface CodamaParityOptions {
  readonly unmodeledInstructions?: ReadonlySet<string> | readonly string[];
  readonly allowOptionalSigner?: boolean;
  readonly sdkHash?: string;
  readonly sdkDir?: string;
}

// eslint-disable-next-line no-control-regex
export function solanaText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

const SOLANA_FIELDS = new Set(["name", "kind", "type", "fieldName", "guard", "variant", "base", "defined", "generic"]);

export function solanaValue(value: unknown, seen: WeakMap<object, unknown> = new WeakMap(), field?: string): unknown {
  // Keys read however they are spelled; only the identifier fields above
  // are canonicalised as values, every other string round-trips verbatim
  // (whitespace, line breaks, ZWNJ/ZWJ included). Non-plain values pass
  // through, cycles/shared references stay shared via the memo, colliding
  // keys keep the first value, and __proto__ lands as an own property.
  if (typeof value === "string") return field !== undefined && SOLANA_FIELDS.has(field) ? solanaText(value) : value;
  if (Array.isArray(value)) {
    if (seen.has(value)) return seen.get(value);
    const items: unknown[] = [];
    seen.set(value, items);
    for (const item of value) items.push(solanaValue(item, seen, field));
    return items;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return seen.get(value);
    const plain: Record<string, unknown> = {};
    seen.set(value, plain);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const name = solanaText(key);
      if (Object.hasOwn(plain, name)) {
        // Two keys that plain-read the same are a clash, never a silent drop.
        if (JSON.stringify(plain[name]) !== JSON.stringify(solanaValue(item, seen, name)))
          throw new Error(`Solana IDL keys collide after canonicalisation: ${name}`);
        continue;
      }
      Object.defineProperty(plain, name, { value: solanaValue(item, seen, name), enumerable: true, writable: true, configurable: true });
    }
    return plain;
  }
  return value;
}

export function solanaName(value: unknown): string {
  return typeof value === "string" ? solanaText(value) : ""
}

export const SOLANA_INT_FORMATS: Readonly<Record<string, string>> = {
  U8: "u8",
  I8: "i8",
  U16: "u16",
  I16: "i16",
  U32: "u32",
  I32: "i32",
  U64: "u64",
  I64: "i64",
  U128: "u128",
  I128: "i128",
};

export const PUBKEY_ALIASES = new Set(["Pubkey", "PublicKey", "Address"]);
export const BYTES_ALIASES = new Set(["Bytes", "Bytes32", "Bytes64"]);

export function normalizeName(name: string): string {
  name = solanaText(name);
  const stripped = name.startsWith("step_") ? name.slice(5) : name;
  return stripped
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normalizeAnchorStructFields(rawFields: unknown): CodamaStructFieldNode[] {
  return Array.isArray(rawFields)
    ? rawFields.filter(isObject).map((f) => ({
      kind: "structFieldTypeNode" as const,
      name: String(f.name ?? ""),
      type: normalizeAnchorType(f.type),
    }))
    : [];
}

function normalizeAnchorEnumVariants(rawVariants: unknown): CodamaEnumVariantNode[] {
  return Array.isArray(rawVariants)
    ? rawVariants.filter(isObject).map((v) => ({
      name: String(v.name ?? ""),
      ...(Array.isArray(v.fields)
        ? { struct: { kind: "structTypeNode", fields: normalizeAnchorStructFields(v.fields) } }
        : {}),
    }))
    : [];
}

export function collectQuintErrorVariants(ir: ModuleIR): readonly { readonly base: string; readonly variant: string }[] {
  const out: { base: string; variant: string }[] = [];
  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    if (!/(?:Error|Refusal)$/.test(base)) continue;
    const resolved = ir.types.resolve(def.type);
    if (resolved.kind !== "sum") continue;
    for (const v of ir.types.fields(resolved)) out.push({ base, variant: v.fieldName });
  }
  return out;
}

function normalizeAnchorType(raw: unknown): CodamaTypeNode {
  if (typeof raw === "string") {
    switch (raw) {
      case "bool": return { kind: "booleanTypeNode" };
      case "string": return { kind: "stringTypeNode" };
      case "bytes": return { kind: "bytesTypeNode" };
      case "pubkey":
      case "publicKey": return { kind: "publicKeyTypeNode" };
      case "u8":
      case "i8":
      case "u16":
      case "i16":
      case "u32":
      case "i32":
      case "u64":
      case "i64":
      case "u128":
      case "i128":
      case "f32":
      case "f64":
        return { kind: "numberTypeNode", format: raw };
      default:
        return { kind: "definedTypeLinkNode", name: raw };
    }
  }
  if (!isObject(raw)) return { kind: "unknownTypeNode" };
  if (typeof raw.kind === "string") return raw as unknown as CodamaTypeNode;
  if ("vec" in raw) return { kind: "arrayTypeNode", item: normalizeAnchorType(raw.vec) };
  if ("option" in raw || "coption" in raw) {
    return { kind: "optionTypeNode", item: normalizeAnchorType(raw.option ?? raw.coption) };
  }
  if ("array" in raw && Array.isArray(raw.array)) {
    const [elem] = raw.array;
    return elem === "u8" ? { kind: "bytesTypeNode" } : { kind: "arrayTypeNode", item: normalizeAnchorType(elem) };
  }
  if ("defined" in raw) {
    const def = raw.defined;
    const name = typeof def === "string" ? def : isObject(def) && typeof def.name === "string" ? def.name : "";
    return { kind: "definedTypeLinkNode", name };
  }
  if (raw.kind === "struct" || Array.isArray(raw.fields)) {
    return { kind: "structTypeNode", fields: normalizeAnchorStructFields(raw.fields) };
  }
  if (raw.kind === "enum" || Array.isArray(raw.variants)) {
    return { kind: "enumTypeNode", variants: normalizeAnchorEnumVariants(raw.variants) };
  }
  return { kind: "unknownTypeNode" };
}

function flattenAnchorAccounts(rawAccounts: unknown): CodamaInstructionAccountNode[] {
  if (!Array.isArray(rawAccounts)) return [];
  const out: CodamaInstructionAccountNode[] = [];
  for (const item of rawAccounts) {
    if (!isObject(item)) continue;
    if (Array.isArray(item.accounts)) {
      out.push(...flattenAnchorAccounts(item.accounts));
      continue;
    }
    const rawSigner = item.isSigner ?? item.signer;
    const isSigner: boolean | "either" = rawSigner === "either" ? "either" : Boolean(rawSigner);
    const isWritable = Boolean(item.isWritable ?? item.writable ?? item.isMut);
    out.push({
      kind: "instructionAccountNode",
      name: String(item.name ?? ""),
      isSigner,
      isWritable,
      isOptional: Boolean(item.isOptional ?? item.optional),
    });
  }
  return out;
}

function normalizeAnchorStructDef(rawType: unknown): CodamaTypeNode {
  if (!isObject(rawType)) return { kind: "structTypeNode", fields: [] };
  if (rawType.kind === "struct") {
    return { kind: "structTypeNode", fields: normalizeAnchorStructFields(rawType.fields) };
  }
  if (rawType.kind === "enum") {
    return { kind: "enumTypeNode", variants: normalizeAnchorEnumVariants(rawType.variants) };
  }
  return normalizeAnchorType(rawType);
}

export function normalizeToCodama(idl: unknown): CodamaRootNode {
  idl = solanaValue(idl);
  if (!isObject(idl)) {
    throw new Error("Solana IDL must be a JSON object (Codama v1 rootNode or Anchor 0.30+ IDL)");
  }

  if (idl.kind === "rootNode" && isObject(idl.program)) {
    const prog = idl.program;
    const instructions: CodamaInstructionNode[] = Array.isArray(prog.instructions)
      ? prog.instructions.filter(isObject).map((ix) => ({
        kind: "instructionNode",
        name: String(ix.name ?? ""),
        accounts: flattenAnchorAccounts(ix.accounts),
        arguments: Array.isArray(ix.arguments)
          ? ix.arguments.filter(isObject).map((arg) => ({
            kind: "instructionArgumentNode",
            name: String(arg.name ?? ""),
            type: normalizeAnchorType(arg.type),
          }))
          : [],
      }))
      : [];
    const accounts: CodamaAccountNode[] = Array.isArray(prog.accounts)
      ? prog.accounts.filter(isObject).map((acc) => ({
        kind: "accountNode",
        name: String(acc.name ?? ""),
        data: normalizeAnchorType(acc.data),
      }))
      : [];
    const definedTypes: CodamaDefinedTypeNode[] = Array.isArray(prog.definedTypes)
      ? prog.definedTypes.filter(isObject).map((dt) => ({
        kind: "definedTypeNode",
        name: String(dt.name ?? ""),
        type: normalizeAnchorType(dt.type),
      }))
      : [];
    const errors: CodamaErrorNode[] = Array.isArray(prog.errors)
      ? prog.errors.filter(isObject).map((err) => ({
        kind: "errorNode",
        name: String(err.name ?? ""),
        code: typeof err.code === "number" ? err.code : 0,
        ...(typeof err.message === "string" ? { message: err.message } : {}),
      }))
      : [];
    return {
      kind: "rootNode",
      ...(typeof idl.standard === "string" ? { standard: idl.standard } : {}),
      ...(typeof idl.version === "string" ? { version: idl.version } : {}),
      program: {
        kind: "programNode",
        name: String(prog.name ?? ""),
        ...(typeof prog.publicKey === "string" ? { publicKey: prog.publicKey } : {}),
        instructions,
        accounts,
        definedTypes,
        errors,
      },
    };
  }

  if (Array.isArray(idl.instructions)) {
    const meta = isObject(idl.metadata) ? idl.metadata : {};
    const progName = String(meta.name ?? idl.name ?? "program");
    const typeMap = new Map<string, CodamaTypeNode>();
    const definedTypes: CodamaDefinedTypeNode[] = [];
    if (Array.isArray(idl.types)) {
      for (const t of idl.types) {
        if (!isObject(t) || typeof t.name !== "string") continue;
        const normalized = normalizeAnchorStructDef(t.type);
        typeMap.set(t.name, normalized);
        definedTypes.push({ kind: "definedTypeNode", name: t.name, type: normalized });
      }
    }

    const instructions: CodamaInstructionNode[] = idl.instructions.filter(isObject).map((ix) => ({
      kind: "instructionNode",
      name: String(ix.name ?? ""),
      accounts: flattenAnchorAccounts(ix.accounts),
      arguments: Array.isArray(ix.args)
        ? ix.args.filter(isObject).map((arg) => ({
          kind: "instructionArgumentNode",
          name: String(arg.name ?? ""),
          type: normalizeAnchorType(arg.type),
        }))
        : [],
    }));

    const accounts: CodamaAccountNode[] = Array.isArray(idl.accounts)
      ? idl.accounts.filter(isObject).map((acc) => {
        const name = String(acc.name ?? "");
        const data = acc.type ? normalizeAnchorStructDef(acc.type) : typeMap.get(name) ?? { kind: "structTypeNode", fields: [] };
        return { kind: "accountNode", name, data };
      })
      : [];

    const errors: CodamaErrorNode[] = Array.isArray(idl.errors)
      ? idl.errors.filter(isObject).map((err) => ({
        kind: "errorNode",
        name: String(err.name ?? ""),
        code: typeof err.code === "number" ? err.code : 0,
        ...(typeof err.msg === "string" ? { message: err.msg } : typeof err.message === "string" ? { message: err.message } : {}),
      }))
      : [];

    return {
      kind: "rootNode",
      standard: "codama",
      version: "1.0.0",
      program: {
        kind: "programNode",
        name: progName,
        ...(typeof idl.address === "string" ? { publicKey: idl.address } : {}),
        instructions,
        accounts,
        definedTypes,
        errors,
      },
    };
  }

  throw new Error("Unrecognized Solana IDL format: expected Codama v1 (`kind: \"rootNode\"`) or Anchor 0.30+ IDL with `instructions`");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function computeIdlHash(idl: unknown): string {
  const normalized = normalizeToCodama(idl);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

function aliasBaseName(ir: ModuleIR, t: Json): string | undefined {
  if (!t || typeof t !== "object" || t.kind !== "const") return undefined;
  const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
  const raw = def?.base ?? String(t.name);
  return raw.includes("::") ? raw.split("::").pop() : raw;
}

function resolveSolanaIntFormat(ir: ModuleIR, t: Json): string | undefined {
  if (!t || typeof t !== "object") return undefined;
  if (t.kind === "const") {
    const base = aliasBaseName(ir, t);
    if (base && SOLANA_INT_FORMATS[base]) return SOLANA_INT_FORMATS[base];
    const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
    if (def) return resolveSolanaIntFormat(ir, def.type);
  }
  const nk = ir.types.numericKind(t);
  if (nk && SOLANA_INT_FORMATS[nk]) return SOLANA_INT_FORMATS[nk];
  return undefined;
}

function isPubkeyType(ir: ModuleIR, t: Json): boolean {
  if (!t || typeof t !== "object" || t.kind !== "const") return false;
  const base = aliasBaseName(ir, t);
  if (base && PUBKEY_ALIASES.has(base)) return true;
  const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
  return def ? isPubkeyType(ir, def.type) : false;
}

function isBytesType(ir: ModuleIR, t: Json): boolean {
  if (!t || typeof t !== "object" || t.kind !== "const") return false;
  const base = aliasBaseName(ir, t);
  if (base && BYTES_ALIASES.has(base)) return true;
  const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
  return def ? isBytesType(ir, def.type) : false;
}

export function unwrapCodamaType(
  node: CodamaTypeNode,
  definedTypes: ReadonlyMap<string, CodamaTypeNode>,
  depth = 0,
): CodamaTypeNode {
  if (depth > 12) return node;
  if (node.kind === "definedTypeLinkNode" && node.name) {
    const target = definedTypes.get(node.name) ?? definedTypes.get(normalizeName(node.name));
    return target ? unwrapCodamaType(target, definedTypes, depth + 1) : node;
  }
  if ((node.kind === "sizePrefixTypeNode" || node.kind === "fixedSizeTypeNode") && node.type) {
    return unwrapCodamaType(node.type, definedTypes, depth + 1);
  }
  return node;
}

export function describeCodamaType(node: CodamaTypeNode): string {
  node = solanaValue(node) as CodamaTypeNode;
  if (node.kind === "numberTypeNode") return node.format ?? "number";
  if (node.kind === "publicKeyTypeNode") return "publicKey";
  if (node.kind === "booleanTypeNode") return "bool";
  if (node.kind === "stringTypeNode") return "string";
  if (node.kind === "bytesTypeNode") return "bytes";
  if (node.kind === "arrayTypeNode") return `array<${node.item ? describeCodamaType(node.item) : "unknown"}>`;
  if (node.kind === "definedTypeLinkNode") return node.name ?? "defined";
  return node.kind;
}

export function indexDefinedTypes(program: CodamaRootNode["program"]): Map<string, CodamaTypeNode> {
  program = solanaValue(program) as CodamaRootNode["program"];
  const definedTypes = new Map<string, CodamaTypeNode>();
  for (const dt of program.definedTypes) {
    if (definedTypes.has(dt.name))
      throw new Error(`Solana IDL defined types collide after canonicalisation: ${dt.name}`);
    definedTypes.set(dt.name, dt.type);
    definedTypes.set(normalizeName(dt.name), dt.type);
  }
  return definedTypes;
}

export type ScalarSolanaExpectation =
  | { readonly kind: "int"; readonly format: string }
  | { readonly kind: "pubkey" }
  | { readonly kind: "bytes" }
  | { readonly kind: "unbounded-int"; readonly label: string }
  | { readonly kind: "bool" }
  | { readonly kind: "str" };

export function checkScalarCodamaParity(
  expected: ScalarSolanaExpectation,
  actual: CodamaTypeNode,
  subject: string,
  unboundedCode: "arg-unbounded-int" | "account-unbounded-int",
  mismatchCode: "arg-type-mismatch" | "account-field-type-mismatch",
  issues: CodamaParityIssue[],
): void {
  expected = solanaValue(expected) as ScalarSolanaExpectation;
  actual = solanaValue(actual) as CodamaTypeNode;
  subject = solanaText(subject);
  const mismatch = (expectedDesc: string) => {
    issues.push({
      code: mismatchCode,
      severity: "error",
      subject,
      message: `${subject}: Quint expects ${expectedDesc}, but Codama IDL declares ${describeCodamaType(actual)}`,
    });
  };
  switch (expected.kind) {
    case "int":
      if (actual.kind !== "numberTypeNode" || actual.format !== expected.format) mismatch(expected.format);
      return;
    case "pubkey":
      if (actual.kind !== "publicKeyTypeNode") mismatch("Pubkey (publicKeyTypeNode)");
      return;
    case "bytes":
      if (actual.kind !== "bytesTypeNode" && !(actual.kind === "arrayTypeNode" && actual.item?.format === "u8")) {
        mismatch("Bytes (bytesTypeNode)");
      }
      return;
    case "unbounded-int":
      issues.push({
        code: unboundedCode,
        severity: "error",
        subject,
        message: `${subject}: raw unbounded Quint integer "${expected.label}" is forbidden on Solana; use a bounded type from std/num.md (U64, U128, I64, I128, U32, or U8)`,
      });
      return;
    case "bool":
      if (actual.kind !== "booleanTypeNode") mismatch("bool");
      return;
    case "str":
      if (actual.kind !== "stringTypeNode") mismatch("str (stringTypeNode)");
      return;
  }
}

export function checkCodamaArrayNode(
  actual: CodamaTypeNode,
  subject: string,
  mismatchCode: "arg-type-mismatch" | "account-field-type-mismatch",
  issues: CodamaParityIssue[],
): CodamaTypeNode | undefined {
  if (actual.kind === "arrayTypeNode" && actual.item) return actual.item;
  issues.push({
    code: mismatchCode,
    severity: "error",
    subject,
    message: `${subject}: Quint expects List/Set (arrayTypeNode), but Codama IDL declares ${describeCodamaType(actual)}`,
  });
  return undefined;
}

export function resolveAccountFieldsOrReport(
  accountName: string,
  idlAcc: CodamaAccountNode | undefined,
  definedTypes: ReadonlyMap<string, CodamaTypeNode>,
  issues: CodamaParityIssue[],
): { readonly idlAcc: CodamaAccountNode; readonly fields: Map<string, CodamaStructFieldNode> } | undefined {
  if (!idlAcc) {
    issues.push({
      code: "account-missing",
      severity: "error",
      subject: accountName,
      message: `Account "${accountName}" declared in Quint state has no matching Codama accountNode`,
    });
    return undefined;
  }
  const dataStruct = unwrapCodamaType(idlAcc.data, definedTypes);
  const fields = new Map((dataStruct.fields ?? []).map((f) => [normalizeName(f.name), f]));
  return { idlAcc, fields };
}

function checkTypeParity(
  ir: ModuleIR,
  quintType: Json,
  codamaNode: CodamaTypeNode,
  definedTypes: ReadonlyMap<string, CodamaTypeNode>,
  subject: string,
  unboundedCode: "arg-unbounded-int" | "account-unbounded-int",
  mismatchCode: "arg-type-mismatch" | "account-field-type-mismatch",
  issues: CodamaParityIssue[],
): void {
  const actual = unwrapCodamaType(codamaNode, definedTypes);
  const intFmt = resolveSolanaIntFormat(ir, quintType);
  if (intFmt) return checkScalarCodamaParity({ kind: "int", format: intFmt }, actual, subject, unboundedCode, mismatchCode, issues);
  if (isPubkeyType(ir, quintType)) return checkScalarCodamaParity({ kind: "pubkey" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (isBytesType(ir, quintType)) return checkScalarCodamaParity({ kind: "bytes" }, actual, subject, unboundedCode, mismatchCode, issues);

  const resolved = ir.types.resolve(quintType);
  if (resolved.kind === "int") {
    return checkScalarCodamaParity({ kind: "unbounded-int", label: ir.types.numericKind(quintType) ?? "int" }, actual, subject, unboundedCode, mismatchCode, issues);
  }
  if (resolved.kind === "bool") return checkScalarCodamaParity({ kind: "bool" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (resolved.kind === "str") return checkScalarCodamaParity({ kind: "str" }, actual, subject, unboundedCode, mismatchCode, issues);
  if (resolved.kind === "list" || resolved.kind === "set") {
    const item = checkCodamaArrayNode(actual, subject, mismatchCode, issues);
    if (item) checkTypeParity(ir, resolved.elem, item, definedTypes, `${subject}[]`, unboundedCode, mismatchCode, issues);
    return;
  }
  if (resolved.kind === "rec") {
    if (actual.kind !== "structTypeNode") {
      issues.push({
        code: mismatchCode,
        severity: "error",
        subject,
        message: `${subject}: Quint expects record (structTypeNode), but Codama IDL declares ${describeCodamaType(actual)}`,
      });
      return;
    }
    const idlFields = new Map((actual.fields ?? []).map((f) => [normalizeName(f.name), f]));
    for (const qf of ir.types.fields(resolved)) {
      const match = idlFields.get(normalizeName(qf.fieldName));
      if (!match) {
        issues.push({
          code: mismatchCode,
          severity: "error",
          subject: `${subject}.${qf.fieldName}`,
          message: `${subject}: missing struct field "${qf.fieldName}" in Codama IDL`,
        });
      } else {
        checkTypeParity(ir, qf.fieldType, match.type, definedTypes, `${subject}.${qf.fieldName}`, unboundedCode, mismatchCode, issues);
      }
    }
    return;
  }
  if (resolved.kind === "sum") {
    if (actual.kind !== "enumTypeNode") {
      issues.push({
        code: mismatchCode,
        severity: "error",
        subject,
        message: `${subject}: Quint expects sum type (enumTypeNode), but Codama IDL declares ${describeCodamaType(actual)}`,
      });
      return;
    }
    const idlVariants = new Set((actual.variants ?? []).map((v) => normalizeName(v.name)));
    for (const qv of ir.types.fields(resolved)) {
      if (!idlVariants.has(normalizeName(qv.fieldName))) {
        issues.push({
          code: mismatchCode,
          severity: "error",
          subject: `${subject}::${qv.fieldName}`,
          message: `${subject}: missing enum variant "${qv.fieldName}" in Codama IDL`,
        });
      }
    }
  }
}

export function readRecordedSdkHash(sdkDir: string): string | undefined {
  for (const name of [".vibestack-idl-hash", "codama.hash", ".idl-hash"]) {
    const file = path.join(sdkDir, name);
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8").trim();
      if (text) return text;
    }
  }
  for (const name of ["index.ts", "index.js"]) {
    const file = path.join(sdkDir, name);
    if (!fs.existsSync(file)) continue;
    const match = fs.readFileSync(file, "utf8").match(/vibestack-idl-hash:\s*([0-9a-f]{64})/i);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function checkCodamaSdkHash(
  idl: unknown,
  opts: { readonly sdkHash?: string; readonly sdkDir?: string; readonly subject: string },
): CodamaParityIssue | undefined {
  if (opts.sdkHash === undefined && opts.sdkDir === undefined) return undefined;
  const expectedHash = computeIdlHash(idl);
  const actualHash = opts.sdkHash ?? (opts.sdkDir ? readRecordedSdkHash(opts.sdkDir) : undefined);
  if (!actualHash || actualHash !== expectedHash) {
    return {
      code: "sdk-stale",
      severity: "error",
      subject: opts.sdkDir ?? opts.subject,
      message: `Codama TypeScript SDK hash (${actualHash ?? "missing"}) does not match current IDL hash (${expectedHash}); regenerate the Codama client`,
    };
  }
  return undefined;
}

function declaredRec(ir: ModuleIR, t0: Json): Json {
  const resolved = ir.types.resolve(t0);
  if (resolved.kind !== "rec") return resolved;
  const decl = t0.kind === "const" ? ir.types.typedef(t0.name) : ir.types.named(t0, "rec");
  return decl ? ir.types.resolve(decl.type) : resolved;
}

function checkAccountsParity(
  ir: ModuleIR,
  program: CodamaProgramNode,
  definedTypes: ReadonlyMap<string, CodamaTypeNode>,
  issues: CodamaParityIssue[],
): void {
  if (!ir.roles.stateType) return;
  const resolvedState = declaredRec(ir, ir.roles.stateType);
  if (resolvedState.kind !== "rec") return;

  const accountsByNorm = new Map<string, CodamaAccountNode>();
  for (const acc of program.accounts) accountsByNorm.set(normalizeName(acc.name), acc);

  const accountSpecs: { name: string; record: Json }[] = [];
  for (const field of ir.types.fields(resolvedState)) {
    const fResolved = ir.types.resolve(field.fieldType);
    if (fResolved.kind === "fun") {
      const valResolved = declaredRec(ir, fResolved.res);
      if (valResolved.kind === "rec") {
        const named = fResolved.res.kind === "const"
          ? ir.types.typedef(fResolved.res.name)
          : ir.types.named(fResolved.res, "rec");
        accountSpecs.push({
          name: named?.base ?? named?.name ?? field.fieldName,
          record: valResolved,
        });
      }
    }
  }

  if (!accountSpecs.length && program.accounts.length === 1) {
    accountSpecs.push({ name: program.accounts[0].name, record: resolvedState });
  }

  for (const specAcc of accountSpecs) {
    const normAcc = normalizeName(specAcc.name);
    const idlAcc = accountsByNorm.get(normAcc)
      ?? (program.accounts.length === 1 ? program.accounts[0] : undefined);
    const matchedAcc = resolveAccountFieldsOrReport(specAcc.name, idlAcc, definedTypes, issues);
    if (!matchedAcc) continue;
    const { idlAcc: resolvedAcc, fields: idlFields } = matchedAcc;
    for (const qf of ir.types.fields(specAcc.record)) {
      const fNorm = normalizeName(qf.fieldName);
      const idlField = idlFields.get(fNorm);
      if (!idlField) {
        issues.push({
          code: "account-field-missing",
          severity: "error",
          subject: `${specAcc.name}.${qf.fieldName}`,
          message: `Account "${specAcc.name}" field "${qf.fieldName}" is missing from Codama accountNode "${resolvedAcc.name}"`,
        });
        continue;
      }
      checkTypeParity(
        ir,
        qf.fieldType,
        idlField.type,
        definedTypes,
        `${specAcc.name}.${qf.fieldName}`,
        "account-unbounded-int",
        "account-field-type-mismatch",
        issues,
      );
    }
  }
}

function checkErrorsParity(ir: ModuleIR, program: CodamaProgramNode, issues: CodamaParityIssue[]): void {
  const idlErrors = new Set(program.errors.map((e) => normalizeName(e.name)));

  for (const t of ir.roles.transitions) {
    if (!t.guard) continue;
    const guardNorm = normalizeName(t.guard);
    const strippedGuard = guardNorm.replace(/^can_/, "");
    const candidates = [
      guardNorm,
      `${guardNorm}_failed`,
      strippedGuard,
      `${strippedGuard}_failed`,
      `${strippedGuard}_refused`,
    ];
    if (!candidates.some((c) => idlErrors.has(c))) {
      issues.push({
        code: "error-missing",
        severity: "error",
        subject: t.guard,
        message: `Guard "${t.guard}" has no matching Codama errorNode (expected e.g. "${t.guard}" or "${strippedGuard}_failed")`,
      });
    }
  }

  for (const { base, variant } of collectQuintErrorVariants(ir)) {
    if (!idlErrors.has(normalizeName(variant))) {
      issues.push({
        code: "error-missing",
        severity: "error",
        subject: `${base}::${variant}`,
        message: `Error variant "${variant}" from Quint type "${base}" is missing in Codama program errors`,
      });
    }
  }
}

export function validateCodamaParity(
  ir: ModuleIR,
  idl: unknown,
  options: CodamaParityOptions = {},
): CodamaParityIssue[] {
  let root: CodamaRootNode;
  try {
    root = normalizeToCodama(idl);
  } catch (error) {
    return [{
      code: "invalid-idl",
      severity: "error",
      subject: ir.name,
      message: error instanceof Error ? error.message : String(error),
    }];
  }

  const issues: CodamaParityIssue[] = [];
  const program = root.program;
  const definedTypes = indexDefinedTypes(program);

  const unmodeled = new Set(
    [...(options.unmodeledInstructions ?? [])].map((n) => normalizeName(n)),
  );
  const ixByNorm = new Map<string, CodamaInstructionNode>();
  for (const ix of program.instructions) {
    ixByNorm.set(normalizeName(ix.name), ix);
  }

  const matchedIxs = new Set<string>();
  for (const t of ir.roles.transitions) {
    const tNorm = normalizeName(t.name);
    const ix = ixByNorm.get(tNorm);
    if (!ix) {
      issues.push({
        code: "instruction-missing",
        severity: "error",
        subject: t.name,
        message: `Quint transition "${t.name}" has no matching Codama instructionNode`,
      });
      continue;
    }
    matchedIxs.add(tNorm);

    const hasSender = t.params.some((p) => p.name === SENDER);
    if (hasSender) {
      const hasRequiredSigner = ix.accounts.some((acc) => acc.isSigner === true);
      if (!hasRequiredSigner) {
        const hasOptionalSigner = ix.accounts.some((acc) => acc.isSigner === "either");
        if (hasOptionalSigner && !options.allowOptionalSigner) {
          issues.push({
            code: "signer-ambiguous",
            severity: "error",
            subject: t.name,
            message: `P0 signer violation: transition "${t.name}" requires \`by\`, but Codama instruction "${ix.name}" only declares isSigner: "either"`,
          });
        } else if (!hasOptionalSigner) {
          issues.push({
            code: "signer-missing",
            severity: "error",
            subject: t.name,
            message: `P0 signer violation: transition "${t.name}" takes \`by\`, so Codama instruction "${ix.name}" MUST declare an account with isSigner: true`,
          });
        }
      }
    }

    const ixAccountNames = new Set(ix.accounts.map((a) => normalizeName(a.name)));
    const ixArgsByNorm = new Map(ix.arguments.map((a) => [normalizeName(a.name), a]));
    const matchedArgs = new Set<string>();

    for (const p of t.params) {
      if (p.name === SENDER) continue;
      const pNorm = normalizeName(p.name);
      const idlArg = ixArgsByNorm.get(pNorm);
      if (!idlArg) {
        if (isPubkeyType(ir, p.type) && ixAccountNames.has(pNorm)) continue;
        const resolved = ir.types.resolve(p.type);
        if (resolved.kind === "int" && !resolveSolanaIntFormat(ir, p.type)) {
          issues.push({
            code: "arg-unbounded-int",
            severity: "error",
            subject: `${t.name}.${p.name}`,
            message: `${t.name}.${p.name}: raw unbounded Quint integer is forbidden on Solana; use std/num.md (U64, U128, I64, I128, U32, or U8)`,
          });
        }
        issues.push({
          code: "arg-missing",
          severity: "error",
          subject: `${t.name}.${p.name}`,
          message: `Parameter "${p.name}" of Quint transition "${t.name}" is missing from Codama instruction "${ix.name}" arguments`,
        });
        continue;
      }
      matchedArgs.add(pNorm);
      checkTypeParity(
        ir,
        p.type,
        idlArg.type,
        definedTypes,
        `${t.name}.${p.name}`,
        "arg-unbounded-int",
        "arg-type-mismatch",
        issues,
      );
    }

    for (const [argNorm, idlArg] of ixArgsByNorm) {
      if (!matchedArgs.has(argNorm) && argNorm !== "discriminator") {
        issues.push({
          code: "arg-extra",
          severity: "error",
          subject: `${ix.name}.${idlArg.name}`,
          message: `Codama instruction "${ix.name}" declares undocumented argument "${idlArg.name}" not present in Quint transition "${t.name}"`,
        });
      }
    }
  }

  for (const [ixNorm, ix] of ixByNorm) {
    if (!matchedIxs.has(ixNorm) && !unmodeled.has(ixNorm)) {
      issues.push({
        code: "instruction-undocumented",
        severity: "error",
        subject: ix.name,
        message: `Codama instruction "${ix.name}" is not modeled by any Quint transition in ${ir.name}`,
      });
    }
  }

  checkAccountsParity(ir, program, definedTypes, issues);
  checkErrorsParity(ir, program, issues);

  const sdkIssue = checkCodamaSdkHash(root, {
    sdkHash: options.sdkHash,
    sdkDir: options.sdkDir,
    subject: ir.name,
  });
  if (sdkIssue) issues.push(sdkIssue);

  return issues;
}
