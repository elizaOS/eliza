import fs from "node:fs";
import path from "node:path";
import { entry, recall, store } from "../cache.ts";
import { cacheDirectory } from "../config.ts";
import { SENDER } from "../gen/classify.ts";
import type { Json } from "../gen/types.ts";
import { policyLintStageFailure } from "../lint-polyglot.ts";
import { exec, writeWhole } from "../run.ts";
import type { TestProfile } from "../testing/profile.ts";
import { digest, fileDigestIfExists } from "../util.ts";
import {
  collectOwnerFiles,
  computeOwnerFastStamps,
  computeOwnerFingerprint,
  findBinaryIn,
  probeToolVersion,
} from "./shared.ts";
import type {
  EmitContext,
  EmitResult,
  EmittedFile,
  ModuleIR,
  ReplayRequest,
  StageOutcome,
  TargetBackend,
  TargetFingerprint,
  TestRequest,
  TypecheckRequest,
} from "./types.ts";

export type NativeType =
  | { readonly kind: "bool" }
  | { readonly kind: "int64"; readonly numericKind?: string }
  | { readonly kind: "string" }
  | { readonly kind: "list"; readonly elem: NativeType }
  | { readonly kind: "set"; readonly elem: NativeType }
  | { readonly kind: "map"; readonly key: NativeType; readonly value: NativeType }
  | { readonly kind: "named"; readonly name: string; readonly target: "enum" | "tagged" | "record" };

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

export const NATIVE_INT_BOUNDS: Readonly<Record<string, readonly [bigint, bigint]>> = {
  U8: [0n, 255n],
  I8: [-128n, 127n],
  U16: [0n, 65_535n],
  I16: [-32_768n, 32_767n],
  U32: [0n, 4_294_967_295n],
  I32: [-2_147_483_648n, 2_147_483_647n],
  U64: [0n, INT64_MAX],
  I64: [INT64_MIN, INT64_MAX],
  U128: [0n, INT64_MAX],
  I128: [INT64_MIN, INT64_MAX],
  U256: [0n, INT64_MAX],
  I256: [INT64_MIN, INT64_MAX],
};

// eslint-disable-next-line no-control-regex
export function swiftNameText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function swiftNameSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const swiftNameValueIdFields = new Set(["name", "kind", "numericKind", "type"])
const swiftNameValueSourceFields = new Set([])
export function swiftNameValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (swiftNameValueIdFields.has(field)) return swiftNameText(value)
    if (swiftNameValueSourceFields.has(field)) return swiftNameSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(swiftNameValue(item, depth + 1, seen, field))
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
      const clean = swiftNameText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (swiftNameValueIdFields.has(field) || swiftNameValueSourceFields.has(field)) ? field : clean
      const cleaned = swiftNameValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function swiftNameName(value: unknown): string {
  return typeof value === "string" ? swiftNameText(value) : ""
}

export function nativeIntBounds(numericKind?: string): readonly [bigint, bigint] | undefined {
  return numericKind ? NATIVE_INT_BOUNDS[swiftNameText(numericKind)] : undefined;
}

export interface NativeField {
  readonly name: string;
  readonly type: NativeType;
}

export interface NativeEnumDef {
  readonly name: string;
  readonly variants: readonly string[];
}

export interface NativeTaggedVariant {
  readonly name: string;
  readonly fields: readonly NativeField[];
}

export interface NativeTaggedUnionDef {
  readonly name: string;
  readonly variants: readonly NativeTaggedVariant[];
}

export interface NativeRecordDef {
  readonly name: string;
  readonly fields: readonly NativeField[];
}

export interface NativeTransitionSpec {
  readonly name: string;
  readonly pascalName: string;
  readonly camelName: string;
  readonly stateParam: string;
  readonly params: readonly NativeField[];
  readonly hasSender: boolean;
  readonly guardName?: string;
  readonly guardExpr?: Json;
  readonly guardParams: readonly string[];
  readonly bodyExpr?: Json;
  readonly originRule?: string;
}

export interface NativeRuleSpec {
  readonly name: string;
  readonly params: readonly string[];
  readonly expr: Json;
  readonly citation: string;
}

export interface NativeHelperSpec {
  readonly name: string;
  readonly params: readonly NativeField[];
  readonly result: NativeType;
  readonly expr: Json;
}

export interface NativeModuleSpec {
  readonly moduleName: string;
  readonly pascalName: string;
  readonly source: string;
  readonly enums: readonly NativeEnumDef[];
  readonly taggedUnions: readonly NativeTaggedUnionDef[];
  readonly records: readonly NativeRecordDef[];
  readonly variantToEnum: ReadonlyMap<string, { readonly enumName: string; readonly variant: string; readonly tagged: boolean }>;
  readonly recordsByFieldKey: ReadonlyMap<string, NativeRecordDef>;
  readonly stateTypeName?: string;
  readonly stateType?: NativeType;
  readonly initialExpr?: Json;
  readonly senderType?: NativeType;
  readonly hasOutput: boolean;
  readonly stepOutTypeName?: string;
  readonly outputElemType?: NativeType;
  readonly transitions: readonly NativeTransitionSpec[];
  readonly invariants: readonly NativeRuleSpec[];
  readonly stepInvariants: readonly NativeRuleSpec[];
  readonly helpers: readonly NativeHelperSpec[];
}

export interface NativeExprDialect {
  readonly boolLit: (v: boolean) => string;
  readonly intLit: (v: string) => string;
  readonly strLit: (v: string) => string;
  readonly ident: (name: string) => string;
  readonly enumRef: (enumName: string, variant: string) => string;
  readonly taggedCtor: (unionName: string, variant: string, fields: readonly { readonly name: string; readonly expr: string }[]) => string;
  readonly recordCtor: (recordName: string, fields: readonly { readonly name: string; readonly expr: string }[]) => string;
  readonly recordUpdate: (baseExpr: string, updates: readonly { readonly name: string; readonly expr: string }[]) => string;
  readonly fieldAccess: (baseExpr: string, fieldName: string) => string;
  readonly listLit: (elems: readonly string[]) => string;
  readonly setLit: (elems: readonly string[]) => string;
  readonly mapLit: (entries: readonly [string, string][]) => string;
  readonly letExpr: (name: string, valExpr: string, bodyExpr: string) => string;
  readonly iteExpr: (cond: string, thenExpr: string, elseExpr: string) => string;
  readonly notExpr: (a: string) => string;
  readonly listAppend: (list: string, item: string) => string;
  readonly listConcat: (a: string, b: string) => string;
  readonly listLength: (list: string) => string;
  readonly setSize: (s: string) => string;
  readonly contains: (coll: string, item: string, isMapKeys: boolean) => string;
  readonly mapPut: (map: string, key: string, val: string) => string;
  readonly mapGet: (map: string, key: string) => string;
  readonly mapKeys: (map: string) => string;
  readonly setUnion: (a: string, b: string) => string;
  readonly setIntersect: (a: string, b: string) => string;
  readonly setExclude: (a: string, b: string) => string;
  readonly callHelper: (name: string, args: readonly string[]) => string;
}

export function toNativePascal(name: string): string {
  const parts = swiftNameText(name).split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 1 && /^[A-Z]/.test(parts[0]!)) return parts[0]!;
  return parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("") || "Model";
}

export function toNativeCamel(name: string): string {
  name = swiftNameText(name);
  const stripped = name.startsWith("step_") ? name.slice(5) : name;
  const parts = stripped.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (!parts.length) return "action";
  const head = parts[0]!.charAt(0).toLowerCase() + parts[0]!.slice(1);
  const tail = parts.slice(1).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  return head + tail;
}

export function selectEmittableNativeModels(ctx: EmitContext) {
  const specsByName = new Map(ctx.specs.map((s) => [s.name, s]));
  return ctx.needed
    .map((name) => ({ name, spec: specsByName.get(name), model: ctx.models.get(name) }))
    .filter((item): item is { name: string; spec: NonNullable<typeof item.spec>; model: NonNullable<typeof item.model> } =>
      Boolean(item.spec && item.model && !item.model.kind && item.name !== "num"));
}

export function nativeMissingToolOutcome(label: string, installHint: string): StageOutcome {
  const strict = Boolean(process.env.CI);
  return {
    ok: !strict,
    summary: strict
      ? `${label} toolchain is not installed (required in CI)`
      : `${label} check skipped (toolchain not installed)`,
    detail: installHint,
    cacheable: false,
  };
}

export function deriveNativeNames(spec: NativeModuleSpec, typeStr: (t: NativeType) => string, fallbackScalar: string) {
  const stateTy = spec.stateTypeName ?? (spec.stateType ? typeStr(spec.stateType) : fallbackScalar);
  return {
    stateTy,
    eventTy: `${spec.pascalName}Event`,
    errorTy: `${spec.pascalName}CoreError`,
    specTy: `${spec.pascalName}Spec`,
    bridgeTy: `${spec.pascalName}Bridge`,
    stepRetTy: spec.hasOutput && spec.stepOutTypeName ? spec.stepOutTypeName : stateTy,
  };
}

