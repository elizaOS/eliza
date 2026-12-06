import { SENDER } from "./classify.ts";
import { fail, type Json } from "./types.ts";
import type { EmitContext, EmitResult, EmittedFile, ModuleIR } from "../targets/types.ts";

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
  readonly files: readonly EmittedFile[];
}

export function toSolidityPascal(name: string): string {
  const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 1 && /^[A-Z]/.test(parts[0])) return parts[0];
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("") || "Contract";
}

export function toSolidityCamel(name: string): string {
  const stripped = name.startsWith("step_") ? name.slice(5) : name;
  const parts = stripped.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!parts.length) return "action";
  const head = parts[0].charAt(0).toLowerCase() + parts[0].slice(1);
  const tail = parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  return solIdent(head + tail);
}

function solIdent(name: string): string {
  const clean = name.replace(/[^A-Za-z0-9_]/g, "_");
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

interface TypeEmitContext {
  readonly ir: ModuleIR;
  readonly plainEnums: Set<string>;
  readonly helperStructs: Map<string, string>;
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
      lines.push(`    enum ${solName} { ${variants.join(", ")} }`);
      lines.push("");
      continue;
    }

    if (ir.types.tagged(resolved)) {
      ctx.emittedNamed.add(solName);
      const variants = ir.types.fields(resolved);
      const tagName = `${solName}Tag`;
      ctx.plainEnums.add(tagName);
      lines.push(`    enum ${tagName} { ${variants.map((v) => solIdent(v.fieldName)).join(", ")} }`);
      const structFields = [`        ${tagName} tag;`];
      for (const v of variants) {
        const carried = ir.types.payload(v);
        if (!carried) continue;
        const payloadName = `${solName}_${toSolidityPascal(v.fieldName)}`;
        const pFields = ir.types.fields(carried).map((f) => {
          const ft = mapSolidityType(ctx, f.fieldType, `type ${base}.${v.fieldName}.${f.fieldName}`, `${base}_${f.fieldName}`);
          return `        ${ft} ${solIdent(f.fieldName)};`;
        });
        lines.push(`    struct ${payloadName} {`);
        lines.push(...pFields);
        lines.push(`    }`);
        structFields.push(`        ${payloadName} ${toSolidityCamel(v.fieldName)};`);
      }
      lines.push(`    struct ${solName} {`);
      lines.push(...structFields);
      lines.push(`    }`);
      lines.push("");
      continue;
    }

    if (resolved.kind === "rec") {
      ctx.emittedNamed.add(solName);
      const recFields = ir.types.fields(resolved).map((f) => {
        const ft = mapSolidityType(ctx, f.fieldType, `type ${base}.${f.fieldName}`, `${base}_${f.fieldName}`);
        return `        ${ft} ${solIdent(f.fieldName)};`;
      });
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

  if (resolved.kind === "rec") {
    for (const f of ir.types.fields(resolved)) {
      const ft = mapSolidityType(ctx, f.fieldType, `State.${f.fieldName}`, f.fieldName);
      lines.push(`        ${ft} ${solIdent(f.fieldName)};`);
    }
  } else {
    const ft = mapSolidityType(ctx, ir.roles.stateType, "State");
    lines.push(`        ${ft} value;`);
  }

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
    "",
    "    function _dispatchCounterexampleStep(string memory eventType, string memory traceJson, string memory stepPrefix) internal virtual {",
    "        eventType;",
    "        traceJson;",
    "        stepPrefix;",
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
      }
    }
    lines.push("    }");
  }

  for (const stepRule of ir.roles.steps) {
    const origin = ir.origin(stepRule.name);
    const citation = origin ? `${ir.source}, "${origin.rule}"` : `${ir.source}, "${stepRule.name}"`;
    lines.push("");
    lines.push(`    // ${citation}`);
    lines.push(`    function check_${solIdent(stepRule.name)}() public view virtual {`);
    if (ir.roles.stateType) {
      lines.push(`        ${interfaceName}.StateSnapshot memory snap = target.stateSnapshot();`);
      lines.push("        snap;");
    }
    lines.push("    }");
  }

  lines.push("}");
  lines.push("");
  return lines.join("\n");
}

export function emitSolidityModule(ir: ModuleIR): SolidityEmitResult {
  const pascalName = toSolidityPascal(ir.name);
  const interfaceName = `I${pascalName}`;
  const ctx: TypeEmitContext = {
    ir,
    plainEnums: new Set<string>(),
    helperStructs: new Map<string, string>(),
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
  const interfacePath = `src/gen/${interfaceName}.sol`;
  const conformancePath = `test/gen/${pascalName}ConformanceBase.t.sol`;

  return {
    interfaceName,
    interfacePath,
    interfaceContent,
    conformancePath,
    conformanceContent,
    files: [
      { path: interfacePath, content: interfaceContent, ownerRoot: true },
      { path: conformancePath, content: conformanceContent, ownerRoot: true },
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
