import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolvedOwnerConfig } from "../../config.ts";
import { ensureTargetsLoaded, getTarget } from "../index.ts";
import { buildKotlinReplayMain, emitKotlinModule, kotlinTarget } from "../kotlin.ts";
import { emitSwiftModule, extractNativeModuleSpec, serializeExactJson, swiftTarget } from "../swift.ts";
import {
  compileSpecMarkdown,
  createTempTracker,
  makeTestMemory,
  makeTestOwnerConfig,
  writeEmittedFiles,
} from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

afterAll(() => temps.cleanup());

const COUNTER_SPEC_MD = `# Counter

## Types

### Counter types

\`\`\`quint
type Mode = Ready | Frozen

type State = {
  mode: Mode,
  count: int
}
\`\`\`

## Initial state

### Starts ready at zero

\`\`\`quint
pure val initial: State = { mode: Ready, count: 0 }
\`\`\`

## Transitions

### Increment counter

\`\`\`quint
pure def canIncrement(s: State, delta: int): bool =
  s.mode == Ready and delta > 0

pure def increment(s: State, delta: int): State =
  { ...s, count: s.count + delta }
\`\`\`

### Freeze counter

\`\`\`quint
pure def canFreeze(s: State): bool =
  s.mode == Ready

pure def freeze(s: State): State =
  { ...s, mode: Frozen }
\`\`\`

## Rules

### Count never goes negative

\`\`\`quint
pure def alwaysNonNegative(s: State): bool = s.count >= 0
\`\`\`
`;

function makeSwiftOwner(overrides: Partial<ResolvedOwnerConfig> = {}): ResolvedOwnerConfig {
  return makeTestOwnerConfig("swift", "skip", "custom", {
    area: "ios",
    dir: "ios",
    ...overrides,
  });
}

function makeKotlinOwner(overrides: Partial<ResolvedOwnerConfig> = {}): ResolvedOwnerConfig {
  return makeTestOwnerConfig("kotlin", "skip", "custom", {
    area: "android",
    dir: "android",
    ...overrides,
  });
}

async function expectCustomTestPass(
  target: typeof swiftTarget,
  root: string,
  ownerDir: string,
  dirPrefix: string,
  owner: ResolvedOwnerConfig,
  specs: Parameters<NonNullable<typeof swiftTarget.runTests>>[0]["specs"],
  memory: ReturnType<typeof makeTestMemory>,
) {
  const res = await target.runTests?.({ root, ownerDir, dirPrefix, owner, specs, mode: "normal", fresh: true, memory });
  expect(res?.ok, res?.detail).toBe(true);
  expect(res?.summary).toContain("custom tests pass");
}

