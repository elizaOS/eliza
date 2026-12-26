import { describe, expect, it } from "vitest";
import type * as EffectNS from "effect/Effect";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ADAPTER, effectAdapterTs, everyKindsTs } from "../../gen/effect-ts.ts";
import { effectAdapter, effectAdapterVibe } from "../../gen/vibe.ts";
import { plainStoreTs } from "../../gen/store-ts.ts";
import { typeWalks } from "../../gen/types.ts";
import { reactHook } from "../../gen/react.ts";
import type { Held } from "../../kinds.ts";
import { generateTests } from "../../testing/generate.ts";
import { isKind, readSpecs } from "../../parse.ts";
import { tsTarget } from "../ts.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const MACHINE_SRC = path.join(REPO_ROOT, "vibestack/machine.ts");
const TSC_BIN = path.join(REPO_ROOT, "node_modules/.bin/tsc");
const VIBELANG_BIN = path.join(REPO_ROOT, "node_modules/.bin/vibelang");
const REACT_TYPES = path.join(REPO_ROOT, "vibestack/studio/node_modules/@types/react");

const SHARED_TS = `// GENERATED from spec/shared.md by vibestack/spec.ts. Do not edit.
export type Tag = "A" | "B";
export interface Meta { tag: Tag; note: string }
export const defaultMeta: Meta = { tag: "A", note: "init" };
`;

const LEDGER_TS = `// GENERATED from spec/ledger.md by vibestack/spec.ts. Do not edit.
import { type Meta as shared_Meta } from "./shared.ts";

export type Role = "Admin" | "User";
export type Amount = bigint & { readonly __named?: "num.U256" };
export type EffectItem =
  | { tag: "Logged"; delta: Amount };
export interface Ledger { total: Amount; balances: Record<string, number>; roleCounts: Record<Role, number>; byId: Record<number, string>; tags: /* set */ string[]; meta: shared_Meta }
export interface Stepped { state: Ledger; out: EffectItem[] }

export type Event =
  | { type: "credit"; account: string; amount: Amount }
  | { type: "reset" };

export const initial: Ledger = {
  total: 0n,
  balances: Object.create(null) as Record<string, number>,
  roleCounts: Object.create(null) as Record<Role, number>,
  byId: Object.create(null) as Record<number, string>,
  tags: [],
  meta: { tag: "A", note: "init" },
};

export function inv(current: Ledger): boolean {
  return current.total >= 0n;
}

export function canCredit(current: Ledger, account: string, amount: Amount, by: Role): boolean {
  return account.length > 0 && amount > 0n && (by === "Admin" || by === "User") && current.total >= 0n;
}

export function credit(current: Ledger, account: string, amount: Amount, by: Role): Stepped {
  const nextBalances = Object.assign(Object.create(null), current.balances) as Record<string, number>;
  nextBalances[account] = (Object.hasOwn(nextBalances, account) ? (nextBalances[account] as number) : 0) + Number(amount);
  const nextRoles = Object.assign(Object.create(null), current.roleCounts) as Record<Role, number>;
  nextRoles[by] = (Object.hasOwn(nextRoles, by) ? nextRoles[by] : 0) + 1;
  return {
    state: { ...current, total: current.total + amount, balances: nextBalances, roleCounts: nextRoles },
    out: [{ tag: "Logged", delta: amount }],
  };
}

export function canReset(current: Ledger, by: Role): boolean {
  return by === "Admin" && current.total > 0n;
}

export function reset(current: Ledger, by: Role): Stepped {
  void by;
  return { state: { ...current, total: 0n }, out: [] };
}

export function enabled(current: Ledger, event: Event, by: Role): boolean {
  if (event.type === "credit") return canCredit(current, event.account, event.amount, by);
  if (event.type === "reset") return canReset(current, by);
  return false;
}

export function step(current: Ledger, event: Event, by: Role): Stepped {
  if (event.type === "credit") return canCredit(current, event.account, event.amount, by) ? credit(current, event.account, event.amount, by) : { state: current, out: [] };
  if (event.type === "reset") return canReset(current, by) ? reset(current, by) : { state: current, out: [] };
  return { state: current, out: [] };
}

export function parseEvent(x: unknown): Event | undefined {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
  const raw = x as Record<string, unknown>;
  if (raw.type === "reset") return { type: "reset" };
  if (raw.type === "credit" && typeof raw.account === "string") {
    const a = raw.amount;
    if (typeof a === "string" && /^(?:0|-?[1-9][0-9]*)$/.test(a)) {
      const n = BigInt(a);
      if (n >= 0n) return { type: "credit", account: raw.account, amount: n };
    }
    if (typeof a === "bigint" && a >= 0n) return { type: "credit", account: raw.account, amount: a };
  }
  return undefined;
}

export function parseState(x: unknown): Ledger | undefined {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
  const raw = x as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length !== 6) return undefined;
  const totalRaw = raw.total;
  const total = typeof totalRaw === "string" && /^(?:0|-?[1-9][0-9]*)$/.test(totalRaw) ? BigInt(totalRaw) : typeof totalRaw === "bigint" ? totalRaw : undefined;
  if (total === undefined || total < 0n) return undefined;
  if (typeof raw.balances !== "object" || raw.balances === null || Array.isArray(raw.balances)) return undefined;
  const balances = Object.create(null) as Record<string, number>;
  for (const k of Object.keys(raw.balances)) {
    const v = (raw.balances as Record<string, unknown>)[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v)) return undefined;
    balances[k] = v;
  }
  if (typeof raw.roleCounts !== "object" || raw.roleCounts === null || Array.isArray(raw.roleCounts)) return undefined;
  const roleCounts = Object.create(null) as Record<Role, number>;
  for (const k of Object.keys(raw.roleCounts)) {
    if (k !== "Admin" && k !== "User") return undefined;
    const v = (raw.roleCounts as Record<string, unknown>)[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v)) return undefined;
    roleCounts[k] = v;
  }
  if (typeof raw.byId !== "object" || raw.byId === null || Array.isArray(raw.byId)) return undefined;
  const byId = Object.create(null) as Record<number, string>;
  for (const k of Object.keys(raw.byId)) {
    const v = (raw.byId as Record<string, unknown>)[k];
    if (typeof v !== "string") return undefined;
    byId[Number(k)] = v;
  }
  if (!Array.isArray(raw.tags) || !raw.tags.every((t) => typeof t === "string")) return undefined;
  if (typeof raw.meta !== "object" || raw.meta === null || Array.isArray(raw.meta)) return undefined;
  const meta = raw.meta as Record<string, unknown>;
  if ((meta.tag !== "A" && meta.tag !== "B") || typeof meta.note !== "string") return undefined;
  const parsed: Ledger = { total, balances, roleCounts, byId, tags: [...raw.tags], meta: { tag: meta.tag, note: meta.note } };
  return inv(parsed) ? parsed : undefined;
}

export const admits: { readonly credit: readonly ["Admin", "User"]; readonly reset: readonly ["Admin"] } = {
  credit: ["Admin", "User"],
  reset: ["Admin"],
};

export function parseSender(x: unknown): Role | undefined {
  return x === "Admin" || x === "User" ? x : undefined;
}
`;

