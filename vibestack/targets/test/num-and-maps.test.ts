import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import ts from "typescript";
import { canonical } from "../../conformance.ts";
import { generate, type Model } from "../../gen.ts";
import { effectAdapterTs } from "../../gen/effect-ts.ts";
import { effectAdapterVibe } from "../../gen/vibe.ts";
import { printer } from "../../gen/print.ts";
import { numericBounds, parseIrJson, typeWalks, type NumericKind } from "../../gen/types.ts";
import { parseSpec, readSpecs, type Spec } from "../../parse.ts";
import { readTrace, replay } from "../../simulate.ts";
import { compileSpecsWithQuint, createTempTracker, typecheckSpecsWithQuint } from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

afterAll(() => temps.cleanup());

async function compileAndLoad(specs: Spec[]): Promise<{ models: Map<string, Model>; modules: Map<string, any>; genDir: string }> {
  const { models } = await compileSpecsWithQuint(specs, makeTempDir("vs-num-qnt-"));
  const genDir = makeTempDir("vs-num-gen-");
  fs.writeFileSync(path.join(genDir, "package.json"), `${JSON.stringify({ type: "module" })}\n`, "utf8");
  fs.writeFileSync(
    path.join(genDir, "_machine.ts"),
    fs.readFileSync(path.join(import.meta.dirname, "../../machine.ts"), "utf8"),
    "utf8",
  );
  const tsFiles: string[] = [];
  for (const [name, model] of models) {
    const file = path.join(genDir, `${name}.ts`);
    fs.writeFileSync(file, model.ts, "utf8");
    tsFiles.push(file);
  }
  const program = ts.createProgram(tsFiles, {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noUncheckedIndexedAccess: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
  });
  const diags = ts.getPreEmitDiagnostics(program);
  if (diags.length > 0) {
    const msg = diags.map((d) => `${d.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`).join("\n");
    throw new Error(`Generated TS failed typecheck:\n${msg}`);
  }
  const modules = new Map<string, any>();
  for (const name of models.keys()) {
    const file = path.join(genDir, `${name}.ts`);
    modules.set(name, await import(`${pathToFileURL(file).href}?t=${Date.now()}`));
  }
  return { models, modules, genDir };
}

describe("parseIrJson and numericBounds", () => {
  it("keeps short literals numeric and restores a lone unsafe integer of either sign", () => {
    const small = '{"value":-999999999999999,"nested":[{"value":"42"},{"value":0}]}';
    expect(parseIrJson(small)).toStrictEqual(JSON.parse(small));
    for (const value of [9007199254740993n, -9007199254740993n]) {
      expect(parseIrJson(`{"value":${value}}`).value).toBe(value);
    }
    expect(() => parseIrJson('{"value":1,}')).toThrow(SyntaxError);
  });

  it("reports Quint type errors without writing an IR file", async () => {
    const dir = makeTempDir("vs-num-error-");
    const specs = readSpecs(dir, { "spec/bad.md": "# Bad\n\n## Constants\n\n### Mismatch\n\n```quint\npure val badValue: bool = 42\n```\n" });
    await expect(typecheckSpecsWithQuint(specs, dir)).rejects.toThrow(/Quint typecheck failed for bad: .*"errors":\[\{/);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".ir.json"))).toEqual([]);
  });

  it("preserves arbitrary-precision integers in IR JSON while keeping safe numbers and strings intact", () => {
    const maxU256 = ((1n << 256n) - 1n).toString();
    const raw = `{"modules":[{"declarations":[
      {"kind":"int","value":42},
      {"kind":"int","value":9007199254740991},
      {"kind":"int","value":9007199254740992},
      {"kind":"int","value":1000000000000000000},
      {"kind":"int","value":${maxU256}},
      {"kind":"str","value":"${maxU256}"}
    ]}]}`;
    const parsed = parseIrJson(raw);
    const decls = parsed.modules[0].declarations;
    expect(decls[0].value).toBe(42);
    expect(typeof decls[0].value).toBe("number");
    expect(decls[1].value).toBe(9007199254740991);
    expect(typeof decls[1].value).toBe("number");
    expect(decls[2].value).toBe(9007199254740992n);
    expect(decls[3].value).toBe(1000000000000000000n);
    expect(decls[4].value).toBe((1n << 256n) - 1n);
    expect(decls[5].value).toBe(maxU256);
    expect(typeof decls[5].value).toBe("string");
  });

  it("defines exact inclusive bounds for every NumericKind", () => {
    const cases: [NumericKind, boolean, bigint | undefined, bigint | undefined][] = [
      ["int", false, -9007199254740991n, 9007199254740991n],
      ["SafeInt", false, -9007199254740991n, 9007199254740991n],
      ["I64", true, -(1n << 63n), (1n << 63n) - 1n],
      ["U64", true, 0n, (1n << 64n) - 1n],
      ["I128", true, -(1n << 127n), (1n << 127n) - 1n],
      ["U128", true, 0n, (1n << 128n) - 1n],
      ["I256", true, -(1n << 255n), (1n << 255n) - 1n],
      ["U256", true, 0n, (1n << 256n) - 1n],
      ["BigInt", true, undefined, undefined],
    ];
    for (const [kind, wide, min, max] of cases) {
      const b = numericBounds(kind);
      expect(b).toEqual({ kind, wide, min, max });
    }
  });
});

