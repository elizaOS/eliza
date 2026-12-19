import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as quintCli from "@informalsystems/quint/dist/src/cliCommands.js";
import * as quintReporting from "@informalsystems/quint/dist/src/cliReporting.js";
import {
  EXPOSURE,
  NativeDeviceError,
  capacitorDepsHash,
  detectNativeMode,
  isLoopbackHost,
  planCapacitorDev,
  planCapacitorRelease,
  planTauriDev,
  planTauriRelease,
  planUniffiDev,
  planUniffiRelease,
  runNativeDevice,
  type NativeCommandStep,
} from "../../device.ts";
import { findUniffiCrateDir } from "../../device-native.ts";
import { planPackage, runPackage } from "../../package.ts";
import { kindOf } from "../../gen/kinds.ts";
import { parseIrJson } from "../../gen/types.ts";
import { readSpecs } from "../../parse.ts";
import { createTempTracker } from "./_helpers.ts";

const temps = createTempTracker();
const makeTempDir = temps.makeTempDir;

afterAll(() => temps.cleanup());

describe("std/kinds/nativeBridge.md", () => {
  it("parses via readSpecs, typechecks, registers all wf rules, and catches violations in Quint", async () => {
    const projectDir = makeTempDir("vs-native-bridge-proj-");
    const specDir = path.join(projectDir, "spec");
    fs.mkdirSync(specDir, { recursive: true });
    fs.writeFileSync(
      path.join(specDir, "index.md"),
      [
        "# App",
        "",
        "## Camera",
        "",
        "### Capture photo",
        "",
        "```quint",
        'import nativeBridge.* from "./kinds/nativeBridge"',
        "type Role = User | Admin",
        "var shots: int",
        "action init = { shots' = 0 }",
        "action capture(by: Role) = all { by == User, shots' = shots + 1 }",
        'pure val takePhoto: NativeCall = { plugin: "Camera", method: "takePhoto", does: "capture", as: "User", platforms: Set(Ios, Android), permissions: Set(Camera), machine: reflected }',
        "```",
        "",
      ].join("\n"),
      "utf8",
    );

    const specs = readSpecs(projectDir);
    const machineSpec = specs.find((spec) => spec.name === "machine");
    const bridgeSpec = specs.find((spec) => spec.name === "kinds__nativeBridge");
    expect(machineSpec).toBeDefined();
    expect(bridgeSpec).toBeDefined();

    const workDir = makeTempDir("vs-native-bridge-qnt-");
    fs.writeFileSync(path.join(workDir, `${machineSpec!.name}.qnt`), machineSpec!.qnt, "utf8");
    fs.writeFileSync(path.join(workDir, `${bridgeSpec!.name}.qnt`), bridgeSpec!.qnt, "utf8");

    const bridgeInput = path.join(workDir, `${bridgeSpec!.name}.qnt`);
    const loaded = await quintCli.load({ input: bridgeInput, verbosity: 0 });
    const parsed = await loaded.asyncChain(quintCli.parse);
    const typed = await parsed.asyncChain(quintCli.typecheck);
    expect(typed.isRight()).toBe(true);

    const ir = parseIrJson(quintReporting.outputJson(typed.unwrap()));
    const kind = kindOf(bridgeSpec!, ir);
    expect(kind.types).toEqual(["NativeCall"]);
    expect(kind.rules.map((rule) => rule.name)).toEqual([
      "wfDrives",
      "wfSenderAdmitted",
      "wfPlatformsNonEmpty",
      "wfAllDistinct",
    ]);

    const harness = [
      "module native_bridge_check {",
      '  import machine.* from "./machine"',
      '  import kinds__nativeBridge.* from "./kinds__nativeBridge"',
      '  pure val ref: MachineRef = { spec: "app", steps: Set("capture", "unlock"), senders: Set("User", "Admin"), admits: Set(("capture", "User"), ("unlock", "Admin")) }',
      '  pure val validMut: NativeCall = { plugin: "Camera", method: "takePhoto", does: "capture", as: "User", platforms: Set(Ios, Android), permissions: Set(Camera), machine: ref }',
      '  pure val validRead: NativeCall = { plugin: "Device", method: "getInfo", does: "", as: "", platforms: Set(Ios, Android, Web), permissions: Set(None), machine: ref }',
      '  pure val badDoes: NativeCall = { plugin: "Camera", method: "bogus", does: "missingStep", as: "User", platforms: Set(Ios), permissions: Set(Camera), machine: ref }',
      '  pure val badSender: NativeCall = { plugin: "Biometrics", method: "auth", does: "unlock", as: "User", platforms: Set(Ios), permissions: Set(Biometrics), machine: ref }',
      '  pure val badReadSender: NativeCall = { plugin: "Device", method: "battery", does: "", as: "User", platforms: Set(Ios), permissions: Set(None), machine: ref }',
      '  pure val badPlatforms: NativeCall = { plugin: "Keychain", method: "read", does: "unlock", as: "Admin", platforms: Set(), permissions: Set(Keychain), machine: ref }',
      '  pure val dupCall: NativeCall = { plugin: "Camera", method: "takePhoto", does: "unlock", as: "Admin", platforms: Set(Desktop), permissions: Set(Filesystem), machine: ref }',
      "  run validRulesTest = all {",
      "    assert(wfDrives(validMut) == Set()),",
      "    assert(wfSenderAdmitted(validMut) == Set()),",
      "    assert(wfPlatformsNonEmpty(validMut) == Set()),",
      "    assert(wfDrives(validRead) == Set()),",
      "    assert(wfSenderAdmitted(validRead) == Set()),",
      "    assert(wfPlatformsNonEmpty(validRead) == Set()),",
      "    assert(wfAllDistinct([validMut, validRead]) == Set()),",
      "  }",
      "  run invalidRulesTest = all {",
      '    assert(wfDrives(badDoes) == Set("missingStep")),',
      '    assert(wfSenderAdmitted(badSender) == Set(("unlock", "User"))),',
      '    assert(wfSenderAdmitted(badReadSender) == Set(("", "User"))),',
      '    assert(wfPlatformsNonEmpty(badPlatforms) == Set(("Keychain", "read"))),',
      '    assert(wfAllDistinct([validMut, dupCall]) == Set(("Camera", "takePhoto"))),',
      "  }",
      "}",
      "",
    ].join("\n");
    const harnessFile = path.join(workDir, "native_bridge_check.qnt");
    fs.writeFileSync(harnessFile, harness, "utf8");

    const harnessLoaded = await quintCli.load({
      input: harnessFile,
      main: "native_bridge_check",
      maxSamples: 1,
      verbosity: 0,
    });
    const harnessParsed = await harnessLoaded.asyncChain(quintCli.parse);
    const harnessTyped = await harnessParsed.asyncChain(quintCli.typecheck);
    expect(harnessTyped.isRight()).toBe(true);
    const tested = await harnessTyped.asyncChain(quintCli.runTests);
    expect(tested.isRight()).toBe(true);
    if (tested.isRight()) {
      expect(tested.value.failed).toEqual([]);
      expect(tested.value.passed.sort()).toEqual(["invalidRulesTest", "validRulesTest"]);
    }
  });
});

