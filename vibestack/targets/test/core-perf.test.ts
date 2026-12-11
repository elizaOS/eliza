import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { loadConfig, ownerConfigFor, validateOwnerDir } from "../../config.ts";
import { resolveExplorePlan } from "../../explore.ts";
import { CHECK_MANIFEST_VERSION, GEN_MANIFEST_VERSION, genManifestInputs, writeGenManifest } from "../../gen-fast.ts";
import type { Model } from "../../gen.ts";
import type { Held } from "../../kinds.ts";
import type { Spec } from "../../parse.ts";
import { nextStep } from "../../pipeline.ts";
import { emitTargetOwners, mirrorGen, publishGen } from "../../units.ts";
import { codeDirs, owner, servedAt } from "../../util.ts";
import { getTarget, registerTarget, type EmitContext, type TargetBackend } from "../index.ts";
import { clearToolVersionCache, computeOwnerFingerprint, probeToolVersion } from "../shared.ts";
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

      const spec = {
        name: "counter",
        file: "spec/mobile/counter.md",
        imports: [],
        kinds: [],
        instances: [],
        rules: [],
        stories: [],
        qnt: "",
        held: "",
        tangled: "",
        builtins: [],
      } as unknown as Spec;
      const model = {
        name: "counter",
        source: "spec/mobile/counter.md",
        ts: "export const initial = { count: 0 };\n",
        transitions: [],
        exports: { types: [], values: [] },
      } as unknown as Model;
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
    }
  });
});

describe("GEN_MANIFEST_VERSION fast-path cache hit, memoized tool probes, and fileDigest fingerprinting", () => {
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
  });
});