describe("Swift and Kotlin TargetBackends", () => {
  it.concurrent("registers swiftTarget and kotlinTarget in the target registry", async () => {
    await ensureTargetsLoaded(["swift", "kotlin"]);
    expect(getTarget("swift")).toBe(swiftTarget);
    expect(getTarget("kotlin")).toBe(kotlinTarget);
    expect(swiftTarget.isTestFile?.("Tests/CounterTests.swift")).toBe(true);
    expect(swiftTarget.isTestFile?.("Sources/Counter.swift")).toBe(false);
    expect(kotlinTarget.isTestFile?.("test/CounterTest.kt")).toBe(true);
    expect(kotlinTarget.isTestFile?.("src/Counter.kt")).toBe(false);
  });

  it.concurrent("emits idiomatic Swift 6, typechecks with swiftc 6.3.1, replays Quint traces, and runs self-tests + custom testCommand", async () => {
    const { specs, models, model } = await compileSpecMarkdown(makeTempDir, "counter", COUNTER_SPEC_MD, "vs-swift");
    const emittedMod = emitSwiftModule(model.ir);

    expect(emittedMod.bridgePath).toBe("CounterBridge.swift");
    expect(emittedMod.testPath).toBe("Tests/CounterTests.swift");
    expect(emittedMod.bridgeContent).toContain("Codable, Equatable, Hashable, Sendable");
    expect(emittedMod.bridgeContent).toContain("public enum CounterCoreError");
    expect(emittedMod.bridgeContent).toContain("public enum CounterEvent");
    expect(emittedMod.bridgeContent).toContain("public enum CounterSpec");
    expect(emittedMod.bridgeContent).toContain("public static func parseState");
    expect(emittedMod.bridgeContent).toContain("public static func parseEvent");
    expect(emittedMod.bridgeContent).toContain("public protocol CounterBridge: Sendable");
    expect(emittedMod.bridgeContent).toContain("public struct ReferenceCounterBridge: CounterBridge");

    const root = makeTempDir("vs-swift-live-");
    const ownerDir = path.join(root, "ios");
    const owner = makeSwiftOwner();
    const emitted = await swiftTarget.emitOwner({
      root,
      ownerDir,
      namespace: "ios",
      owner,
      specs,
      models,
      needed: ["counter"],
    });
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);

    const mem = makeTestMemory(root);
    const tc1 = await swiftTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "ios",
      owner,
      memory: mem,
    });
    expect(tc1?.ok, tc1?.detail).toBe(true);

    const tc2 = await swiftTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "ios",
      owner,
      memory: mem,
    });
    expect(tc2?.ok, tc2?.detail).toBe(true);
    expect(tc2?.summary).toContain("(cached)");

    const counterSpec = specs.find((s) => s.name === "counter")!;
    const validTraces = [[
      { state: { mode: "Ready", count: 0 } },
      { event: { type: "increment", delta: 3 }, state: { mode: "Ready", count: 3 } },
      { event: { type: "freeze" }, state: { mode: "Frozen", count: 3 } },
    ]];

    const replay1 = await swiftTarget.replay?.({
      root,
      ownerDir,
      owner,
      spec: counterSpec,
      model,
      traces: validTraces,
      wireRoundtrip: true,
      memory: mem,
    });
    expect(replay1?.ok, replay1?.detail).toBe(true);
    expect(replay1?.summary).toContain("generated Swift agrees with Quint");

    const replay2 = await swiftTarget.replay?.({
      root,
      ownerDir,
      owner,
      spec: counterSpec,
      model,
      traces: validTraces,
      wireRoundtrip: true,
      memory: mem,
    });
    expect(replay2?.ok, replay2?.detail).toBe(true);
    expect(replay2?.summary).toContain("(cached)");

    const badTraces = [[
      { state: { mode: "Ready", count: 0 } },
      { event: { type: "increment", delta: 3 }, state: { mode: "Ready", count: 99 } },
    ]];
    const badReplay = await swiftTarget.replay?.({
      root,
      ownerDir,
      owner,
      spec: counterSpec,
      model,
      traces: badTraces,
      memory: mem,
    });
    expect(badReplay?.ok).toBe(false);
    expect(badReplay?.detail).toContain("state mismatch");

    const selfTests = await swiftTarget.runTests?.({
      root,
      ownerDir,
      dirPrefix: "ios",
      owner,
      specs,
      mode: "normal",
      fresh: true,
      memory: mem,
    });
    expect(selfTests?.ok, selfTests?.detail).toBe(true);

    await expectCustomTestPass(swiftTarget, root, ownerDir, "ios", makeSwiftOwner({ testCommand: "echo custom-swift-ok" }), specs, mem);

    const fp = await swiftTarget.fingerprint(ownerDir);
    expect(fp.id).toBe("swift");
    expect(fp.version).not.toBe("unknown");
    expect(swiftTarget.fastStamps?.(root, ownerDir).length).toBeGreaterThan(0);
    expect(swiftTarget.inputFingerprint?.(ownerDir, "types", "normal")).toBeTruthy();

    // Standalone user .swift files without Package.swift are also typechecked
    fs.mkdirSync(path.join(ownerDir, "Sources"), { recursive: true });
    fs.writeFileSync(path.join(ownerDir, "Sources", "BadUser.swift"), "let broken: Int = \"not-an-int\"\n", "utf8");
    const badUserTc = await swiftTarget.typecheck({
      root,
      ownerDir,
      dirPrefix: "ios",
      owner,
      memory: makeTestMemory(root),
    });
    expect(badUserTc?.ok).toBe(false);
    fs.rmSync(path.join(ownerDir, "Sources", "BadUser.swift"), { force: true });
  }, 60_000);

  it.concurrent("validates bounded ints and bigint precision, preserves Kotlin enum wireName and JSON escapes, and emits real Kotlin trace replay", async () => {
    const BOUNDED_ENUM_SPEC = `# Bounded Ledger

## Types

### Ledger types

\`\`\`quint
import num.* from "./num"

type U8 = int
type Status = open_order | closed_order

type State = {
  status: Status,
  level: U8
}
\`\`\`

## Initial state

### Initial

\`\`\`quint
pure val initial: State = { status: open_order, level: 1 }
\`\`\`

## Transitions

### Set level

\`\`\`quint
pure def canBump(s: State, delta: U8): bool =
  s.status == open_order and delta > 0 and s.level + delta <= 255

pure def bump(s: State, delta: U8): State =
  { ...s, level: s.level + delta }
\`\`\`

## Rules

### Level non-negative

\`\`\`quint
pure def alwaysValid(s: State): bool = s.level >= 0
\`\`\`
`;
    const { specs, models, model } = await compileSpecMarkdown(makeTempDir, "ledger", BOUNDED_ENUM_SPEC, "vs-nat-bounds");
    const swiftMod = emitSwiftModule(model.ir);
    const ktMod = emitKotlinModule(model.ir);
    const nativeSpec = extractNativeModuleSpec(model.ir);

    expect(swiftMod.bridgeContent).toContain("Int64(255)");
    expect(ktMod.bridgeContent).toContain('enum class Status(val wireName: String)');
    expect(ktMod.bridgeContent).toContain('OpenOrder("open_order")');
    expect(ktMod.bridgeContent).toContain('it.wireName == _s || it.name == _s');
    expect(ktMod.bridgeContent).toContain("in 0L..255L");
    expect(ktMod.bridgeContent).toContain("'u' -> {");
    expect(ktMod.bridgeContent).toContain("src[pos] == '.'");

    const replayMain = buildKotlinReplayMain(nativeSpec);
    expect(replayMain).toContain("LedgerSpec._parseJson(line)");
    expect(replayMain).toContain("LedgerSpec._decodeEventRaw(evObj)");
    expect(replayMain).toContain("LedgerSpec.enabled(current, ev");
    expect(replayMain).toContain("LedgerSpec.step(current, ev");
    expect(replayMain).toContain("LedgerSpec.stepInv(before, current)");
    expect(replayMain).toContain("state mismatch Kotlin=");

    expect(serializeExactJson({ big: 9007199254740993n })).toBe('{"big":9007199254740993}');
    expect(() => serializeExactJson({ huge: 1n << 63n })).toThrow(/overflows signed 64-bit/);

    const root = makeTempDir("vs-swift-bounds-");
    const ownerDir = path.join(root, "ios");
    const owner = makeSwiftOwner();
    const emitted = await swiftTarget.emitOwner({
      root,
      ownerDir,
      namespace: "ios",
      owner,
      specs,
      models,
      needed: ["ledger"],
    });
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);

    const ledgerSpec = specs.find((s) => s.name === "ledger")!;
    const oobReplay = await swiftTarget.replay?.({
      root,
      ownerDir,
      owner,
      spec: ledgerSpec,
      model,
      traces: [[{ state: { status: "open_order", level: 300 } }]],
      memory: makeTestMemory(root),
    });
    expect(oobReplay?.ok).toBe(false);
    expect(oobReplay?.detail).toContain("U8");
  }, 60_000);

  it("emits idiomatic Kotlin, handles missing toolchain gracefully, and supports ./gradlew, kotlinc, and testCommand", async () => {
    const { specs, models, model } = await compileSpecMarkdown(makeTempDir, "counter", COUNTER_SPEC_MD, "vs-kotlin");
    const emittedMod = emitKotlinModule(model.ir);

    expect(emittedMod.bridgePath).toBe("CounterBridge.kt");
    expect(emittedMod.testPath).toBe("test/CounterTest.kt");
    expect(emittedMod.bridgeContent).toContain("package vibestack.gen");
    expect(emittedMod.bridgeContent).toContain("@Serializable");
    expect(emittedMod.bridgeContent).toContain("sealed interface CounterEvent");
    expect(emittedMod.bridgeContent).toContain("data class State(");
    expect(emittedMod.bridgeContent).toContain("sealed class CounterCoreError");
    expect(emittedMod.bridgeContent).toContain("object CounterSpec");
    expect(emittedMod.bridgeContent).toContain("fun parseState(json: String)");
    expect(emittedMod.bridgeContent).toContain("fun parseEvent(json: String)");
    expect(emittedMod.bridgeContent).toContain("interface CounterBridge");
    expect(emittedMod.bridgeContent).toContain("class ReferenceCounterBridge");

    const root = makeTempDir("vs-kotlin-live-");
    const ownerDir = path.join(root, "android");
    const owner = makeKotlinOwner();
    const emitted = await kotlinTarget.emitOwner({
      root,
      ownerDir,
      namespace: "android",
      owner,
      specs,
      models,
      needed: ["counter"],
    });
    writeEmittedFiles(path.join(ownerDir, "gen"), emitted.files);

    const counterSpec = specs.find((s) => s.name === "counter")!;
    const prevPath = process.env.PATH ?? "";
    const prevCi = process.env.CI;
    try {
      // Empty PATH without kotlinc/gradle -> graceful skip locally, fail in CI
      process.env.PATH = "/nonexistent-bin";
      delete process.env.CI;
      const localSkipTc = await kotlinTarget.typecheck({
        root,
        ownerDir,
        dirPrefix: "android",
        owner,
        memory: makeTestMemory(root),
      });
      expect(localSkipTc?.ok).toBe(true);
      expect(localSkipTc?.summary).toContain("skipped");

      const localSkipReplay = await kotlinTarget.replay?.({
        root,
        ownerDir,
        owner,
        spec: counterSpec,
        model,
        traces: [[{ state: { mode: "Ready", count: 0 } }]],
        memory: makeTestMemory(root),
      });
      expect(localSkipReplay?.ok).toBe(true);
      expect(localSkipReplay?.summary).toContain("skipped");

      process.env.CI = "true";
      const ciFailTc = await kotlinTarget.typecheck({
        root,
        ownerDir,
        dirPrefix: "android",
        owner,
        memory: makeTestMemory(root),
      });
      expect(ciFailTc?.ok).toBe(false);
      delete process.env.CI;

      // Executable ./gradlew wrapper in ownerDir
      fs.writeFileSync(path.join(ownerDir, "build.gradle.kts"), "plugins { kotlin(\"jvm\") }\n", "utf8");
      const gradleLog = path.join(root, "gradlew-args.txt");
      fs.writeFileSync(
        path.join(ownerDir, "gradlew"),
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Gradle 8.10"; exit 0; fi\necho "$*" >> "${gradleLog}"\nexit 0\n`,
        { mode: 0o755 },
      );

      const mem = makeTestMemory(root);
      const gradleTc = await kotlinTarget.typecheck({
        root,
        ownerDir,
        dirPrefix: "android",
        owner,
        memory: mem,
      });
      expect(gradleTc?.ok, gradleTc?.detail).toBe(true);
      expect(fs.readFileSync(gradleLog, "utf8")).toContain("compileKotlin");

      // Stale JUnit XML files are cleared before running Gradle tests
      const junitDir = path.join(ownerDir, "build", "test-results", "test");
      fs.mkdirSync(junitDir, { recursive: true });
      const staleXml = path.join(junitDir, "TEST-StaleOldTest.xml");
      fs.writeFileSync(staleXml, "<testsuite name=\"Stale\"/>\n", "utf8");

      const gradleTests = await kotlinTarget.runTests?.({
        root,
        ownerDir,
        dirPrefix: "android",
        owner,
        specs,
        mode: "normal",
        fresh: true,
        memory: mem,
      });
      expect(gradleTests?.ok, gradleTests?.detail).toBe(true);
      expect(fs.readFileSync(gradleLog, "utf8")).toContain("test");
      expect(fs.existsSync(staleXml)).toBe(false);

      // Fake kotlinc + java that inspects generated ReplayMain.kt and fails on wrong trace state
      const fakeBin = path.join(root, "fake-kt");
      fs.mkdirSync(fakeBin, { recursive: true });
      const compiledMainCopy = path.join(root, "compiled-replay-main.kt");
      fs.writeFileSync(
        path.join(fakeBin, "kotlinc"),
        `#!/bin/sh\nif [ "$1" = "-version" ]; then echo "kotlinc-jvm 2.1.0"; exit 0; fi\nfor arg in "$@"; do case "$arg" in *ReplayMain.kt) cp "$arg" "${compiledMainCopy}" ;; esac; done\nexit 0\n`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(fakeBin, "java"),
        [
          "#!/bin/sh",
          'if [ "$1" = "-version" ]; then echo "openjdk 21"; exit 0; fi',
          `grep -q '_parseJson(line)' "${compiledMainCopy}" || { echo "missing _parseJson" >&2; exit 1; }`,
          `grep -q 'CounterSpec.step(' "${compiledMainCopy}" || { echo "missing step()" >&2; exit 1; }`,
          'if grep -q \'"count":99\' "$VIBESTACK_REPLAY_TRACES"; then echo "step 1: state mismatch Kotlin=State(mode=Ready, count=3) vs Quint=State(mode=Ready, count=99)" >&2; exit 1; fi',
          "exit 0",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBin}${path.delimiter}${prevPath}`;

      const runKtReplay = (expectedCount: number) => {
        const ktTraces = [[
          { state: { mode: "Ready", count: 0 } },
          { event: { type: "increment", delta: 3 }, state: { mode: "Ready", count: expectedCount } },
        ]];
        return kotlinTarget.replay?.({
          root,
          ownerDir,
          owner,
          spec: counterSpec,
          model,
          traces: ktTraces,
          wireRoundtrip: true,
          memory: mem,
        });
      };

      const replayOk = await runKtReplay(3);
      expect(replayOk?.ok, replayOk?.detail).toBe(true);
      expect(replayOk?.summary).toContain("generated Kotlin agrees with Quint");

      const replayBad = await runKtReplay(99);
      expect(replayBad?.ok).toBe(false);
      expect(replayBad?.detail).toContain("state mismatch");

      // User .kt files without Gradle manifest are also compiled via kotlinc
      const standaloneDir = path.join(root, "android-standalone");
      fs.mkdirSync(path.join(standaloneDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(standaloneDir, "src", "User.kt"), "fun hello(): Int = 1\n", "utf8");
      const kotlincLog = path.join(root, "kotlinc-user-args.txt");
      fs.writeFileSync(
        path.join(fakeBin, "kotlinc"),
        `#!/bin/sh\nif [ "$1" = "-version" ]; then echo "kotlinc-jvm 2.1.0"; exit 0; fi\nprintf '%s' "$*" > "${kotlincLog}"\nexit 0\n`,
        { mode: 0o755 },
      );
      const userKtTc = await kotlinTarget.typecheck({
        root,
        ownerDir: standaloneDir,
        dirPrefix: "android-standalone",
        owner: makeKotlinOwner({ dir: "android-standalone" }),
        memory: makeTestMemory(root),
      });
      expect(userKtTc?.ok, userKtTc?.detail).toBe(true);
      expect(fs.readFileSync(kotlincLog, "utf8")).toContain("User.kt");

      await expectCustomTestPass(kotlinTarget, root, ownerDir, "android", makeKotlinOwner({ testCommand: "echo custom-kotlin-ok" }), specs, mem);

      const fp = await kotlinTarget.fingerprint(ownerDir);
      expect(fp.id).toBe("kotlin");
      expect(kotlinTarget.fastStamps?.(root, ownerDir).length).toBeGreaterThan(0);
      expect(kotlinTarget.inputFingerprint?.(ownerDir, "types", "normal")).toBeTruthy();
    } finally {
      process.env.PATH = prevPath;
      if (prevCi !== undefined) process.env.CI = prevCi;
      else delete process.env.CI;
    }
  });
});