describe("detectNativeMode", () => {
  it.concurrent("detects Capacitor (.ts, .js, .json), Tauri, UniFFI (uniffi.toml and .udl), and web", () => {
    for (const file of ["capacitor.config.ts", "capacitor.config.js", "capacitor.config.json"]) {
      const dir = makeTempDir("vs-cap-detect-");
      fs.writeFileSync(path.join(dir, file), "{}\n", "utf8");
      expect(detectNativeMode(dir)).toBe("capacitor");
    }

    const tauriDir = makeTempDir("vs-tauri-detect-");
    fs.mkdirSync(path.join(tauriDir, "src-tauri"), { recursive: true });
    fs.writeFileSync(path.join(tauriDir, "src-tauri", "tauri.conf.json"), "{}\n", "utf8");
    expect(detectNativeMode(tauriDir)).toBe("tauri");

    const uniffiTomlDir = makeTempDir("vs-uniffi-toml-");
    fs.writeFileSync(path.join(uniffiTomlDir, "uniffi.toml"), "[bindings.swift]\n", "utf8");
    expect(detectNativeMode(uniffiTomlDir)).toBe("uniffi");

    const uniffiUdlDir = makeTempDir("vs-uniffi-udl-");
    fs.mkdirSync(path.join(uniffiUdlDir, "crates", "core", "src"), { recursive: true });
    fs.writeFileSync(path.join(uniffiUdlDir, "crates", "core", "src", "core.udl"), "namespace core {};\n", "utf8");
    expect(detectNativeMode(uniffiUdlDir)).toBe("uniffi");

    const webDir = makeTempDir("vs-web-detect-");
    fs.writeFileSync(path.join(webDir, "package.json"), '{"name":"web"}\n', "utf8");
    expect(detectNativeMode(webDir)).toBe("web");
  });
});

