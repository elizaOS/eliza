import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { entry } from "../../cache.ts";
import { copyLocalImports } from "../../compare.ts";
import { cacheDirectory, loadConfig, OWNER_MANIFEST_FILES, ownerConfigFor, ownerConfigsFor, validateOwnerDir } from "../../config.ts";
import { isExploreExcludedPath, nonTsExploreInputs, resolveExplorePlan } from "../../explore.ts";
import { CHECK_MANIFEST_VERSION, GEN_MANIFEST_VERSION, genManifestInputs, writeCheckManifest, writeGenManifest } from "../../gen-fast.ts";
import type { Model } from "../../gen.ts";
import type { Held } from "../../kinds.ts";
import { mutateSpec } from "../../mutate.ts";
import type { Spec } from "../../parse.ts";
import { check, nextStep, parseCheckArgs, runOwnerTestsStages, runOwnerVerifyStages } from "../../pipeline.ts";
import { emitTargetOwners, mirrorGen, publishGen } from "../../units.ts";
import { codeDirs, owner, packageCode, servedAt } from "../../util.ts";
import { toolchainFingerprint } from "../../toolchain.ts";
import { decodeCachedValue, encodeCachedValue, traceDigest } from "../../trace-values.ts";
import { collectTargetFastStamps, targetEnvironment } from "../stamps.ts";
import { getTarget, loadTarget, registerTarget, unregisterTarget, type EmitContext, type TargetBackend, type VerifyRequest } from "../index.ts";
import {
  clearToolVersionCache,
  computeOwnerFingerprint,
  parseCargoRunCommand,
  probeToolVersion,
  resolveCargoTargetExecutable,
} from "../shared.ts";
import { createTempTracker, writeTestFiles } from "./_helpers.ts";

const temps = createTempTracker();

function makeProject(files: Record<string, string>): string {
  const root = temps.makeTempDir("vibestack-core-perf-");
  writeTestFiles(root, files);
  return root;
}

function stagedCounterGen(root: string, extra: readonly [string, string][] = []): Map<string, string> {
  return new Map<string, string>([
    [path.join(root, "gen/package.json"), '{"type":"module"}\n'],
    [path.join(root, "gen/_machine.ts"), "export const m = 1;\n"],
    [path.join(root, "gen/counter.ts"), "export const initial = { count: 0 };\n"],
    ...extra.map(([rel, content]): [string, string] => [path.join(root, rel), content]),
  ]);
}

afterEach(() => {
  temps.cleanup();
  clearToolVersionCache();
});

describe("root owner dir '.' and config faces/explore extensions", () => {
  it("canonicalizes dir '.' and './' to root '' and rejects duplicate root ownership", () => {
    expect(validateOwnerDir(".", "spec.owners.app", "vibestack.json")).toBe("");
    expect(validateOwnerDir("./", "spec.owners.app", "vibestack.json")).toBe("");

    const pyRoot = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "python" },
        spec: {
          owners: {
            counter: {
              dir: ".",
              lang: "python",
              drivers: { counter: "uv run python tests/drivers/counter.py" },
            },
          },
        },
      }),
      "pyproject.toml": '[project]\nname = "counter"\n',
      "spec/counter/index.md": "# Counter\n",
    });

    const cfg = loadConfig(pyRoot);
    expect(cfg.spec.owners.counter).toBe("");
    expect(cfg.rootOwner.dir).toBe("");
    expect(cfg.rootOwner.lang).toBe("python");
    expect(cfg.rootOwner.faces.hypothesis).toBe(true);
    expect(cfg.rootOwner.faces.proptest).toBe(false);
    expect(cfg.rootOwner.drivers.counter.command).toBe("uv run python tests/drivers/counter.py");
    expect(ownerConfigFor(pyRoot, "")).toBe(cfg.rootOwner);
    expect(ownerConfigFor(pyRoot, ".")).toBe(cfg.rootOwner);
    expect(owner(pyRoot, "spec/counter/index.md")).toBeUndefined();
    expect(codeDirs(pyRoot)).toEqual([""]);

    const dupRoot = makeProject({
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            a: { dir: ".", lang: "python" },
            b: { dir: "./", lang: "rust" },
          },
        },
      }),
    });
    expect(() => loadConfig(dupRoot)).toThrow(/assigns \. to more than one spec area/);
  });

  it("defaults faces.proptest to true for Rust and allows explicit override", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust" },
        spec: {
          owners: {
            core: { dir: "crates/core", lang: "rust" },
            noprop: { dir: "crates/noprop", lang: "rust", faces: { proptest: false } },
          },
        },
      }),
      "crates/core/Cargo.toml": '[package]\nname = "core"\n',
      "crates/noprop/Cargo.toml": '[package]\nname = "noprop"\n',
    });
    expect(loadConfig(root).rootOwner.faces.proptest).toBe(true);
    expect(ownerConfigFor(root, "crates/core").faces.proptest).toBe(true);
    expect(ownerConfigFor(root, "crates/noprop").faces.proptest).toBe(false);
  });
});

describe("codeDirs auxiliary owners and servedAt punctuation stripping", () => {
  it("discovers declared owners on disk even without matching spec/<area>/ folders", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust" },
        spec: {
          owners: {
            core: { dir: "crates/core", lang: "rust" },
            web: { dir: "apps/web", lang: "ts", runtime: "plain" },
            ios: { dir: "ios", lang: "swift" },
            android: { dir: "android", lang: "kotlin" },
            missing: { dir: "apps/not-created", lang: "ts" },
          },
        },
      }),
      "spec/core/index.md": "# Core\n",
      "crates/core/Cargo.toml": '[package]\nname = "core"\n',
      "apps/web/package.json": JSON.stringify({ name: "web" }),
      "ios/Package.swift": "// swift\n",
      "android/build.gradle.kts": "// gradle\n",
    });

    expect(codeDirs(root)).toEqual(["", "android/", "apps/web/", "crates/core/", "ios/"]);
  });

  it("strips trailing punctuation from uvicorn/axum log lines in servedAt", () => {
    expect(servedAt("INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)")).toBe("http://127.0.0.1:8000");
    expect(servedAt("Listening on http://127.0.0.1:3000.")).toBe("http://127.0.0.1:3000");
    expect(servedAt("Server ready (http://localhost:8080/console);")).toBe("http://localhost:8080/console");
    expect(servedAt("Serving [http://[::1]:4000/]")).toBe("http://[::1]:4000/");
  });
});