function makeWorkspace(prefix: string, withReact = false): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix));
  fs.mkdirSync(path.join(dir, "gen"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  if (withReact && fs.existsSync(REACT_TYPES)) {
    const nm = path.join(dir, "node_modules");
    fs.mkdirSync(path.join(nm, "@types"), { recursive: true });
    for (const pkg of ["effect", "vibelang", "vibelang-runtime"]) {
      const target = path.join(REPO_ROOT, "node_modules", pkg);
      if (fs.existsSync(target)) fs.symlinkSync(target, path.join(nm, pkg), "dir");
    }
    fs.symlinkSync(REACT_TYPES, path.join(nm, "@types/react"), "dir");
    const nodeTypes = path.join(REPO_ROOT, "node_modules/@types/node");
    if (fs.existsSync(nodeTypes)) fs.symlinkSync(nodeTypes, path.join(nm, "@types/node"), "dir");
  } else {
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  }
  fs.copyFileSync(MACHINE_SRC, path.join(dir, "gen/_machine.ts"));
  fs.writeFileSync(path.join(dir, "gen/shared.ts"), SHARED_TS);
  fs.writeFileSync(path.join(dir, "gen/ledger.ts"), LEDGER_TS);
  return dir;
}

function writeTsConfig(dir: string, include: string[]) {
  fs.writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "es2023",
      module: "nodenext",
      moduleResolution: "nodenext",
      strict: true,
      // Projects that index strictly (the everything.dev template's api, for one) compile what gen/ holds too.
      noUncheckedIndexedAccess: true,
      noEmit: true,
      rewriteRelativeImportExtensions: true,
      erasableSyntaxOnly: true,
      skipLibCheck: true,
      lib: ["es2023", "dom", "dom.iterable"],
    },
    include,
  }));
}

