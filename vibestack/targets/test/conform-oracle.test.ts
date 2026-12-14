import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, ownerConfigFor } from "../../config.ts";
import { conformance, resolveExternalDrivers, shelled, type Machine } from "../../conform.ts";
import { generate } from "../../gen.ts";
import { parseIrJson } from "../../gen/types.ts";
import { publishGen } from "../../units.ts";
import { ensureTargetsLoaded, getTarget } from "../index.ts";
import { collectTargetFastStamps } from "../stamps.ts";
import { tsTarget, vibelangTarget } from "../ts.ts";
import type { Model } from "../../gen.ts";
import type { Spec } from "../../parse.ts";

import { createTempTracker, writeTestFiles } from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;
const writeTree = writeTestFiles;

afterEach(() => temps.cleanup());

function makeCounterMachine(): Machine {
  const domain = {
    initial: { count: 0 },
    enabled: (s: { count: number }, e: { type: string; n?: number }) =>
      (e.type === "inc" && typeof e.n === "number" && e.n > 0 && s.count + e.n <= 5)
      || (e.type === "dec" && s.count > 0),
    step: (s: { count: number }, e: { type: string; n?: number }) => {
      if (!domain.enabled(s, e)) return s;
      if (e.type === "inc") return { count: s.count + (e.n ?? 0) };
      if (e.type === "dec") return { count: s.count - 1 };
      return s;
    },
    parseState: (raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.count !== "number" || !Number.isSafeInteger(rec.count) || rec.count < 0 || rec.count > 5) return undefined;
      return { count: rec.count };
    },
    parseEvent: (raw: unknown) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const rec = raw as Record<string, unknown>;
      if (rec.type === "inc" && typeof rec.n === "number" && Number.isSafeInteger(rec.n)) return { type: "inc", n: rec.n };
      if (rec.type === "dec") return { type: "dec" };
      return undefined;
    },
  };
  const model = {
    name: "counter",
    source: "spec/index.md",
    sender: undefined,
    stateType: { kind: "const", name: "Counter" },
    transitions: [
      { name: "inc", params: [{ name: "n", type: { kind: "int" } }], guard: "canInc", guardParams: [] },
      { name: "dec", params: [], guard: "canDec", guardParams: [] },
    ],
  } as unknown as Model;
  const found: Machine["found"] = {
    spec: "counter",
    source: "spec/index.md",
    sender: false,
    shape: { fields: { count: "scalar" } },
    transitions: ["inc", "dec"],
    events: [{ type: "inc", n: 1 }, { type: "inc", n: 2 }, { type: "dec" }],
    journeys: [{ story: "Count", rule: "Reach 3", events: [{ type: "inc", n: 2 }, { type: "inc", n: 1 }] }],
    traces: [
      [{ type: "inc", n: 1 }, { type: "inc", n: 2 }, { type: "dec" }],
      [{ type: "inc", n: 2 }, { type: "inc", n: 2 }, { type: "inc", n: 2 }],
    ],
  };
  return { domain, model, found };
}

function makeMemoryRemember() {
  const store = new Map<string, unknown>();
  const remember = async <T>(key: string, run: () => Promise<T>, keep?: (value: T) => boolean): Promise<T> => {
    if (store.has(key)) return store.get(key) as T;
    const value = await run();
    if (!keep || keep(value)) store.set(key, value);
    return value;
  };
  return { remember, store };
}

