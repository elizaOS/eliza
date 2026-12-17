import { SENDER } from "./classify.ts";
import { fail, type Json } from "./types.ts";
import type { EmitContext, EmitResult, EmittedFile, ModuleIR } from "../targets/types.ts";

// eslint-disable-next-line no-control-regex
export function solText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function solSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const solValueIdFields = new Set(["name", "kind", "type"])
const solValueSourceFields = new Set([])
export function solValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (solValueIdFields.has(field)) return solText(value)
    if (solValueSourceFields.has(field)) return solSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(solValue(item, depth + 1, seen, field))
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
      const clean = solText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (solValueIdFields.has(field) || solValueSourceFields.has(field)) ? field : clean
      const cleaned = solValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function solName(value: unknown): string {
  return typeof value === "string" ? solText(value) : ""
}

const SOLIDITY_KEYWORDS = new Set([
  "abstract", "address", "after", "alias", "anonymous", "apply", "as", "assembly", "auto",
  "bool", "break", "byte", "bytes", "calldata", "case", "catch", "constant", "constructor",
  "continue", "contract", "copyof", "days", "default", "define", "delete", "do", "else",
  "emit", "enum", "error", "ether", "event", "external", "fallback", "false", "final",
  "fixed", "for", "function", "gwei", "hours", "if", "immutable", "implements", "import",
  "in", "indexed", "inline", "int", "interface", "internal", "is", "let", "library",
  "macro", "mapping", "match", "memory", "minutes", "modifier", "mutable", "new", "null",
  "of", "override", "partial", "payable", "pragma", "private", "promise", "public", "pure",
  "receive", "reference", "relocatable", "return", "returns", "revert", "sealed", "seconds",
  "sizeof", "static", "storage", "string", "struct", "super", "supports", "switch", "this",
  "throw", "true", "try", "type", "typedef", "typeof", "ufixed", "uint", "unchecked",
  "using", "var", "view", "virtual", "weeks", "wei", "while",
]);

const BOUNDED_INT_TYPES: Readonly<Record<string, string>> = {
  U256: "uint256",
  I256: "int256",
  U128: "uint128",
  I128: "int128",
  U64: "uint64",
  I64: "int64",
  U32: "uint32",
  I32: "int32",
  U16: "uint16",
  I16: "int16",
  U8: "uint8",
  I8: "int8",
};

const SPECIAL_STR_TYPES: Readonly<Record<string, string>> = {
  Address: "address",
  Bytes32: "bytes32",
  Bytes: "bytes",
};

export interface SolidityEmitResult {
  readonly interfaceName: string;
  readonly interfacePath: string;
  readonly interfaceContent: string;
  readonly conformancePath: string;
  readonly conformanceContent: string;
  readonly replayPath: string;
  readonly replayContent: string;
  readonly files: readonly EmittedFile[];
}

export function toSolidityPascal(name: string): string {
  const parts = solText(name).split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 1 && /^[A-Z]/.test(parts[0])) return parts[0];
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("") || "Contract";
}

export function toSolidityCamel(name: string): string {
  name = solText(name);
  const stripped = name.startsWith("step_") ? name.slice(5) : name;
  const parts = stripped.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!parts.length) return "action";
  const head = parts[0].charAt(0).toLowerCase() + parts[0].slice(1);
  const tail = parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  return solIdent(head + tail);
}

function solIdent(name: string): string {
  const clean = solText(name).replace(/[^A-Za-z0-9_]/g, "_");
  const prefixed = /^[0-9]/.test(clean) ? `_${clean}` : clean || "_item";
  return SOLIDITY_KEYWORDS.has(prefixed) ? `${prefixed}_` : prefixed;
}

function aliasBaseName(ir: ModuleIR, t: Json): string | undefined {
  if (!t || typeof t !== "object" || t.kind !== "const") return undefined;
  const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
  const raw = def?.base ?? String(t.name);
  return raw.includes("::") ? raw.split("::").pop() : raw;
}

function resolveBoundedInt(ir: ModuleIR, t: Json): string | undefined {
  if (!t || typeof t !== "object") return undefined;
  if (t.kind === "const") {
    const base = aliasBaseName(ir, t);
    if (base && BOUNDED_INT_TYPES[base]) return BOUNDED_INT_TYPES[base];
    const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
    if (def) return resolveBoundedInt(ir, def.type);
  }
  const nk = ir.types.numericKind(t);
  if (nk && BOUNDED_INT_TYPES[nk]) return BOUNDED_INT_TYPES[nk];
  return undefined;
}

function resolveSpecialStr(ir: ModuleIR, t: Json): string | undefined {
  if (!t || typeof t !== "object" || t.kind !== "const") return undefined;
  const base = aliasBaseName(ir, t);
  if (base && SPECIAL_STR_TYPES[base]) return SPECIAL_STR_TYPES[base];
  const def = ir.typedefs.find((d) => d.name === t.name || d.base === t.name);
  if (def) return resolveSpecialStr(ir, def.type);
  return undefined;
}

function isSolidityValueType(solType: string): boolean {
  if (solType === "bool" || solType === "address" || solType === "bytes32") return true;
  if (/^u?int(?:8|16|32|64|128|256)$/.test(solType)) return true;
  return false;
}

function isIndexableEventType(solType: string, plainEnums: ReadonlySet<string>): boolean {
  return solType === "address" || solType === "bytes32" || solType === "bool" || /^u?int/.test(solType) || plainEnums.has(solType);
}

interface StructFieldMeta {
  readonly name: string;
  readonly solName: string;
  readonly solType: string;
}

interface TaggedUnionMeta {
  readonly tagName: string;
  readonly variants: readonly {
    readonly name: string;
    readonly solVariant: string;
    readonly payloadStruct?: string;
    readonly payloadField?: string;
  }[];
}

interface TypeEmitContext {
  readonly ir: ModuleIR;
  readonly plainEnums: Set<string>;
  readonly enumVariants: Map<string, readonly string[]>;
  readonly helperStructs: Map<string, string>;
  readonly structFields: Map<string, readonly StructFieldMeta[]>;
  readonly taggedUnions: Map<string, TaggedUnionMeta>;
  readonly emittedNamed: Set<string>;
}