export function formatRuleChecks(
  rules: readonly NativeRuleSpec[],
  paramBindings: readonly string[],
  spec: NativeModuleSpec,
  dialect: NativeExprDialect,
): string[] {
  return rules.map((rule) => {
    const pairs: [string, string][] = paramBindings.map((binding, idx) => [rule.params[idx] ?? binding, binding]);
    return `(${translateNativeExpr(rule.expr, spec, dialect, new Map(pairs))})`;
  });
}

export async function runNativeExecOutcome(opts: {
  readonly exe: string;
  readonly args: string[];
  readonly cwd: string;
  readonly okSummary: string;
  readonly failSummary: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}): Promise<StageOutcome> {
  const r = await exec(opts.exe, opts.args, opts.cwd, opts.env ?? process.env, undefined, opts.signal);
  const ok = r.status === 0 && !r.stopped;
  const out = `${r.stdout}\n${r.stderr}`.trim();
  return {
    ok,
    summary: ok ? opts.okSummary : opts.failSummary,
    detail: ok ? "" : (r.stopped ? `${r.stopped}\n${out}`.trim() : out),
    cacheable: ok,
  };
}

export function serializeExactJson(value: unknown, where = "trace"): string {
  if (typeof value === "bigint") {
    if (value < INT64_MIN || value > INT64_MAX) {
      throw new Error(`${where}: integer ${value} overflows signed 64-bit range [${INT64_MIN}, ${INT64_MAX}]`);
    }
    return value.toString();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${where}: non-finite number ${value}`);
    return String(value);
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, idx) => serializeExactJson(item, `${where}[${idx}]`)).join(",")}]`;
  }
  if (typeof value === "object") {
    const parts: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${serializeExactJson(v, `${where}.${k}`)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

function parseExactNativeInt(raw: unknown, where: string): bigint {
  if (typeof raw === "bigint") return raw;
  const text = typeof raw === "number"
    ? (Number.isInteger(raw) ? String(raw) : "")
    : (typeof raw === "string" ? raw.trim() : "");
  if (/^-?\d+$/.test(text)) return BigInt(text);
  throw new Error(`${where}: expected integer, got ${JSON.stringify(raw)}`);
}

function validateNativeValueBounds(
  t: NativeType,
  raw: unknown,
  spec: NativeModuleSpec,
  where: string,
): void {
  if (raw === undefined || raw === null) return;
  if (t.kind === "int64") {
    const bi = parseExactNativeInt(raw, where);
    const bounds = nativeIntBounds(t.numericKind) ?? [INT64_MIN, INT64_MAX];
    if (bi < bounds[0] || bi > bounds[1]) {
      throw new Error(`${where}: ${t.numericKind ?? "Int64"} value ${bi} out of bounds [${bounds[0]}, ${bounds[1]}]`);
    }
    return;
  }
  if ((t.kind === "list" || t.kind === "set") && Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 1) {
      validateNativeValueBounds(t.elem, raw[i], spec, `${where}[${i}]`);
    }
    return;
  }
  if (t.kind === "map" && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      validateNativeValueBounds(t.value, v, spec, `${where}[${k}]`);
    }
    return;
  }
  if (t.kind === "named" && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (t.target === "record") {
      const rec = spec.records.find((r) => r.name === t.name);
      if (rec) {
        for (const f of rec.fields) {
          validateNativeValueBounds(f.type, obj[f.name], spec, `${where}.${f.name}`);
        }
      }
    } else if (t.target === "tagged") {
      const union = spec.taggedUnions.find((u) => u.name === t.name);
      const tag = typeof obj.tag === "string" ? obj.tag : undefined;
      const variant = union?.variants.find((v) => v.name === tag);
      if (variant) {
        for (const f of variant.fields) {
          validateNativeValueBounds(f.type, obj[f.name], spec, `${where}.${variant.name}.${f.name}`);
        }
      }
    }
  }
}

function validateNativeReplayTraces(spec: NativeModuleSpec, traces: ReplayRequest["traces"]): void {
  const transitionByName = new Map(spec.transitions.map((t) => [t.name, t]));
  for (let ti = 0; ti < traces.length; ti += 1) {
    const trace = traces[ti] ?? [];
    for (let si = 0; si < trace.length; si += 1) {
      const step = trace[si]!;
      if (step.state !== undefined && spec.stateType) {
        validateNativeValueBounds(spec.stateType, step.state, spec, `trace[${ti}][${si}].state`);
      }
      const ev = step.event as Record<string, unknown> | undefined;
      if (ev && typeof ev.type === "string") {
        const tr = transitionByName.get(ev.type);
        if (tr) {
          for (const p of tr.params) {
            validateNativeValueBounds(p.type, ev[p.name], spec, `trace[${ti}][${si}].event.${p.name}`);
          }
        }
      }
    }
  }
}

export async function prepareNativeReplayContext(opts: {
  readonly req: ReplayRequest;
  readonly langLabel: string;
  readonly cacheTag: string;
  readonly bridgeExt: string;
  readonly fingerprint: (ownerDir: string) => Promise<TargetFingerprint>;
}): Promise<
  | { readonly immediate: StageOutcome }
  | {
    readonly spec: NativeModuleSpec;
    readonly bridgeFile: string;
    readonly traceContent: string;
    readonly workDir: string;
    readonly tracePath: string;
    readonly kept: Awaited<ReturnType<typeof entry>>;
    readonly okSummary: string;
  }
> {
  const { req, langLabel, cacheTag, bridgeExt, fingerprint } = opts;
  const spec = extractNativeModuleSpec(req.model.ir);
  const bridgeFile = path.join(req.ownerDir, "gen", `${spec.pascalName}Bridge.${bridgeExt}`);
  if (!fs.existsSync(bridgeFile)) {
    return { immediate: { ok: false, summary: `missing generated ${langLabel} bridge at ${bridgeFile}`, cacheable: false } };
  }
  let traceContent: string;
  try {
    validateNativeReplayTraces(spec, req.traces);
    traceContent = `${req.traces.map((trace, idx) => serializeExactJson({ module: req.spec.name, trace }, `trace[${idx}]`)).join("\n")}\n`;
  } catch (error) {
    return {
      immediate: {
        ok: false,
        summary: `${langLabel} replay trace validation failed for ${req.spec.name}`,
        detail: error instanceof Error ? error.message : String(error),
        cacheable: false,
      },
    };
  }
  const fp = await fingerprint(req.ownerDir);
  const relOwner = path.relative(req.root, req.ownerDir).replaceAll(path.sep, "/");
  const kept = await entry(req.root, "action", `${cacheTag}:${relOwner}:${req.spec.name}`, {
    format: `${cacheTag}-v2`,
    fp: JSON.stringify(fp),
    bridgeDigest: fileDigestIfExists(bridgeFile),
    traceHash: digest(traceContent),
    wireRoundtrip: String(Boolean(req.wireRoundtrip)),
  }, false);
  const okSummary = `generated ${langLabel} agrees with Quint on ${req.traces.length} traces${req.wireRoundtrip ? " (with JSON wire roundtrip)" : ""}`;
  if (recall<boolean>(req.memory, kept)) {
    return { immediate: { ok: true, summary: `${okSummary} (cached)`, cacheable: true } };
  }
  const workDir = path.join(cacheDirectory(req.root), `${cacheTag}-${spec.pascalName}-${digest(req.ownerDir).slice(0, 8)}`);
  fs.mkdirSync(workDir, { recursive: true });
  const tracePath = path.join(workDir, "traces.jsonl");
  writeWhole(tracePath, traceContent);
  return { spec, bridgeFile, traceContent, workDir, tracePath, kept, okSummary };
}

export async function executeNativeReplayBinary(opts: {
  readonly req: ReplayRequest;
  readonly exe: string;
  readonly args: string[];
  readonly cwd: string;
  readonly tracePath: string;
  readonly okSummary: string;
  readonly failSummary: string;
  readonly kept: Awaited<ReturnType<typeof entry>>;
}): Promise<StageOutcome> {
  const run = await runNativeExecOutcome({
    exe: opts.exe,
    args: opts.args,
    cwd: opts.cwd,
    okSummary: opts.okSummary,
    failSummary: opts.failSummary,
    env: {
      ...process.env,
      VIBESTACK_REPLAY_TRACES: opts.tracePath,
      ...(opts.req.wireRoundtrip ? { VIBESTACK_WIRE_ROUNDTRIP: "1" } : {}),
    },
    signal: opts.req.memory.actionSignal,
  });
  if (run.ok) store(opts.req.memory, opts.kept, true);
  return run;
}

export async function runOwnerCustomTestCommand(
  req: TestRequest,
  label: string,
): Promise<StageOutcome> {
  const cmd = req.owner.testCommand!;
  const shell = process.platform === "win32" ? "cmd" : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/c", cmd] : ["-c", cmd];
  const r = await exec(shell, shellArgs, req.ownerDir, process.env, undefined, req.memory.actionSignal);
  const ok = r.status === 0 && !r.stopped;
  const out = `${r.stdout}\n${r.stderr}`.trim();
  return {
    ok,
    summary: ok ? `${label} custom tests pass (${cmd})` : `${label} custom tests failed (${cmd})`,
    detail: ok ? "" : (r.stopped ? `${r.stopped}\n${out}`.trim() : out),
    cacheable: ok,
  };
}

function fieldSignatureKey(fieldNames: readonly string[]): string {
  return [...fieldNames].sort().join("\0");
}

function resolveNativeNumericKind(ir: ModuleIR, t0: Json): string | undefined {
  if (!t0 || typeof t0 !== "object") return undefined;
  if (t0.kind === "const") {
    const def = ir.typedefs.find((d) => d.name === t0.name || d.base === t0.name);
    const label = (def?.base ?? String(t0.name)).split("::").pop();
    if (label && NATIVE_INT_BOUNDS[label]) return label;
    if (def) return resolveNativeNumericKind(ir, def.type);
  }
  const nk = ir.types.numericKind(t0);
  return nk && NATIVE_INT_BOUNDS[nk] ? nk : undefined;
}

function resolveNativeType(
  ir: ModuleIR,
  t0: Json,
  targetKinds: ReadonlyMap<string, "enum" | "tagged" | "record">,
): NativeType {
  if (!t0 || typeof t0 !== "object") return { kind: "int64" };
  const boundedKind = resolveNativeNumericKind(ir, t0);
  if (boundedKind) return { kind: "int64", numericKind: boundedKind };
  if (ir.types.numericKind(t0)) return { kind: "int64" };
  const resolved = ir.types.resolve(t0);
  if (resolved.kind === "bool") return { kind: "bool" };
  if (resolved.kind === "int") return { kind: "int64" };
  if (resolved.kind === "str") return { kind: "string" };
  if (resolved.kind === "list") return { kind: "list", elem: resolveNativeType(ir, resolved.elem, targetKinds) };
  if (resolved.kind === "set") return { kind: "set", elem: resolveNativeType(ir, ir.types.setElem(resolved), targetKinds) };
  if (resolved.kind === "fun") {
    return {
      kind: "map",
      key: resolveNativeType(ir, resolved.arg, targetKinds),
      value: resolveNativeType(ir, resolved.res, targetKinds),
    };
  }
  if (t0.kind === "const") {
    const def = ir.types.typedef(t0.name);
    const name = toNativePascal(def.base ?? def.name);
    const target = targetKinds.get(name);
    if (target) return { kind: "named", name, target };
    return resolveNativeType(ir, def.type, targetKinds);
  }
  const named = ir.types.named(t0);
  if (named) {
    const name = toNativePascal(named.base ?? named.name);
    const target = targetKinds.get(name);
    if (target) return { kind: "named", name, target };
  }
  return { kind: "string" };
}

export function extractNativeModuleSpec(ir: ModuleIR): NativeModuleSpec {
  const pascalName = toNativePascal(ir.name);
  const targetKinds = new Map<string, "enum" | "tagged" | "record">();
  const enums: NativeEnumDef[] = [];
  const taggedUnions: NativeTaggedUnionDef[] = [];
  const records: NativeRecordDef[] = [];
  const variantToEnum = new Map<string, { readonly enumName: string; readonly variant: string; readonly tagged: boolean }>();
  const recordsByFieldKey = new Map<string, NativeRecordDef>();

  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    const name = toNativePascal(base);
    const resolved = ir.types.resolve(def.type);
    if (resolved.kind === "sum") {
      targetKinds.set(name, ir.types.tagged(resolved) ? "tagged" : "enum");
    } else if (resolved.kind === "rec") {
      targetKinds.set(name, "record");
    }
  }

  let stateTypeName: string | undefined;
  if (ir.roles.stateType) {
    const decl = ir.roles.stateType.kind === "const"
      ? ir.types.typedef(ir.roles.stateType.name)
      : ir.types.named(ir.roles.stateType, "rec");
    if (decl) {
      stateTypeName = toNativePascal(decl.base ?? decl.name);
    } else if (ir.types.resolve(ir.roles.stateType).kind === "rec") {
      stateTypeName = `${pascalName}State`;
      targetKinds.set(stateTypeName, "record");
    }
  }

  let stepOutTypeName: string | undefined;
  let outputElemType: NativeType | undefined;
  if (ir.roles.output) {
    const decl = ir.types.named(ir.roles.output.type, "rec");
    stepOutTypeName = decl ? toNativePascal(decl.base ?? decl.name) : `${pascalName}StepOut`;
    targetKinds.set(stepOutTypeName, "record");
    const outList = ir.types.resolve(ir.roles.output.out);
    if (outList.kind === "list") {
      outputElemType = resolveNativeType(ir, outList.elem, targetKinds);
    }
  }

  const emittedNames = new Set<string>();
  const registerRecord = (recName: string, resolvedRec: Json) => {
    emittedNames.add(recName);
    const fields: NativeField[] = ir.types.fields(resolvedRec).map((f) => ({
      name: f.fieldName,
      type: resolveNativeType(ir, f.fieldType, targetKinds),
    }));
    const recDef: NativeRecordDef = { name: recName, fields };
    records.push(recDef);
    recordsByFieldKey.set(fieldSignatureKey(fields.map((f) => f.name)), recDef);
  };

  for (const def of ir.localTypedefs) {
    const base = def.base ?? def.name;
    const name = toNativePascal(base);
    if (emittedNames.has(name)) continue;
    const resolved = ir.types.resolve(def.type);
    if (resolved.kind === "sum" && !ir.types.tagged(resolved)) {
      emittedNames.add(name);
      const variants = ir.types.fields(resolved).map((f) => f.fieldName);
      enums.push({ name, variants });
      for (const v of variants) variantToEnum.set(v, { enumName: name, variant: v, tagged: false });
    } else if (ir.types.tagged(resolved)) {
      emittedNames.add(name);
      const variants: NativeTaggedVariant[] = ir.types.fields(resolved).map((v) => {
        const carried = ir.types.payload(v);
        const fields: NativeField[] = carried
          ? ir.types.fields(carried).map((f) => ({ name: f.fieldName, type: resolveNativeType(ir, f.fieldType, targetKinds) }))
          : [];
        variantToEnum.set(v.fieldName, { enumName: name, variant: v.fieldName, tagged: true });
        return { name: v.fieldName, fields };
      });
      taggedUnions.push({ name, variants });
    } else if (resolved.kind === "rec") {
      registerRecord(name, resolved);
    }
  }

  for (const extra of [
    { name: stateTypeName, raw: ir.roles.stateType },
    { name: stepOutTypeName, raw: ir.roles.output?.type },
  ]) {
    if (extra.name && !emittedNames.has(extra.name) && extra.raw) {
      const resolved = ir.types.resolve(extra.raw);
      if (resolved.kind === "rec") registerRecord(extra.name, resolved);
    }
  }

  const funByName = new Map(ir.funs.map((f) => [String(f.name), f]));
  const valByName = new Map(ir.vals.map((v) => [String(v.name), v]));
  const initialVal = valByName.get("initial") ?? funByName.get("initial");
  const initialExpr = initialVal?.expr;

  const roleDefNames = new Set<string>(["initial", ...ir.roles.always, ...ir.roles.steps.map((s) => s.name)]);
  const transitions: NativeTransitionSpec[] = ir.roles.transitions.map((t) => {
    roleDefNames.add(t.name);
    if (t.guard) roleDefNames.add(t.guard);
    const fn = funByName.get(t.name);
    const guardFn = t.guard ? funByName.get(t.guard) : undefined;
    const rawParams = fn?.expr?.kind === "lambda" && Array.isArray(fn.expr.params) ? fn.expr.params : [];
    const stateParam = rawParams[0] ? String(rawParams[0].name) : "s";
    const guardRawParams = guardFn?.expr?.kind === "lambda" && Array.isArray(guardFn.expr.params)
      ? guardFn.expr.params.map((p: Json) => String(p.name))
      : [];
    const origin = ir.origin(t.name);
    return {
      name: t.name,
      pascalName: toNativePascal(t.name),
      camelName: toNativeCamel(t.name),
      stateParam,
      params: t.params
        .filter((p) => p.name !== SENDER)
        .map((p) => ({ name: p.name, type: resolveNativeType(ir, p.type, targetKinds) })),
      hasSender: t.params.some((p) => p.name === SENDER),
      ...(t.guard ? { guardName: t.guard } : {}),
      ...(guardFn?.expr?.kind === "lambda" ? { guardExpr: guardFn.expr.expr } : {}),
      guardParams: guardRawParams,
      ...(fn?.expr?.kind === "lambda" ? { bodyExpr: fn.expr.expr } : {}),
      ...(origin ? { originRule: origin.rule } : {}),
    };
  });

  const invariants: NativeRuleSpec[] = [];
  for (const rule of ir.roles.always) {
    const fn = funByName.get(rule);
    if (!fn?.expr || fn.expr.kind !== "lambda" || !Array.isArray(fn.expr.params)) continue;
    const origin = ir.origin(rule);
    invariants.push({
      name: rule,
      params: fn.expr.params.map((p: Json) => String(p.name)),
      expr: fn.expr.expr,
      citation: origin ? `${ir.source}, "${origin.rule}"` : `${ir.source}, "${rule}"`,
    });
  }

  const stepInvariants: NativeRuleSpec[] = [];
  for (const stepRule of ir.roles.steps) {
    if (stepRule.via || stepRule.out) continue;
    const fn = funByName.get(stepRule.name);
    if (!fn?.expr || fn.expr.kind !== "lambda" || !Array.isArray(fn.expr.params) || fn.expr.params.length < 2) continue;
    const origin = ir.origin(stepRule.name);
    stepInvariants.push({
      name: stepRule.name,
      params: fn.expr.params.map((p: Json) => String(p.name)),
      expr: fn.expr.expr,
      citation: origin ? `${ir.source}, "${origin.rule}"` : `${ir.source}, "${stepRule.name}"`,
    });
  }

  const helpers: NativeHelperSpec[] = [];
  for (const fn of ir.funs) {
    const name = String(fn.name);
    if (roleDefNames.has(name) || ir.simulatorOnly.has(name)) continue;
    if (fn.expr?.kind !== "lambda" || !Array.isArray(fn.expr.params)) continue;
    const sig = ir.sig(fn);
    helpers.push({
      name,
      params: sig.params.map((p) => ({ name: p.name, type: resolveNativeType(ir, p.type, targetKinds) })),
      result: resolveNativeType(ir, sig.result, targetKinds),
      expr: fn.expr.expr,
    });
  }

  const stateType = ir.roles.stateType ? resolveNativeType(ir, ir.roles.stateType, targetKinds) : undefined;
  const senderType = ir.roles.sender ? resolveNativeType(ir, ir.roles.sender, targetKinds) : undefined;

  return {
    moduleName: ir.name,
    pascalName,
    source: ir.source,
    enums,
    taggedUnions,
    records,
    variantToEnum,
    recordsByFieldKey,
    ...(stateTypeName ? { stateTypeName } : {}),
    ...(stateType ? { stateType } : {}),
    ...(initialExpr ? { initialExpr } : {}),
    ...(senderType ? { senderType } : {}),
    hasOutput: Boolean(ir.roles.output),
    ...(stepOutTypeName ? { stepOutTypeName } : {}),
    ...(outputElemType ? { outputElemType } : {}),
    transitions,
    invariants,
    stepInvariants,
    helpers,
  };
}

