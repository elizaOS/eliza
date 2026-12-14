// The testing library on itself: the Effect driver, the schema and contract properties, and the generator on
// copies of test/fixture, whose generated tests a second Vitest runs as a package's `pnpm test` would.
import { assert, describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Exit, Layer, Schema, SchemaTransformation } from "effect";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfigFromFile } from "vite";
import { deterministic, effectDriver, encodesStably, fuzz, holds, idempotent, invariant, inverse, planModel, roundTrips, runModel } from "../index.ts";
import { tests as checkTests } from "../check.ts";
import { generateTests } from "../generate.ts";
import { project } from "../vitest.ts";
import { testInputs, testReceipt } from "../../util.ts";
import { Lamps, lamps } from "./fixture/good/src/lamps.ts";
import { Shape, Tree, User, UserId } from "./fixture/good/src/user.schema.ts";

const defect = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "";

describe("Effect drivers", () => {
  it("an Effect driver builds its layer again on every reset and releases the last", async () => {
    let built = 0, released = 0;
    const counted = Layer.merge(lamps, Layer.effectDiscard(Effect.acquireRelease(Effect.sync(() => built++), () => Effect.sync(() => released++))));
    const driver = effectDriver(counted, { dispatch: () => Effect.succeed("accepted" as const), observe: (key) => Lamps.use((all) => all.get(key)) });
    for (const step of [driver.observe, driver.reset, driver.observe]) await step("a");
    await driver[Symbol.asyncDispose]();
    expect([built, released]).toEqual([2, 2]);
  });
});