function execAsync(
  cmd: string,
  args: readonly string[],
  options: { cwd?: string } = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...options, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const status = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      resolve({ status, stdout: stdout ?? "", stderr: stderr ?? (err?.message ?? "") });
    });
  });
}

async function emitAndTypecheckGen(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, rel), content);
  }
  writeTsConfig(dir, ["gen/*.ts", "src/*.ts"]);
  const tsc = await execAsync(TSC_BIN, ["--noEmit", "-p", path.join(dir, "tsconfig.json")]);
  expect(tsc.status, `${tsc.stdout}\n${tsc.stderr}`).toBe(0);
}

describe("Wave 1C TypeScript & VibeLang faces", () => {
  it("compiles the generated adapter for a prose-only index without forced module detection", async () => {
    const dir = makeWorkspace("vibestack-prose-index-");
    try {
      fs.mkdirSync(path.join(dir, "spec"));
      fs.writeFileSync(path.join(dir, "spec/index.md"), "# Counter\n");
      fs.writeFileSync(path.join(dir, "vibestack.json"), JSON.stringify({ mode: "typescript", defaults: { lang: "ts", runtime: "effect" } }));
      writeTsConfig(dir, ["gen/*.ts"]);
      const generated = await execAsync(process.execPath, [path.join(REPO_ROOT, "vibestack/spec.ts"), "gen", dir]);
      expect(generated.status, generated.stderr).toBe(0);
      expect(fs.existsSync(path.join(dir, "gen/index.effect.ts"))).toBe(true);
      const tsc = await execAsync(TSC_BIN, ["--noEmit", "--moduleDetection", "legacy", "-p", path.join(dir, "tsconfig.json")]);
      expect(tsc.status, tsc.stdout + tsc.stderr).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it.concurrent("ships conformance.ts and machine.ts, which gen/ copies into a project, compiling under noUncheckedIndexedAccess", async () => {
    const dir = makeWorkspace("vibestack-shipped-ts-");
    fs.copyFileSync(path.join(REPO_ROOT, "vibestack/conformance.ts"), path.join(dir, "gen/_conformance.ts"));
    writeTsConfig(dir, ["gen/_machine.ts", "gen/_conformance.ts"]);
    const tsc = await execAsync(TSC_BIN, ["--noEmit", "-p", path.join(dir, "tsconfig.json")]);
    expect(tsc.status, `${tsc.stdout}\n${tsc.stderr}`).toBe(0);
  });

  it.concurrent("bounds the Schema of a wide alias by the kind it aliases, as parseState does", () => {
    const amount = { name: "Amount", module: "ledger", type: { kind: "const", name: "U256" } };
    const types = typeWalks([{ name: "U256", module: "num", base: "U256", type: { kind: "int" } }, amount], "ledger");
    expect(types.declaration(amount, true)).toContain('"ledger.Amount:num.U256"');
    const adapter = effectAdapterTs("ledger", "spec/ledger.md", LEDGER_TS.replace('"num.U256"', '"ledger.Amount:num.U256"'), "pkg-ts");
    expect(adapter).toContain("isBetweenBigInt({ minimum: 0n, maximum: 115792089237316195423570985008687907853269984665640564039457584007913129639935n })");
  });

  it.concurrent("reserves StandardSchemas and StandardJsonSchemas in ADAPTER", () => {
    expect(ADAPTER).toContain("StandardSchemas");
    expect(ADAPTER).toContain("StandardJsonSchemas");
    expect(ADAPTER).toContain("Schemas");
    expect(ADAPTER).toContain("Machine");
  });

  it.concurrent("emits canonical gen/<m>.effect.ts that compiles under tsc --noEmit and passes runtime checks (null-proto maps, bigint, StandardSchemas, stored)", async () => {
    const dir = makeWorkspace("vibestack-effect-ts-", true);
    try {
      const sharedEffect = effectAdapterTs("shared", "spec/shared.md", SHARED_TS, "pkg-ts");
      const ledgerEffect = effectAdapterTs("ledger", "spec/ledger.md", LEDGER_TS, "pkg-ts");
      const ledgerReact = reactHook("ledger", "spec/ledger.md", LEDGER_TS, "effect", "ts");
      expect(ledgerReact).toBeDefined();
      expect(ledgerReact).toContain(`from "./ledger.effect.ts"`);
      expect(ledgerReact).not.toContain(".effect.vibe");
      expect(ledgerEffect).toContain(`from "./shared.effect.ts"`);
      expect(ledgerEffect).not.toContain(".effect.vibe");
      expect(reactHook("shared", "spec/shared.md", SHARED_TS, "effect", "ts")).toBeUndefined();

      await emitAndTypecheckGen(dir, {
        "gen/shared.effect.ts": sharedEffect,
        "gen/ledger.effect.ts": ledgerEffect,
        "gen/ledger.react.ts": ledgerReact!,
      });

      const mod = await import(pathToFileURL(path.join(dir, "gen/ledger.effect.ts")).href);
      const { authenticated } = await import(pathToFileURL(path.join(dir, "gen/_machine.ts")).href);
      const { Effect, Layer, Schema } = await import("effect");
      const KeyValueStore = await import("effect/persistence/KeyValueStore");

      // Null-prototype $-free map + bigint decimal string decoding
      const rawLedger = JSON.parse(
        `{"total":"9007199254740993123456","balances":{"alice":5,"__proto__":9,"constructor":7},"roleCounts":{"Admin":1},"byId":{"1":"x"},"tags":["t1"],"meta":{"tag":"A","note":"ok"}}`,
      );
      const decoded = Schema.decodeUnknownSync(mod.Schemas.Ledger)(rawLedger);
      expect(decoded.total).toBe(9007199254740993123456n);
      expect(Object.getPrototypeOf(decoded.balances)).toBeNull();
      expect(Object.hasOwn(decoded.balances, "__proto__")).toBe(true);
      expect(decoded.balances["__proto__"]).toBe(9);
      expect(decoded.balances.constructor).toBe(7);
      expect(Object.getPrototypeOf(decoded.roleCounts)).toBeNull();

      // Out-of-range U256 rejected
      expect(() => Schema.decodeUnknownSync(mod.Schemas.Amount)("-1")).toThrow();

      // StandardSchemas + StandardJsonSchemas
      const stdValid = mod.StandardSchemas.Ledger["~standard"].validate(rawLedger);
      expect("value" in stdValid).toBe(true);
      const jsonSchema = mod.StandardJsonSchemas.Ledger["~standard"].jsonSchema.input({ target: "draft-2020-12" });
      expect(jsonSchema.type).toBe("object");

      // Machine + stored with bigint serialization & corrupt JSON rejection
      const admin = authenticated("Admin" as const);
      const runMem = Effect.gen(function* () {
        const m = yield* mod.Machine;
        const first = yield* m.get();
        expect(Object.isFrozen(first)).toBe(true);
        const res = yield* m.send({ type: "credit", account: "alice", amount: 50000000000000000000n }, admin);
        expect(res.state.total).toBe(50000000000000000000n);
        expect(res.out).toEqual([{ tag: "Logged", delta: 50000000000000000000n }]);
        return yield* m.get();
      }).pipe(Effect.provide(mod.machine()));
      const afterMem = await Effect.runPromise(runMem as unknown as EffectNS.Effect<{ total: bigint }>);
      expect(afterMem.total).toBe(50000000000000000000n);

      const kvLayer = KeyValueStore.layerMemory;
      const runStored = Effect.gen(function* () {
        const m = yield* mod.Machine;
        yield* m.send({ type: "credit", account: "bob", amount: 123456789012345678901n }, admin);
        return yield* m.get();
      }).pipe(Effect.provide(mod.stored("ledger-1").pipe(Layer.provide(kvLayer))));
      const afterStored = await Effect.runPromise(runStored as unknown as EffectNS.Effect<{ total: bigint }>);
      expect(afterStored.total).toBe(123456789012345678901n);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("emits gen/<m>.effect.vibe that compiles cleanly under vibelang --noEmit and runs under vibelang/register with exhaustive match", async () => {
    const dir = makeWorkspace("vibestack-effect-vibe-", true);
    try {
      const sharedVibe = effectAdapterVibe("shared", "spec/shared.md", SHARED_TS, "pkg-vibe");
      const ledgerVibe = effectAdapter("ledger", "spec/ledger.md", LEDGER_TS, "pkg-vibe");
      const ledgerReact = reactHook("ledger", "spec/ledger.md", LEDGER_TS, "effect", "vibelang");
      expect(ledgerVibe).toContain(`from "./shared.effect.vibe"`);
      expect(ledgerReact).toContain(`from "./ledger.effect.vibe"`);

      fs.writeFileSync(path.join(dir, "gen/shared.effect.vibe"), sharedVibe);
      fs.writeFileSync(path.join(dir, "gen/ledger.effect.vibe"), ledgerVibe);
      fs.writeFileSync(path.join(dir, "gen/ledger.react.ts"), ledgerReact!);
      fs.writeFileSync(path.join(dir, "src/consumer.vibe"), `
import { authenticated } from "../gen/_machine.ts"
import {
  type Event,
  type Ledger,
  type Role,
  Machine,
  machine,
  stored,
  machineOver,
  apply,
  decodeEvent,
  decodeState,
  decodeSender,
  Rejected,
  NotAnEvent,
  NotAState,
  NotASender,
  Schemas,
  StandardSchemas,
  StandardJsonSchemas,
  initial,
  canCredit,
  enabled,
  step,
} from "../gen/ledger.effect.vibe"

export effect function exercise(): Ledger!(Rejected | NotAnEvent)!Machine {
  const m: Machine.Shape = try Machine
  const cur = try m.get()
  const admin = authenticated("Admin" as const)
  const ok = canCredit(cur, "alice", 10n, "Admin")
  if (!ok) throw new Rejected({ event: { type: "reset" }, state: cur, by: "Admin" })
  const res = try m.send({ type: "credit", account: "alice", amount: 10n }, admin)
  const res2 = try m.receive({ type: "credit", account: "bob", amount: "20" }, admin)
  const stepped = try apply(res2.state, { type: "reset" }, admin)
  return stepped.state
}

export effect function runAll(): bigint!! {
  provide machine() {
    const out = exercise() catch (err) => match (err) {
      when Rejected: initial;
      when NotAnEvent: initial;
    }
    return out.total
  }
}

export const meta = {
  key: Machine.key,
  schemas: Schemas,
  std: StandardSchemas,
  json: StandardJsonSchemas,
  storedLayer: stored("k"),
  decodeEvent,
  decodeState,
  decodeSender,
  enabled,
  step,
  NotAState,
  NotASender,
  machineOver,
}
`);
      writeTsConfig(dir, ["gen/*.ts", "gen/*.vibe", "src/*.vibe"]);

      const [vl, run] = await Promise.all([
        execAsync(VIBELANG_BIN, ["--noEmit", "-p", path.join(dir, "tsconfig.json")]),
        execAsync(
          process.execPath,
          [
            "--import",
            "vibelang/register",
            "-e",
            `import { Effect } from "effect"; import { runAll, meta } from "./src/consumer.vibe"; const total = await Effect.runPromise(runAll()); console.log(JSON.stringify({ total: total.toString(), key: meta.key, hasStd: Boolean(meta.std.Ledger), hasJson: Boolean(meta.json.Ledger) }));`,
          ],
          { cwd: dir },
        ),
      ]);
      expect(vl.status, `${vl.stdout}\n${vl.stderr}`).toBe(0);
      expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({
        total: "0",
        key: "pkg-vibe/spec/ledger.md#Machine",
        hasStd: true,
        hasJson: true,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("emits zero-Effect gen/<m>.store.ts and plain gen/<m>.react.ts that compile under tsc and pass concurrency, corruption, freeze, and StandardSchemas tests", async () => {
    const dir = makeWorkspace("vibestack-plain-store-", true);
    try {
      const storeCode = plainStoreTs("ledger", "spec/ledger.md", LEDGER_TS);
      const reactCode = reactHook("ledger", "spec/ledger.md", LEDGER_TS, "plain");
      expect(storeCode).not.toMatch(/from\s+["']effect/);
      expect(storeCode).not.toMatch(/vibelang/);
      expect(reactCode).toBeDefined();
      expect(reactCode).not.toMatch(/from\s+["']effect/);
      expect(reactCode).toContain(`from "./ledger.store.ts"`);
      expect(reactCode).toContain("useSyncExternalStore");

      await emitAndTypecheckGen(dir, {
        "gen/ledger.store.ts": storeCode,
        "gen/ledger.react.ts": reactCode!,
      });

      const storeMod = await import(pathToFileURL(path.join(dir, "gen/ledger.store.ts")).href);
      const { authenticated } = await import(pathToFileURL(path.join(dir, "gen/_machine.ts")).href);
      const admin = authenticated("Admin" as const);
      const user = authenticated("User" as const);

      // In-memory PlainMachine: freeze, subscribe, can, send, receive
      const m = storeMod.createMachine();
      expect(Object.isFrozen(m.get())).toBe(true);
      expect(Object.isFrozen(m.get().balances)).toBe(true);
      let notifications = 0;
      const unsub = m.subscribe(() => { notifications++; });
      expect(m.can({ type: "reset" }, "Admin")).toBe(false);
      const rejected = m.send({ type: "reset" }, admin);
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.error._tag).toBe("Rejected");
      expect(notifications).toBe(0);

      const okSend = m.send({ type: "credit", account: "alice", amount: 25n }, user);
      expect(okSend.ok).toBe(true);
      expect(notifications).toBe(1);
      expect(m.get().total).toBe(25n);
      expect(Object.isFrozen(m.get())).toBe(true);

      const badRecv = m.receive({ type: "nope" }, admin);
      expect(badRecv.ok).toBe(false);
      if (!badRecv.ok) expect(badRecv.error._tag).toBe("NotAnEvent");
      unsub();

      // Stored machine: rejects corrupt JSON with NotAState
      const corruptStorage = {
        get: () => Promise.resolve("{not valid json"),
        set: () => Promise.resolve(),
      };
      const corruptRes = await storeMod.createStoredMachine(corruptStorage, "k");
      expect(corruptRes.ok).toBe(false);
      if (!corruptRes.ok) expect(corruptRes.error._tag).toBe("NotAState");

      // Stored machine: rejects invariant-violating state with NotAState
      const badStateStorage = {
        get: () => Promise.resolve(JSON.stringify({ total: "-5", balances: {}, roleCounts: {}, byId: {}, tags: [], meta: { tag: "A", note: "x" } })),
        set: () => Promise.resolve(),
      };
      const badStateRes = await storeMod.createStoredMachine(badStateStorage, "k");
      expect(badStateRes.ok).toBe(false);
      if (!badStateRes.ok) expect(badStateRes.error._tag).toBe("NotAState");

      // Stored machine: serializes concurrent sends without losing updates + persists bigint
      const kv = new Map<string, string>();
      const delayedStorage = {
        get: async (k: string) => {
          await new Promise((r) => setTimeout(r, 10));
          return kv.get(k);
        },
        set: async (k: string, v: string) => {
          await new Promise((r) => setTimeout(r, 10));
          kv.set(k, v);
        },
      };
      const storedRes = await storeMod.createStoredMachine(delayedStorage, "acct");
      expect(storedRes.ok).toBe(true);
      if (!storedRes.ok) throw new Error("expected ok");
      const storedMachine = storedRes.value;
      const results = await Promise.all([
        storedMachine.send({ type: "credit", account: "a", amount: 10n }, admin),
        storedMachine.send({ type: "credit", account: "b", amount: 20n }, admin),
        storedMachine.send({ type: "credit", account: "c", amount: 30n }, admin),
      ]);
      expect(results.every((r) => r.ok)).toBe(true);
      const finalState = await storedMachine.get();
      expect(finalState.total).toBe(60n);
      expect(Object.isFrozen(finalState)).toBe(true);
      expect(Object.getPrototypeOf(finalState.balances)).toBeNull();
      expect(finalState.balances).toMatchObject({ a: 10, b: 20, c: 30 });

      // Zero-dep StandardSchemas
      const validEvent = storeMod.StandardSchemas.Event["~standard"].validate({ type: "credit", account: "x", amount: "42" });
      expect("value" in validEvent).toBe(true);
      const invalidEvent = storeMod.StandardSchemas.Event["~standard"].validate({ type: "unknown" });
      expect("issues" in invalidEvent).toBe(true);
      const validSender = storeMod.StandardSchemas.Sender["~standard"].validate("Admin");
      expect("value" in validSender).toBe(true);
      const invalidSender = storeMod.StandardSchemas.Sender["~standard"].validate("Hacker");
      expect("issues" in invalidSender).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.concurrent("discovers gen/*.effect.ts canonically in testing/generate.ts without duplicating gen/*.effect.vibe", async () => {
    const dir = makeWorkspace("vibestack-gen-discover-");
    try {
      const ledgerTs = effectAdapterTs("ledger", "spec/ledger.md", LEDGER_TS, "pkg-disc");
      const sharedVibe = effectAdapterVibe("shared", "spec/shared.md", SHARED_TS, "pkg-disc");
      const ledgerVibe = effectAdapterVibe("ledger", "spec/ledger.md", LEDGER_TS, "pkg-disc");

      fs.writeFileSync(path.join(dir, "gen/ledger.effect.ts"), ledgerTs);
      fs.writeFileSync(path.join(dir, "gen/ledger.effect.vibe"), ledgerVibe);
      fs.writeFileSync(path.join(dir, "gen/shared.effect.vibe"), sharedVibe);

      const generated = await generateTests(dir);
      expect(generated.written).toEqual(["gen/ledger.effect.test.ts", "gen/shared.effect.test.ts"]);
      const ledgerTest = fs.readFileSync(path.join(dir, ".cache/generated/tests/gen/ledger.effect.test.ts"), "utf8");
      expect(ledgerTest).toContain(`from "../../../../gen/ledger.effect.ts"`);
      const sharedTest = fs.readFileSync(path.join(dir, ".cache/generated/tests/gen/shared.effect.test.ts"), "utf8");
      expect(sharedTest).toContain(`from "../../../../gen/shared.effect.vibe"`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.concurrent("recognizes std/everything/plugin.md as a bundled kind and holds EveryEndpoint/EveryMount instances", () => {
    expect(isKind({ name: "everything__plugin", file: "std/everything/plugin.md" })).toBe(true);
    expect(isKind({ name: "everything__plugin", file: "spec/everything/plugin.md" })).toBe(false);
    const dir = fs.mkdtempSync(path.join(tmpdir(), "vibestack-everything-kind-"));
    try {
      fs.mkdirSync(path.join(dir, "spec/counter"), { recursive: true });
      fs.writeFileSync(path.join(dir, "spec/index.md"), "# Product\n\n- [Counter](./counter/)\n");
      fs.writeFileSync(
        path.join(dir, "spec/counter/index.md"),
        [
          "# Counter",
          "",
          "## Story: Count",
          "",
          "> As a member, I want to increment.",
          "",
          "### State and endpoints",
          "",
          "```quint",
          'import plugin as Plugin from "../everything/plugin"',
          "type Role = Member | Admin",
          "type State = { value: int }",
          "pure val initial: State = { value: 0 }",
          "pure def canIncrement(s: State, by: Role): bool = by == Member or by == Admin",
          "pure def increment(s: State, by: Role): State = { value: s.value + 1 }",
          'pure val incEndpoint: Plugin::EveryEndpoint = { procedure: "counter.increment", does: "increment", auth: Plugin::Role("Member"), machine: reflected }',
          'pure val counterMount: Plugin::EveryMount = { route: "/counter", plugin: "demo", auth: Plugin::Authenticated, machine: reflected }',
          "```",
          "",
        ].join("\n"),
      );
      const specs = readSpecs(dir);
      const pluginSpec = specs.find((s) => s.name === "everything__plugin");
      const counterSpec = specs.find((s) => s.name === "counter");
      expect(pluginSpec).toBeDefined();
      expect(isKind(pluginSpec!)).toBe(true);
      expect(counterSpec).toBeDefined();
      expect(counterSpec!.instances.map((inst) => [inst.name, inst.type])).toEqual([
        ["incEndpoint", "Plugin::EveryEndpoint"],
        ["counterMount", "Plugin::EveryMount"],
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits gen/<m>.kinds.ts with EVERY_ENDPOINTS, EVERY_MOUNTS, and compile-time exhaustive bindEveryEndpoints when held contains EveryEndpoint/EveryMount", async () => {
    const dir = makeWorkspace("vibestack-every-kinds-");
    try {
      expect(everyKindsTs("ledger", "spec/ledger.md", undefined)).toBeUndefined();

      const fakeHeld = {
        spec: { name: "counter", file: "spec/counter/index.md" },
        reflect: "",
        ts: [],
        evaluated: [
          {
            spec: { name: "counter", file: "spec/counter/index.md" },
            instance: { name: "getEndpoint", type: "Plugin::EveryEndpoint", line: 10 },
            kind: { spec: { name: "everything__plugin", file: "std/everything/plugin.md" }, types: ["EveryEndpoint", "EveryMount"], rules: [] },
            value: { procedure: "counter.get", does: "", auth: { tag: "Public" }, machine: { spec: "counter" } },
          },
          {
            spec: { name: "counter", file: "spec/counter/index.md" },
            instance: { name: "incEndpoint", type: "Plugin::EveryEndpoint", line: 15 },
            kind: { spec: { name: "everything__plugin", file: "std/everything/plugin.md" }, types: ["EveryEndpoint", "EveryMount"], rules: [] },
            value: { procedure: "counter.increment", does: "increment", auth: { tag: "Role", value: "Member" }, machine: { spec: "counter" } },
          },
          {
            spec: { name: "counter", file: "spec/counter/index.md" },
            instance: { name: "counterMount", type: "Plugin::EveryMount", line: 20 },
            kind: { spec: { name: "everything__plugin", file: "std/everything/plugin.md" }, types: ["EveryEndpoint", "EveryMount"], rules: [] },
            value: { route: "/counter", plugin: "everything-dev", auth: { tag: "Authenticated" }, machine: { spec: "counter" } },
          },
        ],
      } as unknown as Held;

      const effectOwner = {
        area: "",
        dir: "",
        lang: "ts" as const,
        targets: ["ts" as const],
        runtime: "effect" as const,
        faces: { effect: true, store: false, react: false, uniffi: false, hypothesis: false },
        stages: { types: "tsc" as const, tests: "vitest" as const, explore: "skip" as const, verify: "none" as const },
        drivers: {},
      };

      const emittedNoHeld = await tsTarget.emitOwner({
        root: dir,
        ownerDir: dir,
        namespace: "demo",
        owner: effectOwner,
        specs: [{ name: "ledger", file: "spec/ledger.md" } as never],
        models: new Map([["ledger", { name: "ledger", ts: LEDGER_TS, kind: false, stateType: true, transitions: [{}] } as never]]),
        needed: ["ledger"],
      });
      expect(emittedNoHeld.files.some((f) => f.path.endsWith(".kinds.ts"))).toBe(false);

      const emittedWithHeld = await tsTarget.emitOwner({
        root: dir,
        ownerDir: dir,
        namespace: "demo",
        owner: effectOwner,
        specs: [{ name: "counter", file: "spec/counter/index.md" } as never],
        models: new Map([["counter", { name: "counter", ts: SHARED_TS, kind: false, stateType: undefined, transitions: [] } as never]]),
        needed: ["counter"],
        held: new Map([["counter", fakeHeld]]),
      });
      const kindsFile = emittedWithHeld.files.find((f) => f.path === "counter.kinds.ts");
      expect(kindsFile).toBeDefined();

      await emitAndTypecheckGen(dir, {
        "gen/counter.kinds.ts": kindsFile!.content,
        "src/ok.ts": [
          'import { assertEveryMounts, bindEveryEndpoints, EVERY_ENDPOINTS, EVERY_MOUNTS } from "../gen/counter.kinds.ts";',
          "export const handlers = bindEveryEndpoints({",
          '  "counter.get": () => 0,',
          '  "counter.increment": () => 1,',
          "});",
          'export const mounts = assertEveryMounts([{ route: "/counter" as const }]);',
          "export const count = EVERY_ENDPOINTS.length + EVERY_MOUNTS.length;",
          "",
        ].join("\n"),
      });

      const kindsMod = await import(pathToFileURL(path.join(dir, "gen/counter.kinds.ts")).href);
      expect(kindsMod.EVERY_ENDPOINTS.map((e: { procedure: string }) => e.procedure)).toEqual(["counter.get", "counter.increment"]);
      expect(kindsMod.EVERY_MOUNTS.map((m: { route: string }) => m.route)).toEqual(["/counter"]);
      expect(() => kindsMod.bindEveryEndpoints({ "counter.get": () => 0 })).toThrow(/counter\.increment/);
      expect(() => kindsMod.assertEveryMounts([])).toThrow(/\/counter/);

      // Compile-time exhaustiveness check: missing procedure must fail tsc
      fs.writeFileSync(
        path.join(dir, "src/missing.ts"),
        'import { bindEveryEndpoints } from "../gen/counter.kinds.ts";\nexport const bad = bindEveryEndpoints({ "counter.get": () => 0 });\n',
      );
      const tscMissing = spawnSync(TSC_BIN, ["--noEmit", "-p", path.join(dir, "tsconfig.json")], { encoding: "utf8" });
      expect(tscMissing.status).not.toBe(0);
      expect(`${tscMissing.stdout}\n${tscMissing.stderr}`).toContain("counter.increment");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