describe("planCapacitorDev and runNativeDevice (Capacitor)", () => {
  function setupCapApp(deps: Record<string, string> = { "@capacitor/core": "7.0.0" }) {
    const dir = makeTempDir("vs-cap-app-");
    const trackedJson = JSON.stringify({ appId: "dev.vibestack.demo", appName: "Demo", webDir: "dist" }, null, 2);
    const configPath = path.join(dir, "capacitor.config.json");
    fs.writeFileSync(configPath, `${trackedJson}\n`, "utf8");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `${JSON.stringify({ name: "demo", dependencies: deps }, null, 2)}\n`,
      "utf8",
    );
    return { dir, configPath, trackedJson: `${trackedJson}\n` };
  }

  it("identifies loopback hosts accurately", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.42")).toBe(false);
  });

  it("refuses non-loopback host or serverUrl without allowExposure, and warns when acknowledged", () => {
    const { dir } = setupCapApp();

    expect(() =>
      planCapacitorDev({
        appDir: dir,
        platform: "android",
        serverUrl: "http://192.168.1.10:5173",
      }),
    ).toThrowError(NativeDeviceError);

    try {
      planCapacitorDev({
        appDir: dir,
        platform: "android",
        serverUrl: "http://127.0.0.1:5173",
        host: "0.0.0.0",
      });
      expect.unreachable("should refuse 0.0.0.0 without allowExposure");
    } catch (error) {
      expect(error).toBeInstanceOf(NativeDeviceError);
      expect((error as NativeDeviceError).code).toBe("EXPOSURE_REFUSED");
    }

    const allowed = planCapacitorDev({
      appDir: dir,
      platform: "android",
      serverUrl: "http://192.168.1.10:5173",
      allowExposure: true,
    });
    expect(allowed.warning).toBe(EXPOSURE);
    expect(allowed.steps.every((step) => step.shell === false)).toBe(true);
  });

  it("uses cap sync on first run or plugin dep change, cap copy when unchanged, never mutates capacitor.config.json, and cleans ephemeral config", async () => {
    const { dir, configPath, trackedJson } = setupCapApp({
      "@capacitor/core": "7.0.0",
      "@capacitor/camera": "7.0.0",
    });

    const firstSteps: NativeCommandStep[] = [];
    let ephemeralSeenDuringRun = false;
    let ephemeralParsed: Record<string, unknown> | undefined;

    const firstRun = await runNativeDevice({
      appDir: dir,
      mode: "capacitor",
      platform: "android",
      serverUrl: "http://127.0.0.1:5173",
      target: "emulator-5554",
      executor: (step) => {
        firstSteps.push(step);
        const cfgPath = step.env?.VIBESTACK_CAP_DEV_CONFIG;
        if (cfgPath && fs.existsSync(cfgPath)) {
          ephemeralSeenDuringRun = true;
          ephemeralParsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
        }
        return Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(ephemeralSeenDuringRun).toBe(true);
    expect(ephemeralParsed?.server).toEqual({ url: "http://127.0.0.1:5173", cleartext: true });
    expect(firstRun.cleanedEphemeralConfig).toBe(true);
    expect(fs.existsSync(firstRun.plan.ephemeralConfigPath!)).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(trackedJson);
    expect(firstSteps.map((s) => [s.command, ...s.args])).toEqual([
      ["cap", "sync", "android"],
      ["cap", "run", "android", "--no-sync", "--target", "emulator-5554"],
    ]);
    expect(firstSteps[0]?.env?.VIBESTACK_CAP_DEV_URL).toBe("http://127.0.0.1:5173");
    expect(firstSteps.every((s) => s.shell === false)).toBe(true);

    const secondPlan = planCapacitorDev({
      appDir: dir,
      platform: "android",
      serverUrl: "http://127.0.0.1:5173",
    });
    expect(secondPlan.steps[0]?.args).toEqual(["copy", "android"]);

    const hashBefore = capacitorDepsHash(dir);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `${JSON.stringify({ name: "demo", dependencies: { "@capacitor/core": "7.0.0", "@capacitor/camera": "7.0.0", "@capacitor/haptics": "7.0.0" } }, null, 2)}\n`,
      "utf8",
    );
    expect(capacitorDepsHash(dir)).not.toBe(hashBefore);

    const thirdPlan = planCapacitorDev({
      appDir: dir,
      platform: "android",
      serverUrl: "http://127.0.0.1:5173",
    });
    expect(thirdPlan.steps[0]?.args).toEqual(["sync", "android"]);
  });

  it("cleans up ephemeral dev config even when a Capacitor command fails", async () => {
    const { dir, configPath, trackedJson } = setupCapApp();
    let capturedEphemeralPath = "";

    await expect(
      runNativeDevice({
        appDir: dir,
        mode: "capacitor",
        platform: "android",
        serverUrl: "http://127.0.0.1:5173",
        executor: (step) => {
          capturedEphemeralPath = step.env?.VIBESTACK_CAP_DEV_CONFIG ?? "";
          return Promise.resolve({ ok: false, exitCode: 1, stdout: "", stderr: "boom" });
        },
      }),
    ).rejects.toMatchObject({ code: "COMMAND_FAILED" });

    expect(capturedEphemeralPath).not.toBe("");
    expect(fs.existsSync(capturedEphemeralPath)).toBe(false);
    expect(fs.readFileSync(configPath, "utf8")).toBe(trackedJson);
  });

  it("refuses Capacitor --ios on non-macOS", () => {
    const { dir } = setupCapApp();
    expect(() =>
      planCapacitorDev({
        appDir: dir,
        platform: "ios",
        serverUrl: "http://127.0.0.1:5173",
        runtimePlatform: "linux",
      }),
    ).toThrowError(NativeDeviceError);
  });
});