function mapSolidityType(ctx: TypeEmitContext, t0: Json, where: string, mapEntryHint?: string): string {
  const { ir } = ctx;
  const bounded = resolveBoundedInt(ir, t0);
  if (bounded) return bounded;
  const special = resolveSpecialStr(ir, t0);
  if (special) return special;

  const resolved = ir.types.resolve(t0);
  if (resolved.kind === "int") {
    const kindName = ir.types.numericKind(t0) ?? "int";
    fail(
      `${ir.name}: unbounded Quint integer "${kindName}" is forbidden in Solidity at ${where}; `
      + `use a fixed-width integer from std/num.md (U256, I256, U128, I128, U64, I64, U32, or U8)`,
    );
  }
  if (resolved.kind === "bool") return "bool";
  if (resolved.kind === "str") return "string";
  if (resolved.kind === "list" || resolved.kind === "set") {
    const elemType = mapSolidityType(ctx, resolved.elem, `${where}[]`);
    return `${elemType}[]`;
  }
  if (resolved.kind === "fun") {
    const keyType = mapSolidityType(ctx, resolved.arg, `${where}.key`);
    const valType = mapSolidityType(ctx, resolved.res, `${where}.value`);
    const entryName = toSolidityPascal(mapEntryHint ?? `${keyType}_${valType}_entry`);
    const structName = entryName.endsWith("Entry") ? entryName : `${entryName}Entry`;
    if (!ctx.helperStructs.has(structName)) {
      ctx.helperStructs.set(
        structName,
        [
          `    struct ${structName} {`,
          `        ${keyType} key;`,
          `        ${valType} value;`,
          `    }`,
        ].join("\n"),
      );
      ctx.structFields.set(structName, [
        { name: "key", solName: "key", solType: keyType },
        { name: "value", solName: "value", solType: valType },
      ]);
    }
    return `${structName}[]`;
  }
  if (t0.kind === "const") {
    const def = ir.types.typedef(t0.name);
    return toSolidityPascal(def.base ?? def.name);
  }
  const named = ir.types.named(t0);
  if (named) return toSolidityPascal(named.base ?? named.name);
  return fail(`${ir.name}: unsupported Solidity type "${resolved.kind}" at ${where}`);
}

function paramLocation(solType: string, plainEnums: ReadonlySet<string>, location: "calldata" | "memory"): string {
  if (plainEnums.has(solType) || isSolidityValueType(solType)) return solType;
  return `${solType} ${location}`;
}

function isErrorTypedef(name: string): boolean {
  return /(?:Error|Refusal)$/.test(name);
}

function isOutputSumType(ir: ModuleIR, def: Json): boolean {
  if (!ir.roles.output) return false;
  const outList = ir.types.resolve(ir.roles.output.out);
  if (outList.kind !== "list") return false;
  const elem = outList.elem;
  if (elem.kind === "const") {
    const target = ir.types.typedef(elem.name);
    return target.name === def.name || (target.base !== undefined && target.base === def.base);
  }
  return ir.types.shape(def.type) === ir.types.shape(elem);
}

function isStateTypedef(ir: ModuleIR, def: Json): boolean {
  if (!ir.roles.stateType) return false;
  if (ir.roles.stateType.kind === "const") {
    const target = ir.types.typedef(ir.roles.stateType.name);
    return target.name === def.name;
  }
  return ir.types.shape(def.type) === ir.types.shape(ir.roles.stateType);
}

function isStepOutputRecord(ir: ModuleIR, def: Json): boolean {
  if (!ir.roles.output) return false;
  return ir.types.shape(def.type) === ir.types.shape(ir.roles.output.type);
}

function emitTypedefs(ctx: TypeEmitContext): string[] {
  const { ir } = ctx;
  const lines: string[] = [];

  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    if (BOUNDED_INT_TYPES[base] || SPECIAL_STR_TYPES[base]) continue;
    if (isStateTypedef(ir, def) || isStepOutputRecord(ir, def)) continue;
    const resolved = ir.types.resolve(def.type);
    if (resolved.kind === "sum" && !ir.types.tagged(resolved)) {
      if (isOutputSumType(ir, def) || isErrorTypedef(base)) continue;
      ctx.plainEnums.add(toSolidityPascal(base));
    }
  }

  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    if (BOUNDED_INT_TYPES[base] || SPECIAL_STR_TYPES[base]) continue;
    if (isStateTypedef(ir, def) || isStepOutputRecord(ir, def)) continue;
    if (isOutputSumType(ir, def) || isErrorTypedef(base)) continue;

    const solName = toSolidityPascal(base);
    if (ctx.emittedNamed.has(solName)) continue;
    const resolved = ir.types.resolve(def.type);

    if (resolved.kind === "sum" && !ir.types.tagged(resolved)) {
      ctx.emittedNamed.add(solName);
      const variants = ir.types.fields(resolved).map((f) => solIdent(f.fieldName));
      ctx.enumVariants.set(solName, variants);
      lines.push(`    enum ${solName} { ${variants.join(", ")} }`);
      lines.push("");
      continue;
    }

    if (ir.types.tagged(resolved)) {
      ctx.emittedNamed.add(solName);
      const variants = ir.types.fields(resolved);
      const tagName = `${solName}Tag`;
      const tagVariants = variants.map((v) => solIdent(v.fieldName));
      ctx.plainEnums.add(tagName);
      ctx.enumVariants.set(tagName, tagVariants);
      lines.push(`    enum ${tagName} { ${tagVariants.join(", ")} }`);
      const structFields = [`        ${tagName} tag;`];
      const taggedMeta: { name: string; solVariant: string; payloadStruct?: string; payloadField?: string }[] = [];
      for (const v of variants) {
        const carried = ir.types.payload(v);
        if (!carried) {
          taggedMeta.push({ name: v.fieldName, solVariant: solIdent(v.fieldName) });
          continue;
        }
        const payloadName = `${solName}_${toSolidityPascal(v.fieldName)}`;
        const pMeta: StructFieldMeta[] = [];
        const pFields = ir.types.fields(carried).map((f) => {
          const ft = mapSolidityType(ctx, f.fieldType, `type ${base}.${v.fieldName}.${f.fieldName}`, `${base}_${f.fieldName}`);
          const sn = solIdent(f.fieldName);
          pMeta.push({ name: f.fieldName, solName: sn, solType: ft });
          return `        ${ft} ${sn};`;
        });
        ctx.structFields.set(payloadName, pMeta);
        lines.push(`    struct ${payloadName} {`);
        lines.push(...pFields);
        lines.push(`    }`);
        const payloadField = toSolidityCamel(v.fieldName);
        structFields.push(`        ${payloadName} ${payloadField};`);
        taggedMeta.push({
          name: v.fieldName,
          solVariant: solIdent(v.fieldName),
          payloadStruct: payloadName,
          payloadField,
        });
      }
      ctx.taggedUnions.set(solName, { tagName, variants: taggedMeta });
      lines.push(`    struct ${solName} {`);
      lines.push(...structFields);
      lines.push(`    }`);
      lines.push("");
      continue;
    }

    if (resolved.kind === "rec") {
      ctx.emittedNamed.add(solName);
      const rMeta: StructFieldMeta[] = [];
      const recFields = ir.types.fields(resolved).map((f) => {
        const ft = mapSolidityType(ctx, f.fieldType, `type ${base}.${f.fieldName}`, `${base}_${f.fieldName}`);
        const sn = solIdent(f.fieldName);
        rMeta.push({ name: f.fieldName, solName: sn, solType: ft });
        return `        ${ft} ${sn};`;
      });
      ctx.structFields.set(solName, rMeta);
      lines.push(`    struct ${solName} {`);
      lines.push(...recFields);
      lines.push(`    }`);
      lines.push("");
      continue;
    }

    mapSolidityType(ctx, def.type, `type ${base}`);
  }

  return lines;
}