function collectRecordFieldsFromApp(args: readonly Json[]): { readonly name: string; readonly expr: Json }[] {
  const out: { readonly name: string; readonly expr: Json }[] = [];
  for (let i = 0; i + 1 < args.length; i += 2) {
    const keyNode = args[i];
    const valNode = args[i + 1];
    if (keyNode?.kind === "str" && valNode) {
      out.push({ name: String(keyNode.value), expr: valNode });
    }
  }
  return out;
}

export function translateNativeExpr(
  expr: Json,
  spec: NativeModuleSpec,
  dialect: NativeExprDialect,
  locals: ReadonlyMap<string, string>,
): string {
  if (!expr || typeof expr !== "object") return dialect.intLit("0");
  const rec = (node: Json, env: ReadonlyMap<string, string> = locals) => translateNativeExpr(node, spec, dialect, env);

  switch (expr.kind) {
    case "bool":
      return dialect.boolLit(Boolean(expr.value));
    case "int":
      return dialect.intLit(String(expr.value));
    case "str":
      return dialect.strLit(String(expr.value));
    case "name": {
      const name = String(expr.name);
      if (locals.has(name)) return locals.get(name)!;
      const ev = spec.variantToEnum.get(name);
      if (ev) return ev.tagged ? dialect.taggedCtor(ev.enumName, ev.variant, []) : dialect.enumRef(ev.enumName, ev.variant);
      return dialect.ident(name);
    }
    case "let": {
      const opdef = expr.opdef;
      if (!opdef) return rec(expr.expr);
      const varName = String(opdef.name);
      const valStr = rec(opdef.expr);
      const next = new Map(locals);
      next.set(varName, dialect.ident(varName));
      return dialect.letExpr(varName, valStr, rec(expr.expr, next));
    }
    case "app": {
      const op = String(expr.opcode);
      const args: Json[] = Array.isArray(expr.args) ? expr.args : [];
      if (op === "variant" && args.length >= 1 && args[0]?.kind === "str") {
        const vName = String(args[0].value);
        const ev = spec.variantToEnum.get(vName);
        if (ev) {
          if (!ev.tagged) return dialect.enumRef(ev.enumName, ev.variant);
          const payloadNode = args[1];
          const fields = payloadNode?.kind === "app" && payloadNode.opcode === "Rec"
            ? collectRecordFieldsFromApp(payloadNode.args ?? []).map((f) => ({ name: f.name, expr: rec(f.expr) }))
            : [];
          return dialect.taggedCtor(ev.enumName, ev.variant, fields);
        }
      }
      if (op === "Rec") {
        const rawFields = collectRecordFieldsFromApp(args);
        const recDef = spec.recordsByFieldKey.get(fieldSignatureKey(rawFields.map((f) => f.name)));
        const ordered = recDef
          ? recDef.fields.map((f) => {
            const match = rawFields.find((rf) => rf.name === f.name);
            return { name: f.name, expr: match ? rec(match.expr) : dialect.intLit("0") };
          })
          : rawFields.map((f) => ({ name: f.name, expr: rec(f.expr) }));
        return dialect.recordCtor(recDef?.name ?? spec.stateTypeName ?? "State", ordered);
      }
      if (op === "with") {
        const updates: { readonly name: string; readonly expr: string }[] = [];
        let cur: Json = expr;
        while (cur?.kind === "app" && cur.opcode === "with" && Array.isArray(cur.args) && cur.args.length === 3) {
          if (cur.args[1]?.kind === "str") {
            updates.unshift({ name: String(cur.args[1].value), expr: rec(cur.args[2]) });
          }
          cur = cur.args[0];
        }
        return dialect.recordUpdate(rec(cur), updates);
      }
      if (op === "field" && args.length === 2 && args[1]?.kind === "str") {
        return dialect.fieldAccess(rec(args[0]), String(args[1].value));
      }
      if (op === "List") return dialect.listLit(args.map((a) => rec(a)));
      if (op === "Set") return dialect.setLit(args.map((a) => rec(a)));
      if (op === "Map") {
        const entries: [string, string][] = [];
        for (const a of args) {
          if (a?.kind === "app" && a.opcode === "Tup" && Array.isArray(a.args) && a.args.length === 2) {
            entries.push([rec(a.args[0]), rec(a.args[1])]);
          }
        }
        return dialect.mapLit(entries);
      }
      if (op === "append" && args.length === 2) return dialect.listAppend(rec(args[0]), rec(args[1]));
      if (op === "concat" && args.length === 2) return dialect.listConcat(rec(args[0]), rec(args[1]));
      if (op === "length" && args.length === 1) return dialect.listLength(rec(args[0]));
      if (op === "size" && args.length === 1) return dialect.setSize(rec(args[0]));
      if (op === "keys" && args.length === 1) return dialect.mapKeys(rec(args[0]));
      if ((op === "contains" || op === "in") && args.length === 2) {
        const isIn = op === "in";
        const coll = isIn ? args[1] : args[0];
        const item = isIn ? args[0] : args[1];
        if (coll?.kind === "app" && coll.opcode === "keys" && Array.isArray(coll.args) && coll.args.length === 1) {
          return dialect.contains(rec(coll.args[0]), rec(item), true);
        }
        return dialect.contains(rec(coll), rec(item), false);
      }
      if ((op === "put" || op === "set") && args.length === 3) {
        return dialect.mapPut(rec(args[0]), rec(args[1]), rec(args[2]));
      }
      if (op === "get" && args.length === 2) return dialect.mapGet(rec(args[0]), rec(args[1]));
      if (op === "union" && args.length === 2) return dialect.setUnion(rec(args[0]), rec(args[1]));
      if (op === "intersect" && args.length === 2) return dialect.setIntersect(rec(args[0]), rec(args[1]));
      if (op === "exclude" && args.length === 2) return dialect.setExclude(rec(args[0]), rec(args[1]));
      if (op === "not" && args.length === 1) return dialect.notExpr(rec(args[0]));
      if (op === "iuminus" && args.length === 1) return `(-(${rec(args[0])}))`;
      if (op === "ite" && args.length === 3) return dialect.iteExpr(rec(args[0]), rec(args[1]), rec(args[2]));
      if (op === "and" && args.length >= 1) return `(${args.map((a) => `(${rec(a)})`).join(" && ")})`;
      if (op === "or" && args.length >= 1) return `(${args.map((a) => `(${rec(a)})`).join(" || ")})`;
      if (op === "implies" && args.length === 2) return `(${dialect.notExpr(rec(args[0]))} || (${rec(args[1])}))`;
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
        return `((${rec(args[0])}) ${binOps[op]} (${rec(args[1])}))`;
      }
      return dialect.callHelper(op, args.map((a) => rec(a)));
    }
    default:
      return dialect.intLit("0");
  }
}