describe("model-based testing", () => {
  type Door = { status: "Closed" | "Open" | "Locked"; opens: number };
  type DoorEvent = { type: "open" } | { type: "close" } | { type: "lock" } | { type: "unlock" };
  const doorOracle = {
    initial: { status: "Closed", opens: 0 } as Door,
    enabled: (state: Door, event: DoorEvent) => {
      if (event.type === "open") return state.status === "Closed";
      if (event.type === "close") return state.status === "Open";
      if (event.type === "lock") return state.status === "Closed";
      return state.status === "Locked";
    },
    step: (state: Door, event: DoorEvent): Door => {
      if (!doorOracle.enabled(state, event)) return state;
      if (event.type === "open") return { status: "Open", opens: state.opens + 1 };
      if (event.type === "close") return { ...state, status: "Closed" };
      if (event.type === "lock") return { ...state, status: "Locked" };
      return { ...state, status: "Closed" };
    },
    parseState: (raw: unknown): Door | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const value = raw as Record<string, unknown>;
      if (!["Closed", "Open", "Locked"].includes(String(value.status)) || !Number.isSafeInteger(value.opens)) return undefined;
      return { status: value.status as Door["status"], opens: value.opens as number };
    },
    parseEvent: (raw: unknown): DoorEvent | undefined => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const type = (raw as Record<string, unknown>).type;
      return type === "open" || type === "close" || type === "lock" || type === "unlock" ? { type } : undefined;
    },
  };
  const doorEvents: DoorEvent[] = [{ type: "open" }, { type: "close" }, { type: "lock" }, { type: "unlock" }];

  it("plans shortest, transition-covering, and simple paths with bounded abstraction and prefix deduplication", () => {
    const transitions = planModel(doorOracle, doorEvents, "scalar", { strategy: "transitions" });
    expect(transitions.coverage.states).toBe(3);
    expect(transitions.coverage.transitions).toEqual({
      total: 4,
      accepted: ["close", "lock", "open", "unlock"],
      refused: ["close", "lock", "open", "unlock"],
      uncovered: [],
    });
    expect(transitions.prefixForTransition.get("close")?.prefix).toEqual([{ type: "open" }]);
    expect(transitions.prefixForTransition.get("unlock")?.prefix).toEqual([{ type: "lock" }]);

    const shortest = planModel(doorOracle, doorEvents, "scalar", { strategy: "shortest" });
    expect(shortest.paths.every((p) => p.steps.every((s) => s.allowed))).toBe(true);
    expect(shortest.coverage.states).toBe(3);

    const simple = planModel(doorOracle, doorEvents, "scalar", { strategy: "simple" });
    expect(simple.paths.length).toBeGreaterThanOrEqual(2);
    expect(simple.paths.every((p) => p.steps.length <= 2)).toBe(true);
  });

  it("handles emitting oracles, verifies state at every step, reports path on failure, and always tears down", async () => {
    type EmitState = { count: number };
    const emitOracle = {
      initial: { count: 0 } as EmitState,
      enabled: (s: EmitState, _e: { type: "bump" }, by: "A" | "B") => s.count < 2 && by === "A",
      step: (s: EmitState, _e: { type: "bump" }, by: "A" | "B") =>
        emitOracle.enabled(s, _e, by) ? { state: { count: s.count + 1 }, out: [{ tag: "Bumped", count: s.count + 1 }] } : { state: s, out: [] },
      parseState: (raw: unknown): EmitState | undefined =>
        raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).length === 1 && Number.isSafeInteger((raw as Record<string, unknown>).count)
          ? { count: (raw as Record<string, unknown>).count as number } : undefined,
      parseEvent: (raw: unknown): { type: "bump" } | undefined =>
        raw && typeof raw === "object" && (raw as Record<string, unknown>).type === "bump" ? { type: "bump" } : undefined,
      parseSender: (raw: unknown): "A" | "B" | undefined => (raw === "A" || raw === "B" ? raw : undefined),
    };

    let setups = 0, teardowns = 0;
    const report = await runModel(emitOracle, {
      setup: () => { setups++; return { count: 0 }; },
      teardown: () => { teardowns++; },
      events: {
        bump: (_event, ctx, { allowed, by, out }) => {
          if (allowed) {
            expect(by).toBe("A");
            ctx.count++;
            expect(out).toEqual([{ tag: "Bumped", count: ctx.count }]);
          }
        },
      },
      assertState: (state, ctx) => { expect(ctx.count).toBe(state.count); },
    }, {
      events: [{ type: "bump", by: "A" }, { type: "bump", by: "B" }],
      assertCoverage: true,
    });
    expect(report.coverage.transitions).toEqual({ total: 1, accepted: ["bump"], refused: ["bump"], uncovered: [] });
    expect(setups).toBe(teardowns);

    let brokenTeardowns = 0;
    await expect(runModel(doorOracle, {
      setup: () => ({ status: "Closed" as Door["status"], opens: 0 }),
      teardown: () => { brokenTeardowns++; },
      events: {
        open: (_e, ctx, { allowed }) => { if (allowed) ctx.status = "Open"; },
        close: (_e, ctx, { allowed }) => { if (allowed) ctx.status = "Closed"; },
        lock: (_e, ctx, { allowed }) => { if (allowed) ctx.status = "Locked"; },
        unlock: (_e, ctx, { allowed }) => { if (allowed) ctx.status = "Open"; },
      },
      assertState: (state, ctx) => { expect(ctx.status).toBe(state.status); },
    }, { events: doorEvents, assertCoverage: true })).rejects.toThrow(/Model test failed at path ".*unlock.*", step \d+ \(unlock\), state assertion/);
    expect(brokenTeardowns).toBeGreaterThan(0);

    const noopDoorAdapter = {
      setup: () => undefined,
      events: { open: () => {}, close: () => {}, lock: () => {}, unlock: () => {} },
      assertState: () => {},
    };
    await expect(runModel(doorOracle, noopDoorAdapter, { events: [{ type: "open" }], assertCoverage: true }))
      .rejects.toThrow(/Model test uncovered transitions.*close, lock, unlock/);
    await expect(runModel(doorOracle, noopDoorAdapter, { events: [] }))
      .rejects.toThrow(/Model test requires at least one event/);

    await expect(runModel(doorOracle, {
      setup: () => ({ status: "Closed" as Door["status"], opens: 0 }),
      teardown: () => { throw new Error("teardown boom"); },
      events: {
        open: () => { throw new Error("primary boom"); },
        close: () => {},
        lock: () => {},
        unlock: () => {},
      },
      assertState: () => {},
    }, { events: doorEvents })).rejects.toThrow(/primary boom.*teardown also failed: teardown boom/);

    const capped = planModel(doorOracle, doorEvents, "scalar", { strategy: "transitions", maxPaths: 2 });
    expect(capped.coverage.transitions.uncovered).toEqual([]);
  });

  it("preserves a payload field named `by` when the oracle has no parseSender", async () => {
    type Counter = { value: number };
    type CounterEvent = { type: "add"; by: number };
    const counterOracle = {
      initial: { value: 0 } as Counter,
      enabled: (s: Counter, e: CounterEvent) => s.value + e.by <= 6,
      step: (s: Counter, e: CounterEvent): Counter => (s.value + e.by <= 6 ? { value: s.value + e.by } : s),
      parseState: (raw: unknown): Counter | undefined =>
        raw && typeof raw === "object" && Number.isSafeInteger((raw as Record<string, unknown>).value)
          ? { value: (raw as Record<string, unknown>).value as number } : undefined,
      parseEvent: (raw: unknown): CounterEvent | undefined =>
        raw && typeof raw === "object" && (raw as Record<string, unknown>).type === "add" && typeof (raw as Record<string, unknown>).by === "number"
          ? { type: "add", by: (raw as Record<string, unknown>).by as number } : undefined,
    };
    const seen: { by: number; metaBy: unknown }[] = [];
    await runModel(counterOracle, {
      setup: () => ({ value: 0 }),
      events: {
        add: (event, ctx, meta) => {
          seen.push({ by: event.by, metaBy: meta.by });
          if (meta.allowed) ctx.value += event.by;
        },
      },
      assertState: (state, ctx) => { expect(ctx.value).toBe(state.value); },
    }, { events: [{ type: "add", by: 3 }] });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((entry) => entry.by === 3 && entry.metaBy === undefined)).toBe(true);
  });
});