describe("planTauriDev and planUniffiDev", () => {
  it.concurrent("plans Tauri desktop, iOS (macOS-only), and Android with adb reverse and shell: false", () => {
    const dir = makeTempDir("vs-tauri-plan-");
    fs.mkdirSync(path.join(dir, "src-tauri"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src-tauri", "tauri.conf.json"), "{}\n", "utf8");

    const desktop = planTauriDev({ appDir: dir });
    expect(desktop.steps).toEqual([
      { label: "tauri dev (desktop)", command: "cargo", args: ["tauri", "dev"], cwd: dir, shell: false },
    ]);

    expect(() =>
      planTauriDev({ appDir: dir, platform: "ios", runtimePlatform: "linux" }),
    ).toThrowError(NativeDeviceError);
    try {
      planTauriDev({ appDir: dir, platform: "ios", runtimePlatform: "linux" });
    } catch (error) {
      expect((error as NativeDeviceError).code).toBe("UNSUPPORTED_OS");
    }

    const ios = planTauriDev({ appDir: dir, platform: "ios", target: "iPhone 16", runtimePlatform: "darwin" });
    expect(ios.steps).toEqual([
      { label: "tauri ios dev", command: "cargo", args: ["tauri", "ios", "dev", "iPhone 16"], cwd: dir, shell: false },
    ]);

    const android = planTauriDev({
      appDir: dir,
      platform: "android",
      target: "emulator-5554",
      ports: [5173, 8787],
      runtimePlatform: "linux",
    });
    expect(android.steps.map((s) => [s.command, ...s.args])).toEqual([
      ["adb", "-s", "emulator-5554", "reverse", "tcp:5173", "tcp:5173"],
      ["adb", "-s", "emulator-5554", "reverse", "tcp:8787", "tcp:8787"],
      ["cargo", "tauri", "android", "dev", "emulator-5554"],
    ]);
    expect(android.steps.every((s) => s.shell === false)).toBe(true);
  });

  it("plans UniFFI iOS (macOS-only) and Android pipelines with exact arg arrays and shell: false", () => {
    const prevCargoTarget = process.env.CARGO_TARGET_DIR;
    delete process.env.CARGO_TARGET_DIR;
    try {
      const dir = makeTempDir("vs-uniffi-plan-");
      const crateDir = path.join(dir, "crates", "core");
      fs.mkdirSync(path.join(crateDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(crateDir, "Cargo.toml"), '[package]\nname = "my-core"\n', "utf8");
      fs.writeFileSync(path.join(crateDir, "src", "core.udl"), "namespace my_core {};\n", "utf8");

      try {
        planUniffiDev({ appDir: dir, platform: "ios", runtimePlatform: "linux" });
        expect.unreachable("should refuse UniFFI iOS on Linux");
      } catch (error) {
        expect(error).toBeInstanceOf(NativeDeviceError);
        expect((error as NativeDeviceError).code).toBe("UNSUPPORTED_OS");
      }

      const ios = planUniffiDev({
        appDir: dir,
        platform: "ios",
        target: "SIM-UDID-123",
        scheme: "MyApp",
        bundleId: "dev.vibestack.myapp",
        runtimePlatform: "darwin",
      });
      expect(ios.steps.map((s) => [s.command, ...s.args])).toEqual([
        ["cargo", "build", "--target", "aarch64-apple-ios-sim"],
        [
          "cargo",
          "run",
          "--bin",
          "uniffi-bindgen",
          "--",
          "generate",
          "--library",
          path.join("target", "aarch64-apple-ios-sim", "debug", "libmy_core.a"),
          "--language",
          "swift",
          "--out-dir",
          path.join(dir, "ios", "Generated"),
        ],
        [
          "xcodebuild",
          "-scheme",
          "MyApp",
          "-destination",
          "platform=iOS Simulator,id=SIM-UDID-123",
          "-derivedDataPath",
          path.join(".cache", "ios-build"),
          "build",
        ],
        [
          "xcrun",
          "simctl",
          "install",
          "SIM-UDID-123",
          path.join(dir, "ios", ".cache", "ios-build", "Build", "Products", "Debug-iphonesimulator", "MyApp.app"),
        ],
        ["xcrun", "simctl", "launch", "SIM-UDID-123", "dev.vibestack.myapp"],
      ]);
      expect(ios.steps.every((s) => s.shell === false)).toBe(true);

      const android = planUniffiDev({
        appDir: dir,
        platform: "android",
        target: "emulator-5554",
        androidActivity: "dev.vibestack.myapp/.MainActivity",
        runtimePlatform: "linux",
      });
      expect(android.steps.map((s) => [s.command, ...s.args])).toEqual([
        [
          "cargo",
          "ndk",
          "-t",
          "arm64-v8a",
          "-t",
          "x86_64",
          "-o",
          path.join(dir, "android", "app", "src", "main", "jniLibs"),
          "build",
        ],
        [
          "cargo",
          "run",
          "--bin",
          "uniffi-bindgen",
          "--",
          "generate",
          "--library",
          path.join(dir, "android", "app", "src", "main", "jniLibs", "arm64-v8a", "libmy_core.so"),
          "--language",
          "kotlin",
          "--out-dir",
          path.join(dir, "android", "app", "src", "main", "java", "generated"),
        ],
        ["./gradlew", ":app:installDebug"],
        ["adb", "-s", "emulator-5554", "shell", "am", "start", "-n", "dev.vibestack.myapp/.MainActivity"],
      ]);
      expect(android.steps.every((s) => s.shell === false)).toBe(true);
    } finally {
      if (prevCargoTarget === undefined) delete process.env.CARGO_TARGET_DIR;
      else process.env.CARGO_TARGET_DIR = prevCargoTarget;
    }
  });

  it.concurrent("plans production release builds for Capacitor, Tauri, and UniFFI (XCFramework / AAR)", () => {
    const capDir = makeTempDir("vs-cap-rel-");
    fs.writeFileSync(path.join(capDir, "capacitor.config.ts"), "export default { appId: 'dev.vs.app' };\n");
    const capPlan = planCapacitorRelease({ appDir: capDir, platform: "android", runtimePlatform: "linux" });
    expect(capPlan.steps).toHaveLength(1);
    expect(capPlan.steps[0]?.args).toEqual(["sync", "android"]);
    expect(capPlan.steps[0]?.env?.NODE_ENV).toBe("production");

    const tauriDir = makeTempDir("vs-tauri-rel-");
    fs.mkdirSync(path.join(tauriDir, "src-tauri"), { recursive: true });
    fs.writeFileSync(path.join(tauriDir, "src-tauri", "tauri.conf.json"), "{}\n");
    const tauriPlan = planTauriRelease({ appDir: tauriDir, runtimePlatform: "linux" });
    expect(tauriPlan.steps[0]?.args).toEqual(["tauri", "build"]);

    const uniffiDir = makeTempDir("vs-uniffi-rel-");
    fs.mkdirSync(path.join(uniffiDir, "crates", "core", "src"), { recursive: true });
    fs.mkdirSync(path.join(uniffiDir, "ios"), { recursive: true });
    fs.mkdirSync(path.join(uniffiDir, "android", "app"), { recursive: true });
    fs.writeFileSync(
      path.join(uniffiDir, "crates", "core", "Cargo.toml"),
      '[package]\nname = "rel-core"\n[dependencies]\nuniffi = "0.28"\n',
    );
    fs.writeFileSync(path.join(uniffiDir, "crates", "core", "src", "core.udl"), "namespace core {};\n");
    const iosRel = planUniffiRelease({ appDir: uniffiDir, platform: "ios", runtimePlatform: "darwin" });
    expect(iosRel.steps.map((s) => s.label)).toEqual([
      "cargo build --release (ios)",
      "uniffi-bindgen (swift release)",
      "xcodebuild -create-xcframework",
    ]);
    const androidRel = planUniffiRelease({ appDir: uniffiDir, platform: "android", runtimePlatform: "linux" });
    expect(androidRel.steps.map((s) => s.label)).toEqual([
      "cargo ndk build --release (android)",
      "uniffi-bindgen (kotlin release)",
      "gradlew assembleRelease",
    ]);
  });

  it("resolves workspace-root uniffi.toml to crates/core with --features uniffi and honors CARGO_TARGET_DIR, Anchor workspace root, Swift/Kotlin, and pnpm exec cap sync in package.ts", async () => {
    const wsDir = makeTempDir("vs-uniffi-ws-");
    fs.writeFileSync(path.join(wsDir, "uniffi.toml"), '[bindings.swift]\nmodule_name = "DemoCore"\n', "utf8");
    fs.writeFileSync(path.join(wsDir, "Cargo.toml"), '[workspace]\nmembers = ["crates/core"]\n', "utf8");
    const coreDir = path.join(wsDir, "crates", "core");
    fs.mkdirSync(path.join(coreDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(coreDir, "Cargo.toml"),
      [
        "[package]",
        'name = "demo-core"',
        'version = "0.1.0"',
        "[features]",
        'uniffi = ["dep:uniffi"]',
        "[dependencies]",
        'uniffi = { version = "0.29", optional = true }',
        "",
      ].join("\n"),
      "utf8",
    );

    expect(findUniffiCrateDir(wsDir)).toBe(coreDir);
    const prevTarget = process.env.CARGO_TARGET_DIR;
    const customTarget = makeTempDir("vs-cargo-target-");
    try {
      delete process.env.CARGO_TARGET_DIR;
      const iosPlan = planUniffiDev({ appDir: wsDir, platform: "ios", runtimePlatform: "darwin" });
      expect(iosPlan.steps[0]?.args).toEqual(["build", "--features", "uniffi", "--target", "aarch64-apple-ios-sim"]);
      expect(iosPlan.steps[1]?.args).toContain(path.join("..", "..", "target", "aarch64-apple-ios-sim", "debug", "libdemo_core.a"));
      const androidPlan = planUniffiDev({ appDir: wsDir, platform: "android", runtimePlatform: "linux" });
      expect(androidPlan.steps[0]?.args).toContain("--features");
      expect(androidPlan.steps[0]?.args).toContain("uniffi");

      process.env.CARGO_TARGET_DIR = customTarget;
      const customIosDev = planUniffiDev({ appDir: wsDir, platform: "ios", runtimePlatform: "darwin" });
      expect(customIosDev.steps[1]?.args).toContain(path.join(customTarget, "aarch64-apple-ios-sim", "debug", "libdemo_core.a"));
      const customIosRel = planUniffiRelease({ appDir: wsDir, platform: "ios", runtimePlatform: "darwin" });
      expect(customIosRel.steps[1]?.args).toContain(path.join(customTarget, "aarch64-apple-ios", "release", "libdemo_core.a"));
      expect(customIosRel.steps[2]?.args).toContain(path.join(customTarget, "aarch64-apple-ios", "release", "libdemo_core.a"));
      expect(customIosRel.steps[2]?.args).toContain(path.join(customTarget, "aarch64-apple-ios-sim", "release", "libdemo_core.a"));

      const capDir = makeTempDir("vs-pkg-cap-");
      fs.writeFileSync(path.join(capDir, "capacitor.config.ts"), "export default {};\n", "utf8");
      const capSteps = planPackage(capDir);
      expect(capSteps[0]?.command).toBe("pnpm");
      expect(capSteps[0]?.args).toEqual(["exec", "cap", "sync"]);

      const solWs = makeTempDir("vs-pkg-solana-ws-");
      fs.writeFileSync(path.join(solWs, "Anchor.toml"), "[programs.localnet]\n", "utf8");
      fs.writeFileSync(
        path.join(solWs, "vibestack.json"),
        JSON.stringify({ spec: { owners: { vault: { dir: "programs/vault", lang: "solana" }, ios: { dir: "ios", lang: "swift" }, android: { dir: "android", lang: "kotlin" } } } }),
        "utf8",
      );
      fs.mkdirSync(path.join(solWs, "programs", "vault"), { recursive: true });
      fs.writeFileSync(path.join(solWs, "programs", "vault", "Cargo.toml"), '[package]\nname = "vault"\n', "utf8");
      fs.mkdirSync(path.join(solWs, "ios"), { recursive: true });
      fs.writeFileSync(path.join(solWs, "ios", "Package.swift"), "// swift-tools-version: 6.0\n", "utf8");
      fs.mkdirSync(path.join(solWs, "android"), { recursive: true });
      fs.writeFileSync(path.join(solWs, "android", "build.gradle.kts"), "plugins {}\n", "utf8");

      const wsSteps = planPackage(solWs, { hasBin: (b) => b === "anchor" });
      const anchorStep = wsSteps.find((s) => s.target === "solana");
      expect(anchorStep?.command).toBe("anchor");
      expect(anchorStep?.cwd).toBe(solWs);
      expect(anchorStep?.expectedArtifacts?.some((a) => a.startsWith(customTarget.replaceAll(path.sep, "/")))).toBe(true);
      expect(wsSteps.some((s) => s.target === "swift" && s.label === "swift build -c release")).toBe(true);
      expect(wsSteps.some((s) => s.target === "kotlin" && s.label === "gradle assemble")).toBe(true);

      const uniffiSteps = planPackage(wsDir);
      const uniffiStep = uniffiSteps.find((s) => s.target === "uniffi");
      expect(uniffiStep?.args).toEqual(["build", "--release", "--features", "uniffi"]);
      expect(uniffiStep?.expectedArtifacts?.[0]).toBe(`${customTarget.replaceAll(path.sep, "/")}/release/lib*`);

      fs.mkdirSync(path.join(customTarget, "release"), { recursive: true });
      fs.writeFileSync(path.join(customTarget, "release", "libdemo_core.a"), "stub", "utf8");
      const ran = await runPackage(wsDir, {
        runCommand: () => Promise.resolve({ ok: true, exitCode: 0, output: "ok" }),
      });
      expect(ran.ok).toBe(true);
      expect(ran.steps[0]?.artifacts[0]).toContain("libdemo_core.a");
    } finally {
      if (prevTarget === undefined) delete process.env.CARGO_TARGET_DIR;
      else process.env.CARGO_TARGET_DIR = prevTarget;
    }
  });
});