const SWIFT_KEYWORDS = new Set([
  "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
  "init", "inout", "internal", "let", "open", "operator", "private", "precedencegroup", "protocol",
  "public", "rethrows", "static", "struct", "subscript", "typealias", "var", "break", "case",
  "catch", "continue", "default", "defer", "do", "else", "fallthrough", "for", "guard", "if", "in",
  "repeat", "return", "throw", "switch", "where", "while", "as", "false", "is", "nil", "self",
  "Self", "super", "throws", "true", "try",
]);

export function swiftIdent(name: string): string {
  const clean = swiftNameText(name).replace(/[^A-Za-z0-9_]/g, "_");
  const safe = /^[0-9]/.test(clean) ? `_${clean}` : clean || "_item";
  return SWIFT_KEYWORDS.has(safe) ? `\`${safe}\`` : safe;
}

function swiftTypeStr(t: NativeType): string {
  switch (t.kind) {
    case "bool": return "Bool";
    case "int64": return "Int64";
    case "string": return "String";
    case "list": return `[${swiftTypeStr(t.elem)}]`;
    case "set": return `Set<${swiftTypeStr(t.elem)}>`;
    case "map": return `[${swiftTypeStr(t.key)}: ${swiftTypeStr(t.value)}]`;
    case "named": return t.name;
  }
}