describe("std/num.md parsing, codegen, and execution", () => {
  it("parses, typechecks, generates valid TS with bigint bounds, and evaluates predicates & laws", async () => {
    const numSpec = parseSpec(process.cwd(), "std/num.md");
    const { models, modules } = await compileAndLoad([numSpec]);
    const model = models.get("num")!;
    const mod = modules.get("num")!;

    expect(model.ts).toContain("@throws {never}");
    expect(model.ts).toContain("export function toWireJson");
    expect(() => model.render("", false)).not.toThrow();

    expect(mod.MIN_SAFE_INT).toBe(-9007199254740991);
    expect(mod.MAX_SAFE_INT).toBe(9007199254740991);
    expect(mod.MIN_I64).toBe(-(1n << 63n));
    expect(mod.MAX_I64).toBe((1n << 63n) - 1n);
    expect(mod.MAX_U64).toBe((1n << 64n) - 1n);
    expect(mod.MIN_I128).toBe(-(1n << 127n));
    expect(mod.MAX_I128).toBe((1n << 127n) - 1n);
    expect(mod.MAX_U128).toBe((1n << 128n) - 1n);
    expect(mod.MIN_I256).toBe(-(1n << 255n));
    expect(mod.MAX_I256).toBe((1n << 255n) - 1n);
    expect(mod.MAX_U256).toBe((1n << 256n) - 1n);

    expect(mod.isSafeInt(9007199254740991n)).toBe(true);
    expect(mod.isSafeInt(9007199254740992n)).toBe(false);
    expect(mod.isU64(0n)).toBe(true);
    expect(mod.isU64(-1n)).toBe(false);
    expect(mod.isU64(mod.MAX_U64)).toBe(true);
    expect(mod.isU64(mod.MAX_U64 + 1n)).toBe(false);
    expect(mod.isU256(mod.MAX_U256)).toBe(true);
    expect(mod.isU256(mod.MAX_U256 + 1n)).toBe(false);

    for (const x of [mod.MIN_I256, mod.MIN_I64, -1n, 0n, 1n, mod.MAX_U64, mod.MAX_U128, mod.MAX_U256]) {
      expect(mod.lawSafeIntFitsInI64(x)).toBe(true);
      expect(mod.lawU64FitsInU128(x)).toBe(true);
      expect(mod.lawU128FitsInU256(x)).toBe(true);
    }
  });
});