describe("properties", () => {
  for (const [name, schema] of Object.entries({ UserId, Shape, Tree, User }) as [string, Schema.Codec<unknown, unknown>][])
    it.effect(`${name}, a branded, tagged, recursive or transforming schema, round-trips to a stable encoding`, () =>
      Effect.andThen(holds(schema, roundTrips(schema)), holds(schema, encodesStably(schema))));

  /** Loses the sign on the way in. */
  const Lossy = Schema.Int.pipe(Schema.decodeTo(Schema.Int, SchemaTransformation.transform({ decode: Math.abs, encode: (n) => n })));
  let calls = 0;
  for (const [name, wrong] of Object.entries({
    roundTrips: roundTrips(Lossy), encodesStably: encodesStably(Lossy), deterministic: deterministic(() => calls++),
    idempotent: idempotent((n: number) => n + 1), inverse: inverse((n: number) => n * 2, (twice) => twice),
  }))
    it.effect(`${name} is falsified by what breaks it`, () => Effect.gen(function* () {
      assert.match(defect(yield* Effect.exit(holds(Schema.Int, wrong))), /Shrunk input: /);
    }));

  it.effect("a property uses its fixed profile unless the property declares its own samples", () => Effect.gen(function* () {
    const seen = (options?: { runs?: number; seed?: number }) => Effect.gen(function* () {
      const values: number[] = [];
      yield* holds(Schema.Int, (n) => values.push(n) > 0, options);
      return values;
    });
    const [all, some] = [yield* seen(), yield* seen({ runs: 50 })];
    assert.deepStrictEqual([all.length, some.length, new Set(all).size > 10], [fuzz.runs, 50, true]);
    assert.deepStrictEqual([yield* seen(fuzz), yield* seen({ runs: 50, seed: fuzz.seed })], [all, some]);
    assert.notDeepEqual(yield* seen({ seed: fuzz.seed + 1 }), all);
    assert.match(defect(yield* Effect.exit(holds(Schema.Int, (n) => n < 50, { runs: 200 }))), new RegExp(`Seed: ${fuzz.seed}\nRerun: node -e `));
  }));

  it.prop("a property is an it.prop callback under the fixed profile", [Schema.Int], ([n]) => idempotent(Math.abs)(n), { arbitrary: fuzz });

  it.effect("a falsified property names the seed, the shrunk counterexample and the rerun command", () => Effect.gen(function* () {
    const exit = yield* Effect.exit(holds(Schema.Int, invariant((n: number) => n, (_, out) => out < 50), { runs: 200, seed: 7 }));
    assert.match(defect(exit), /Shrunk input: 50\n[^]*Seed: 7\nRerun: node -e /);
  }));
});

const root = path.resolve(import.meta.dirname, "../../..");
/** A fresh copy of the fixture package, with `overlay` over it. */
function fixture(name: string, overlay?: string) {
  const dir = path.join(import.meta.dirname, ".cache", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(import.meta.dirname, "fixture/good"), dir, { recursive: true });
  if (overlay) fs.cpSync(path.join(import.meta.dirname, "fixture", overlay), dir, { recursive: true });
  return dir;
}
const tree = (dir: string) => Object.fromEntries(fs.globSync("**/*", { cwd: dir, withFileTypes: true }).filter((f) => f.isFile())
  .map((f) => path.join(f.parentPath, f.name)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f, "utf8")]));