function swiftExprDialect(): NativeExprDialect {
  return {
    boolLit: (v) => (v ? "true" : "false"),
    intLit: (v) => `Int64(${v})`,
    strLit: (v) => JSON.stringify(v),
    ident: swiftIdent,
    enumRef: (enumName, variant) => `${enumName}.${swiftIdent(toNativeCamel(variant))}`,
    taggedCtor: (unionName, variant, fields) => {
      const c = swiftIdent(toNativeCamel(variant));
      return fields.length
        ? `${unionName}.${c}(${fields.map((f) => `${swiftIdent(f.name)}: ${f.expr}`).join(", ")})`
        : `${unionName}.${c}`;
    },
    recordCtor: (recordName, fields) =>
      `${recordName}(${fields.map((f) => `${swiftIdent(f.name)}: ${f.expr}`).join(", ")})`,
    recordUpdate: (baseExpr, updates) =>
      `({ var _r = ${baseExpr}; ${updates.map((u) => `_r.${swiftIdent(u.name)} = ${u.expr}`).join("; ")}; return _r }())`,
    fieldAccess: (baseExpr, fieldName) => `(${baseExpr}).${swiftIdent(fieldName)}`,
    listLit: (elems) => `[${elems.join(", ")}]`,
    setLit: (elems) => `Set([${elems.join(", ")}])`,
    mapLit: (entries) => (entries.length ? `[${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}]` : "[:]"),
    letExpr: (name, valExpr, bodyExpr) => `({ let ${swiftIdent(name)} = ${valExpr}; return ${bodyExpr} }())`,
    iteExpr: (c, t, f) => `((${c}) ? (${t}) : (${f}))`,
    notExpr: (a) => `(!(${a}))`,
    listAppend: (l, item) => `((${l}) + [${item}])`,
    listConcat: (a, b) => `((${a}) + (${b}))`,
    listLength: (l) => `Int64((${l}).count)`,
    setSize: (s) => `Int64((${s}).count)`,
    contains: (coll, item, isMapKeys) => (isMapKeys ? `((${coll})[${item}] != nil)` : `(${coll}).contains(${item})`),
    mapPut: (map, k, v) => `({ var _m = ${map}; _m[${k}] = ${v}; return _m }())`,
    mapGet: (map, k) => `(${map})[${k}]!`,
    mapKeys: (map) => `Set((${map}).keys)`,
    setUnion: (a, b) => `(${a}).union(${b})`,
    setIntersect: (a, b) => `(${a}).intersection(${b})`,
    setExclude: (a, b) => `(${a}).subtracting(${b})`,
    callHelper: (name, args) => `${swiftIdent(name)}(${args.join(", ")})`,
  };
}

function emitSwiftTaggedUnion(u: NativeTaggedUnionDef): string[] {
  const lines: string[] = [
    `public enum ${u.name}: Codable, Equatable, Hashable, Sendable {`,
  ];
  for (const v of u.variants) {
    const c = swiftIdent(toNativeCamel(v.name));
    if (v.fields.length) {
      lines.push(`    case ${c}(${v.fields.map((f) => `${swiftIdent(f.name)}: ${swiftTypeStr(f.type)}`).join(", ")})`);
    } else {
      lines.push(`    case ${c}`);
    }
  }
  lines.push(
    "",
    "    public init(from decoder: Decoder) throws {",
    "        let container = try decoder.container(keyedBy: _WireKey.self)",
    '        let tag = try container.decode(String.self, forKey: _WireKey("tag"))',
    "        switch tag {",
  );
  for (const v of u.variants) {
    const c = swiftIdent(toNativeCamel(v.name));
    lines.push(`        case ${JSON.stringify(v.name)}:`);
    if (v.fields.length) {
      for (const f of v.fields) {
        lines.push(`            let ${swiftIdent(f.name)} = try container.decode(${swiftTypeStr(f.type)}.self, forKey: _WireKey(${JSON.stringify(f.name)}))`);
      }
      lines.push(`            self = .${c}(${v.fields.map((f) => `${swiftIdent(f.name)}: ${swiftIdent(f.name)}`).join(", ")})`);
    } else {
      lines.push(`            self = .${c}`);
    }
  }
  lines.push(
    '        default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown tag: \\(tag)"))',
    "        }",
    "    }",
    "",
    "    public func encode(to encoder: Encoder) throws {",
    "        var container = encoder.container(keyedBy: _WireKey.self)",
    "        switch self {",
  );
  for (const v of u.variants) {
    const c = swiftIdent(toNativeCamel(v.name));
    if (v.fields.length) {
      lines.push(`        case let .${c}(${v.fields.map((f) => swiftIdent(f.name)).join(", ")}):`);
      lines.push(`            try container.encode(${JSON.stringify(v.name)}, forKey: _WireKey("tag"))`);
      for (const f of v.fields) {
        lines.push(`            try container.encode(${swiftIdent(f.name)}, forKey: _WireKey(${JSON.stringify(f.name)}))`);
      }
    } else {
      lines.push(`        case .${c}:`);
      lines.push(`            try container.encode(${JSON.stringify(v.name)}, forKey: _WireKey("tag"))`);
    }
  }
  lines.push("        }", "    }", "}", "");
  return lines;
}

function emitSwiftEventEnum(spec: NativeModuleSpec): string[] {
  const name = `${spec.pascalName}Event`;
  const lines: string[] = [`public enum ${name}: Codable, Equatable, Hashable, Sendable {`];
  if (!spec.transitions.length) {
    lines.push("    case noop", "}", "");
    return lines;
  }
  for (const t of spec.transitions) {
    const c = swiftIdent(t.camelName);
    if (t.params.length) {
      lines.push(`    case ${c}(${t.params.map((p) => `${swiftIdent(p.name)}: ${swiftTypeStr(p.type)}`).join(", ")})`);
    } else {
      lines.push(`    case ${c}`);
    }
  }
  lines.push(
    "",
    "    public init(from decoder: Decoder) throws {",
    "        let container = try decoder.container(keyedBy: _WireKey.self)",
    '        let typeName = try container.decode(String.self, forKey: _WireKey("type"))',
    "        switch typeName {",
  );
  for (const t of spec.transitions) {
    const c = swiftIdent(t.camelName);
    lines.push(`        case ${JSON.stringify(t.name)}:`);
    if (t.params.length) {
      for (const p of t.params) {
        lines.push(`            let ${swiftIdent(p.name)} = try container.decode(${swiftTypeStr(p.type)}.self, forKey: _WireKey(${JSON.stringify(p.name)}))`);
      }
      lines.push(`            self = .${c}(${t.params.map((p) => `${swiftIdent(p.name)}: ${swiftIdent(p.name)}`).join(", ")})`);
    } else {
      lines.push(`            self = .${c}`);
    }
  }
  lines.push(
    '        default: throw DecodingError.dataCorrupted(.init(codingPath: decoder.codingPath, debugDescription: "Unknown event type: \\(typeName)"))',
    "        }",
    "    }",
    "",
    "    public func encode(to encoder: Encoder) throws {",
    "        var container = encoder.container(keyedBy: _WireKey.self)",
    "        switch self {",
  );
  for (const t of spec.transitions) {
    const c = swiftIdent(t.camelName);
    if (t.params.length) {
      lines.push(`        case let .${c}(${t.params.map((p) => swiftIdent(p.name)).join(", ")}):`);
      lines.push(`            try container.encode(${JSON.stringify(t.name)}, forKey: _WireKey("type"))`);
      for (const p of t.params) {
        lines.push(`            try container.encode(${swiftIdent(p.name)}, forKey: _WireKey(${JSON.stringify(p.name)}))`);
      }
    } else {
      lines.push(`        case .${c}:`);
      lines.push(`            try container.encode(${JSON.stringify(t.name)}, forKey: _WireKey("type"))`);
    }
  }
  lines.push("        }", "    }", "}", "");
  return lines;
}

function swiftCaseHeader(t: NativeTransitionSpec): string {
  const c = swiftIdent(t.camelName);
  return t.params.length
    ? `        case let .${c}(${t.params.map((p) => swiftIdent(p.name)).join(", ")}):`
    : `        case .${c}:`;
}

function swiftTransitionLocals(t: NativeTransitionSpec, stateBinding: string): Map<string, string> {
  const locals = new Map<string, string>([[stateBinding, "state"]]);
  for (const p of t.params) locals.set(p.name, swiftIdent(p.name));
  if (t.hasSender) locals.set(SENDER, "by");
  return locals;
}