describe("single emitOwner pass, clean non-TS root gen/, held plumbing, ownerRoot, and multi-target", () => {
  it("keeps pure Rust/Python root gen/ free of TS/package.json while writing .spec-cache/oracle/", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "python" },
        spec: { owners: { web: { dir: "apps/web", lang: "ts", runtime: "plain" } } },
      }),
      "pyproject.toml": '[project]\nname = "app"\n',
      "apps/web/package.json": JSON.stringify({ name: "web", type: "module" }),
    });

    const staged = stagedCounterGen(root, [["gen/counter.qnt", "module counter {}\n"]]);

    publishGen(root, staged, false);

    expect(fs.existsSync(path.join(root, "gen/package.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "gen/counter.ts"))).toBe(false);
    expect(fs.existsSync(path.join(root, "gen/_machine.ts"))).toBe(false);
    expect(fs.existsSync(path.join(root, "gen/counter.qnt"))).toBe(true);

    const oracleDir = path.join(root, ".spec-cache/oracle");
    expect(fs.existsSync(path.join(oracleDir, "package.json"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "_machine.ts"))).toBe(true);
    expect(fs.existsSync(path.join(oracleDir, "counter.ts"))).toBe(true);
  });

  it("calls emitOwner once per target (no double emit in mirrorGen), plumbs held, and supports ownerRoot containment", async () => {
    const priorSwift = getTarget("swift");
    let emitCalls = 0;
    let capturedHeld: ReadonlyMap<string, Held> | undefined;
    const mockSwift: TargetBackend = {
      id: "swift",
      label: "Swift",
      mode: "native-core",
      extensions: [".swift"],
      manifestFiles: ["Package.swift"],
      lockFiles: [],
      ignoreDirs: [".build"],
      emitOwner(ctx: EmitContext) {
        emitCalls++;
        capturedHeld = ctx.held;
        return {
          files: [
            { path: "Counter.swift", content: "// gen file\n" },
            { path: "Sources/gen/ICounter.swift", content: "// ownerRoot file\n", ownerRoot: true },
          ],
        };
      },
      typecheck: () => Promise.resolve(undefined),
      fingerprint: () => Promise.resolve({ id: "swift", version: "6.0" }),
    };
    registerTarget(mockSwift);

    try {
      const root = makeProject({
        "vibestack.json": JSON.stringify({
          spec: {
            owners: {
              mobile: { dir: "ios", lang: "swift", targets: ["swift", "ts"] },
            },
          },
        }),
        "spec/mobile/counter.md": "# Counter\n",
        "ios/Package.swift": "// swift\n",
        "ios/package.json": JSON.stringify({ name: "ios-bridge", type: "module" }),
      });

      const makeStubSpecAndModel = (name: string, file: string, tsCode: string) => ({
        spec: { name, file, imports: [], kinds: [], instances: [], rules: [], stories: [], qnt: "", held: "", tangled: "", builtins: [] } as unknown as Spec,
        model: { name, source: file, ts: tsCode, transitions: [], exports: { types: [], values: [] } } as unknown as Model,
      });
      const { spec, model } = makeStubSpecAndModel("counter", "spec/mobile/counter.md", "export const initial = { count: 0 };\n");
      const models = new Map<string, Model>([["counter", model]]);
      const heldEntry = { spec, reflect: "", ts: [], evaluated: [] } as unknown as Held;
      const heldMap = new Map<string, Held>([["counter", heldEntry]]);

      const staged = stagedCounterGen(root);
      staged.set(path.join(root, "gen/counter.ts"), model.ts);
      publishGen(root, staged, false);
      mirrorGen(root, [spec], undefined, staged, models);
      expect(emitCalls).toBe(0);

      await emitTargetOwners(root, [spec], models, undefined, heldMap);
      expect(emitCalls).toBe(1);
      expect(capturedHeld?.get("counter")).toBe(heldEntry);
      expect(fs.existsSync(path.join(root, "ios/gen/Counter.swift"))).toBe(true);
      expect(fs.existsSync(path.join(root, "ios/gen/counter.ts"))).toBe(true);
      expect(fs.existsSync(path.join(root, "ios/Sources/gen/ICounter.swift"))).toBe(true);

      const escapeSwift: TargetBackend = {
        ...mockSwift,
        emitOwner: () => ({
          files: [{ path: "../escape.swift", content: "bad", ownerRoot: true }],
        }),
      };
      registerTarget(escapeSwift);
      await expect(emitTargetOwners(root, [spec], models)).rejects.toThrow(/unsafe path/);
    } finally {
      if (priorSwift) registerTarget(priorSwift);
      else unregisterTarget("swift");
    }
  });
});