describe("conform.ts v2: external drivers, JSONL v2, shrinking, caching, and shelled()", () => {
  it("merges vibestack.json drivers over legacy package.json driver:* scripts", () => {
    const merged = resolveExternalDrivers(
      {
        order: { command: "cargo run --bin driver", timeoutMs: 25_000, cache: true, keys: ["a", "b"], probeRaw: true, cwd: "." },
        billing: { command: "pytest -q", timeoutMs: 10_000, cache: false, probeRaw: false, cwd: "services/billing" },
      },
      {
        test: "vitest run",
        "driver:order": "node legacy.mjs",
        "driver:legacy": "node legacy-only.mjs",
      },
    );
    const byName = new Map(merged.map((m) => [m.specName, m]));
    expect(byName.size).toBe(3);
    expect(byName.get("order")?.config?.command).toBe("cargo run --bin driver");
    expect(byName.get("order")?.config?.keys).toEqual(["a", "b"]);
    expect(byName.get("order")?.label).toBe("driver order");
    expect(byName.get("billing")?.config?.cache).toBe(false);
    expect(byName.get("legacy")?.config?.command).toBe("node legacy-only.mjs");
    expect(byName.get("legacy")?.label).toBe("script driver:legacy");
  });

  it("supports JSONL v2 multi-entity reset/keys, outcome validation, probeRaw, and input-hashed caching", async () => {
    const root = makeTempDir("vibestack-conform-v2-");
    const runsFile = path.join(root, "runs.log");
    const driverScript = `
import fs from "node:fs";
import readline from "node:readline";
fs.appendFileSync(${JSON.stringify(runsFile)}, "run\\n");
let states = new Map([["a", { count: 0 }]]);
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.reset || (Object.keys(req).length === 0)) {
    const ks = Array.isArray(req.keys) && req.keys.length ? req.keys : ["a"];
    states = new Map(ks.map((k) => [k, { count: 0 }]));
    process.stdout.write(JSON.stringify({ state: { count: 0 } }) + "\\n");
    continue;
  }
  const key = req.key ?? "a";
  const cur = states.get(key) ?? { count: 0 };
  if (Object.hasOwn(req, "raw")) {
    process.stdout.write(JSON.stringify({ state: cur, outcome: "refused" }) + "\\n");
    continue;
  }
  const ev = req.event;
  if (ev?.type === "inc" && typeof ev.n === "number" && ev.n > 0 && cur.count + ev.n <= 5) {
    const next = { count: cur.count + ev.n };
    states.set(key, next);
    process.stdout.write(JSON.stringify({ state: next, outcome: "accepted" }) + "\\n");
  } else if (ev?.type === "dec" && cur.count > 0) {
    const next = { count: cur.count - 1 };
    states.set(key, next);
    process.stdout.write(JSON.stringify({ state: next, outcome: "accepted" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ state: cur, outcome: "refused" }) + "\\n");
  }
}
`;
    writeTree(root, {
      "package.json": JSON.stringify({ name: "conform-v2-test", type: "module" }),
      "driver.mjs": driverScript,
      "vibestack.json": JSON.stringify({
        drivers: {
          counter: {
            command: `${JSON.stringify(process.execPath)} driver.mjs`,
            keys: ["a", "b"],
            probeRaw: true,
            cache: true,
            timeoutMs: 5000,
          },
        },
      }),
    });

    function setupCounterConformance(dir: string) {
      return {
        owner: ownerConfigFor(dir, ""),
        machines: new Map([["counter", makeCounterMachine()]]),
        remember: makeMemoryRemember().remember,
        wrote: new Map<string, string>(),
      };
    }

    const { owner, machines, remember, wrote } = setupCounterConformance(root);
    const fp = () => "stable-fingerprint";

    const first = await conformance(root, machines, {}, remember, wrote, "normal", { owner, inputFingerprint: fp });
    expect(first).toHaveLength(1);
    expect(first[0][0]).toBe(true);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // Second run with identical fingerprint hits cache without spawning driver again.
    const second = await conformance(root, machines, {}, remember, wrote, "normal", { owner, inputFingerprint: fp });
    expect(second[0][0]).toBe(true);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(1);

    // With cache: false, driver runs again.
    const uncachedOwner = {
      ...owner,
      drivers: {
        counter: { ...owner.drivers.counter, cache: false },
      },
    };
    const third = await conformance(root, machines, {}, remember, wrote, "normal", { owner: uncachedOwner, inputFingerprint: fp });
    expect(third[0][0]).toBe(true);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(2);
    const unavailable = makeMemoryRemember();
    let calls = 0;
    const unkeyed = await conformance(root, machines, {}, unavailable.remember, wrote, "normal", {
      owner, inputFingerprint: () => { calls++; return undefined; },
    });
    expect(unkeyed[0][0]).toBe(true);
    expect(calls).toBe(1);
    expect(unavailable.store.size).toBe(0);
    const changed = await conformance(root, machines, {}, unavailable.remember, wrote, "normal", {
      owner, inputFingerprint: () => {
        if (++calls === 2) return "readable";
        throw new Error("the driver removed an input");
      },
    });
    expect(changed[0][0]).toBe(true);
    expect(calls).toBe(3);
    expect(unavailable.store.size).toBe(0);
    expect(fs.readFileSync(runsFile, "utf8").trim().split("\n")).toHaveLength(4);
  });

  it("shrinks failing external driver traces, saves counterexamples, and replays them first", async () => {
    const root = makeTempDir("vibestack-conform-shrink-");
    const callsFile = path.join(root, "calls.log");
    // Buggy driver: accepts dec when count === 0 (or adds wrong amount on inc n=2).
    const buggyDriver = `
import fs from "node:fs";
import readline from "node:readline";
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(callsFile)}, line + "\\n");
  if (req.reset || Object.keys(req).length === 0) {
    count = 0;
    process.stdout.write(JSON.stringify({ state: { count } }) + "\\n");
    continue;
  }
  const ev = req.event;
  if (ev?.type === "inc" && ev.n === 2 && count + 2 <= 5) {
    count += 1; // bug: increments by 1 instead of 2
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
  } else if (ev?.type === "inc" && ev.n > 0 && count + ev.n <= 5) {
    count += ev.n;
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
  } else if (ev?.type === "dec" && count > 0) {
    count -= 1;
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "refused" }) + "\\n");
  }
}
`;
    writeTree(root, {
      "package.json": JSON.stringify({ name: "shrink-test", type: "module" }),
      "buggy.mjs": buggyDriver,
      "vibestack.json": JSON.stringify({
        drivers: {
          counter: { command: `${JSON.stringify(process.execPath)} buggy.mjs`, cache: false },
        },
      }),
    });

    const owner = ownerConfigFor(root, "");
    const machines = new Map([["counter", makeCounterMachine()]]);
    const { remember } = makeMemoryRemember();
    const wrote = new Map<string, string>();

    const first = await conformance(root, machines, {}, remember, wrote, "normal", { owner });
    expect(first[0][0]).toBe(false);
    expect(first[0][3]).toMatch(/Saved as test\/counterexamples\/counter\/[0-9a-f]{12}\.json/);
    const ceDir = path.join(root, "test/counterexamples/counter");
    const ceFiles = fs.readdirSync(ceDir).filter((f) => f.endsWith(".json"));
    expect(ceFiles).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(ceDir, ceFiles[0]), "utf8")) as { trace: [string, Record<string, unknown>][] };
    // Shrunk to the minimal single offending event: inc n=2.
    expect(saved.trace).toHaveLength(1);
    expect(saved.trace[0][1]).toEqual({ type: "inc", n: 2 });
    expect(wrote.has(path.join(ceDir, ceFiles[0]))).toBe(true);

    // Next run replays the saved counterexample FIRST (only 2 requests: reset + inc n=2) and does not create a duplicate file.
    fs.writeFileSync(callsFile, "");
    const second = await conformance(root, machines, {}, remember, wrote, "normal", { owner });
    expect(second[0][0]).toBe(false);
    expect(second[0][3]).toContain(`test/counterexamples/counter/${ceFiles[0]}`);
    expect(fs.readdirSync(ceDir).filter((f) => f.endsWith(".json"))).toHaveLength(1);
    const replayCalls = fs.readFileSync(callsFile, "utf8").trim().split("\n");
    expect(replayCalls).toHaveLength(2);
  });

  it("catches malformed raw wire acceptance when probeRaw is enabled and enforces configured timeoutMs", async () => {
    const root = makeTempDir("vibestack-conform-raw-timeout-");
    const badRawDriver = `
import readline from "node:readline";
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (Object.keys(req).length === 0) { count = 0; process.stdout.write(JSON.stringify({ state: { count } }) + "\\n"); continue; }
  if (Object.hasOwn(req, "raw")) {
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
    continue;
  }
  const ev = req.event;
  if (ev?.type === "inc" && ev.n > 0 && count + ev.n <= 5) { count += ev.n; process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n"); }
  else if (ev?.type === "dec" && count > 0) { count -= 1; process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n"); }
  else { process.stdout.write(JSON.stringify({ state: { count }, outcome: "refused" }) + "\\n"); }
}
`;
    const hangingDriver = `setInterval(() => {}, 1000);`;
    writeTree(root, {
      "package.json": JSON.stringify({ name: "raw-timeout-test", type: "module" }),
      "bad-raw.mjs": badRawDriver,
      "hang.mjs": hangingDriver,
    });

    const machines = new Map([["counter", makeCounterMachine()]]);
    const { remember } = makeMemoryRemember();
    const wrote = new Map<string, string>();

    const rawOwner = {
      ...ownerConfigFor(root, ""),
      drivers: {
        counter: { command: `${JSON.stringify(process.execPath)} bad-raw.mjs`, timeoutMs: 3000, cache: false, probeRaw: true, cwd: "." },
      },
    };
    const rawRes = await conformance(root, machines, {}, remember, wrote, "normal", { owner: rawOwner });
    expect(rawRes[0][0]).toBe(false);
    expect(rawRes[0][3]).toContain("malformed raw input was accepted, expected refused");

    // Clean counterexamples so timeout test runs fresh on reset.
    fs.rmSync(path.join(root, "test/counterexamples"), { recursive: true, force: true });
    const hangOwner = {
      ...ownerConfigFor(root, ""),
      drivers: {
        counter: { command: `${JSON.stringify(process.execPath)} hang.mjs`, timeoutMs: 250, cache: false, probeRaw: false, cwd: "." },
      },
    };
    const started = Date.now();
    const hangRes = await conformance(root, machines, {}, remember, wrote, "normal", { owner: hangOwner });
    const elapsed = Date.now() - started;
    expect(hangRes[0][0]).toBe(false);
    expect(hangRes[0][3]).toContain("did not answer within 0.25 seconds");
    expect(hangRes[0][3]).toContain("request 1");
    expect(elapsed).toBeLessThan(5000);
  });

  it("carries exact wide integers into TypeScript driver model paths and saves failures as replayable JSON", async () => {
    const root = makeTempDir("vibestack-wide-driver-");
    const driver = `
let balance = 0n;
export const options = { keys: ["vault"], walks: 1, steps: 2 };
export const driver = {
  reset() { balance = 0n; },
  dispatch(_key, event) {
    if (event.delta % 2n !== 1n || balance > 0n) return "refused";
    balance += event.delta;
    return "accepted";
  },
  observe() { return { balance }; },
};
`;
    const specName = "counter";
    writeTree(root, {
      "package.json": JSON.stringify({ name: "wide-driver", type: "module" }),
      "gen/counter.ts": `
export const initial = { balance: 0n };
export function enabled(state, event) { return event.delta % 2n === 1n && state.balance === 0n; }
export function step(state, event) { return enabled(state, event) ? { balance: state.balance + event.delta } : state; }
export function parseState(state) { return typeof state?.balance === "bigint" ? state : undefined; }
export function parseEvent(event) {
  if (event?.type !== "bump") return undefined;
  const delta = event.delta;
  if (typeof delta === "bigint" || typeof delta === "string" && /^[0-9]+$/.test(delta)) return { type: "bump", delta: BigInt(delta) };
}
`,
      "test/drivers/counter.ts": driver,
    });
    const domain = await import(pathToFileURL(path.join(root, "gen/counter.ts")).href);
    const { model, found } = makeCounterMachine();
    const machines = new Map<string, Machine>([[specName, {
      model,
      domain,
      found: {
        ...found,
        shape: { fields: { balance: "scalar" } },
        transitions: ["bump"],
        events: [{ type: "bump", delta: 9_007_199_254_740_993n }],
        journeys: [],
        traces: [],
      },
    }]]);
    const { remember } = makeMemoryRemember();
    const wrote = new Map<string, string>();
    const passed = await conformance(root, machines, {}, remember, wrote);
    expect(passed).toEqual([[true, "traces", expect.stringContaining("1/1 transitions accepted"), "", "test/drivers/counter.ts"]]);
    writeTree(root, { "test/drivers/counter.ts": driver.replace("balance += event.delta", "balance += 1n") });
    const failed = await conformance(root, machines, {}, remember, wrote);
    expect(failed).toEqual([[false, "traces", expect.any(String), expect.stringContaining("Saved as test/counterexamples/"), "test/drivers/counter.ts"]]);
    expect([...wrote.values()]).toEqual([expect.stringContaining('"delta": "9007199254740993"')]);
    const replayed = await conformance(root, machines, {}, remember, new Map());
    expect(replayed).toEqual([[false, "traces", expect.any(String), expect.stringContaining("replayed, 1 events"), "test/drivers/counter.ts"]]);
  });

  it("shelled() detects apply imports across .effect.vibe, .effect.ts, .store.ts, and Cargo workspace crates/*/src", () => {
    const root = makeTempDir("vibestack-shelled-");
    writeTree(root, {
      "src/a.vibe": `import { apply, Machine } from "../gen/alpha.effect.vibe"\n`,
      "src/b.ts": `import { apply as runApply } from "../gen/beta.effect.ts";\n`,
      "src/c.ts": `import { createMachine, apply } from "../gen/gamma.store.ts";\n`,
      "src/d.ts": `import { Machine, machine } from "../gen/delta.effect.ts";\nimport { createMachine } from "../gen/epsilon.store.ts";\n`,
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/*"]\n',
      "gen/Cargo.toml": '[package]\nname = "demo_gen"\nversion = "0.1.0"\n',
      "crates/game/Cargo.toml": '[package]\nname = "game"\nversion = "0.1.0"\n',
      "crates/game/src/engine.rs": [
        "use demo_gen::vault_machine::Machine;",
        "use demo_gen::{ledger::{initial, step}, dungeon_machine::Machine as Dungeon};",
        "use demo_gen as model;",
        "fn enter() { model::entrance::enter(); }",
        'const EXAMPLE: &str = r#"use demo_gen::fake::step;"#;',
        "/* outer /* inner */ use demo_gen::ghost_machine::Machine; */",
      ].join("\n"),
      "crates/game/src/bin/driver_alt/main.rs": "use demo_gen::ignored_alt_machine::Machine;",
      "crates/game/src/bin/driver.rs": "use demo_gen::ignored_machine::Machine;\n",
    });
    const found = shelled(root);
    expect([...found].sort()).toEqual(["alpha", "beta", "dungeon", "entrance", "gamma", "ledger", "vault"]);
  });

  it("runs seeded random walks and auto-probes JSONL v2 string drivers while respecting explicit probeRaw: false", async () => {
    const root = makeTempDir("vibestack-conform-walks-");
    const logFile = path.join(root, "walk.log");
    const driverScript = `
import fs from "node:fs";
import readline from "node:readline";
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logFile)}, line + "\\n");
  if (req.reset || Object.keys(req).length === 0) {
    count = 0;
    process.stdout.write(JSON.stringify({ state: { count } }) + "\\n");
    continue;
  }
  if (Object.hasOwn(req, "raw")) {
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "refused" }) + "\\n");
    continue;
  }
  const ev = req.event;
  if (ev?.type === "inc" && typeof ev.n === "number" && ev.n > 0 && count + ev.n <= 5) {
    count += ev.n;
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
  } else if (ev?.type === "dec" && count > 0) {
    count -= 1;
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "accepted" }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ state: { count }, outcome: "refused" }) + "\\n");
  }
}
`;
    writeTree(root, {
      "package.json": JSON.stringify({ name: "walk-test", type: "module" }),
      "driver.mjs": driverScript,
      "vibestack.json": JSON.stringify({
        drivers: {
          counter: `${JSON.stringify(process.execPath)} driver.mjs`,
        },
      }),
    });

    const owner = ownerConfigFor(root, "");
    const machines = new Map([["counter", makeCounterMachine()]]);
    const { remember } = makeMemoryRemember();
    const res = await conformance(root, machines, {}, remember, new Map(), "normal", { owner });
    expect(res[0][0]).toBe(true);
    const logged = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged.length).toBeGreaterThan(200);
    expect(logged.some((r) => Object.hasOwn(r, "raw"))).toBe(true);

    fs.writeFileSync(logFile, "");
    writeTree(root, {
      "vibestack.json": JSON.stringify({
        drivers: {
          counter: { command: `${JSON.stringify(process.execPath)} driver.mjs`, probeRaw: false, cache: false },
        },
      }),
    });
    const noRawOwner = ownerConfigFor(root, "");
    const resNoRaw = await conformance(root, machines, {}, makeMemoryRemember().remember, new Map(), "normal", { owner: noRawOwner });
    expect(resNoRaw[0][0]).toBe(true);
    const loggedNoRaw = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(loggedNoRaw.some((r) => Object.hasOwn(r, "raw"))).toBe(false);
  });

  it("stamps Rust/Python config files and binaries and excludes gen/ ctime across Web3 and Native targets", () => {
    const rustDir = makeTempDir("vibestack-stamps-rust-");
    writeTree(rustDir, {
      "Cargo.toml": '[package]\nname = "demo"\n',
      "clippy.toml": "too-many-lines-threshold = 250\n",
      "rustfmt.toml": "max_width = 100\n",
      "deny.toml": "[advisories]\n",
      "rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
      ".cargo/config.toml": "[build]\n",
      "src/lib.rs": "pub fn ok() {}\n",
    });
    const rustStamps = new Map(collectTargetFastStamps("rust", rustDir, rustDir));
    for (const rel of ["Cargo.toml", "clippy.toml", "rustfmt.toml", "deny.toml", "rust-toolchain.toml", ".cargo/config.toml", "src/lib.rs"]) {
      expect(rustStamps.has(rel)).toBe(true);
    }

    const pyDir = makeTempDir("vibestack-stamps-py-");
    writeTree(pyDir, {
      "pyproject.toml": '[project]\nname = "demo"\n',
      "mypy.ini": "[mypy]\nstrict = True\n",
      "ty.toml": "[rules]\n",
      "conftest.py": "",
      "src/app.py": "x = 1\n",
    });
    const pyStamps = new Map(collectTargetFastStamps("python", pyDir, pyDir));
    for (const rel of ["pyproject.toml", "mypy.ini", "ty.toml", "conftest.py", "src/app.py"]) {
      expect(pyStamps.has(rel)).toBe(true);
    }

    const solDir = makeTempDir("vibestack-stamps-sol-");
    writeTree(solDir, {
      "foundry.toml": '[profile.default]\n',
      "src/gen/Vault.sol": "contract Gen {}\n",
    });
    const clock = { maxCtimeMs: 0 };
    collectTargetFastStamps("solidity", solDir, solDir, clock);
    expect(clock.maxCtimeMs).toBeGreaterThan(0);
    const onlyGenDir = makeTempDir("vibestack-stamps-sol-gen-");
    const toolClock = { maxCtimeMs: 0 };
    const tools = collectTargetFastStamps("solidity", onlyGenDir, onlyGenDir, toolClock);
    expect(tools.every(([name]) => name.startsWith("bin:"))).toBe(true);
    if (tools.length === 0) expect(toolClock.maxCtimeMs).toBe(0);
    else expect(toolClock.maxCtimeMs).toBeGreaterThan(0);
    writeTree(onlyGenDir, {
      "src/gen/Vault.sol": "contract Gen {}\n",
    });
    const genOnlyClock = { maxCtimeMs: 0 };
    const generated = collectTargetFastStamps("solidity", onlyGenDir, onlyGenDir, genOnlyClock);
    expect(generated[0]?.[0]).toBe("src/gen/Vault.sol");
    expect(generated.slice(1)).toEqual(tools);
    expect(genOnlyClock.maxCtimeMs).toBe(toolClock.maxCtimeMs);
  });
});