function emitSwiftTestContent(spec: NativeModuleSpec, specTy: string, errorTy: string, bridgeTy: string): string {
  return [
    `// GENERATED from ${spec.source}; do not edit.`,
    "import Foundation",
    "",
    `public enum ${spec.pascalName}SelfTests {`,
    "    public static func runAll() throws {",
    ...(spec.initialExpr
      ? [
          `        let initState = ${specTy}.initial()`,
          `        guard ${specTy}.inv(initState) else { throw ${errorTy}.invalidWire("initial state violated inv") }`,
          `        guard let encoded = ${specTy}.encodeState(initState), let decoded = ${specTy}.parseState(encoded), decoded == initState else {`,
          `            throw ${errorTy}.invalidWire("state JSON roundtrip failed")`,
          "        }",
          `        let bridge = Reference${bridgeTy}()`,
          `        guard bridge.state == initState else { throw ${errorTy}.invalidWire("bridge initial mismatch") }`,
        ]
      : ["        _ = 0"]),
    "    }",
    "}",
    "",
    "#if canImport(XCTest)",
    "import XCTest",
    `final class ${spec.pascalName}Tests: XCTestCase {`,
    `    func test_${spec.pascalName}_selfTests() throws {`,
    `        try ${spec.pascalName}SelfTests.runAll()`,
    "    }",
    "}",
    "#endif",
    "",
  ].join("\n");
}

function swiftBoundsExpr(t: NativeType, expr: string, spec: NativeModuleSpec): string | undefined {
  if (t.kind === "int64") {
    const bounds = nativeIntBounds(t.numericKind);
    if (!bounds) return undefined;
    const minLit = bounds[0] === INT64_MIN ? "Int64.min" : `Int64(${bounds[0]})`;
    const maxLit = bounds[1] === INT64_MAX ? "Int64.max" : `Int64(${bounds[1]})`;
    return `((${expr}) >= ${minLit} && (${expr}) <= ${maxLit})`;
  }
  if (t.kind === "list" || t.kind === "set") {
    const inner = swiftBoundsExpr(t.elem, "$0", spec);
    return inner ? `(${expr}).allSatisfy { ${inner} }` : undefined;
  }
  if (t.kind === "map") {
    const inner = swiftBoundsExpr(t.value, "$0.value", spec);
    return inner ? `(${expr}).allSatisfy { ${inner} }` : undefined;
  }
  if (t.kind === "named" && t.target === "record") {
    const rec = spec.records.find((r) => r.name === t.name);
    if (!rec) return undefined;
    const checks = rec.fields
      .map((f) => swiftBoundsExpr(f.type, `(${expr}).${swiftIdent(f.name)}`, spec))
      .filter((c): c is string => Boolean(c));
    return checks.length ? `(${checks.join(" && ")})` : undefined;
  }
  return undefined;
}

export function emitSwiftModule(ir: ModuleIR): {
  readonly bridgePath: string;
  readonly bridgeContent: string;
  readonly testPath: string;
  readonly testContent: string;
  readonly files: readonly EmittedFile[];
} {
  const spec = extractNativeModuleSpec(ir);
  const dialect = swiftExprDialect();
  const { stateTy, eventTy, errorTy, specTy, bridgeTy, stepRetTy } = deriveNativeNames(spec, swiftTypeStr, "Int64");
  const senderDecl = spec.senderType ? `, by: ${swiftTypeStr(spec.senderType)}` : "";
  const senderCall = spec.senderType ? ", by: by" : "";
  const noopReturn = spec.hasOutput && spec.stepOutTypeName
    ? `${spec.stepOutTypeName}(state: state, out: [])`
    : "state";

  const lines: string[] = [
    `// GENERATED from ${spec.source}; do not edit.`,
    "import Foundation",
    "",
    "private struct _WireKey: CodingKey {",
    "    var stringValue: String",
    "    var intValue: Int? { nil }",
    "    init(_ value: String) { self.stringValue = value }",
    "    init?(stringValue: String) { self.stringValue = stringValue }",
    "    init?(intValue: Int) { return nil }",
    "}",
    "",
    `public enum ${errorTy}: Error, Equatable, Sendable {`,
    "    case rejected",
    "    case invalidWire(String)",
    "}",
    "",
  ];

  for (const e of spec.enums) {
    lines.push(`public enum ${e.name}: String, Codable, Equatable, Hashable, Sendable {`);
    for (const v of e.variants) {
      lines.push(`    case ${swiftIdent(toNativeCamel(v))} = ${JSON.stringify(v)}`);
    }
    lines.push("}", "");
  }

  for (const u of spec.taggedUnions) lines.push(...emitSwiftTaggedUnion(u));

  for (const r of spec.records) {
    lines.push(`public struct ${r.name}: Codable, Equatable, Hashable, Sendable {`);
    for (const f of r.fields) lines.push(`    public var ${swiftIdent(f.name)}: ${swiftTypeStr(f.type)}`);
    lines.push(
      `    public init(${r.fields.map((f) => `${swiftIdent(f.name)}: ${swiftTypeStr(f.type)}`).join(", ")}) {`,
      ...r.fields.map((f) => `        self.${swiftIdent(f.name)} = ${swiftIdent(f.name)}`),
      "    }",
      "}",
      "",
    );
  }

  lines.push(...emitSwiftEventEnum(spec));
  lines.push(`public enum ${specTy} {`);
  for (const h of spec.helpers) {
    const locals = new Map(h.params.map((p) => [p.name, swiftIdent(p.name)]));
    const paramsStr = h.params.map((p) => `_ ${swiftIdent(p.name)}: ${swiftTypeStr(p.type)}`).join(", ");
    lines.push(
      `    public static func ${swiftIdent(h.name)}(${paramsStr}) -> ${swiftTypeStr(h.result)} {`,
      `        return ${translateNativeExpr(h.expr, spec, dialect, locals)}`,
      "    }",
      "",
    );
  }

  if (spec.initialExpr) {
    lines.push(
      `    public static func initial() -> ${stateTy} {`,
      `        return ${translateNativeExpr(spec.initialExpr, spec, dialect, new Map())}`,
      "    }",
      "",
    );
  }

  const invChecks = formatRuleChecks(spec.invariants, ["state"], spec, dialect);
  lines.push(
    `    public static func inv(_ state: ${stateTy}) -> Bool {`,
    ...(invChecks.length ? [`        return ${invChecks.join(" && ")}`] : ["        _ = state", "        return true"]),
    "    }",
    "",
  );

  const stepInvChecks = formatRuleChecks(spec.stepInvariants, ["prev", "next"], spec, dialect);
  lines.push(
    `    public static func stepInv(_ prev: ${stateTy}, _ next: ${stateTy}) -> Bool {`,
    ...(stepInvChecks.length ? [`        return ${stepInvChecks.join(" && ")}`] : ["        _ = (prev, next)", "        return true"]),
    "    }",
    "",
  );

  lines.push(`    public static func enabled(_ state: ${stateTy}, _ event: ${eventTy}${senderDecl}) -> Bool {`);
  if (!spec.transitions.length) {
    lines.push("        _ = (state, event)", "        return false");
  } else {
    lines.push("        switch event {");
    for (const t of spec.transitions) {
      lines.push(swiftCaseHeader(t));
      const expr = t.guardExpr
        ? translateNativeExpr(t.guardExpr, spec, dialect, swiftTransitionLocals(t, t.guardParams[0] ?? t.stateParam))
        : "true";
      lines.push(`            return ${expr}`);
    }
    lines.push("        }");
  }
  lines.push("    }", "");

  lines.push(`    public static func step(_ state: ${stateTy}, _ event: ${eventTy}${senderDecl}) -> ${stepRetTy} {`);
  if (!spec.transitions.length) {
    lines.push(`        return ${noopReturn}`);
  } else {
    lines.push(
      `        guard enabled(state, event${senderCall}) else { return ${noopReturn} }`,
      "        switch event {",
    );
    for (const t of spec.transitions) {
      lines.push(swiftCaseHeader(t));
      const expr = t.bodyExpr
        ? translateNativeExpr(t.bodyExpr, spec, dialect, swiftTransitionLocals(t, t.stateParam))
        : noopReturn;
      lines.push(`            return ${expr}`);
    }
    lines.push("        }");
  }
  const stateBoundsCheck = spec.stateType ? swiftBoundsExpr(spec.stateType, "decoded", spec) : undefined;
  lines.push(
    "    }",
    "",
    `    public static func parseState(_ data: Data) -> ${stateTy}? {`,
    `        guard let decoded = try? JSONDecoder().decode(${stateTy}.self, from: data) else { return nil }`,
    ...(stateBoundsCheck ? [`        guard ${stateBoundsCheck} else { return nil }`] : []),
    "        return inv(decoded) ? decoded : nil",
    "    }",
    `    public static func parseState(_ json: String) -> ${stateTy}? { json.data(using: .utf8).flatMap(parseState) }`,
    `    public static func encodeState(_ state: ${stateTy}) -> String? {`,
    "        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]",
    "        return (try? encoder.encode(state)).flatMap { String(data: $0, encoding: .utf8) }",
    "    }",
    `    public static func parseEvent(_ data: Data) -> ${eventTy}? { try? JSONDecoder().decode(${eventTy}.self, from: data) }`,
    `    public static func parseEvent(_ json: String) -> ${eventTy}? { json.data(using: .utf8).flatMap(parseEvent) }`,
    `    public static func encodeEvent(_ event: ${eventTy}) -> String? {`,
    "        let encoder = JSONEncoder(); encoder.outputFormatting = [.sortedKeys]",
    "        return (try? encoder.encode(event)).flatMap { String(data: $0, encoding: .utf8) }",
    "    }",
    "}",
    "",
    `public protocol ${bridgeTy}: Sendable {`,
    `    var state: ${stateTy} { get }`,
    `    mutating func apply(_ event: ${eventTy}${senderDecl}) -> Result<${stateTy}, ${errorTy}>`,
    "}",
    "",
    `public struct Reference${bridgeTy}: ${bridgeTy} {`,
    `    public private(set) var state: ${stateTy}`,
    `    public init(state: ${stateTy}${spec.initialExpr ? ` = ${specTy}.initial()` : ""}) { self.state = state }`,
    `    public mutating func apply(_ event: ${eventTy}${senderDecl}) -> Result<${stateTy}, ${errorTy}> {`,
    `        guard ${specTy}.enabled(state, event${senderCall}) else { return .failure(.rejected) }`,
    `        let next = ${specTy}.step(state, event${senderCall})`,
    spec.hasOutput ? "        state = next.state" : "        state = next",
    "        return .success(state)",
    "    }",
    "}",
    "",
  );

  const bridgePath = `${spec.pascalName}Bridge.swift`;
  const testPath = `Tests/${spec.pascalName}Tests.swift`;
  const bridgeContent = lines.join("\n");
  const testContent = emitSwiftTestContent(spec, specTy, errorTy, bridgeTy);
  return {
    bridgePath,
    bridgeContent,
    testPath,
    testContent,
    files: [
      { path: bridgePath, content: bridgeContent },
      { path: testPath, content: testContent },
    ],
  };
}