describe("GEN_MANIFEST_VERSION fast-path cache hit, memoized tool probes, and fileDigest fingerprinting", () => {
  it("enables property tests for secondary targets and invalidates generation on member dependency edits", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ spec: { owners: { api: { dir: ".", lang: "ts", targets: ["rust", "python"] } } } }),
      "spec/api/index.md": "# API\n",
      "Cargo.toml": '[workspace]\nmembers = ["crates/*", "gen"]\n',
      "crates/worker/Cargo.toml": '[dependencies]\nworker_gen = { path = "../../gen" }\n',
    });
    expect(loadConfig(root).rootOwner.faces).toMatchObject({ proptest: true, hypothesis: true });
    const before = genManifestInputs(root)!.key;
    fs.writeFileSync(path.join(root, "crates/worker/Cargo.toml"), '[dependencies]\nworker_gen = { package = "core_gen", path = "../../gen" }\n');
    expect(genManifestInputs(root)!.key).not.toBe(before);
    const child = path.join(root, "crates/worker");
    const stamps = () => collectTargetFastStamps("rust", child, root);
    const initial = stamps();
    fs.writeFileSync(path.join(root, "rust-toolchain.toml"), '[toolchain]\nchannel = "stable"\n');
    expect(stamps()).not.toEqual(initial);
  });

  it("refreshes the owner snapshot and fingerprints all same-language owners and compiler settings", async () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "ts" },
        spec: { owners: { api: "services/api", worker: "services/worker" } },
      }),
      "services/api/pyproject.toml": "[project]\nname = 'api'\n",
      "services/worker/pyproject.toml": "[project]\nname = 'worker'\n",
    });
    const dirs = ["", "services/api/", "services/worker/"];
    expect(ownerConfigsFor(root, dirs).get(dirs[1])?.lang).toBe("python");
    const stamp = await toolchainFingerprint({ root, formal: false, resolveTarget: loadTarget });
    expect(Object.keys(stamp.targetToolchains ?? {})).toEqual(["python", "python:services/worker"]);
    fs.writeFileSync(path.join(root, "services/api/Cargo.toml"), "[package]\nname = 'api'\n");
    expect(cacheDirectory(root)).toBe(path.join(root, ".spec-cache"));
    expect(ownerConfigsFor(root, dirs).get(dirs[1])?.lang).toBe("rust");
    fs.writeFileSync(path.join(root, "vibestack.json"), JSON.stringify({ cacheDir: ".local-checks" }));
    expect(cacheDirectory(root)).toBe(path.join(root, ".local-checks"));
    const prior = process.env.PROPTEST_CASES;
    try {
      const rustTests = targetEnvironment("rust");
      const rustBuild = targetEnvironment("rust", false);
      const python = targetEnvironment("python");
      process.env.PROPTEST_CASES = prior === "100" ? "101" : "100";
      expect(targetEnvironment("rust")).not.toBe(rustTests);
      expect(targetEnvironment("rust", false)).toBe(rustBuild);
      expect(targetEnvironment("python")).toBe(python);
    } finally {
      if (prior === undefined) delete process.env.PROPTEST_CASES;
      else process.env.PROPTEST_CASES = prior;
    }
  }, 90_000);

  it("replays original Quint observations for stateless imports in a Python owner on a cold and cached check", async () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "ts" },
        spec: { owners: { app: { dir: "apps/app", lang: "python" } } },
      }),
      "apps/app/pyproject.toml": "[project]\nname = 'app'\n",
      "spec/limits.md": [
        "# Limits", "", "## Bounds", "", "### Increase", "", "```quint",
        "pure def plusOne(n: int): int = n + 1",
        "pure def lawPlus(n: int): bool = plusOne(n) > n", "```", "",
      ].join("\n"),
      "spec/app/index.md": [
        "# App", "", "## Count", "", "### Bounded", "", "```quint",
        'import limits.* from "../limits"',
        "type State = { n: int }", "pure val initial: State = { n: 0 }",
        "pure def canInc(s: State): bool = s.n < 2",
        "pure def inc(s: State): State = { n: plusOne(s.n) }",
        "pure def alwaysBounded(s: State): bool = s.n <= 2", "```", "",
      ].join("\n"),
    });
    const run = () => check(root, "frozen", undefined, "normal", { only: ["replay"] });
    for (const cached of [false, true]) {
      const outcome = await run();
      expect(outcome.ok, JSON.stringify(outcome.results)).toBe(true);
      const native = outcome.results.filter((r) => r.stage === "replay" && r.summary.includes("generated Python"));
      expect(native).toHaveLength(2);
      for (const file of ["spec/limits.md", "spec/app/index.md"]) {
        const nativeResult = native.find((r) => r.summary.includes(file))!;
        const ts = outcome.results.find((r) => r.where === file && r.summary.includes("generated TypeScript"))!;
        const count = (text: string) => Number(text.match(/on (\d+) traces/)?.[1]);
        expect(count(nativeResult.summary)).toBeGreaterThan(100);
        expect(count(nativeResult.summary)).toBe(count(ts.summary));
        expect(nativeResult.summary.includes("(cached)")).toBe(cached);
      }
    }
    const rows = JSON.parse('{"__proto__":{"n":42},"$vsMap":5}');
    expect(decodeCachedValue(JSON.parse(JSON.stringify(encodeCachedValue(rows))))).toEqual(rows);
  }, 180_000);

  it("keys conformance by typed trace values across worker and cache round trips", () => {
    const traces = [[{ state: new Map([[1n, new Set([2n])]]) }, { state: [1, 2] }]];
    expect(traceDigest(structuredClone(traces))).toBe(traceDigest(traces));
    expect(traceDigest(decodeCachedValue(JSON.parse(JSON.stringify(encodeCachedValue(traces)))))).toBe(traceDigest(traces));
    const distinct = [1n, "1", 1, { $vsBigInt: "1" }, {}, new Map(), new Set(), { $vsMap: [] }, { $vsSet: [] }];
    expect(new Set(distinct.map(traceDigest)).size).toBe(distinct.length);
  });

  it("refuses unsupported verification and never reuses an arbitrary command after external inputs change", async () => {
    const disabled = makeProject({ "spec/index.md": "# App\n" });
    const selection = await check(disabled, "frozen", undefined, "normal", { only: ["verify"] });
    expect(selection.ok).toBe(false);
    expect(selection.results.some((r) => r.summary.includes("no verifier selected"))).toBe(true);
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" }, stages: { verify: "kani" } }),
      "src/util.py": "n = 1\n",
    });
    const cfg = loadConfig(root).rootOwner;
    const memory = { root, fresh: false, used: new Set<string>() };
    const skipped: string[] = [];
    const inactive: typeof cfg = { ...cfg, targets: ["python", "rust"], stages: { ...cfg.stages, verify: "none" } };
    await runOwnerVerifyStages(root, [""], new Map([["", inactive]]), [], new Map(), memory,
      (_dir, row) => row, (row) => skipped.push(row.stage + " " + row.summary), new Set());
    expect(skipped).toEqual([expect.stringMatching(/^skipped .*CrossHair/), expect.stringMatching(/^skipped .*Kani/)]);
    const run = async (owner: typeof cfg) => {
      const rows: boolean[] = [];
      const safe = await runOwnerVerifyStages(root, [""], new Map([["", owner]]), [], new Map(), memory,
        (_dir, row) => row, (row) => rows.push(row.ok), new Set());
      return { safe, rows };
    };
    expect(await run(cfg)).toEqual({ safe: false, rows: [false] });
    expect(await run({ ...cfg, verifyCommand: "true" })).toEqual({ safe: false, rows: [false] });
    const custom = { ...cfg, stages: { ...cfg.stages, verify: "custom" as const },
      verifyCommand: `${JSON.stringify(process.execPath)} -e "process.exit(require('node:fs').existsSync('blocked.txt') ? 1 : 0)"` };
    expect(await run(custom)).toEqual({ safe: false, rows: [true] });
    fs.writeFileSync(path.join(root, "blocked.txt"), "failed");
    expect(await run(custom)).toEqual({ safe: false, rows: [false] });
  });

  it("hits gen-manifest.json on version 3 in regenerate without invoking Quint", () => {
    expect(GEN_MANIFEST_VERSION).toBe(3);
    expect(CHECK_MANIFEST_VERSION).toBe(3);

    const root = makeProject({
      "package.json": JSON.stringify({ name: "fast-gen-hit", type: "module" }),
      "spec/index.md": "# Fast\n",
      "gen/index.ts": "// cached marker\nexport const x = 1;\n",
    });

    const before = genManifestInputs(root);
    expect(before).toBeDefined();
    if (!before) return;
    writeGenManifest(root, before.key, Date.now() + 1_000);

    const manifestFile = path.join(root, ".spec-cache/gen-manifest.json");
    expect(fs.existsSync(manifestFile)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { version: number; key: string };
    expect(saved.version).toBe(GEN_MANIFEST_VERSION);

    const pipelineUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../pipeline.ts")).href;
    const stdout = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", `import { regenerate } from ${JSON.stringify(pipelineUrl)}; const res = await regenerate(${JSON.stringify(root)}); console.log(JSON.stringify(res));`],
      { encoding: "utf8" },
    );
    expect(JSON.parse(stdout.trim())).toEqual([]);
    expect(fs.readFileSync(path.join(root, "gen/index.ts"), "utf8")).toContain("// cached marker");
  });

  it("memoizes probeToolVersion subprocesses and uses cached fileDigest in computeOwnerFingerprint", async () => {
    const root = makeProject({
      "counter.txt": "0",
      "src/app.py": "def run() -> int:\n    return 1\n",
    });
    const probeScript = path.join(root, "probe.mjs");
    const counterPath = path.join(root, "counter.txt");
    fs.writeFileSync(
      probeScript,
      `import fs from "node:fs";
const n = Number(fs.readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(counterPath)}, String(n));
console.log("tool 1.2.3");
`,
    );

    const [v1, v2] = await Promise.all([
      probeToolVersion(process.execPath, [probeScript], root),
      probeToolVersion(process.execPath, [probeScript], root),
    ]);
    const v3 = await probeToolVersion(process.execPath, [probeScript], root);

    expect(v1).toBe("tool 1.2.3");
    expect(v2).toBe("tool 1.2.3");
    expect(v3).toBe("tool 1.2.3");
    expect(fs.readFileSync(counterPath, "utf8")).toBe("1");

    const pyFile = path.join(root, "src/app.py");
    const fp1 = computeOwnerFingerprint(root, [pyFile], "python-v1", "tests", "normal");
    const fp2 = computeOwnerFingerprint(root, [pyFile], "python-v1", "tests", "normal");
    expect(fp1).toBeDefined();
    expect(fp1).toBe(fp2);

    fs.writeFileSync(pyFile, "def run() -> int:\n    return 2\n");
    const fp3 = computeOwnerFingerprint(root, [pyFile], "python-v1", "tests", "normal");
    expect(fp3).not.toBe(fp1);
  });
});