function declaredRec(ir: ModuleIR, t0: Json): Json {
  const resolved = ir.types.resolve(t0);
  if (resolved.kind !== "rec") return resolved;
  const decl = t0.kind === "const" ? ir.types.typedef(t0.name) : ir.types.named(t0, "rec");
  return decl ? ir.types.resolve(decl.type) : resolved;
}

function declaredSum(ir: ModuleIR, t0: Json): Json {
  const resolved = ir.types.resolve(t0);
  if (resolved.kind !== "sum") return resolved;
  const decl = t0.kind === "const" ? ir.types.typedef(t0.name) : ir.types.named(t0, "sum");
  return decl ? ir.types.resolve(decl.type) : resolved;
}

function emitEvents(ctx: TypeEmitContext): string[] {
  const { ir } = ctx;
  if (!ir.roles.output) return [];
  const outRec = declaredRec(ir, ir.roles.output.type);
  const outField = outRec.kind === "rec" ? ir.types.fields(outRec).find((f) => f.fieldName === "out")?.fieldType : undefined;
  const outList = ir.types.resolve(outField ?? ir.roles.output.out);
  if (outList.kind !== "list") return [];
  const elem = ir.types.resolve(outList.elem);
  const lines: string[] = [];

  if (elem.kind === "sum") {
    const sum = declaredSum(ir, outList.elem);
    for (const v of ir.types.fields(sum)) {
      const carried = ir.types.payload(v);
      const params: string[] = [];
      let indexedCount = 0;
      if (carried) {
        for (const f of ir.types.fields(carried)) {
          const ft = mapSolidityType(ctx, f.fieldType, `event ${v.fieldName}.${f.fieldName}`, `${v.fieldName}_${f.fieldName}`);
          const wantsIndex = (ft === "address" || ft === "bytes32" || /(?:id|owner|sender|account|token)$/i.test(f.fieldName))
            && isIndexableEventType(ft, ctx.plainEnums)
            && indexedCount < 3;
          if (wantsIndex) {
            indexedCount++;
            params.push(`${ft} indexed ${solIdent(f.fieldName)}`);
          } else {
            params.push(`${ft} ${solIdent(f.fieldName)}`);
          }
        }
      }
      lines.push(`    event ${toSolidityPascal(v.fieldName)}(${params.join(", ")});`);
    }
  } else if (elem.kind === "rec") {
    const rec = declaredRec(ir, outList.elem);
    const named = ir.types.named(outList.elem);
    const eventName = toSolidityPascal(named?.base ?? named?.name ?? "Output");
    let indexedCount = 0;
    const params = ir.types.fields(rec).map((f) => {
      const ft = mapSolidityType(ctx, f.fieldType, `event ${eventName}.${f.fieldName}`, `${eventName}_${f.fieldName}`);
      const wantsIndex = (ft === "address" || ft === "bytes32") && isIndexableEventType(ft, ctx.plainEnums) && indexedCount < 3;
      if (wantsIndex) {
        indexedCount++;
        return `${ft} indexed ${solIdent(f.fieldName)}`;
      }
      return `${ft} ${solIdent(f.fieldName)}`;
    });
    lines.push(`    event ${eventName}(${params.join(", ")});`);
  }

  if (lines.length) lines.push("");
  return lines;
}

function emitErrors(ctx: TypeEmitContext): string[] {
  const { ir } = ctx;
  const lines: string[] = [];
  const seen = new Set<string>();

  for (const t of ir.roles.transitions) {
    if (!t.guard) continue;
    const errName = toSolidityPascal(t.guard);
    if (seen.has(errName)) continue;
    seen.add(errName);
    const params = t.guardParams.map((gp) => {
      const param = t.params.find((p) => p.name === gp);
      const ft = param
        ? mapSolidityType(ctx, param.type, `error ${errName}.${gp}`, `${errName}_${gp}`)
        : "address";
      const pName = gp === SENDER ? "sender" : solIdent(gp);
      return `${ft} ${pName}`;
    });
    lines.push(`    error ${errName}(${params.join(", ")});`);
  }

  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    if (!isErrorTypedef(base)) continue;
    const resolved = ir.types.resolve(def.type);
    if (resolved.kind !== "sum") continue;
    for (const v of ir.types.fields(resolved)) {
      const errName = toSolidityPascal(v.fieldName);
      if (seen.has(errName)) continue;
      seen.add(errName);
      const carried = ir.types.payload(v);
      const params = carried
        ? ir.types.fields(carried).map((f) => {
          const ft = mapSolidityType(ctx, f.fieldType, `error ${errName}.${f.fieldName}`, `${errName}_${f.fieldName}`);
          return `${ft} ${solIdent(f.fieldName)}`;
        })
        : [];
      lines.push(`    error ${errName}(${params.join(", ")});`);
    }
  }

  if (lines.length) lines.push("");
  return lines;
}

function emitStateSnapshot(ctx: TypeEmitContext): string[] {
  const { ir } = ctx;
  if (!ir.roles.stateType) return [];
  const resolved = declaredRec(ir, ir.roles.stateType);
  const lines: string[] = ["    struct StateSnapshot {"];
  const snapFields: StructFieldMeta[] = [];

  if (resolved.kind === "rec") {
    for (const f of ir.types.fields(resolved)) {
      const ft = mapSolidityType(ctx, f.fieldType, `State.${f.fieldName}`, f.fieldName);
      const sn = solIdent(f.fieldName);
      snapFields.push({ name: f.fieldName, solName: sn, solType: ft });
      lines.push(`        ${ft} ${sn};`);
    }
  } else {
    const ft = mapSolidityType(ctx, ir.roles.stateType, "State");
    snapFields.push({ name: "value", solName: "value", solType: ft });
    lines.push(`        ${ft} value;`);
  }

  ctx.structFields.set("StateSnapshot", snapFields);
  lines.push("    }");
  lines.push("");
  return lines;
}

function emitFunctions(ctx: TypeEmitContext): string[] {
  const { ir } = ctx;
  const lines: string[] = [];

  for (const t of ir.roles.transitions) {
    const fnName = toSolidityCamel(t.name);
    const hasSender = t.params.some((p) => p.name === SENDER);
    const origin = ir.origin(t.name);
    if (origin) lines.push(`    // ${ir.source}, "${origin.rule}"`);
    if (hasSender) lines.push(`    /// @notice Sender (\`by\`) is enforced via \`msg.sender\`.`);
    const fnParams = t.params
      .filter((p) => p.name !== SENDER)
      .map((p) => {
        const ft = mapSolidityType(ctx, p.type, `transition ${t.name} parameter ${p.name}`, `${t.name}_${p.name}`);
        return `${paramLocation(ft, ctx.plainEnums, "calldata")} ${solIdent(p.name)}`;
      });
    lines.push(`    function ${fnName}(${fnParams.join(", ")}) external;`);
  }

  if (ir.roles.stateType) {
    if (lines.length) lines.push("");
    lines.push("    function stateSnapshot() external view returns (StateSnapshot memory);");
  }

  return lines;
}