describe("Ephemeral .spec-cache/oracle/", () => {
  const makeOracleStaged = (root: string, entries: readonly [string, string][]) =>
    new Map<string, string>([
      [path.join(root, "gen/package.json"), '{"type":"module"}\n'],
      [path.join(root, "gen/_machine.ts"), "export const machine = true;\n"],
      ...entries.map(([rel, text]): [string, string] => [path.join(root, rel), text]),
    ]);

  it("publishes the oracle core for non-TS projects and removes stale modules", () => {
    const root = makeTempDir("vibestack-oracle-studio-");
    writeTree(root, {
      "Cargo.toml": '[package]\nname = "oracle-test"\nversion = "0.1.0"\n',
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust" },
        cacheDir: ".custom-cache",
      }),
    });

    const staged = makeOracleStaged(root, [
      ["gen/vault.ts", "export const initial = { balance: 1n };\n"],
      ["gen/vault.effect.ts", "// face should not go to oracle\n"],
    ]);
    publishGen(root, staged, false);

    const oracleDir = path.join(root, ".custom-cache", "oracle");
    expect(fs.existsSync(path.join(oracleDir, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "_machine.ts"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "vault.ts"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "vault.effect.ts"))).toBe(false);

    // Stale oracle files are swept when a module is removed.
    const stagedNext = makeOracleStaged(root, [["gen/fresh.ts", "export const x = 1;\n"]]);
    publishGen(root, stagedNext, false);
    expect(fs.existsSync(path.join(oracleDir, "fresh.ts"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "vault.ts"))).toBe(false);
  });

  it("does not duplicate gen/*.ts into .spec-cache/oracle/ for pure TS/VibeLang projects", () => {
    const root = makeTempDir("vibestack-oracle-ts-");
    writeTree(root, {
      "package.json": JSON.stringify({ name: "pure-ts", type: "module" }),
      "vibestack.json": JSON.stringify({ cacheDir: ".custom-cache" }),
    });
    publishGen(root, makeOracleStaged(root, [["gen/vault.ts", "export const initial = { balance: 1n };\n"]]), false);

    expect(fs.existsSync(path.join(root, "gen/vault.ts"))).toBe(true);
    expect(fs.existsSync(path.join(root, ".custom-cache", "oracle"))).toBe(false);
  });
});