describe("non-Node explore config and launch plan + parameterized nextStep", () => {
  it("parses explore config, auto-enables explore on non-TS owners, and builds a non-Node launch plan", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "python" },
        explore: {
          command: "uv run uvicorn app:app --host 127.0.0.1 --port 8000",
          url: "http://127.0.0.1:8000",
          page: "static/index.html",
          spec: "tests/bombadil.ts",
          readyPath: "/health",
        },
        spec: {
          owners: {
            game: {
              dir: "crates/game",
              lang: "rust",
              stages: { explore: "auto" },
            },
          },
        },
        studio: {
          dev: "cargo run --bin server",
        },
      }),
      "pyproject.toml": '[project]\nname = "mini-llm"\n',
      "static/index.html": "<!doctype html><title>LLM</title>\n",
      "tests/bombadil.ts": "export const ok = true;\n",
      "crates/game/Cargo.toml": '[package]\nname = "game"\n',
      "crates/game/static/index.html": "<!doctype html><title>Game</title>\n",
      "crates/game/test/bombadil.ts": "export const ok = true;\n",
    });

    const cfg = loadConfig(root);
    expect(cfg.rootOwner.stages.explore).toBe("auto");
    expect(cfg.rootOwner.explore).toEqual({
      command: "uv run uvicorn app:app --host 127.0.0.1 --port 8000",
      url: "http://127.0.0.1:8000",
      page: "static/index.html",
      spec: "tests/bombadil.ts",
      readyPath: "/health",
    });

    const pyPlan = resolveExplorePlan(root, root);
    expect(pyPlan).toBeDefined();
    expect(pyPlan?.isTsLike).toBe(false);
    expect(pyPlan?.command).toBe("uv run uvicorn app:app --host 127.0.0.1 --port 8000");
    expect(pyPlan?.url).toBe("http://127.0.0.1:8000");
    expect(pyPlan?.page).toBe("static/index.html");
    expect(pyPlan?.specFile).toBe("tests/bombadil.ts");
    expect(pyPlan?.readyPath).toBe("/health");

    const rustPlan = resolveExplorePlan(path.join(root, "crates/game"), root);
    expect(rustPlan).toBeDefined();
    expect(rustPlan?.isTsLike).toBe(false);
    expect(rustPlan?.command).toBe("cargo run --bin server");
    expect(rustPlan?.page).toBe("static/index.html");
    expect(rustPlan?.specFile).toBe("test/bombadil.ts");
  });

  it("parameterizes nextStep messages for non-Node repos", () => {
    const replayFailure = [{ ok: false, stage: "replay" as const, summary: "mismatch", detail: "", where: "spec/index.md" }];
    const msg = nextStep(replayFailure, {
      signOff: false,
      checkCmd: "vibestack check",
      acceptCmd: "vibestack accept",
      targetLabel: "generated Rust code",
    });
    expect(msg).toContain("generated Rust code");
    expect(msg).toContain("`vibestack check`");
    expect(msg).not.toContain("pnpm check");
    expect(msg).toContain("Leave gen/ untouched");
    expect(nextStep([{ ...replayFailure[0], summary: "generated Python disagreed with Quint" }], { signOff: false })).toContain("generated Python");
    expect(nextStep([{ ...replayFailure[0], summary: "python3 is not installed" }], { signOff: false })).toContain("restore");
  });

  it("distinguishes partial checks, user decisions and recoverable proof failures", () => {
    const review = { stage: "review" as const, ok: false, summary: "1 item to reconcile", detail: "changed" };
    const partial = { signOff: true, partial: true, frozen: true, nightly: true };
    expect(nextStep([], partial)).toContain("pnpm check --frozen --nightly");
    expect(nextStep([review], partial)).not.toContain("accept");
    expect(nextStep([review], { signOff: true })).toMatch(/pnpm accept.*explicit user request.*Never accept unproved/);
    const proof = { ...review, stage: "proof" as const, summary: "foo.py: 1 of 2 obligations not proved", where: "foo.py" };
    expect(nextStep([review, proof], { signOff: true })).toMatch(/prove skill.*Never run accept unproved/);
    expect(nextStep([{ ...proof, summary: "CrossHair was inconclusive" }], { signOff: true })).toContain("native verifier");
    expect(nextStep([{ ...review, detail: "story has no rules" }], { signOff: true })).toContain("write the rules");
  });
});