export function emitSwiftOwner(ctx: EmitContext): EmitResult {
  const files: EmittedFile[] = [];
  for (const { model } of selectEmittableNativeModels(ctx)) {
    files.push(...emitSwiftModule(model.ir).files);
  }
  return { files };
}

const SWIFT_EXTENSIONS = [".swift"] as const;
const SWIFT_MANIFESTS = ["Package.swift"] as const;
const SWIFT_LOCKFILES = ["Package.resolved"] as const;
const SWIFT_IGNORE_DIRS = [".build", ".swiftpm", "DerivedData"] as const;
const SWIFT_SKIP_DIRS = new Set([".build", ".swiftpm", "DerivedData", ".git", "node_modules", ".spec-cache", ".turbo"]);

const isSwiftFile = (name: string): boolean =>
  name.endsWith(".swift") || name === "Package.swift" || name === "Package.resolved";

function collectSwiftFiles(dir: string): string[] {
  return collectOwnerFiles(dir, SWIFT_SKIP_DIRS, isSwiftFile);
}

function swiftFastStamps(root: string, ownerDir: string, clock?: { maxCtimeMs: number }): readonly [string, string][] {
  return computeOwnerFastStamps(
    root,
    collectSwiftFiles(ownerDir),
    clock,
    ["swift", "swiftc"].map((name) => ({ name, path: findBinaryIn(name) })),
  );
}

function swiftInputFingerprint(ownerDir: string, kind: "types" | "tests" | "driver", mode: TestProfile): string | undefined {
  return computeOwnerFingerprint(ownerDir, collectSwiftFiles(ownerDir), "swift-v1", kind, mode);
}

async function fingerprintSwift(ownerDir: string): Promise<TargetFingerprint> {
  const cwd = fs.existsSync(ownerDir) ? ownerDir : process.cwd();
  const [swiftVer, swiftcVer] = await Promise.all([
    probeToolVersion(findBinaryIn("swift"), ["--version"], cwd),
    probeToolVersion(findBinaryIn("swiftc"), ["--version"], cwd),
  ]);
  const extra: Record<string, string> = {};
  if (swiftcVer) extra.swiftc = swiftcVer;
  for (const m of ["Package.swift", "Package.resolved"]) {
    const full = path.join(ownerDir, m);
    if (fs.existsSync(full)) extra[m] = fileDigestIfExists(full);
  }
  return { id: "swift", version: swiftVer ?? swiftcVer ?? "unknown", extra };
}

function buildSwiftReplayRunner(spec: NativeModuleSpec): string {
  const specTy = `${spec.pascalName}Spec`;
  const senderExtract = spec.senderType
    ? [
        '                guard let byRaw = evObj["by"], let byData = try? JSONSerialization.data(withJSONObject: [byRaw]),',
        `                      let byArr = try? JSONDecoder().decode([${swiftTypeStr(spec.senderType)}].self, from: byData),`,
        '                      let by = byArr.first else {',
        '                    fputs("step \\(idx): invalid sender\\n", stderr); exit(1)',
        "                }",
      ]
    : [];
  const byCall = spec.senderType ? ", by: by" : "";
  const nextState = spec.hasOutput ? "nextRes.state" : "nextRes";

  return [
    "import Foundation",
    "",
    "@main struct ReplayMain {",
    "    static func main() {",
    '        guard let tracePath = ProcessInfo.processInfo.environment["VIBESTACK_REPLAY_TRACES"],',
    "              let content = try? String(contentsOfFile: tracePath, encoding: .utf8) else {",
    '            fputs("missing VIBESTACK_REPLAY_TRACES\\n", stderr); exit(1)',
    "        }",
    '        let wireRoundtrip = ProcessInfo.processInfo.environment["VIBESTACK_WIRE_ROUNDTRIP"] == "1"',
    "        for (lineNo, rawLine) in content.split(separator: \"\\n\").enumerated() {",
    "            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)",
    "            if line.isEmpty { continue }",
    "            guard let lineData = line.data(using: .utf8),",
    "                  let obj = try? JSONSerialization.jsonObject(with: lineData) as? [String: Any],",
    '                  let trace = obj["trace"] as? [[String: Any]] else {',
    '                fputs("line \\(lineNo + 1): invalid trace JSON\\n", stderr); exit(1)',
    "            }",
    `            var current = ${specTy}.initial()`,
    `            guard ${specTy}.inv(current) else { fputs("initial state violates inv\\n", stderr); exit(1) }`,
    "            for (idx, stepObj) in trace.enumerated() {",
    '                if let evObj = stepObj["event"] as? [String: Any] {',
    "                    guard let evData = try? JSONSerialization.data(withJSONObject: evObj),",
    `                          let ev = ${specTy}.parseEvent(evData) else {`,
    '                        fputs("step \\(idx): parseEvent failed\\n", stderr); exit(1)',
    "                    }",
    "                    if wireRoundtrip {",
    `                        guard let enc = ${specTy}.encodeEvent(ev), let rt = ${specTy}.parseEvent(enc), rt == ev else {`,
    '                            fputs("step \\(idx): event wire roundtrip mismatch\\n", stderr); exit(1)',
    "                        }",
    "                    }",
    ...senderExtract,
    `                    guard ${specTy}.enabled(current, ev${byCall}) else {`,
    '                        fputs("step \\(idx): Swift enabled() returned false\\n", stderr); exit(1)',
    "                    }",
    "                    let before = current",
    `                    let nextRes = ${specTy}.step(current, ev${byCall})`,
    `                    current = ${nextState}`,
    `                    guard ${specTy}.inv(current) else { fputs("step \\(idx): inv violated\\n", stderr); exit(1) }`,
    `                    guard ${specTy}.stepInv(before, current) else { fputs("step \\(idx): stepInv violated\\n", stderr); exit(1) }`,
    "                }",
    '                if let stObj = stepObj["state"] as? [String: Any] {',
    "                    guard let stData = try? JSONSerialization.data(withJSONObject: stObj),",
    `                          let expected = ${specTy}.parseState(stData) else {`,
    '                        fputs("step \\(idx): parseState failed\\n", stderr); exit(1)',
    "                    }",
    "                    guard current == expected else {",
    '                        fputs("step \\(idx): state mismatch Swift=\\(current) vs Quint=\\(expected)\\n", stderr); exit(1)',
    "                    }",
    "                    if wireRoundtrip {",
    `                        guard let enc = ${specTy}.encodeState(current), let rt = ${specTy}.parseState(enc), rt == current else {`,
    '                            fputs("step \\(idx): state wire roundtrip mismatch\\n", stderr); exit(1)',
    "                        }",
    "                    }",
    "                }",
    "            }",
    "        }",
    "    }",
    "}",
    "",
  ].join("\n");
}

export function collectUserNativeFiles(
  ownerDir: string,
  allFiles: readonly string[],
  ext: string,
  isTest: (relPosix: string) => boolean,
): string[] {
  return allFiles.filter((abs) => {
    if (!abs.endsWith(ext)) return false;
    const rel = path.relative(ownerDir, abs).replaceAll(path.sep, "/");
    return !rel.startsWith("gen/") && !isTest(rel);
  });
}

function isSwiftTestPath(relPosixPath: string): boolean {
  return /(?:^|\/)Tests\/.*\.swift$/.test(relPosixPath) || /Tests\.swift$/.test(relPosixPath);
}