describe("TargetBackend registry (vibelang, ts) and Model.ir", () => {
  it("registers vibelang and ts backends and emits Option B faces without TS5056 collisions", async () => {
    await ensureTargetsLoaded(["vibelang", "ts"]);
    expect(getTarget("vibelang")).toBe(vibelangTarget);
    expect(getTarget("ts")).toBe(tsTarget);

    const irJson = JSON.stringify({
      modules: [{
        id: 1,
        name: "tally",
        declarations: [
          { id: 2, kind: "typedef", name: "Tally", type: { kind: "rec", fields: { kind: "row", fields: [{ fieldName: "n", fieldType: { kind: "int" } }], other: { kind: "empty" } } } },
          { id: 3, kind: "def", qualifier: "pureval", name: "initial", expr: { id: 4, kind: "app", opcode: "Rec", args: [{ id: 5, kind: "str", value: "n" }, { id: 6, kind: "int", value: 0 }] } },
          {
            id: 7,
            kind: "def",
            qualifier: "puredef",
            name: "inc",
            expr: {
              id: 8,
              kind: "lambda",
              params: [{ id: 9, name: "s" }],
              expr: { id: 10, kind: "app", opcode: "Rec", args: [{ id: 11, kind: "str", value: "n" }, { id: 12, kind: "app", opcode: "iadd", args: [{ id: 13, kind: "app", opcode: "field", args: [{ id: 14, kind: "name", name: "s" }, { id: 15, kind: "str", value: "n" }] }, { id: 16, kind: "int", value: 1 }] }] },
            },
          },
        ],
      }],
      types: {
        3: { type: { kind: "const", name: "Tally" } },
        4: { type: { kind: "const", name: "Tally" } },
        6: { type: { kind: "int" } },
        7: { type: { kind: "oper", args: [{ kind: "const", name: "Tally" }], res: { kind: "const", name: "Tally" } } },
        8: { type: { kind: "oper", args: [{ kind: "const", name: "Tally" }], res: { kind: "const", name: "Tally" } } },
        9: { type: { kind: "const", name: "Tally" } },
        10: { type: { kind: "const", name: "Tally" } },
        12: { type: { kind: "int" } },
        13: { type: { kind: "int" } },
        14: { type: { kind: "const", name: "Tally" } },
        16: { type: { kind: "int" } },
      },
    });
    const model = generate(parseIrJson(irJson), "tally", "spec/index.md", () => undefined, new Map());
    expect(model.ir.name).toBe("tally");
    expect(model.ir.localTypedefs).toHaveLength(1);
    expect(model.ir.vals.map((v) => v.name)).toEqual(["initial"]);
    expect(model.ir.funs.map((f) => f.name)).toEqual(["inc"]);
    expect(model.ir.roles.transitions.map((t) => t.name)).toEqual(["inc"]);

    const root = makeTempDir("vibestack-target-emit-");
    writeTree(root, {
      "package.json": JSON.stringify({ name: "emit-test", dependencies: { react: "^19.0.0" } }),
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            vibe: { dir: "apps/vibe", lang: "vibelang" },
            tseff: { dir: "apps/tseff", lang: "ts", runtime: "effect" },
            tsplain: { dir: "apps/tsplain", lang: "ts", runtime: "plain" },
          },
        },
      }),
      "apps/vibe/package.json": JSON.stringify({ name: "vibe-app", dependencies: { react: "^19.0.0" } }),
      "apps/tseff/package.json": JSON.stringify({ name: "tseff-app", dependencies: { react: "^19.0.0" } }),
      "apps/tsplain/package.json": JSON.stringify({ name: "tsplain-app", dependencies: { react: "^19.0.0" } }),
    });

    const cfg = loadConfig(root);
    const fakeSpec = { name: "tally", file: "spec/index.md", imports: [] } as unknown as Spec;
    const models = new Map([["tally", model]]);

    const vibeOut = vibelangTarget.emitOwner({
      root, ownerDir: path.join(root, "apps/vibe"), namespace: "vibe-app",
      owner: cfg.spec.ownerConfigs.vibe, specs: [fakeSpec], models, needed: ["tally"],
    }) as { files: readonly { path: string; content: string }[] };
    const vibePaths = vibeOut.files.map((f) => f.path);
    expect(vibePaths).toContain("tally.effect.vibe");
    expect(vibePaths).not.toContain("tally.effect.ts");
    expect(vibePaths).toContain("tally.react.ts");
    expect(vibeOut.files.find((f) => f.path === "tally.react.ts")?.content).toContain("./tally.effect.vibe");

    const tsEffOut = tsTarget.emitOwner({
      root, ownerDir: path.join(root, "apps/tseff"), namespace: "tseff-app",
      owner: cfg.spec.ownerConfigs.tseff, specs: [fakeSpec], models, needed: ["tally"],
    }) as { files: readonly { path: string; content: string }[] };
    const tsEffPaths = tsEffOut.files.map((f) => f.path);
    expect(tsEffPaths).toContain("tally.effect.ts");
    expect(tsEffPaths).not.toContain("tally.effect.vibe");
    expect(tsEffPaths).not.toContain("tally.store.ts");
    expect(tsEffOut.files.find((f) => f.path === "tally.react.ts")?.content).toContain("./tally.effect.ts");

    const tsPlainOut = tsTarget.emitOwner({
      root, ownerDir: path.join(root, "apps/tsplain"), namespace: "tsplain-app",
      owner: cfg.spec.ownerConfigs.tsplain, specs: [fakeSpec], models, needed: ["tally"],
    }) as { files: readonly { path: string; content: string }[] };
    const tsPlainPaths = tsPlainOut.files.map((f) => f.path);
    expect(tsPlainPaths).toContain("tally.store.ts");
    expect(tsPlainPaths).not.toContain("tally.effect.ts");
    expect(tsPlainPaths).not.toContain("tally.effect.vibe");
    expect(tsPlainOut.files.find((f) => f.path === "tally.react.ts")?.content).toContain("./tally.store.ts");
  });
});