describe("mirrorGen preservation, Cargo workspace packageCode, explore exclusions, and direct cargo resolution", () => {
  it("preserves unchanged non-TS root gen/ files across mirrorGen + emitTargetOwners and writes stable check manifests", async () => {
    const priorRust = (await loadTarget("rust"))!;
    let emitVersion = 1;
    const mockRust: TargetBackend = {
      ...(priorRust!),
      emitOwner() {
        const files = [
          { path: "Cargo.toml", content: '[package]\nname = "demo_gen"\nversion = "0.1.0"\n' },
          { path: "src/lib.rs", content: `pub const V: u32 = ${emitVersion};\n` },
        ];
        if (emitVersion === 1) {
          files.push({ path: "src/orphan.rs", content: "pub fn old() {}\n" });
        }
        return { files };
      },
    };
    registerTarget(mockRust);
    try {
      const root = makeProject({
        "vibestack.json": JSON.stringify({ defaults: { lang: "rust" } }),
        "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/app"]\n',
        "spec/index.md": "# Game\n",
        "crates/app/Cargo.toml": '[package]\nname = "app"\n',
        "crates/app/src/lib.rs": "pub fn run() {}\n",
      });
      const spec = { name: "game", file: "spec/index.md", imports: [], kinds: [], instances: [], rules: [], stories: [], qnt: "", held: "", tangled: "", builtins: [] } as unknown as Spec;
      const model = { name: "game", source: "spec/index.md", ts: "export const initial = { n: 0 };\n", transitions: [], exports: { types: [], values: [] } } as unknown as Model;
      const models = new Map<string, Model>([["game", model]]);
      const staged = stagedCounterGen(root, [["gen/game.qnt", "module game {}\n"]]);

      publishGen(root, staged, false);
      mirrorGen(root, [spec], undefined, staged, models);
      await emitTargetOwners(root, [spec], models);

      const cargoPath = path.join(root, "gen/Cargo.toml");
      const libPath = path.join(root, "gen/src/lib.rs");
      const orphanPath = path.join(root, "gen/src/orphan.rs");
      expect(fs.existsSync(cargoPath)).toBe(true);
      expect(fs.existsSync(orphanPath)).toBe(true);
      const stat1Cargo = fs.statSync(cargoPath, { bigint: true });
      const stat1Lib = fs.statSync(libPath, { bigint: true });

      const checkStartedAtMs = Date.now();
      publishGen(root, staged, false);
      mirrorGen(root, [spec], undefined, staged, models);
      expect(fs.existsSync(cargoPath)).toBe(true);
      const wrote2 = await emitTargetOwners(root, [spec], models);
      expect(wrote2).toEqual([]);
      expect(fs.statSync(cargoPath, { bigint: true }).ino).toBe(stat1Cargo.ino);
      expect(fs.statSync(libPath, { bigint: true }).ino).toBe(stat1Lib.ino);

      const cfg = loadConfig(root);
      const pastSourceMs = checkStartedAtMs + 5_000;
      fs.writeFileSync(libPath, `pub const V: u32 = ${emitVersion};\n`);
      writeCheckManifest(
        root,
        [""],
        cfg.spec,
        [],
        [{ ok: true, stage: "model", summary: "ok", detail: "" }],
        "done",
        pastSourceMs - 6_000 < Date.now() ? Date.now() + 1_000 : pastSourceMs,
        [],
        false,
      );
      const manifestPath = path.join(root, ".spec-cache/check-manifest.json");
      expect(fs.existsSync(manifestPath)).toBe(true);
      const saved = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { toolStamps: [string, string][] };
      expect(saved.toolStamps.some(([k]) => k === "dir:targets")).toBe(true);
      expect(saved.toolStamps.some(([k]) => k === "dir:qa")).toBe(true);
      expect(saved.toolStamps.some(([k]) => k === "dir:emulate")).toBe(true);
      expect(saved.toolStamps.some(([k]) => k === "dir:proof")).toBe(true);
      expect(saved.toolStamps.some(([k]) => k.startsWith("targets/rust."))).toBe(true);
      expect(saved.toolStamps.some(([k]) => k.startsWith("targets/python."))).toBe(false);
      expect(saved.toolStamps.some(([k]) => k.startsWith("targets/solidity."))).toBe(false);

      emitVersion = 2;
      publishGen(root, staged, false);
      mirrorGen(root, [spec], undefined, staged, models);
      await emitTargetOwners(root, [spec], models);
      expect(fs.existsSync(orphanPath)).toBe(false);
      expect(fs.readFileSync(libPath, "utf8")).toContain("V: u32 = 2");
    } finally {
      if (priorRust) registerTarget(priorRust);
    }
  });

  it("walks Cargo workspace member crates in packageCode while skipping unrelated nested packages", () => {
    const root = makeProject({
      "Cargo.toml": '[workspace]\nmembers = ["gen", "crates/vaultbound", "tools/*"]\nexclude = ["crates/ignored"]\n',
      "crates/vaultbound/Cargo.toml": '[package]\nname = "vaultbound"\n',
      "crates/vaultbound/src/lib.rs": "pub fn play() {}\n",
      "crates/vaultbound/tests/gameplay.rs": "fn test_play() {}\n",
      "tools/cli/Cargo.toml": '[package]\nname = "cli"\n',
      "tools/cli/src/main.rs": "fn main() {}\n",
      "crates/ignored/Cargo.toml": '[package]\nname = "ignored"\n',
      "crates/ignored/src/lib.rs": "pub fn skip_me() {}\n",
      "unrelated-web/package.json": JSON.stringify({ name: "unrelated" }),
      "unrelated-web/src/index.ts": "export const x = 1;\n",
      "gen/src/lib.rs": "pub fn generated() {}\n",
    });

    const files = packageCode(root);
    expect(files).toContain("crates/vaultbound/src/lib.rs");
    expect(files).toContain("crates/vaultbound/tests/gameplay.rs");
    expect(files).toContain("tools/cli/src/main.rs");
    expect(files.some((f) => f.startsWith("crates/ignored/"))).toBe(false);
    expect(files.some((f) => f.startsWith("unrelated-web/"))).toBe(false);
    expect(files.some((f) => f.startsWith("gen/"))).toBe(false);
  });

  it("persists probeToolVersion on disk keyed by binary stat across clearToolVersionCache", async () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({ defaults: { lang: "python" } }),
      "counter.txt": "0",
    });
    const probeScript = path.join(root, "probe.mjs");
    const counterPath = path.join(root, "counter.txt");
    fs.writeFileSync(
      probeScript,
      `import fs from "node:fs";
const n = Number(fs.readFileSync(${JSON.stringify(counterPath)}, "utf8")) + 1;
fs.writeFileSync(${JSON.stringify(counterPath)}, String(n));
console.log("pyright 1.1.400");
`,
    );

    const first = await probeToolVersion(process.execPath, [probeScript], root);
    expect(first).toBe("pyright 1.1.400");
    expect(fs.readFileSync(counterPath, "utf8")).toBe("1");
    expect(fs.existsSync(path.join(root, ".spec-cache/tool-versions.json"))).toBe(true);

    clearToolVersionCache();
    const second = await probeToolVersion(process.execPath, [probeScript], root);
    expect(second).toBe("pyright 1.1.400");
    expect(fs.readFileSync(counterPath, "utf8")).toBe("1");
  });

  it("excludes Rust/Python tests and drivers from nonTsExploreInputs while tracking app sources and bombadil spec", async () => {
    await loadTarget("rust");
    expect(isExploreExcludedPath("crates/vaultbound/tests/gameplay.rs")).toBe(true);
    expect(isExploreExcludedPath("tests/integration.rs")).toBe(true);
    expect(isExploreExcludedPath("crates/vaultbound/src/bin/driver.rs")).toBe(true);
    expect(isExploreExcludedPath("tests/test_engine.py")).toBe(true);
    expect(isExploreExcludedPath("tests/drivers/model.py")).toBe(true);
    expect(isExploreExcludedPath("src/foo.test.ts")).toBe(true);
    expect(isExploreExcludedPath("crates/vaultbound/src/server.rs")).toBe(false);
    expect(isExploreExcludedPath("src/mini_llm/server.py")).toBe(false);

    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "rust" },
        explore: { command: "cargo run --quiet -p app --bin app -- serve", page: "static/index.html", spec: "tests/bombadil.ts" },
      }),
      "Cargo.toml": '[workspace]\nmembers = ["crates/app"]\n',
      "crates/app/Cargo.toml": '[package]\nname = "app"\n',
      "crates/app/src/server.rs": "pub fn serve() {}\n",
      "crates/app/src/bin/driver.rs": "fn main() {}\n",
      "crates/app/tests/gameplay.rs": "fn test_one() {}\n",
      "static/index.html": "<!doctype html><title>App</title>\n",
      "tests/bombadil.ts": "export const ok = true;\n",
    });

    const plan = resolveExplorePlan(root, root)!;
    const fp1 = nonTsExploreInputs(root, plan, "normal");
    expect(fp1).toBeDefined();

    fs.writeFileSync(path.join(root, "crates/app/tests/gameplay.rs"), "fn test_one() { assert!(true); }\n");
    fs.writeFileSync(path.join(root, "crates/app/src/bin/driver.rs"), "fn main() { println!(\"hi\"); }\n");
    expect(nonTsExploreInputs(root, plan, "normal")).toBe(fp1);

    fs.writeFileSync(path.join(root, "crates/app/src/server.rs"), "pub fn serve() { let _ = 1; }\n");
    const fp2 = nonTsExploreInputs(root, plan, "normal");
    expect(fp2).not.toBe(fp1);

    fs.writeFileSync(path.join(root, "tests/bombadil.ts"), "export const ok = false;\n");
    expect(nonTsExploreInputs(root, plan, "normal")).not.toBe(fp2);
    const server = path.join(root, "crates/app/src/server.rs");
    const data = path.join(root, "crates/app/src/data.txt");
    fs.writeFileSync(server, 'const DATA: &str = include_str!("data.txt");');
    fs.writeFileSync(data, "first");
    const embedded = nonTsExploreInputs(root, plan, "normal");
    expect(embedded).toBeDefined();
    fs.writeFileSync(data, "other");
    expect(nonTsExploreInputs(root, plan, "normal")).not.toBe(embedded);
    fs.writeFileSync(server, 'const DATA: &str = env!("BUILD_DATA");');
    expect(nonTsExploreInputs(root, plan, "normal")).toBeUndefined();
  });

  it("parses cargo run --bin commands and resolves CARGO_TARGET_DIR binary paths cleanly", () => {
    const parsed = parseCargoRunCommand("cargo run --quiet -p vaultbound --bin driver -- --port 0");
    expect(parsed).toEqual({
      binName: "driver",
      buildArgs: ["-p", "vaultbound", "--bin", "driver"],
      binArgs: ["--port", "0"],
      release: false,
    });
    expect(parseCargoRunCommand("cargo run --example demo")).toBeUndefined();
    expect(parseCargoRunCommand("cargo run --bin app && echo hi")).toBeUndefined();

    const root = makeProject({
      "Cargo.toml": '[workspace]\nmembers = ["crates/app"]\n',
    });
    const ext = process.platform === "win32" ? ".exe" : "";
    expect(resolveCargoTargetExecutable(parsed!, root, {})).toBe(path.join(root, "target", "debug", `driver${ext}`));
    expect(resolveCargoTargetExecutable(parsed!, root, { CARGO_TARGET_DIR: "custom-target" })).toBe(
      path.join(root, "custom-target", "debug", `driver${ext}`),
    );
  });

  it("keeps static analysis separate from tests with linked, changing or stable inputs", async () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { local: "link:../external" },
        scripts: { test: "node -e \"process.exit(0)\"" },
      }),
      "src/value.ts": "export const value = 0;\n",
    });
    const config = loadConfig(root);
    const staticEntry = await entry(root, "tests", "", { inputs: "static-v4:fixture" });
    expect(staticEntry.why.subject).toBe("#static");
    expect(staticEntry.why.parts).not.toHaveProperty("evaluator");
    expect(staticEntry.why.parts["toolchain.verifier"]).toBeUndefined();
    const run = async () => {
      const results: string[] = [];
      const cacheable = await runOwnerTestsStages({
        root, config, dirs: [""], ownerConfigs: new Map([["", config.rootOwner]]), specs: [],
        memory: { root, fresh: false, used: new Set<string>() }, mode: "normal",
        manifestExtraFiles: new Set(), onCitations: () => {}, within: (_dir, r) => r,
        toResult: ([ok, stage, summary, detail = ""]) => ({ ok, stage, summary, detail }),
        report: (r) => results.push(r.ok ? r.summary : r.detail), skip: () => {},
      });
      expect(results).toContain("pass");
      return cacheable;
    };
    expect(await run()).toBe(false);
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      scripts: { test: "node -e \"require('node:fs').writeFileSync('src/value.ts','export const value = 1;')\"" },
    }));
    expect(await run()).toBe(false);
    expect(await run()).toBe(true);
  }, 60_000);

  it("accepts ty, basedpyright, mypy, and stages.format in config and executes testCommand, verifyCommand, and --nightly mode", async () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        defaults: { lang: "python" },
        stages: { types: "ty", format: "skip" },
        spec: {
          owners: {
            ios: {
              dir: "ios",
              lang: "swift",
              stages: { tests: "custom", verify: "custom" },
              testCommand: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
              verifyCommand: `${JSON.stringify(process.execPath)} -e "if (process.env.VIBESTACK_NIGHTLY !== '1') process.exit(2)"`,
            },
          },
        },
      }),
      "pyproject.toml": '[project]\nname = "demo"\n',
      "ios/Package.swift": "// swift\n",
      "ios/Sources/App.swift": "let x = 1\n",
    });

    const cfg = loadConfig(root);
    expect(cfg.rootOwner.stages.types).toBe("ty");
    expect(cfg.rootOwner.stages.format).toBe("skip");
    const iosCfg = ownerConfigFor(root, "ios/");
    expect(iosCfg.stages.tests).toBe("custom");
    expect(iosCfg.stages.verify).toBe("custom");

    const ownerConfigs = new Map([["ios/", iosCfg]]);
    const memory = { root, fresh: true, used: new Set<string>() };
    const testResults: { ok: boolean; stage: string; summary: string }[] = [];
    await runOwnerTestsStages({
      root,
      config: cfg,
      dirs: ["ios/"],
      ownerConfigs,
      specs: [],
      memory,
      mode: "normal",
      manifestExtraFiles: new Set(),
      onCitations: () => {},
      within: (_d, r) => r,
      toResult: ([ok, stage, summary, detail = "", where]) => ({ ok, stage, summary, detail, ...(where ? { where } : {}) }),
      report: (r) => testResults.push(r),
      skip: () => {},
    });
    expect(testResults.some((r) => r.stage === "tests" && r.ok)).toBe(true);

    const collectVerify = async (mode: "normal" | "nightly") => {
      const results: { ok: boolean; stage: string; summary: string }[] = [];
      await runOwnerVerifyStages(root, ["ios/"], ownerConfigs, [], new Map(), memory, (_d, r) => r, (r) => results.push(r), new Set(), mode);
      return results;
    };
    expect((await collectVerify("normal")).some((r) => r.stage === "proof" && !r.ok)).toBe(true);
    expect((await collectVerify("nightly")).some((r) => r.stage === "proof" && r.ok)).toBe(true);

    const priorSwift = getTarget("swift");
    let seenMode: string | undefined;
    let seenEnv: string | undefined;
    registerTarget({
      id: "swift",
      label: "Swift",
      mode: "contract-conformance",
      extensions: [".swift"],
      manifestFiles: ["Package.swift"],
      lockFiles: [],
      ignoreDirs: [".build"],
      emitOwner: () => ({ files: [] }),
      typecheck: () => Promise.resolve(undefined),
      fingerprint: () => Promise.resolve({ id: "swift", version: "6.0" }),
      verify: (req: VerifyRequest & { mode?: string }) => {
        seenMode = req.mode;
        seenEnv = process.env.VIBESTACK_NIGHTLY;
        return Promise.resolve({ ok: true, summary: "verified", cacheable: true });
      },
    });
    try {
      const backendOwner = new Map([["ios/", { ...iosCfg, stages: { ...iosCfg.stages, verify: "kani" as const } }]]);
      await runOwnerVerifyStages(root, ["ios/"], backendOwner, [], new Map(), memory, (_d, r) => r, () => {}, new Set(), "nightly");
      expect(seenMode).toBe("nightly");
      expect(seenEnv).toBe("1");
      expect(process.env.VIBESTACK_NIGHTLY).toBeUndefined();
    } finally {
      if (priorSwift) registerTarget(priorSwift);
      else unregisterTarget("swift");
    }
  });

  it("supports stages.audit, slither/aderyn/audit verify modes, swift/kotlin defaults, and gen-fast swift/kotlin stamps", () => {
    const root = makeProject({
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            ios: { dir: "ios", lang: "swift" },
            android: { dir: "android", lang: "kotlin" },
            vault: { dir: "contracts", lang: "solidity", stages: { verify: "slither", audit: "skip" } },
            prog: { dir: "programs/vault", lang: "solana", stages: { verify: "audit", audit: "auto" } },
          },
        },
      }),
      "spec/index.md": "# Multi\n",
      "ios/Package.swift": "// swift\n",
      "ios/Sources/App.swift": "public let x = 1\n",
      "android/build.gradle.kts": "// gradle\n",
      "android/src/App.kt": "val x = 1\n",
      "contracts/foundry.toml": "[profile.default]\n",
      "programs/vault/Anchor.toml": "[programs.localnet]\n",
    });

    const cfg = loadConfig(root);
    expect(ownerConfigFor(root, "ios/").stages.types).toBe("swift");
    expect(ownerConfigFor(root, "ios/").stages.tests).toBe("swift");
    expect(ownerConfigFor(root, "android/").stages.types).toBe("gradle");
    expect(ownerConfigFor(root, "android/").stages.tests).toBe("gradle");
    expect(ownerConfigFor(root, "contracts/").stages.verify).toBe("slither");
    expect(ownerConfigFor(root, "contracts/").stages.audit).toBe("skip");
    expect(ownerConfigFor(root, "programs/vault/").stages.verify).toBe("audit");
    expect(ownerConfigFor(root, "programs/vault/").stages.audit).toBe("auto");
    expect(ownerConfigFor(root, "programs/vault/").faces.proptest).toBe(true);

    const pastMs = Date.now() + 60_000;
    const inputs = genManifestInputs(root);
    expect(inputs).toBeDefined();
    writeCheckManifest(root, inputs!.dirs, cfg.spec, [], [{ ok: true, stage: "model", summary: "ok", detail: "" }], "all green", pastMs, [], false);
    const saved = JSON.parse(fs.readFileSync(path.join(root, ".spec-cache/check-manifest.json"), "utf8")) as {
      toolchainStamps: [string, string][];
    };
    expect(saved.toolchainStamps.some(([k]) => k.startsWith("target:swift:ios:"))).toBe(true);
    expect(saved.toolchainStamps.some(([k]) => k.startsWith("target:kotlin:android:"))).toBe(true);
  });

  it("parses check --only, filters stages/owners without mutating spec/lock.json, and threads frozen into backends", async () => {
    expect(parseCheckArgs(["--only", "types,tests", "--json", "--frozen"])).toEqual({
      dir: undefined,
      json: true,
      nightly: false,
      frozen: true,
      timings: false,
      skipTests: false,
      only: ["types", "tests"],
    });
    expect(parseCheckArgs(["--only=types", "--only", "counter", "--skip-tests", "proj"])).toEqual({
      dir: "proj",
      json: false,
      nightly: false,
      frozen: false,
      timings: false,
      skipTests: true,
      only: ["types", "counter"],
    });
    expect(() => parseCheckArgs(["--only"])).toThrow(/requires a comma-separated list/);
    expect(() => parseCheckArgs(["--only", "types,"])).toThrow(/empty target/);

    const priorSwift = getTarget("swift");
    let seenTypeFrozen: boolean | undefined;
    let seenTestFrozen: boolean | undefined;
    let typeCalls = 0;
    let testCalls = 0;
    registerTarget({
      id: "swift",
      label: "Swift",
      mode: "native-core",
      extensions: [".swift"],
      manifestFiles: ["Package.swift"],
      lockFiles: [],
      ignoreDirs: [".build"],
      emitOwner: () => ({ files: [] }),
      typecheck: (req) => {
        typeCalls++;
        seenTypeFrozen = req.frozen;
        return Promise.resolve({ ok: true, summary: "swift types ok", cacheable: true });
      },
      runTests: (req) => {
        testCalls++;
        seenTestFrozen = req.frozen;
        return Promise.resolve({ ok: true, summary: "swift tests ok", cacheable: true });
      },
      fingerprint: () => Promise.resolve({ id: "swift", version: "6.0" }),
    });
    try {
      const root = makeProject({
        "vibestack.json": JSON.stringify({
          defaults: { lang: "swift" },
          spec: { owners: { app: { dir: ".", lang: "swift" } } },
        }),
        "Package.swift": "// swift\n",
        "spec/index.md": [
          "# Tally",
          "",
          "## Story: Count",
          "",
          "> As a user, I want to count.",
          "",
          "### Starts at zero",
          "",
          "```quint",
          "type S = { n: int }",
          "pure val initial: S = { n: 0 }",
          "pure def canInc(s: S): bool = s.n < 5",
          "pure def inc(s: S): S = { n: s.n + 1 }",
          "pure def alwaysNonNeg(s: S): bool = s.n >= 0",
          "```",
          "",
        ].join("\n"),
      });

      const unknownRes = await check(root, false, undefined, "normal", { only: ["notastage"] });
      expect(unknownRes.ok).toBe(false);
      expect(unknownRes.results[0]?.summary).toContain('unknown --only target "notastage"');
      expect(unknownRes.next).toContain("select a stage or owner");

      const typesOnly = await check(root, "frozen", undefined, "normal", { only: ["types"] });
      expect(typesOnly.ok).toBe(true);
      expect(typesOnly.next).toContain("check --frozen");
      expect(typesOnly.next).not.toContain("all green");
      expect(typeCalls).toBe(1);
      expect(testCalls).toBe(0);
      expect(seenTypeFrozen).toBe(true);
      expect(typesOnly.results.some((r) => r.stage === "types" && r.ok)).toBe(true);
      expect(typesOnly.results.some((r) => r.stage === "skipped" && r.summary.includes("filtered by --only"))).toBe(true);
      expect(fs.existsSync(path.join(root, "spec/lock.json"))).toBe(false);
      expect(fs.existsSync(path.join(root, ".spec-cache/check-manifest.json"))).toBe(false);

      const testsOnly = await check(root, "frozen", undefined, "normal", { only: ["tests"] });
      expect(testsOnly.ok).toBe(true);
      expect(typeCalls).toBe(1);
      expect(testCalls).toBe(1);
      expect(seenTestFrozen).toBe(true);
      for (const accept of ["reviews", "unproved"] as const) {
        await expect(check(root, accept, undefined, "normal", { skipTests: true })).rejects.toThrow("partial check");
        await expect(check(root, accept, undefined, "normal", { only: ["review"] })).rejects.toThrow("partial check");
      }
      expect(fs.existsSync(path.join(root, "spec/lock.json"))).toBe(false);
    } finally {
      if (priorSwift) registerTarget(priorSwift);
      else unregisterTarget("swift");
    }
  });

  it("handles nested local imports and index.md resolution in copyLocalImports and mutateSpec", async () => {
    const root = makeProject({
      "spec/shared/index.md": [
        "# Shared",
        "",
        "## Story: Limits",
        "",
        "> Shared limit.",
        "",
        "### Max is 3",
        "",
        "```quint",
        "pure val MAX = 3",
        "```",
        "",
      ].join("\n"),
      "spec/counter/index.md": [
        "# Counter",
        "",
        "## Story: Count",
        "",
        "> Keep count bounded.",
        "",
        "### Bounded increment",
        "",
        "```quint",
        'import shared as Shared from "../shared"',
        "type S = { n: int }",
        "pure val initial: S = { n: 0 }",
        "pure def canInc(s: S, delta: int): bool = delta > 0 and s.n + delta <= Shared::MAX",
        "pure def inc(s: S, delta: int): S = { n: s.n + delta }",
        "pure def alwaysBounded(s: S): bool = s.n >= 0 and s.n <= Shared::MAX",
        "```",
        "",
      ].join("\n"),
    });

    const scratch = temps.makeTempDir("vs-copy-imports-");
    const scratchSpec = path.join(scratch, "spec");
    const destCounterDir = path.join(scratchSpec, "counter");
    fs.mkdirSync(destCounterDir, { recursive: true });
    const counterText = fs.readFileSync(path.join(root, "spec/counter/index.md"), "utf8");
    copyLocalImports(counterText, path.join(root, "spec/counter"), destCounterDir, new Set(), scratchSpec);
    expect(fs.existsSync(path.join(scratchSpec, "shared/index.md"))).toBe(true);

    const mutated = await mutateSpec("spec/counter/index.md", { cwd: root, samples: 200, steps: 8, checkInvariants: false });
    expect(mutated.total).toBe(2);
    expect(mutated.killed).toBe(2);
    expect(mutated.survived).toBe(0);
  });

  it("refuses to stage a same-path local import whose content differs between the two compared specs", () => {
    const root = makeProject({
      "v1/limits.md": "# Limits\n\n```quint\npure val MAX = 3\n```\n",
      "v2/limits.md": "# Limits\n\n```quint\npure val MAX = 5\n```\n",
    });
    const scratchSpec = path.join(temps.makeTempDir("vs-copy-imports-conflict-"), "spec");
    fs.mkdirSync(scratchSpec, { recursive: true });
    const specText = 'import limits.* from "./limits"\n';
    copyLocalImports(specText, path.join(root, "v1"), scratchSpec);
    expect(fs.readFileSync(path.join(scratchSpec, "limits.md"), "utf8")).toContain("MAX = 3");
    copyLocalImports(specText, path.join(root, "v1"), scratchSpec);
    expect(() => copyLocalImports(specText, path.join(root, "v2"), scratchSpec)).toThrow(/conflicting local import/);
    expect(fs.readFileSync(path.join(scratchSpec, "limits.md"), "utf8")).toContain("MAX = 3");
  });
});