async function typecheckSwiftOwner(req: TypecheckRequest): Promise<StageOutcome | undefined> {
  const genDir = path.join(req.ownerDir, "gen");
  const bridgeFiles = fs.existsSync(genDir)
    ? fs.readdirSync(genDir).filter((f) => f.endsWith("Bridge.swift")).sort().map((f) => path.join(genDir, f))
    : [];
  const allSwiftFiles = collectSwiftFiles(req.ownerDir);
  const userSwiftFiles = collectUserNativeFiles(req.ownerDir, allSwiftFiles, ".swift", isSwiftTestPath);
  const hasPkg = fs.existsSync(path.join(req.ownerDir, "Package.swift"));
  if (!hasPkg && !bridgeFiles.length && !userSwiftFiles.length) return undefined;

  const policyFailure = await policyLintStageFailure(req.ownerDir, "swift");
  if (policyFailure) return policyFailure;

  const swiftcExe = findBinaryIn("swiftc");
  const swiftExe = findBinaryIn("swift");
  if (!swiftcExe) {
    return nativeMissingToolOutcome("Swift", "Install Xcode or the Swift toolchain (https://swift.org).");
  }

  const fp = await fingerprintSwift(req.ownerDir);
  const inputs = swiftInputFingerprint(req.ownerDir, "types", "normal");
  const kept = inputs
    ? await entry(req.root, "types", req.dirPrefix, { format: "swift-types-v2", fp: JSON.stringify(fp), inputs })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Swift targets pass policy lint and typecheck (cached)", detail: "", cacheable: true };
  }

  const tasks: Promise<StageOutcome>[] = [];
  if (hasPkg && swiftExe) {
    for (const file of bridgeFiles) {
      tasks.push(runNativeExecOutcome({
        exe: swiftcExe,
        args: ["-typecheck", file],
        cwd: req.ownerDir,
        okSummary: "",
        failSummary: `Swift typecheck failed on ${path.basename(file)}`,
        signal: req.memory.actionSignal,
      }));
    }
    tasks.push(runNativeExecOutcome({
      exe: swiftExe,
      args: ["build"],
      cwd: req.ownerDir,
      okSummary: "",
      failSummary: "Swift package failed `swift build`",
      signal: req.memory.actionSignal,
    }));
  } else {
    const checkFiles = [...bridgeFiles, ...userSwiftFiles];
    if (checkFiles.length) {
      tasks.push(runNativeExecOutcome({
        exe: swiftcExe,
        args: ["-typecheck", ...checkFiles],
        cwd: req.ownerDir,
        okSummary: "",
        failSummary: `Swift typecheck failed on ${checkFiles.map((f) => path.basename(f)).join(", ")}`,
        signal: req.memory.actionSignal,
      }));
    }
  }

  const outcomes = await Promise.all(tasks);
  const failed = outcomes.find((o) => !o.ok);
  if (failed) return failed;

  if (kept) store(req.memory, kept, true);
  return { ok: true, summary: "Swift targets pass policy lint and typecheck", detail: "", cacheable: true };
}

async function replaySwiftOwner(req: ReplayRequest): Promise<StageOutcome> {
  const swiftcExe = findBinaryIn("swiftc");
  if (!swiftcExe) {
    return nativeMissingToolOutcome("Swift", "Install Xcode or the Swift toolchain (https://swift.org).");
  }
  const prep = await prepareNativeReplayContext({
    req,
    langLabel: "Swift",
    cacheTag: "swift-replay",
    bridgeExt: "swift",
    fingerprint: fingerprintSwift,
  });
  if ("immediate" in prep) return prep.immediate;

  const mainPath = path.join(prep.workDir, "ReplayMain.swift");
  const binPath = path.join(prep.workDir, "replay_bin");
  writeWhole(mainPath, buildSwiftReplayRunner(prep.spec));

  const comp = await runNativeExecOutcome({
    exe: swiftcExe,
    args: [prep.bridgeFile, mainPath, "-o", binPath],
    cwd: prep.workDir,
    okSummary: "",
    failSummary: `Swift replay harness failed to compile for ${req.spec.name}`,
    signal: req.memory.actionSignal,
  });
  if (!comp.ok) return comp;

  return executeNativeReplayBinary({
    req,
    exe: binPath,
    args: [],
    cwd: prep.workDir,
    tracePath: prep.tracePath,
    okSummary: prep.okSummary,
    failSummary: `generated Swift disagreed with Quint on ${req.spec.name}`,
    kept: prep.kept,
  });
}

export async function runNativeSelfTestBatch(
  testFiles: readonly string[],
  runOne: (testFile: string) => Promise<StageOutcome | undefined>,
  passSummary: string,
  kept: Awaited<ReturnType<typeof entry>> | undefined,
  memory: TestRequest["memory"],
): Promise<StageOutcome> {
  const outcomes = await Promise.all(testFiles.map(runOne));
  const failed = outcomes.find((o) => o && !o.ok);
  if (failed) return failed;
  if (kept) store(memory, kept, true);
  return { ok: true, summary: passSummary, detail: "", cacheable: true };
}

async function testSwiftOwner(req: TestRequest): Promise<StageOutcome | undefined> {
  if (req.owner.testCommand) return runOwnerCustomTestCommand(req, "Swift");
  const hasPkg = fs.existsSync(path.join(req.ownerDir, "Package.swift"));
  const genTestsDir = path.join(req.ownerDir, "gen", "Tests");
  const genTests = fs.existsSync(genTestsDir)
    ? fs.readdirSync(genTestsDir).filter((f) => f.endsWith("Tests.swift")).sort()
    : [];
  if (!hasPkg && !genTests.length) return undefined;

  const swiftExe = findBinaryIn("swift");
  const swiftcExe = findBinaryIn("swiftc");
  if (!swiftExe && !swiftcExe) {
    return nativeMissingToolOutcome("Swift", "Install Xcode or the Swift toolchain (https://swift.org).");
  }

  const fp = await fingerprintSwift(req.ownerDir);
  const inputs = swiftInputFingerprint(req.ownerDir, "tests", req.mode);
  const kept = !req.fresh && inputs
    ? await entry(req.root, "tests", req.dirPrefix, { format: "swift-tests-v1", fp: JSON.stringify(fp), inputs, mode: req.mode })
    : undefined;
  if (kept && recall<boolean>(req.memory, kept)) {
    return { ok: true, summary: "Swift tests pass (cached)", detail: "", cacheable: true };
  }

  if (hasPkg && swiftExe) {
    const res = await runNativeExecOutcome({
      exe: swiftExe,
      args: ["test"],
      cwd: req.ownerDir,
      okSummary: "Swift tests pass",
      failSummary: "Swift tests failed",
      signal: req.memory.actionSignal,
    });
    if (res.ok && kept) store(req.memory, kept, true);
    return res;
  }

  if (swiftcExe && genTests.length) {
    const workDir = path.join(cacheDirectory(req.root), `swift-selftests-${digest(req.ownerDir).slice(0, 8)}`);
    fs.mkdirSync(workDir, { recursive: true });
    return runNativeSelfTestBatch(genTests, async (testFile): Promise<StageOutcome | undefined> => {
      const base = testFile.replace(/Tests\.swift$/, "");
      const bridgeFile = path.join(req.ownerDir, "gen", `${base}Bridge.swift`);
      if (!fs.existsSync(bridgeFile)) return undefined;
      const runnerFile = path.join(workDir, `Run_${base}.swift`);
      const binFile = path.join(workDir, `run_${base}`);
      writeWhole(
        runnerFile,
        `import Foundation\n@main struct RunSelfTest { static func main() { do { try ${base}SelfTests.runAll() } catch { fputs("\\(error)\\n", stderr); exit(1) } } }\n`,
      );
      const comp = await runNativeExecOutcome({
        exe: swiftcExe,
        args: [bridgeFile, path.join(genTestsDir, testFile), runnerFile, "-o", binFile],
        cwd: workDir,
        okSummary: "",
        failSummary: `Swift self-test compilation failed (${testFile})`,
        signal: req.memory.actionSignal,
      });
      if (!comp.ok) return comp;
      return runNativeExecOutcome({
        exe: binFile,
        args: [],
        cwd: workDir,
        okSummary: "",
        failSummary: `Swift self-tests failed (${testFile})`,
        signal: req.memory.actionSignal,
      });
    }, "Swift self-tests pass", kept, req.memory);
  }

  return nativeMissingToolOutcome("Swift", "Install Xcode or the Swift toolchain (https://swift.org).");
}

export const swiftTarget: TargetBackend = {
  id: "swift",
  label: "Swift",
  mode: "native-core",
  extensions: SWIFT_EXTENSIONS,
  manifestFiles: SWIFT_MANIFESTS,
  lockFiles: SWIFT_LOCKFILES,
  ignoreDirs: SWIFT_IGNORE_DIRS,
  emitOwner: emitSwiftOwner,
  replay: replaySwiftOwner,
  typecheck: typecheckSwiftOwner,
  runTests: testSwiftOwner,
  fingerprint: fingerprintSwift,
  fastStamps: swiftFastStamps,
  inputFingerprint: swiftInputFingerprint,
  isTestFile: isSwiftTestPath,
};