describe("U256 emission, wire codecs, bigint arithmetic, and replay", () => {
  const vaultMd = `# Vault

## Deposits

### State tracks a U256 balance, a SafeInt counter, and per-user balances

\`\`\`quint
import num.* from "./num"

type State = { balance: U256, count: SafeInt, byUser: str -> U256, tags: U256 -> str }

pure val WEI: U256 = 1000000000000000000
pure val initial: State = { balance: 0, count: 0, byUser: Map(), tags: Map() }
\`\`\`

### Balance always stays within U256

\`\`\`quint
pure def alwaysInRange(s: State): bool = isU256(s.balance) and isSafeInt(s.count)
\`\`\`

### Deposit adds a U256 amount for a user

\`\`\`quint
pure def canDeposit(s: State, user: str, amount: U256): bool =
  amount > 0 and isU256(s.balance + amount) and isU256(s.byUser.getOr(user, 0) + amount)

pure def deposit(s: State, user: str, amount: U256): State =
  { ...s, balance: s.balance + amount, count: s.count + 1, byUser: s.byUser.put(user, s.byUser.getOr(user, 0) + amount), tags: s.tags.put(amount, user) }
\`\`\`

### Helper arithmetic mixes wide and narrow integers and truncating div/mod

\`\`\`quint
pure def divWide(a: I256, b: I256): I256 = a / b
pure def modWide(a: I256, b: I256): I256 = a % b
pure def withBonus(s: State): U256 = s.balance + WEI + s.count
\`\`\`
`;

  it("emits valid TS for U256 (10^18, 2^256 - 1), enforces strict wire codecs, and replays ITF #bigint traces", async () => {
    const projectDir = makeTempDir("vs-vault-proj-");
    const specs = readSpecs(projectDir, { "spec/vault.md": vaultMd });
    const { models, modules } = await compileAndLoad(specs);
    const model = models.get("vault")!;
    const mod = modules.get("vault")!;
    const maxU256 = (1n << 256n) - 1n;
    const wei = 1000000000000000000n;

    expect(model.ts).toContain("export function encodeState");
    expect(model.ts).toContain("export function toWireJson");
    expect(model.ts).toContain("quotientBig_vault");
    expect(model.ts).toContain("remainderBig_vault");
    expect(model.ts).toContain("mapNew_vault");
    expect(model.ts).toContain("mapPut_vault");
    expect(model.ts).not.toContain('"$" +');

    // Exact 10^18 and 2^256 - 1 execution
    expect(mod.WEI).toBe(wei);
    expect(mod.initial.balance).toBe(0n);
    expect(Object.getPrototypeOf(mod.initial.byUser)).toBeNull();

    const s1 = mod.step(mod.initial, { type: "deposit", user: "alice", amount: wei });
    expect(s1.balance).toBe(wei);
    expect(s1.count).toBe(1);
    expect(s1.byUser.alice).toBe(wei);
    expect(s1.tags[wei.toString()]).toBe("alice");
    expect(mod.withBonus(s1)).toBe(wei + wei + 1n);

    const sMax = mod.step(mod.initial, { type: "deposit", user: "whale", amount: maxU256 });
    expect(sMax.balance).toBe(maxU256);
    expect(mod.enabled(sMax, { type: "deposit", user: "whale", amount: 1n })).toBe(false);

    // Truncating division/remainder across all 4 sign quadrants + division by zero guard
    expect(mod.divWide(-7n, 2n)).toBe(-3n);
    expect(mod.modWide(-7n, 2n)).toBe(-1n);
    expect(mod.divWide(7n, -2n)).toBe(-3n);
    expect(mod.modWide(7n, -2n)).toBe(1n);
    expect(mod.divWide(-7n, -2n)).toBe(3n);
    expect(mod.modWide(-7n, -2n)).toBe(-1n);
    expect(() => mod.divWide(10n, 0n)).toThrow(RangeError);
    expect(() => mod.modWide(10n, 0n)).toThrow(RangeError);

    // Wire JSON encode -> JSON.parse -> parseState roundtrip
    const encoded = mod.encodeState(sMax);
    expect(encoded).toContain(`"${maxU256.toString()}"`);
    const decoded = mod.parseState(JSON.parse(encoded));
    expect(decoded).toBeDefined();
    expect(decoded.balance).toBe(maxU256);
    expect(Object.getPrototypeOf(decoded.byUser)).toBeNull();
    expect(decoded.byUser.whale).toBe(maxU256);

    // Strict decimal-string validation in parseEvent
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "0" })).toEqual({ type: "deposit", user: "a", amount: 0n });
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: maxU256.toString() })).toEqual({ type: "deposit", user: "a", amount: maxU256 });
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: 100 })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: true })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "-1" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "01" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "-0" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "+1" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: " 1" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: "0x10" })).toBeUndefined();
    expect(mod.parseEvent({ type: "deposit", user: "a", amount: (maxU256 + 1n).toString() })).toBeUndefined();

    // conformance.ts canonical() handles bigint as JSON decimal string without throwing
    expect(canonical(sMax, model.shape!)).toContain(`"balance":"${maxU256.toString()}"`);
    expect(canonical({ x: -9223372036854775808n }, "scalar")).toBe('{"x":"-9223372036854775808"}');

    // simulate.ts readTrace + replay with ITF #bigint + null-prototype map keys
    const itf = JSON.stringify({
      states: [
        {
          "mbt::actionTaken": "init",
          "mbt::nondetPicks": {},
          state: {
            balance: { "#bigint": "0" },
            count: { "#bigint": "0" },
            byUser: { "#map": [] },
            tags: { "#map": [] },
          },
          lawsHold: true,
        },
        {
          "mbt::actionTaken": "deposit",
          "mbt::nondetPicks": {
            user: { value: "__proto__" },
            amount: { value: { "#bigint": wei.toString() } },
          },
          state: {
            balance: { "#bigint": wei.toString() },
            count: { "#bigint": "1" },
            byUser: { "#map": [["__proto__", { "#bigint": wei.toString() }]] },
            tags: { "#map": [[{ "#bigint": wei.toString() }, "__proto__"]] },
          },
          lawsHold: true,
        },
      ],
    });
    const trace = readTrace(itf, model, false, false);
    expect(trace[1].state).toBeDefined();
    expect((trace[1].state as any).balance).toBe(wei);
    expect(Object.getPrototypeOf((trace[1].state as any).byUser)).toBeNull();
    expect((trace[1].state as any).byUser["__proto__"]).toBe(wei);
    expect(() => replay(mod, trace, model)).not.toThrow();
  });

  it("refuses >2^53 literals in narrow int slots while allowing them in proof mode", async () => {
    const badMd = `# Narrow

## Constants

### A narrow int cannot hold a 256-bit literal

\`\`\`quint
pure val tooBig: int = 1000000000000000000
\`\`\`
`;
    const projectDir = makeTempDir("vs-narrow-proj-");
    const specs = readSpecs(projectDir, { "spec/narrow.md": badMd });
    const dir = makeTempDir("vs-num-qnt-");
    const { irs } = await typecheckSpecsWithQuint(specs, dir);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".ir.json"))).toEqual([]);
    const s = specs[0];
    const origins = new Map<string, { rule: string; line: number }>();
    for (const r of s.rules) for (const d of r.defs) origins.set(d, { rule: r.key, line: r.line });
    expect(() => generate(irs.get(s.name), s.name, s.file, (d) => origins.get(d), new Map())).toThrow(/beyond 2\^53/);

    const types = typeWalks([], "narrow");
    const proofPrinter = printer({
      types,
      inferred: () => ({ kind: "int" }),
      importedConstantType: () => undefined,
      ref: (n) => n,
      helper: (w) => `${w}_narrow`,
      bind: (n) => n,
      variants: new Set(),
      definitions: new Set(),
      simulatorOnly: new Set(),
      proof: true,
    });
    expect(proofPrinter.ex({ kind: "int", id: 1, value: (1n << 256n) - 1n })).toBe(((1n << 256n) - 1n).toString());
  });

  it("supports qualified num imports, Set[U256] canon/decode, and foldl over List[U256]", async () => {
    const qualifiedMd = `# Ledger

## Aliased wide types

### Qualified import of U256 and I64

\`\`\`quint
import num as Num from "./num"

type State = { total: Num::U256, seen: Set[Num::U256], history: List[Num::U256], notes: str -> Num::U256 }

pure val initial: State = {
  total: 0,
  seen: Set(0),
  history: List(),
  notes: Map("__proto__" -> 1000000000000000000)
}
\`\`\`

### Applying a signed I64 delta and folding U256 lists

\`\`\`quint
pure def sumHistory(xs: List[Num::U256]): Num::U256 = xs.foldl(0, (acc, x) => acc + x)

pure def canApply(s: State, delta: Num::I64): bool =
  Num::isI64(delta) and Num::isU256(s.total + delta)

pure def apply(s: State, delta: Num::I64): State =
  val updated = s.total + delta
  { ...s, total: updated, seen: s.seen.union(Set(updated)), history: s.history.append(updated) }
\`\`\`
`;
    const projectDir = makeTempDir("vs-qual-proj-");
    const specs = readSpecs(projectDir, { "spec/ledger.md": qualifiedMd });
    const { models, modules } = await compileAndLoad(specs);
    const model = models.get("ledger")!;
    const mod = modules.get("ledger")!;
    const maxU256 = (1n << 256n) - 1n;
    const minI64 = -(1n << 63n);
    const maxI64 = (1n << 63n) - 1n;

    expect(Object.getPrototypeOf(mod.initial.notes)).toBeNull();
    expect(mod.initial.notes["__proto__"]).toBe(1000000000000000000n);
    expect(mod.sumHistory([1000000000000000000n, 2000000000000000000n])).toBe(3000000000000000000n);

    // I64 wire bounds
    expect(mod.parseEvent({ type: "apply", delta: minI64.toString() })).toEqual({ type: "apply", delta: minI64 });
    expect(mod.parseEvent({ type: "apply", delta: maxI64.toString() })).toEqual({ type: "apply", delta: maxI64 });
    expect(mod.parseEvent({ type: "apply", delta: (minI64 - 1n).toString() })).toBeUndefined();
    expect(mod.parseEvent({ type: "apply", delta: (maxI64 + 1n).toString() })).toBeUndefined();

    // Set[U256] decode and canonical sorting
    const decoded = model.decode(model.stateType, {
      total: { "#bigint": maxU256.toString() },
      seen: { "#set": [{ "#bigint": maxU256.toString() }, { "#bigint": "0" }, { "#bigint": "1000000000000000000" }] },
      history: [{ "#bigint": "1000000000000000000" }],
      notes: { "#map": [["__proto__", { "#bigint": "1000000000000000000" }]] },
    });
    const canonState = model.canon(model.stateType, decoded);
    expect(canonState.seen).toEqual([0n, 1000000000000000000n, maxU256]);
    expect(Object.getPrototypeOf(canonState.notes)).toBeNull();
    expect(canonState.notes["__proto__"]).toBe(1000000000000000000n);
  });
});