describe("runtime lazy-loading, manifest scoping, and zero-oracle TS debloat", () => {
  function traceLoadedModules(entryPath: string): string[] {
    const script = [
      'import module from "node:module";',
      "const urls = [];",
      "module.registerHooks({ resolve(specifier, ctx, next) { const r = next(specifier, ctx); urls.push(r.url); return r; } });",
      `await import(${JSON.stringify(pathToFileURL(entryPath).href)});`,
      "console.log(JSON.stringify(urls));",
    ].join(" ");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...process.env, NODE_COMPILE_CACHE: "" },
    }).trim();
    return JSON.parse(out.split("\n").at(-1)!) as string[];
  }

  const pkgDir = path.resolve(import.meta.dirname, "../../..");
  const entryFor = (relBase: string) => {
    const distPath = path.join(pkgDir, "dist", `${relBase}.js`);
    return fs.existsSync(distPath) ? distPath : path.join(pkgDir, "vibestack", `${relBase}.ts`);
  };

  it("imports gen-fast without loading polyglot target backends, emitters, or typescript", () => {
    const loaded = traceLoadedModules(entryFor("gen-fast"));
    for (const forbidden of [
      "/targets/rust.", "/targets/python.", "/targets/solidity.", "/targets/solana.",
      "/targets/swift.", "/targets/kotlin.", "/gen/rust.", "/gen/python.",
      "/gen/solidity.", "/gen/solana.", "/lint-polyglot.", "/typescript/",
    ]) {
      expect(loaded.some((u) => u.includes(forbidden)), `unexpectedly loaded ${forbidden}`).toBe(false);
    }
  });

  it("imports targets/index without loading any target backend or emitter", () => {
    const loaded = traceLoadedModules(entryFor("targets/index"));
    for (const forbidden of [
      "/targets/ts.", "/targets/rust.", "/targets/python.", "/targets/solidity.",
      "/targets/solana.", "/targets/swift.", "/targets/kotlin.", "/gen/",
      "/lint-polyglot.", "/typescript/",
    ]) {
      expect(loaded.some((u) => u.includes(forbidden)), `unexpectedly loaded ${forbidden}`).toBe(false);
    }
  });

  it("keeps package.json first in OWNER_MANIFEST_FILES and skips .spec-cache/oracle/ on pure TS projects", () => {
    expect(OWNER_MANIFEST_FILES[0]).toBe("package.json");

    const root = makeProject({
      "package.json": JSON.stringify({ name: "pure-ts-app", type: "module" }),
      "vibestack.json": JSON.stringify({ mode: "typescript" }),
    });
    const staleOracle = path.join(root, ".spec-cache", "oracle");
    fs.mkdirSync(staleOracle, { recursive: true });
    fs.writeFileSync(path.join(staleOracle, "stale.ts"), "export const old = 1;\n");

    const staged = stagedCounterGen(root);
    publishGen(root, staged, false);

    expect(fs.existsSync(path.join(root, "gen/counter.ts"))).toBe(true);
    expect(fs.existsSync(staleOracle)).toBe(false);
  });

  it("scopes pure-TS check manifests away from polyglot tools and Chromium/Bombadil on backend-only projects", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ name: "backend-only-ts", type: "module" }),
      "vibestack.json": JSON.stringify({ mode: "typescript" }),
      "spec/index.md": "# Backend\n",
      "src/server.ts": "export const ok = true;\n",
    });
    const cfg = loadConfig(root);
    const pastMs = Date.now() + 60_000;
    writeCheckManifest(root, [""], cfg.spec, [], [{ ok: true, stage: "model", summary: "ok", detail: "" }], "all green", pastMs, [], true);
    const saved = JSON.parse(fs.readFileSync(path.join(root, ".spec-cache/check-manifest.json"), "utf8")) as {
      extraFiles: [string, string][];
      toolStamps: [string, string][];
      toolchainStamps: [string, string][];
    };
    expect(saved.extraFiles.map(([file]) => file)).toEqual(expect.arrayContaining([
      path.resolve(fs.realpathSync(root), "test/__traces__/bombadil"),
      path.resolve(fs.realpathSync(root), "node_modules/.modules.yaml"),
    ]));
    expect(saved.toolStamps.some(([k]) => k.startsWith("targets/rust."))).toBe(false);
    expect(saved.toolStamps.some(([k]) => k.startsWith("targets/python."))).toBe(false);
    expect(saved.toolStamps.some(([k]) => k.startsWith("gen/rust."))).toBe(false);
    expect(saved.toolStamps.some(([k]) => k.startsWith("lint-polyglot."))).toBe(false);
    expect(saved.toolchainStamps.some(([k]) => k === "bin:bombadil" || k.startsWith("pw:"))).toBe(false);
  });

  it("fast-dispatches --help and doctor --json without loading pipeline.js", () => {
    const specEntry = entryFor("spec");
    const helpScript = [
      'import module from "node:module";',
      "const urls = [];",
      "module.registerHooks({ resolve(specifier, ctx, next) { const r = next(specifier, ctx); urls.push(r.url); return r; } });",
      'process.argv = [process.execPath, "spec", "--help"];',
      `await import(${JSON.stringify(pathToFileURL(specEntry).href)});`,
      'process.stderr.write(JSON.stringify(urls) + "\\n");',
    ].join(" ");
    const helpRes = spawnSync(process.execPath, ["--input-type=module", "-e", helpScript], {
      encoding: "utf8",
      env: { ...process.env, NODE_COMPILE_CACHE: "" },
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("usage: spec <command>");
    const helpUrls = JSON.parse(helpRes.stderr.trim().split("\n").at(-1)!) as string[];
    expect(helpUrls.some((u) => u.includes("/pipeline."))).toBe(false);
    expect(helpUrls.some((u) => u.includes("/typescript/"))).toBe(false);

    const root = makeProject({
      "package.json": JSON.stringify({ name: "doc-json-test", type: "module" }),
      "vibestack.json": JSON.stringify({ mode: "specs-only" }),
    });
    const doctorRes = spawnSync(process.execPath, [specEntry, "doctor", root, "--json"], {
      encoding: "utf8",
      env: { ...process.env, NODE_COMPILE_CACHE: "" },
    });
    const parsed = JSON.parse(doctorRes.stdout) as { ok: boolean; checks: unknown[] };
    expect(typeof parsed.ok).toBe("boolean");
    expect(Array.isArray(parsed.checks)).toBe(true);
  });
});