/** The package's own test run: `vitest run` on its vitest.config.ts. */
const vitest = (dir: string, env: Record<string, string> = {}, rerun?: string, mode = "normal", filters: string[] = []) => new Promise<{ status: number | null; said: string }>((resolve) => {
  const options = { env: { ...process.env, NO_COLOR: "1", SPEC_TESTS: "", ...env } };
  const child = rerun
    ? spawn(rerun, { ...options, cwd: dir, shell: true })
    : spawn(process.execPath, [path.join(root, "node_modules/vitest/vitest.mjs"), "run", "--root", dir, "--mode", mode === "normal" ? "test" : mode, ...filters], options);
  let said = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => { said += data; });
  child.on("close", (status) => resolve({ status, said }));
});

describe.concurrent("generated tests", () => {
  it("are the same bytes on every run, follow their sources, and pass for a package that keeps its contracts", async () => {
    const dir = fixture("good"), out = path.join(dir, ".cache/generated/tests");
    fs.copyFileSync(path.join(root, "pnpm-lock.yaml"), path.join(dir, "pnpm-lock.yaml"));
    const files = ["src/math.contract.test.ts", "src/point.schema.test.ts", "src/user.schema.test.ts"];
    const skipped = [
      { file: "src/math.contract.ts", export: "undeclared", reason: expect.stringContaining("declares no property") },
      { file: "src/user.schema.ts", export: "Opaque", reason: expect.stringContaining("no value can be generated") },
      { file: "src/user.schema.ts", export: "Refused", reason: expect.stringMatching(/^no value can be generated for it: its filters refused all \d+ values tried$/) },
    ];
    const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, path.join(dir, "vitest.config.ts"));
    expect(loaded?.path).toBe(path.join(dir, "vitest.config.ts"));
    expect(fs.existsSync(out)).toBe(false);
    const run = await vitest(dir, { NODE_OPTIONS: "" });
    expect(run.status, run.said).toBe(0);
    expect(run.said).toMatch(/Tests {2}14 passed \(14\)/);
    expect(run.said).toContain("generated tests: 3 written");
    expect(fs.readdirSync(path.join(dir, ".cache/vitest/modules"))).toContain("_metadata.json");
    const first = tree(out);
    expect(Object.keys(first)).toEqual([...files, "manifest.json"].sort());
    expect(first["src/math.contract.test.ts"]).toMatch(/^\/\/ Generated by vibestack\/testing\/generate\.ts v1 from src\/math\.contract\.ts \(sha256 [0-9a-f]{16}\); do not edit\.\n/);
    expect(first["src/math.contract.test.ts"].match(/contractTest\(.*/g)).toEqual([
      `contractTest("clamped", subject["clamped"], "deterministic");`, `contractTest("clamped", subject["clamped"], "idempotent");`,
      `contractTest("clamped", subject["clamped"], "invariant");`, `contractTest("halved", subject["halved"], "inverse");`,
    ]);
    expect(await generateTests(dir)).toEqual({ written: [], unchanged: files, removed: [], skipped });
    expect(tree(out)).toEqual(first);

    const plain = fs.mkdtempSync(path.join(tmpdir(), "vibestack-plain-contract-"));
    try {
      fs.mkdirSync(path.join(plain, "src"));
      fs.mkdirSync(path.join(plain, "node_modules"));
      fs.symlinkSync(path.join(root, "node_modules/effect"), path.join(plain, "node_modules/effect"), "dir");
      fs.writeFileSync(path.join(plain, "src/identity.contract.ts"), `import { Schema } from "effect";
import { contract } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, "../index.ts")).href)};
export const identity = contract({ input: Schema.Int, run: (value: number) => value, deterministic: true });
`);
      expect(() => createRequire(path.join(plain, "package.json")).resolve("vibelang/register")).toThrowError(expect.objectContaining({ code: "MODULE_NOT_FOUND" }));
      expect(await generateTests(plain)).toEqual({ written: ["src/identity.contract.test.ts"], unchanged: [], removed: [], skipped: [] });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
    const receipt = testReceipt(dir), recorded = JSON.parse(fs.readFileSync(receipt, "utf8"));
    expect(recorded).toEqual({ fingerprint: testInputs(dir) });

    const artifacts = ["generated/stories/__traces__/journey.trace.zip", "test/__screenshots__/journey.png"];
    for (const artifact of artifacts) {
      const file = path.join(dir, artifact);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "temporary browser artifact");
    }
    expect(testInputs(dir)).toBe(recorded.fingerprint);
    for (const artifact of artifacts) fs.appendFileSync(path.join(dir, artifact), "changed");
    expect(testInputs(dir)).toBe(recorded.fingerprint);
    for (const artifact of artifacts) fs.rmSync(path.dirname(path.join(dir, artifact)), { recursive: true });
    expect(testInputs(dir)).toBe(recorded.fingerprint);

    const git = path.join(dir, ".git");
    for (const contents of ["gitdir: ../one\n", "gitdir: ../two\n"]) {
      fs.writeFileSync(git, contents);
      expect(testInputs(dir)).toBe(recorded.fingerprint);
    }
    fs.rmSync(git);
    expect(testInputs(dir)).toBe(recorded.fingerprint);
    fs.mkdirSync(git);
    fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
    expect(testInputs(dir)).toBe(recorded.fingerprint);
    fs.rmSync(git, { recursive: true });
    expect(testInputs(dir)).toBe(recorded.fingerprint);

    const npmrc = path.join(dir, ".npmrc");
    fs.writeFileSync(npmrc, "fund=false\n");
    const withConfig = testInputs(dir);
    expect(withConfig).not.toBe(recorded.fingerprint);
    fs.writeFileSync(npmrc, "fund=true\n");
    expect(testInputs(dir)).not.toBe(withConfig);
    fs.rmSync(npmrc);
    expect(testInputs(dir)).toBe(recorded.fingerprint);

    for (const [file, initial, changed] of [
      ["test/fixtures/payload.json", '{"input":1}', '{"input":2}'],
      ["test/fixtures/gen/index.ts", "export const input = 1;\n", "export const input = 2;\n"],
    ]) {
      const fixture = path.join(dir, file);
      fs.mkdirSync(path.dirname(fixture), { recursive: true });
      fs.writeFileSync(fixture, initial);
      const withFixture = testInputs(dir);
      expect(withFixture).not.toBe(recorded.fingerprint);
      fs.writeFileSync(fixture, changed);
      expect(testInputs(dir)).not.toBe(withFixture);
      fs.rmSync(fixture);
      expect(testInputs(dir)).toBe(recorded.fingerprint);
    }

    // A header carries the hash of what its source says.
    fs.appendFileSync(path.join(dir, "src/math.contract.ts"), "// edited\n");
    expect(recorded.fingerprint).not.toBe(testInputs(dir));
    expect(await generateTests(dir)).toEqual({ written: files.slice(0, 1), unchanged: files.slice(1), removed: [], skipped });
    const filtered = await vitest(dir, {}, undefined, "normal", ["--testNamePattern", "clamped"]);
    expect(filtered.status, filtered.said).toBe(0);
    expect(fs.existsSync(receipt)).toBe(false);
    const checked = await vitest(dir, { SPEC_TESTS: root });
    expect(checked.status, checked.said).toBe(0);
    expect(fs.existsSync(receipt)).toBe(false);
    const seeded = JSON.stringify({ fingerprint: testInputs(dir) });
    fs.writeFileSync(receipt, seeded);
    const exclusive = await vitest(dir, {}, undefined, "normal", ["--allowOnly"]);
    expect(exclusive.status, exclusive.said).toBe(0);
    expect(fs.existsSync(receipt)).toBe(false);
    fs.writeFileSync(receipt, seeded);
    const otherMode = await vitest(dir, {}, undefined, "production");
    expect(otherMode.status, otherMode.said).toBe(0);
    expect(fs.readFileSync(receipt, "utf8")).toBe(seeded);

    const pointVibe = path.join(dir, "src/point.vibe");
    const origPointVibe = fs.readFileSync(pointVibe, "utf8");
    fs.writeFileSync(pointVibe, `${origPointVibe}\nexport const Extra = Schema.Int\n`);
    expect((await generateTests(dir)).unchanged).toEqual(files);
    fs.writeFileSync(pointVibe, origPointVibe);
    expect(await generateTests(dir)).toEqual({ written: [], unchanged: files, removed: [], skipped });

    fs.rmSync(path.join(dir, "src/math.contract.ts"));
    expect(await generateTests(dir)).toEqual({ written: [], unchanged: files.slice(1), removed: files.slice(0, 1), skipped: skipped.slice(1) });
    expect(Object.keys(tree(out))).toEqual(["manifest.json", ...files.slice(1)]);
    expect(Object.keys(JSON.parse(tree(out)["manifest.json"]).files)).toEqual(files.slice(1));
  }, 120_000);

  it("runs the fixed normal and nightly sample counts despite obsolete environment overrides", async () => {
    const dir = fixture("profiles"), tests = path.join(dir, "test");
    fs.rmSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(tests);
    const library = path.relative(tests, path.join(import.meta.dirname, "../index.ts")).split(path.sep).join("/");
    fs.writeFileSync(path.join(tests, "profile.test.ts"), `import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { fuzz, holds } from ${JSON.stringify(library)};

it.effect("uses the selected profile", () => Effect.gen(function* () {
  let seen = 0;
  yield* holds(Schema.Int, () => ++seen > 0);
  expect({ seen, seed: fuzz.seed }).toEqual(import.meta.env.MODE === "nightly" ? { seen: 20_000, seed: 2 } : { seen: 1_000, seed: 1 });
}));
`);
    for (const mode of ["normal", "nightly"] as const) {
      const result = await vitest(dir, { FUZZ_RUNS: "0", FUZZ_SEED: "not a seed" }, undefined, mode);
      expect(result.status, result.said).toBe(0);
      expect(result.said).toMatch(/Tests {2}1 passed \(1\)/);
    }
  });

  it("fail the package's run before any test when a module gets none, and say why", async () => {
    const dir = fixture("skipping", "broken");
    expect((await generateTests(dir)).skipped).toContainEqual({ file: "src/throws.schema.ts", export: "*", reason: "the module does not load: no schema here" });
    const { status, said } = await vitest(dir);
    expect(status).toBe(1);
    expect(fs.existsSync(testReceipt(dir))).toBe(false);
    expect(said).toContain("generated tests: 1 module gets no test");
    expect(said).toContain("  src/throws.schema.ts: the module does not load: no schema here");
    expect(said).not.toMatch(/Tests {2}\d/);
  });

  it("fail with the seed and the shrunk counterexample", async () => {
    const dir = fixture("broken path's", "broken");
    fs.rmSync(path.join(dir, "src/throws.schema.ts"));
    const { status, said } = await vitest(dir);
    expect(status).toBe(1);
    expect(fs.existsSync(testReceipt(dir))).toBe(false);
    expect(said).toMatch(/absolute is invariant[^]*Shrunk input: -1\n[^]*Seed: 1\n\s*Rerun: node -e /);
    expect(said).toMatch(/Tests {2}1 failed \| 14 passed \(15\)/);
    const command = said.match(/^\s*Rerun: (.+)$/m)?.[1];
    expect(command).toBeDefined();
    const rerun = await vitest(dir, {}, command);
    expect(rerun.status).toBe(1);
    expect(rerun.said).toContain("Shrunk input: -1");
  });

  it("loads a workspace dependency's built JavaScript as Node does, unless it reaches a workspace package's source, which stays one instance", async () => {
    const dir = fixture("built-dependency");
    const transformed = "export const transformed = import.meta.env !== undefined;\n";
    const add = (at: string, entry: string, code: string, dependencies: string[]) => {
      fs.mkdirSync(path.join(dir, at, "node_modules"), { recursive: true });
      fs.mkdirSync(path.dirname(path.join(dir, at, entry)), { recursive: true });
      fs.writeFileSync(path.join(dir, at, "package.json"), JSON.stringify({ type: "module", exports: `./${entry}`, dependencies: Object.fromEntries(dependencies.map((name) => [name, "workspace:*"])) }));
      fs.writeFileSync(path.join(dir, at, entry), code);
      for (const name of dependencies) fs.symlinkSync(path.join(dir, "packages", name), path.join(dir, at, "node_modules", name), "dir");
    };
    add("packages/kit", "dist/index.js", transformed, []);
    add("packages/state", "src/index.ts", "export const state: object = {};\n", []);
    add("packages/bridge", "dist/index.js", 'export { state } from "state";\n', ["state"]);
    add("packages/shell", "dist/index.js", `export { state } from "bridge";\n${transformed}`, ["bridge"]);
    add(".", "test/built.test.ts", `import { expect, it } from "vitest";
import * as kit from "kit";
import * as shell from "shell";
import { state } from "state";
it("built", () => expect([kit.transformed, shell.transformed, shell.state === state, import.meta.env !== undefined]).toEqual([false, true, true, true]));
`, ["kit", "shell", "state"]);
    const run = await vitest(dir);
    expect(run.status, run.said).toBe(0);
    expect(run.said).toMatch(/^ *✓ \|node\| test\/built\.test\.ts \(1 test\)/m);
  }, 120_000);

  it("does not record a passing receipt for positional file filters or unmatched filters", async () => {
    const dir = fixture("positional-filter");
    const receipt = testReceipt(dir);
    fs.mkdirSync(path.dirname(receipt), { recursive: true });
    const seeded = JSON.stringify({ fingerprint: testInputs(dir) });
    for (const filter of ["src/point.schema.test.ts", "nonexistent-test-filter"]) {
      fs.writeFileSync(receipt, seeded);
      const run = await vitest(dir, {}, undefined, "normal", [filter]);
      expect(run.status, run.said).toBe(0);
      expect(fs.existsSync(receipt)).toBe(false);
    }
    const filtered = await vitest(dir, { SPEC_TESTS: dir }, undefined, "normal", ["-t", "missing"]);
    expect(filtered.status, filtered.said).toBe(1);
    expect(filtered.said).toContain("check needs the full Node suite");
    expect(fs.existsSync(receipt)).toBe(false);
    const skipped = fixture("skipped-suite");
    fs.rmSync(path.join(skipped, "src"), { recursive: true });
    fs.mkdirSync(path.join(skipped, "test"));
    fs.writeFileSync(path.join(skipped, "test/only.test.ts"), 'import { it } from "vitest"; it.skip("deferred", () => {});\n');
    const direct = await vitest(skipped);
    expect(direct.status, direct.said).toBe(0);
    expect(fs.existsSync(testReceipt(skipped))).toBe(false);
    const checked = await vitest(skipped, { SPEC_TESTS: skipped });
    expect(checked.status, checked.said).toBe(1);
    expect(checked.said).toContain("Vitest ran no tests");
    expect(fs.existsSync(testReceipt(skipped))).toBe(false);
  }, 120_000);

  it("does not certify a smaller suite selected by a Vitest config or test directory override", async () => {
    const dir = fixture("suite-override"), receipt = testReceipt(dir);
    fs.rmSync(path.join(dir, "src"), { recursive: true });
    for (const file of ["test/full.test.ts", "test/smoke.test.ts", "subset/test/smoke.test.ts"]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), 'import { it, expect } from "vitest"; it("passes", () => expect(1).toBe(1));\n');
    }
    const alternate = path.join(dir, "vitest.smoke.config.ts");
    fs.writeFileSync(alternate, 'import { project } from "../../../vitest.ts";\nexport default project({ root: import.meta.dirname, tests: ["test/smoke.test.ts"] });\n');
    const full = await vitest(dir, {}, undefined, "normal", ["--config", path.join(dir, "vitest.config.ts")]);
    expect(full.status, full.said).toBe(0);
    expect(full.said).toMatch(/Tests {2}2 passed \(2\)/);
    const seeded = fs.readFileSync(receipt, "utf8");
    expect(JSON.parse(seeded)).toEqual({ fingerprint: testInputs(dir) });
    const partial = await vitest(dir, {}, undefined, "normal", ["--config=" + alternate]);
    expect(partial.status, partial.said).toBe(0);
    expect(partial.said).toMatch(/Tests {2}1 passed \(1\)/);
    expect(partial.said).toContain("test/smoke.test.ts");
    expect(fs.existsSync(receipt)).toBe(false);
    for (const flags of [["-c", alternate], ["--dir", path.join(dir, "subset")]]) {
      fs.writeFileSync(receipt, seeded);
      const checked = await vitest(dir, { SPEC_TESTS: dir }, undefined, "normal", flags);
      expect(checked.status, checked.said).toBe(1);
      expect(checked.said).toContain("check needs the full Node suite");
      expect(fs.existsSync(receipt)).toBe(false);
    }
  }, 120_000);

  it("handles shorthand adapter Schemas, reloads changed transitive ESM imports, and rejects empty exports in built()", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "vibestack-testing-audit-"));
    try {
      fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      fs.symlinkSync(path.join(root, "node_modules/effect"), path.join(dir, "node_modules/effect"), "dir");
      fs.mkdirSync(path.join(dir, "gen"), { recursive: true });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
      fs.writeFileSync(path.join(dir, "gen/order.effect.vibe"), "export const Schemas = { User, Order: OrderSchema }\n");
      fs.writeFileSync(path.join(dir, "src/dep.ts"), 'import { Schema } from "effect";\nexport const First = Schema.Int;\n');
      fs.writeFileSync(path.join(dir, "src/reexport.schema.ts"), 'export * from "./dep.ts";\n');

      const first = await generateTests(dir);
      expect(first.written).toEqual(["gen/order.effect.test.ts", "src/reexport.schema.test.ts"]);
      const adapterTest = fs.readFileSync(path.join(dir, ".cache/generated/tests/gen/order.effect.test.ts"), "utf8");
      expect(adapterTest).toContain('schemaTests("User", Schemas["User"]);');
      expect(adapterTest).toContain('schemaTests("Order", Schemas["Order"]);');
      expect(fs.readFileSync(path.join(dir, ".cache/generated/tests/src/reexport.schema.test.ts"), "utf8")).toContain('schemaTests("First", subject["First"]);');

      fs.writeFileSync(path.join(dir, "src/dep.ts"), 'import { Schema } from "effect";\nexport const Second = Schema.String;\n');
      const second = await generateTests(dir);
      expect(second.written).toEqual(["src/reexport.schema.test.ts"]);
      const updated = fs.readFileSync(path.join(dir, ".cache/generated/tests/src/reexport.schema.test.ts"), "utf8");
      expect(updated).toContain('schemaTests("Second", subject["Second"]);');
      expect(updated).not.toContain("First");

      const addPkg = (name: string, exportsField: unknown) => {
        const pkgDir = path.join(dir, "packages", name);
        fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name, type: "module", exports: exportsField }));
        fs.writeFileSync(path.join(pkgDir, "dist/index.js"), "export const x = 1;\n");
        fs.symlinkSync(pkgDir, path.join(dir, "node_modules", name), "dir");
      };
      addPkg("built-pkg", "./dist/index.js");
      addPkg("empty-exports", {});
      addPkg("types-only", { ".": { types: "./dist/index.d.ts" } });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        type: "module",
        dependencies: { "built-pkg": "workspace:*", "empty-exports": "workspace:*", "types-only": "workspace:*" },
      }));
      const cfg = await (project({ root: dir }) as unknown as (env: { command: string; mode: string }) => Promise<{ test: { server: { deps: { external: RegExp[] } } } }>)({ command: "serve", mode: "test" });
      const external = cfg.test.server.deps.external.map((r) => r.source);
      expect(external.some((pattern) => pattern.includes("built-pkg"))).toBe(true);
      expect(external.some((pattern) => pattern.includes("empty-exports"))).toBe(false);
      expect(external.some((pattern) => pattern.includes("types-only"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles `import { from }`, unclosed parens in JSX, and stdout/stderr separation in testing/check", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "vibestack-check-audit-"));
    try {
      fs.mkdirSync(path.join(dir, "test"), { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name: "check-audit",
        type: "module",
        scripts: { test: `node -e "process.stdout.write('last stdout line'); process.stderr.write('✖ failing tests:\\n  boom\\n'); process.exit(1)"` },
      }));
      const storyTitle = "Story: Go";
      const storyCitation = `// spec/index.md, ${JSON.stringify(storyTitle)}`;
      fs.writeFileSync(path.join(dir, "test/imports.test.ts"), [
        storyCitation,
        'import { it } from "vitest";',
        'import { from } from "../src/helper.ts";',
        'import { State } from "../gen/index.ts";',
        'it("uses helper", () => { void from; void State; });',
      ].join("\n"));
      fs.writeFileSync(path.join(dir, "test/unclosed.test.tsx"), [
        storyCitation,
        'import { it } from "vitest";',
        'export const view = <div>{it}(',
      ].join("\n"));
      const specs = [{ file: "spec/index.md", name: "index", stories: [{ title: storyTitle, text: "" }], rules: [] }] as unknown as Parameters<typeof checkTests>[2];
      const remember: Parameters<typeof checkTests>[3] = async (_k, run) => run();
      const results = await checkTests(dir, "", specs, remember, "normal", true, false);
      expect(results.some(([ok, , msg]) => !ok && msg.includes("touch only generated code"))).toBe(false);
      const failRun = results.find(([, stage, msg]) => stage === "tests" && msg === "fail");
      expect(failRun).toBeDefined();
      expect(failRun![3]).toContain("✖ failing tests:");
      expect(failRun![3]).not.toContain("last stdout line✖ failing tests:");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