describe("Prototype-safe $-free maps", () => {
  const mapMd = `# Registry

## Entries

### State stores arbitrary string keys without prototype pollution

\`\`\`quint
type State = { entries: str -> int }
pure val initial: State = { entries: Map() }
\`\`\`

### Putting, checking, reading, and defaulting entries

\`\`\`quint
pure def setEntry(s: State, key: str, value: int): State =
  { entries: s.entries.put(key, value) }

pure def hasEntry(s: State, key: str): bool =
  s.entries.keys().contains(key)

pure def getEntry(s: State, key: str): int =
  s.entries.get(key)

pure def getEntryOr(s: State, key: str, fallback: int): int =
  s.entries.getOr(key, fallback)
\`\`\`
`;

  it("handles __proto__, constructor, toString, and $prefixed keys with zero $ prefix and zero Object.prototype pollution", async () => {
    const projectDir = makeTempDir("vs-map-proj-");
    const specs = readSpecs(projectDir, { "spec/registry.md": mapMd });
    const { models, modules, genDir } = await compileAndLoad(specs);
    const model = models.get("registry")!;
    const mod = modules.get("registry")!;

    expect(model.ts).toContain("mapNew_registry");
    expect(model.ts).toContain("mapPut_registry");
    expect(model.ts).toContain("mapHas_registry");
    expect(model.ts).not.toContain('"$" +');

    let state = mod.initial;
    expect(Object.getPrototypeOf(state.entries)).toBeNull();
    expect(mod.hasEntry(state, "__proto__")).toBe(false);
    expect(mod.hasEntry(state, "constructor")).toBe(false);
    expect(mod.hasEntry(state, "toString")).toBe(false);
    expect(mod.getEntryOr(state, "constructor", -1)).toBe(-1);
    expect(() => mod.getEntry(state, "constructor")).toThrow(RangeError);
    expect(() => mod.getEntry(state, "toString")).toThrow(RangeError);

    const adversarial: [string, number][] = [
      ["__proto__", 1],
      ["constructor", 2],
      ["toString", 3],
      ["$prefixed", 4],
      ["", 5],
    ];
    for (const [key, value] of adversarial) {
      state = mod.step(state, { type: "setEntry", key, value });
      expect(Object.getPrototypeOf(state.entries)).toBeNull();
    }

    // Zero Object.prototype pollution
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);

    // Exact unprefixed keys preserved through mapPut_ copies
    expect(Object.keys(state.entries).sort()).toEqual(["", "$prefixed", "__proto__", "constructor", "toString"]);
    for (const [key, value] of adversarial) {
      expect(mod.hasEntry(state, key)).toBe(true);
      expect(mod.getEntry(state, key)).toBe(value);
      expect(mod.getEntryOr(state, key, -1)).toBe(value);
    }

    // Wire JSON has clean unprefixed keys and round-trips through parseState cleanly
    const wire = JSON.stringify(state);
    expect(wire).toContain('"constructor":2');
    expect(wire).toContain('"$prefixed":4');
    expect(wire).not.toContain('"$constructor"');

    const parsed = mod.parseState(JSON.parse(wire));
    expect(parsed).toBeDefined();
    expect(Object.getPrototypeOf(parsed.entries)).toBeNull();
    expect(parsed.entries["__proto__"]).toBe(1);
    expect(parsed.entries.constructor).toBe(2);
    expect(parsed.entries.toString).toBe(3);
    expect(parsed.entries["$prefixed"]).toBe(4);
    expect(parsed.entries[""]).toBe(5);
    expect(Object.getPrototypeOf({})).toBe(Object.prototype);

    const legacy = { entries: { "$constructor": 2, "$$prefixed": 4 } };
    expect(mod.parseLegacyState(legacy).entries).toEqual({ constructor: 2, "$prefixed": 4 });
    expect(mod.parseLegacyState({ entries: { constructor: 2 } })).toBeUndefined();
    expect(mod.parseState(legacy).entries["$constructor"]).toBe(2);

    fs.symlinkSync(path.resolve(import.meta.dirname, "../../../node_modules"), path.join(genDir, "node_modules"), "junction");
    fs.writeFileSync(path.join(genDir, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "es2023", module: "nodenext", strict: true, noUncheckedIndexedAccess: true, noEmit: true, rewriteRelativeImportExtensions: true, skipLibCheck: true },
      include: ["*.ts", "*.vibe"],
    }));
    fs.writeFileSync(path.join(genDir, "registry.effect-ts.ts"), effectAdapterTs("registry", "spec/registry.md", model.ts, "registry-test"));
    fs.writeFileSync(path.join(genDir, "registry.effect.vibe"), effectAdapterVibe("registry", "spec/registry.md", model.ts, "registry-test"));
    const run = spawnSync(process.execPath, ["--import", "vibelang/register", "--input-type=module", "-e", `
import assert from "node:assert/strict";
import { Effect, Layer } from "effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

for (const entry of ["./registry.effect-ts.ts", "./registry.effect.vibe"]) {
  const { Machine, stored } = await import(entry);
  const backing = new Map([["legacy", JSON.stringify(${JSON.stringify(legacy)})]]);
  const kv = KeyValueStore.makeStringOnly({
    get: (key) => Effect.sync(() => backing.get(key)),
    set: (key, value) => Effect.sync(() => { backing.set(key, value); }),
    remove: (key) => Effect.sync(() => { backing.delete(key); }),
    clear: () => Effect.sync(() => { backing.clear(); }),
    size: Effect.sync(() => backing.size),
  });
  const machine = (key) => stored(key).pipe(Layer.provide(Layer.succeed(KeyValueStore.KeyValueStore, kv)));
  await Effect.runPromise(Effect.gen(function* () {
    const m = yield* Machine;
    assert.deepEqual(Object.entries((yield* m.get()).entries), [["constructor", 2], ["$prefixed", 4]]);
    yield* m.send({ type: "setEntry", key: "$new", value: 5 });
  }).pipe(Effect.provide(machine("legacy"))));
  backing.set("reopened", backing.get("legacy"));
  await Effect.runPromise(Effect.gen(function* () {
    const m = yield* Machine;
    assert.deepEqual(Object.entries((yield* m.get()).entries), [["constructor", 2], ["$prefixed", 4], ["$new", 5]]);
  }).pipe(Effect.provide(machine("reopened"))));
}
`], { cwd: genDir, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
  });
});