function buildVariantToEnumMap(ctx: TypeEmitContext): Map<string, string> {
  const map = new Map<string, string>();
  for (const def of ctx.ir.localTypedefs) {
    const base = def.base ?? def.name;
    if (BOUNDED_INT_TYPES[base] || SPECIAL_STR_TYPES[base]) continue;
    if (isStateTypedef(ctx.ir, def) || isStepOutputRecord(ctx.ir, def)) continue;
    if (isOutputSumType(ctx.ir, def) || isErrorTypedef(base)) continue;
    const resolved = ctx.ir.types.resolve(def.type);
    if (resolved.kind === "sum" && !ctx.ir.types.tagged(resolved)) {
      const enumName = toSolidityPascal(base);
      for (const f of ctx.ir.types.fields(resolved)) {
        map.set(f.fieldName, `${enumName}.${solIdent(f.fieldName)}`);
      }
    }
  }
  return map;
}

function translateSolidityExpr(
  expr: Json,
  stateParam: string,
  interfaceName: string,
  variantToEnum: ReadonlyMap<string, string>,
  locals: ReadonlyMap<string, string>,
): string | undefined {
  if (!expr || typeof expr !== "object") return undefined;
  switch (expr.kind) {
    case "bool":
      return expr.value ? "true" : "false";
    case "int":
      return String(expr.value);
    case "str":
      return JSON.stringify(String(expr.value));
    case "name": {
      const name = String(expr.name);
      if (name === stateParam) return "snap";
      if (locals.has(name)) return locals.get(name);
      const enumRef = variantToEnum.get(name);
      if (enumRef) return `${interfaceName}.${enumRef}`;
      return undefined;
    }
    case "let": {
      if (!expr.opdef || expr.opdef.qualifier?.endsWith("def")) return undefined;
      const valExpr = translateSolidityExpr(expr.opdef.expr, stateParam, interfaceName, variantToEnum, locals);
      if (!valExpr) return undefined;
      const nextLocals = new Map(locals);
      nextLocals.set(String(expr.opdef.name), `(${valExpr})`);
      return translateSolidityExpr(expr.expr, stateParam, interfaceName, variantToEnum, nextLocals);
    }
    case "app": {
      const op = String(expr.opcode);
      const args: Json[] = Array.isArray(expr.args) ? expr.args : [];
      if (op === "variant" && args.length >= 1 && args[0]?.kind === "str") {
        const enumRef = variantToEnum.get(String(args[0].value));
        return enumRef ? `${interfaceName}.${enumRef}` : undefined;
      }
      if (op === "field" && args.length === 2 && args[1]?.kind === "str") {
        const base = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        if (!base) return undefined;
        return `${base}.${solIdent(String(args[1].value))}`;
      }
      if (op === "length" && args.length === 1) {
        const base = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        return base ? `${base}.length` : undefined;
      }
      if (op === "size" && args.length === 1) {
        const inner = args[0]?.kind === "app" && args[0].opcode === "keys" && Array.isArray(args[0].args) && args[0].args.length === 1
          ? args[0].args[0]
          : args[0];
        const base = translateSolidityExpr(inner, stateParam, interfaceName, variantToEnum, locals);
        return base ? `${base}.length` : undefined;
      }
      if (op === "not" && args.length === 1) {
        const a = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        return a ? `!(${a})` : undefined;
      }
      if (op === "iuminus" && args.length === 1) {
        const a = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        return a ? `(-(${a}))` : undefined;
      }
      if (op === "ite" && args.length === 3) {
        const c = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        const t = translateSolidityExpr(args[1], stateParam, interfaceName, variantToEnum, locals);
        const f = translateSolidityExpr(args[2], stateParam, interfaceName, variantToEnum, locals);
        return c && t && f ? `((${c}) ? (${t}) : (${f}))` : undefined;
      }
      if (op === "and" && args.length >= 1) {
        const parts = args.map((a) => translateSolidityExpr(a, stateParam, interfaceName, variantToEnum, locals));
        return parts.every(Boolean) ? `(${parts.join(" && ")})` : undefined;
      }
      if (op === "or" && args.length >= 1) {
        const parts = args.map((a) => translateSolidityExpr(a, stateParam, interfaceName, variantToEnum, locals));
        return parts.every(Boolean) ? `(${parts.join(" || ")})` : undefined;
      }
      if (op === "implies" && args.length === 2) {
        const a = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        const b = translateSolidityExpr(args[1], stateParam, interfaceName, variantToEnum, locals);
        return a && b ? `(!(${a}) || (${b}))` : undefined;
      }
      const binOps: Record<string, string> = {
        eq: "==",
        neq: "!=",
        iff: "==",
        ilt: "<",
        ilte: "<=",
        igt: ">",
        igte: ">=",
        iadd: "+",
        isub: "-",
        imul: "*",
        idiv: "/",
        imod: "%",
      };
      if (op in binOps && args.length === 2) {
        const a = translateSolidityExpr(args[0], stateParam, interfaceName, variantToEnum, locals);
        const b = translateSolidityExpr(args[1], stateParam, interfaceName, variantToEnum, locals);
        return a && b ? `(${a} ${binOps[op]} ${b})` : undefined;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function translateAlwaysInvariant(
  ctx: TypeEmitContext,
  ruleName: string,
  interfaceName: string,
  variantToEnum: ReadonlyMap<string, string>,
): string | undefined {
  const fun = ctx.ir.funs.find((f) => f.name === ruleName);
  if (!fun?.expr || fun.expr.kind !== "lambda" || !Array.isArray(fun.expr.params) || fun.expr.params.length !== 1) {
    return undefined;
  }
  const stateParam = String(fun.expr.params[0].name);
  return translateSolidityExpr(fun.expr.expr, stateParam, interfaceName, variantToEnum, new Map());
}

function translateStepInvariant(
  ctx: TypeEmitContext,
  ruleName: string,
  interfaceName: string,
  variantToEnum: ReadonlyMap<string, string>,
): string | undefined {
  const fun = ctx.ir.funs.find((f) => f.name === ruleName);
  if (!fun?.expr || fun.expr.kind !== "lambda" || !Array.isArray(fun.expr.params) || fun.expr.params.length !== 2) {
    return undefined;
  }
  const prevParam = String(fun.expr.params[0].name);
  const nextParam = String(fun.expr.params[1].name);
  return translateSolidityExpr(fun.expr.expr, nextParam, interfaceName, variantToEnum, new Map([[prevParam, "prevSnap"]]));
}

function isDispatchableSolType(solType: string, plainEnums: ReadonlySet<string>): boolean {
  return isSolidityValueType(solType) || solType === "string" || solType === "bytes" || plainEnums.has(solType);
}

function emitDispatchCounterexampleBody(ctx: TypeEmitContext, interfaceName: string): string[] {
  const { ir } = ctx;
  const branches: string[] = [];
  let usesTrace = false;

  for (const t of ir.roles.transitions) {
    const fnName = toSolidityCamel(t.name);
    const nonSender = t.params.filter((p) => p.name !== SENDER);
    const mapped = nonSender.map((p) => ({
      name: p.name,
      solType: mapSolidityType(ctx, p.type, `transition ${t.name} parameter ${p.name}`, `${t.name}_${p.name}`),
    }));
    if (!mapped.every((p) => isDispatchableSolType(p.solType, ctx.plainEnums))) continue;
    const prefix = branches.length === 0 ? "if" : "} else if";
    branches.push(`        ${prefix} (eventHash == keccak256(bytes(${JSON.stringify(t.name)}))) {`);
    const callArgs: string[] = [];
    for (const p of mapped) {
      usesTrace = true;
      const argVar = `arg_${solIdent(p.name)}`;
      if (ctx.plainEnums.has(p.solType)) {
        branches.push(
          `            ${interfaceName}.${p.solType} ${argVar} = ${interfaceName}.${p.solType}(abi.decode(vm.parseJson(traceJson, string.concat(stepPrefix, ${JSON.stringify(`.${p.name}`)})), (uint8)));`,
        );
      } else {
        const memLoc = isSolidityValueType(p.solType) ? "" : " memory";
        branches.push(
          `            ${p.solType}${memLoc} ${argVar} = abi.decode(vm.parseJson(traceJson, string.concat(stepPrefix, ${JSON.stringify(`.${p.name}`)})), (${p.solType}));`,
        );
      }
      callArgs.push(argVar);
    }
    branches.push(`            target.${fnName}(${callArgs.join(", ")});`);
  }

  if (!branches.length) {
    return ["        eventType;", "        traceJson;", "        stepPrefix;"];
  }
  branches.push("        }");
  return [
    "        bytes32 eventHash = keccak256(bytes(eventType));",
    ...(!usesTrace ? ["        traceJson;", "        stepPrefix;"] : []),
    ...branches,
  ];
}

function uintToStringHelperLines(): string[] {
  return [
    "    function _uintToString(uint256 value) internal pure returns (string memory) {",
    '        if (value == 0) return "0";',
    "        uint256 temp = value;",
    "        uint256 digits;",
    "        while (temp != 0) {",
    "            digits++;",
    "            temp /= 10;",
    "        }",
    "        bytes memory buffer = new bytes(digits);",
    "        while (value != 0) {",
    "            digits -= 1;",
    "            // forge-lint: disable-next-line(unsafe-typecast)",
    "            buffer[digits] = bytes1(uint8(48 + (value % 10)));",
    "            value /= 10;",
    "        }",
    "        return string(buffer);",
    "    }",
  ];
}

function emitConformanceBase(ctx: TypeEmitContext, pascalName: string, interfaceName: string): string {
  const { ir } = ctx;
  const variantToEnum = buildVariantToEnumMap(ctx);
  const lines: string[] = [
    "// SPDX-License-Identifier: MIT",
    `// Generated from ${ir.source}; do not edit.`,
    "pragma solidity ^0.8.28;",
    "",
    'import {Test} from "forge-std/Test.sol";',
    `import {${interfaceName}} from "../../src/gen/${interfaceName}.sol";`,
    "",
    `abstract contract ${pascalName}ConformanceBase is Test {`,
    `    ${interfaceName} internal target;`,
    "",
    `    function deployTarget() internal virtual returns (${interfaceName});`,
    "    function encodeSender(string memory role) internal virtual returns (address);",
    "",
    "    function setUp() public virtual {",
    "        target = deployTarget();",
    "    }",
    "",
    "    function _counterexamplePath() internal view virtual returns (string memory) {",
    `        return "test/counterexamples/${ir.name}/latest.json";`,
    "    }",
    "",
    ...uintToStringHelperLines(),
    "",
    "    function _dispatchCounterexampleStep(string memory eventType, string memory traceJson, string memory stepPrefix) internal virtual {",
    ...emitDispatchCounterexampleBody(ctx, interfaceName),
    "    }",
    "",
    "    function _checkAllInvariants() internal view virtual {",
    ...ir.roles.always.map((rule) => `        invariant_${solIdent(rule)}();`),
    "    }",
    "",
    "    function _replayCounterexampleTrace(string memory traceJson) internal virtual {",
    '        bytes memory rawTrace = vm.parseJson(traceJson, ".trace");',
    "        if (rawTrace.length == 0) return;",
    "        for (uint256 i = 0; ; i++) {",
    '            string memory stepPrefix = string.concat(".trace[", _uintToString(i), "][1]");',
    '            bytes memory rawType = vm.parseJson(traceJson, string.concat(stepPrefix, ".type"));',
    "            if (rawType.length == 0) break;",
    "            string memory eventType = abi.decode(rawType, (string));",
    '            bytes memory rawBy = vm.parseJson(traceJson, string.concat(stepPrefix, ".by"));',
    "            if (rawBy.length > 0) {",
    "                vm.prank(encodeSender(abi.decode(rawBy, (string))));",
    "            } else {",
    '                bytes memory rawSender = vm.parseJson(traceJson, string.concat(stepPrefix, ".sender"));',
    "                if (rawSender.length > 0) {",
    "                    vm.prank(encodeSender(abi.decode(rawSender, (string))));",
    "                }",
    "            }",
    '            bytes memory rawTime = vm.parseJson(traceJson, string.concat(stepPrefix, ".timestamp"));',
    "            if (rawTime.length > 0) {",
    "                vm.warp(abi.decode(rawTime, (uint256)));",
    "            }",
    "            _dispatchCounterexampleStep(eventType, traceJson, stepPrefix);",
    "            _checkAllInvariants();",
    "        }",
    "    }",
    "",
    "    function test_replaySavedCounterexamples() public virtual {",
    "        string memory filePath = _counterexamplePath();",
    "        if (!vm.exists(filePath)) return;",
    "        string memory content = vm.readFile(filePath);",
    "        if (bytes(content).length == 0) return;",
    "        _replayCounterexampleTrace(content);",
    "    }",
  ];

  for (const rule of ir.roles.always) {
    const origin = ir.origin(rule);
    const citation = origin ? `${ir.source}, "${origin.rule}"` : `${ir.source}, "${rule}"`;
    const translated = ir.roles.stateType ? translateAlwaysInvariant(ctx, rule, interfaceName, variantToEnum) : undefined;
    lines.push("");
    lines.push(`    // ${citation}`);
    lines.push(`    function invariant_${solIdent(rule)}() public view virtual {`);
    if (ir.roles.stateType) {
      lines.push(`        ${interfaceName}.StateSnapshot memory snap = target.stateSnapshot();`);
      if (translated) {
        lines.push(`        require(${translated}, ${JSON.stringify(`${rule} violated`)});`);
      } else {
        lines.push("        snap;");
        lines.push(`        revert(${JSON.stringify(`untranslated invariant ${rule}: override invariant_${solIdent(rule)}() in subclass`)});`);
      }
    }
    lines.push("    }");
  }

  for (const stepRule of ir.roles.steps) {
    const origin = ir.origin(stepRule.name);
    const citation = origin ? `${ir.source}, "${origin.rule}"` : `${ir.source}, "${stepRule.name}"`;
    const translated = ir.roles.stateType && !stepRule.via && !stepRule.out
      ? translateStepInvariant(ctx, stepRule.name, interfaceName, variantToEnum)
      : undefined;
    lines.push("");
    lines.push(`    // ${citation}`);
    if (ir.roles.stateType && translated) {
      lines.push(`    function check_${solIdent(stepRule.name)}(${interfaceName}.StateSnapshot memory prevSnap, ${interfaceName}.StateSnapshot memory snap) public pure virtual {`);
      lines.push(`        require(${translated}, ${JSON.stringify(`${stepRule.name} violated`)});`);
      lines.push("    }");
    } else {
      lines.push(`    function check_${solIdent(stepRule.name)}() public view virtual {`);
      if (ir.roles.stateType) {
        lines.push(`        ${interfaceName}.StateSnapshot memory snap = target.stateSnapshot();`);
        lines.push("        snap;");
      }
      lines.push(`        revert(${JSON.stringify(`untranslated step rule ${stepRule.name}: override check_${solIdent(stepRule.name)}() in subclass`)});`);
      lines.push("    }");
    }
  }

  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

function qualifySolType(solType: string, interfaceName: string): string {
  if (solType.endsWith("[]")) {
    return `${qualifySolType(solType.slice(0, -2), interfaceName)}[]`;
  }
  if (isSolidityValueType(solType) || solType === "string" || solType === "bytes") {
    return solType;
  }
  return `${interfaceName}.${solType}`;
}

function replayReturnType(solType: string, interfaceName: string, plainEnums: ReadonlySet<string>): string {
  const qualified = qualifySolType(solType, interfaceName);
  if (isSolidityValueType(solType) || plainEnums.has(solType)) return qualified;
  return `${qualified} memory`;
}

function buildReplayDecoders(
  ctx: TypeEmitContext,
  interfaceName: string,
  extraTypes: readonly string[] = [],
): { readonly lines: string[]; readonly decoderFor: (solType: string) => string } {
  const helpers = new Map<string, string[]>();

  const ensureDecoder = (solType: string): string => {
    if (solType === "bool") return "VM.parseJsonBool";
    if (solType === "string") return "VM.parseJsonString";
    if (solType === "address") return "VM.parseJsonAddress";
    if (solType === "bytes32") return "VM.parseJsonBytes32";
    if (solType === "bytes") return "VM.parseJsonBytes";
    if (solType === "uint256") return "VM.parseJsonUint";
    if (solType === "int256") return "VM.parseJsonInt";

    if (/^uint(?:8|16|32|64|128)$/.test(solType)) {
      const fn = `_decode_${solType}`;
      if (!helpers.has(fn)) {
        helpers.set(fn, [
          `    function ${fn}(string memory raw, string memory key) internal pure returns (${solType}) {`,
          "        uint256 v = VM.parseJsonUint(raw, key);",
          `        require(v <= type(${solType}).max, ${JSON.stringify(`${solType} overflow`)});`,
          "        // forge-lint: disable-next-line(unsafe-typecast)",
          `        return ${solType}(v);`,
          "    }",
        ]);
      }
      return fn;
    }

    if (/^int(?:8|16|32|64|128)$/.test(solType)) {
      const fn = `_decode_${solType}`;
      if (!helpers.has(fn)) {
        helpers.set(fn, [
          `    function ${fn}(string memory raw, string memory key) internal pure returns (${solType}) {`,
          "        int256 v = VM.parseJsonInt(raw, key);",
          `        require(v >= type(${solType}).min && v <= type(${solType}).max, ${JSON.stringify(`${solType} overflow`)});`,
          "        // forge-lint: disable-next-line(unsafe-typecast)",
          `        return ${solType}(v);`,
          "    }",
        ]);
      }
      return fn;
    }

    if (ctx.plainEnums.has(solType)) {
      const fn = `_decode_enum_${solType}`;
      if (!helpers.has(fn)) {
        const count = ctx.enumVariants.get(solType)?.length ?? 1;
        helpers.set(fn, [
          `    function ${fn}(string memory raw, string memory key) internal pure returns (${interfaceName}.${solType}) {`,
          "        uint256 ord = VM.parseJsonUint(raw, key);",
          `        require(ord < ${count}, ${JSON.stringify(`${solType} enum out of range`)});`,
          "        // forge-lint: disable-next-line(unsafe-typecast)",
          `        return ${interfaceName}.${solType}(uint8(ord));`,
          "    }",
        ]);
      }
      return fn;
    }

    if (solType.endsWith("[]")) {
      const elemType = solType.slice(0, -2);
      const safeName = elemType.replace(/[^A-Za-z0-9_]/g, "_");
      const fn = `_decode_arr_${safeName}`;
      if (!helpers.has(fn)) {
        helpers.set(fn, []);
        const elemFn = ensureDecoder(elemType);
        const qualifiedElem = qualifySolType(elemType, interfaceName);
        helpers.set(fn, [
          `    function ${fn}(string memory raw, string memory key, string memory lenKey) internal pure returns (${qualifiedElem}[] memory out) {`,
          "        uint256 len = VM.parseJsonUint(raw, lenKey);",
          `        out = new ${qualifiedElem}[](len);`,
          "        for (uint256 j = 0; j < len; j++) {",
          '            string memory itemKey = string.concat(key, "[", _uintToString(j), "]");',
          elemType.endsWith("[]")
            ? `            out[j] = ${elemFn}(raw, itemKey, string.concat(itemKey, "__len"));`
            : `            out[j] = ${elemFn}(raw, itemKey);`,
          "        }",
          "    }",
        ]);
      }
      return fn;
    }

    const tagged = ctx.taggedUnions.get(solType);
    if (tagged) {
      const fn = `_decode_${solType}`;
      if (!helpers.has(fn)) {
        helpers.set(fn, []);
        const tagFn = ensureDecoder(tagged.tagName);
        const body: string[] = [
          `    function ${fn}(string memory raw, string memory key) internal pure returns (${interfaceName}.${solType} memory out) {`,
          `        ${interfaceName}.${tagged.tagName} tag = ${tagFn}(raw, string.concat(key, ".tag"));`,
          "        out.tag = tag;",
        ];
        for (const v of tagged.variants) {
          if (!v.payloadStruct || !v.payloadField) continue;
          const payloadFn = ensureDecoder(v.payloadStruct);
          body.push(
            `        if (tag == ${interfaceName}.${tagged.tagName}.${v.solVariant}) {`,
            `            out.${v.payloadField} = ${payloadFn}(raw, string.concat(key, ${JSON.stringify(`.${v.payloadField}`)}));`,
            "        }",
          );
        }
        body.push("    }");
        helpers.set(fn, body);
      }
      return fn;
    }

    const fields = ctx.structFields.get(solType);
    if (fields) {
      const fn = `_decode_${solType}`;
      if (!helpers.has(fn)) {
        helpers.set(fn, []);
        const ret = replayReturnType(solType, interfaceName, ctx.plainEnums);
        const body: string[] = [
          `    function ${fn}(string memory raw, string memory key) internal pure returns (${ret} out) {`,
        ];
        if (!fields.length) {
          body.push("        raw;", "        key;");
        }
        for (const f of fields) {
          const fFn = ensureDecoder(f.solType);
          if (f.solType.endsWith("[]")) {
            body.push(
              `        out.${f.solName} = ${fFn}(raw, string.concat(key, ${JSON.stringify(`.${f.name}`)}), string.concat(key, ${JSON.stringify(`.${f.name}__len`)}));`,
            );
          } else {
            body.push(`        out.${f.solName} = ${fFn}(raw, string.concat(key, ${JSON.stringify(`.${f.name}`)}));`);
          }
        }
        body.push("    }");
        helpers.set(fn, body);
      }
      return fn;
    }

    return "VM.parseJsonString";
  };

  if (ctx.ir.roles.stateType && ctx.structFields.has("StateSnapshot")) {
    ensureDecoder("StateSnapshot");
  }
  for (const t of extraTypes) ensureDecoder(t);

  return {
    lines: [...helpers.values()].flatMap((block) => ["", ...block]),
    decoderFor: ensureDecoder,
  };
}

function emitReplayContract(ctx: TypeEmitContext, pascalName: string, interfaceName: string): string {
  const { ir } = ctx;
  const variantToEnum = buildVariantToEnumMap(ctx);
  const vmName = `I${pascalName}ReplayVm`;

  const transitionParams = ir.roles.transitions.map((t) => ({
    transition: t,
    fnName: toSolidityCamel(t.name),
    hasSender: t.params.some((p) => p.name === SENDER),
    nonSender: t.params
      .filter((p) => p.name !== SENDER)
      .map((p) => ({
        name: p.name,
        solType: mapSolidityType(ctx, p.type, `transition ${t.name} parameter ${p.name}`, `${t.name}_${p.name}`),
      })),
  }));

  const extraParamTypes = transitionParams.flatMap((tp) => tp.nonSender.map((p) => p.solType));
  const { lines: decoderLines, decoderFor } = buildReplayDecoders(ctx, interfaceName, extraParamTypes);

  const invariantChecks: string[] = [];
  if (ir.roles.stateType) {
    for (const rule of ir.roles.always) {
      const translated = translateAlwaysInvariant(ctx, rule, interfaceName, variantToEnum);
      if (translated) {
        invariantChecks.push(`        require(${translated}, ${JSON.stringify(`${rule} violated`)});`);
      }
    }
  }

  const eventChecks = ir.roles.transitions.map(
    (t) => `        if (h == keccak256(bytes(${JSON.stringify(t.name)}))) return true;`,
  );

  const dispatchBranches: string[] = [];
  let dispatchUsesRaw = false;
  let dispatchUsesSender = false;
  for (const tp of transitionParams) {
    const prefix = dispatchBranches.length === 0 ? "if" : "} else if";
    dispatchBranches.push(`        ${prefix} (h == keccak256(bytes(${JSON.stringify(tp.transition.name)}))) {`);
    if (tp.hasSender) {
      dispatchUsesSender = true;
      dispatchBranches.push("            if (senderAddr != address(0)) VM.prank(senderAddr);");
    }
    const callArgs: string[] = [];
    for (const p of tp.nonSender) {
      dispatchUsesRaw = true;
      const argVar = `arg_${solIdent(p.name)}`;
      const decFn = decoderFor(p.solType);
      const retType = replayReturnType(p.solType, interfaceName, ctx.plainEnums);
      if (p.solType.endsWith("[]")) {
        dispatchBranches.push(
          `            ${retType} ${argVar} = ${decFn}(raw, string.concat(argsPrefix, ${JSON.stringify(`.${p.name}`)}), string.concat(argsPrefix, ${JSON.stringify(`.${p.name}__len`)}));`,
        );
      } else {
        dispatchBranches.push(
          `            ${retType} ${argVar} = ${decFn}(raw, string.concat(argsPrefix, ${JSON.stringify(`.${p.name}`)}));`,
        );
      }
      callArgs.push(argVar);
    }
    dispatchBranches.push(`            target.${tp.fnName}(${callArgs.join(", ")});`);
  }
  const dispatchBody = dispatchBranches.length
    ? [
        "        bytes32 h = keccak256(bytes(eventType));",
        ...(!dispatchUsesRaw ? ["        raw;", "        argsPrefix;"] : []),
        ...(!dispatchUsesSender ? ["        senderAddr;"] : []),
        ...dispatchBranches,
        "        }",
      ]
    : ["        eventType;", "        raw;", "        argsPrefix;", "        senderAddr;", "        target;"];

  const lines: string[] = [
    "// SPDX-License-Identifier: MIT",
    `// Generated from ${ir.source}; do not edit.`,
    "pragma solidity ^0.8.28;",
    "",
    `import {${interfaceName}} from "../../src/gen/${interfaceName}.sol";`,
    "",
    `interface ${vmName} {`,
    "    function envOr(string calldata name, string calldata defaultValue) external view returns (string memory);",
    "    function getCode(string calldata artifactPath) external view returns (bytes memory);",
    "    function prank(address msgSender) external;",
    "    function parseJsonUint(string calldata json, string calldata key) external pure returns (uint256);",
    "    function parseJsonInt(string calldata json, string calldata key) external pure returns (int256);",
    "    function parseJsonBool(string calldata json, string calldata key) external pure returns (bool);",
    "    function parseJsonString(string calldata json, string calldata key) external pure returns (string memory);",
    "    function parseJsonAddress(string calldata json, string calldata key) external pure returns (address);",
    "    function parseJsonBytes32(string calldata json, string calldata key) external pure returns (bytes32);",
    "    function parseJsonBytes(string calldata json, string calldata key) external pure returns (bytes memory);",
    "}",
    "",
    `contract ${pascalName}ReplayTest {`,
    `    ${vmName} private constant VM = ${vmName}(address(uint160(uint256(keccak256("hevm cheat code")))));`,
    "",
    ...uintToStringHelperLines(),
    ...decoderLines,
    "",
    "    function _isKnownEvent(string memory eventType) internal pure returns (bool) {",
    ...(eventChecks.length
      ? ["        bytes32 h = keccak256(bytes(eventType));", ...eventChecks, "        return false;"]
      : ["        eventType;", "        return false;"]),
    "    }",
    "",
    `    function _deployReplayTarget() internal virtual returns (${interfaceName}) {`,
    '        string memory artifact = VM.envOr("VIBESTACK_REPLAY_ARTIFACT", "");',
    `        if (bytes(artifact).length == 0) return ${interfaceName}(address(0));`,
    "        bytes memory code = VM.getCode(artifact);",
    "        address deployed;",
    "        // forge-lint: disable-next-line(asm-keccak256)",
    "        assembly {",
    "            deployed := create(0, add(code, 0x20), mload(code))",
    "        }",
    '        require(deployed != address(0), "failed to deploy replay target artifact");',
    `        return ${interfaceName}(deployed);`,
    "    }",
    "",
    `    function _dispatchReplayEvent(string memory eventType, string memory raw, string memory argsPrefix, address senderAddr, ${interfaceName} target) internal virtual {`,
    ...dispatchBody,
    "    }",
  ];

  if (ir.roles.stateType) {
    lines.push(
      "",
      `    function _checkReplayInvariants(${interfaceName}.StateSnapshot memory snap) internal pure {`,
      ...(invariantChecks.length ? invariantChecks : ["        snap;"]),
      "    }",
    );
  }

  lines.push(
    "",
    "    function test_replayQuintTraces() public {",
    '        string memory raw = VM.envOr("VIBESTACK_REPLAY_JSON", "");',
    "        if (bytes(raw).length == 0) return;",
    '        bool checkWire = keccak256(bytes(VM.envOr("VIBESTACK_WIRE_ROUNDTRIP", "1"))) != keccak256(bytes("0"));',
    '        uint256 count = VM.parseJsonUint(raw, ".stepCount");',
    '        require(count > 0, "empty replay fixture");',
    `        ${interfaceName} target = ${interfaceName}(address(0));`,
    "        uint256 currentTrace = type(uint256).max;",
    "        for (uint256 i = 0; i < count; i++) {",
    '            string memory prefix = string.concat(".steps[", _uintToString(i), "]");',
    '            uint256 traceIdx = VM.parseJsonUint(raw, string.concat(prefix, ".traceIndex"));',
    "            if (traceIdx != currentTrace) {",
    "                currentTrace = traceIdx;",
    "                target = _deployReplayTarget();",
    "            }",
    '            if (VM.parseJsonBool(raw, string.concat(prefix, ".hasEvent"))) {',
    '                string memory eventType = VM.parseJsonString(raw, string.concat(prefix, ".eventType"));',
    '                require(_isKnownEvent(eventType), "unknown transition event");',
    '                if (address(target) != address(0) && VM.parseJsonBool(raw, string.concat(prefix, ".hasArgs"))) {',
    '                    address senderAddr = VM.parseJsonAddress(raw, string.concat(prefix, ".senderAddr"));',
    '                    _dispatchReplayEvent(eventType, raw, string.concat(prefix, ".args"), senderAddr, target);',
    "                }",
    "            }",
    ...(ir.roles.stateType
      ? [
          `            ${interfaceName}.StateSnapshot memory snap = _decode_StateSnapshot(raw, string.concat(prefix, ".state"));`,
          "            if (checkWire) {",
          "                bytes memory encoded = abi.encode(snap);",
          `                ${interfaceName}.StateSnapshot memory rt = abi.decode(encoded, (${interfaceName}.StateSnapshot));`,
          '                require(keccak256(abi.encode(rt)) == keccak256(encoded), "ABI roundtrip mismatch");',
          "                _checkReplayInvariants(rt);",
          "            } else {",
          "                _checkReplayInvariants(snap);",
          "            }",
          "            if (address(target) != address(0)) {",
          `                ${interfaceName}.StateSnapshot memory actual = target.stateSnapshot();`,
          '                require(keccak256(abi.encode(actual)) == keccak256(abi.encode(snap)), "contract stateSnapshot diverged from Quint");',
          "            }",
        ]
      : [
          "            if (checkWire) {}",
        ]),
    "        }",
    "    }",
    "}",
    "",
  );

  return lines.join("\n");
}

export function emitSolidityModule(ir: ModuleIR): SolidityEmitResult {
  const pascalName = toSolidityPascal(ir.name);
  const interfaceName = `I${pascalName}`;
  const ctx: TypeEmitContext = {
    ir,
    plainEnums: new Set<string>(),
    enumVariants: new Map<string, readonly string[]>(),
    helperStructs: new Map<string, string>(),
    structFields: new Map<string, readonly StructFieldMeta[]>(),
    taggedUnions: new Map<string, TaggedUnionMeta>(),
    emittedNamed: new Set<string>(),
  };

  const typedefLines = emitTypedefs(ctx);
  const eventLines = emitEvents(ctx);
  const errorLines = emitErrors(ctx);
  const snapshotLines = emitStateSnapshot(ctx);
  const fnLines = emitFunctions(ctx);
  const helperLines = [...ctx.helperStructs.values()].flatMap((block) => [block, ""]);

  const interfaceContent = [
    "// SPDX-License-Identifier: MIT",
    `// Generated from ${ir.source}; do not edit.`,
    "pragma solidity ^0.8.28;",
    "",
    `interface ${interfaceName} {`,
    ...helperLines,
    ...typedefLines,
    ...eventLines,
    ...errorLines,
    ...snapshotLines,
    ...fnLines,
    "}",
    "",
  ].join("\n");

  const conformanceContent = emitConformanceBase(ctx, pascalName, interfaceName);
  const replayContent = emitReplayContract(ctx, pascalName, interfaceName);
  const interfacePath = `src/gen/${interfaceName}.sol`;
  const conformancePath = `test/gen/${pascalName}ConformanceBase.t.sol`;
  const replayPath = `test/gen/${pascalName}Replay.t.sol`;

  return {
    interfaceName,
    interfacePath,
    interfaceContent,
    conformancePath,
    conformanceContent,
    replayPath,
    replayContent,
    files: [
      { path: interfacePath, content: interfaceContent, ownerRoot: true },
      { path: conformancePath, content: conformanceContent, ownerRoot: true },
      { path: replayPath, content: replayContent, ownerRoot: true },
    ],
  };
}

export function emitSolidityOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  const specsByName = new Map(ctx.specs.map((s) => [s.name, s]));
  const modelsToEmit = ctx.needed
    .map((name) => ({ name, spec: specsByName.get(name), model: ctx.models.get(name) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind && item.name !== "num"));

  for (const { model } of modelsToEmit) {
    const emitted = emitSolidityModule(model.ir);
    files.push(...emitted.files);
  }

  return { files };
}
