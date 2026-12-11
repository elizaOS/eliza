import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkTargetToolchains, doctor, projectNeedsChromium } from "../../doctor.ts";
import {
  allCodeExtensions,
  allIgnoreDirs,
  allTargets,
  getTarget,
  pythonTarget,
  requireTarget,
  rustTarget,
  solanaTarget,
  solidityTarget,
  tsTarget,
  vibelangTarget,
} from "../index.ts";
import { initProject, upgradeProject } from "../../upgrade.ts";

const tempDirs: string[] = [];
const VIBESTACK_PKG_DIR = path.resolve(import.meta.dirname, "../../..");
const SPEC_CLI = path.join(VIBESTACK_PKG_DIR, "vibestack", "spec.ts");

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function runSpecCli(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [SPEC_CLI, ...args], { cwd, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
      resolve({ code, stdout, stderr });
    });
  });
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("targets/index.ts registry", () => {
  it("registers and exports all 6 built-in targets", () => {
    const ids = allTargets().map((t) => t.id).sort();
    expect(ids).toEqual(["python", "rust", "solana", "solidity", "ts", "vibelang"]);

    expect(getTarget("vibelang")).toBe(vibelangTarget);
    expect(getTarget("ts")).toBe(tsTarget);
    expect(getTarget("rust")).toBe(rustTarget);
    expect(getTarget("python")).toBe(pythonTarget);
    expect(getTarget("solidity")).toBe(solidityTarget);
    expect(getTarget("solana")).toBe(solanaTarget);

    expect(requireTarget("solidity").mode).toBe("contract-conformance");
    expect(requireTarget("solana").mode).toBe("contract-conformance");
    expect(() => requireTarget("specs-only")).toThrow(/unsupported Vibestack target language/);
  });

  it("aggregates code extensions and ignore dirs from registered targets", () => {
    const exts = allCodeExtensions();
    for (const ext of [".ts", ".vibe", ".rs", ".py", ".sol", ".swift", ".kt"]) {
      expect(exts.has(ext)).toBe(true);
    }

    const ignored = allIgnoreDirs();
    for (const dir of ["out", "cache", "broadcast", "lib", "target", ".anchor", "test-ledger", ".venv"]) {
      expect(ignored.has(dir)).toBe(true);
    }
  });
});

describe("vibestack device CLI (spec.ts)", () => {
  it("prints usage with --help", async () => {
    const dir = makeTempDir("vs-device-help-");
    const res = await runSpecCli(["device", "--help"], dir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("usage: vibestack device");
    expect(res.stdout).toContain("--capacitor");
    expect(res.stdout).toContain("--allow-exposure");
  });

  it("validates mutually exclusive and malformed flags in --json mode", async () => {
    const dir = makeTempDir("vs-device-flags-");

    const bothPlatforms = await runSpecCli(["device", "--ios", "--android", "--json"], dir);
    expect(bothPlatforms.code).toBe(2);
    expect(JSON.parse(bothPlatforms.stdout)).toMatchObject({ ok: false, code: "INVALID_OPTION" });

    const badPort = await runSpecCli(["device", "--port", "99999", "--json"], dir);
    expect(badPort.code).toBe(2);
    expect(JSON.parse(badPort.stdout)).toMatchObject({ ok: false, code: "INVALID_OPTION" });

    const unknown = await runSpecCli(["device", "--bogus", "--json"], dir);
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.stdout)).toMatchObject({ ok: false, code: "INVALID_OPTION" });
  });

  it("returns UNSUPPORTED_MODE on a directory with no native app config", async () => {
    const dir = makeTempDir("vs-device-web-");
    const res = await runSpecCli(["device", "--json"], dir);
    expect(res.code).toBe(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: false, code: "UNSUPPORTED_MODE" });
  });

  it("enforces Capacitor config presence and non-loopback exposure guardrails", async () => {
    const missingDir = makeTempDir("vs-device-nocap-");
    const missingRes = await runSpecCli(["device", "--capacitor", "--android", "--json"], missingDir);
    expect(missingRes.code).toBe(2);
    expect(JSON.parse(missingRes.stdout)).toMatchObject({ ok: false, code: "NO_CONFIG" });

    const capDir = makeTempDir("vs-device-cap-");
    writeJson(path.join(capDir, "capacitor.config.json"), { appId: "dev.vibestack.demo", webDir: "dist" });
    const exposedRes = await runSpecCli(
      ["device", "--capacitor", "--android", "--host", "192.168.1.42", "--port", "5173", "--json"],
      capDir,
    );
    expect(exposedRes.code).toBe(2);
    expect(JSON.parse(exposedRes.stdout)).toMatchObject({ ok: false, code: "EXPOSURE_REFUSED" });
  });
});

describe("doctor Chromium skipping and polyglot target toolchains", () => {
  it("detects whether a project needs Chromium based on active owners", () => {
    const rustDir = makeTempDir("vs-doc-rust-");
    fs.writeFileSync(path.join(rustDir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    expect(projectNeedsChromium(rustDir)).toBe(false);

    const pythonDir = makeTempDir("vs-doc-py-");
    writeJson(path.join(pythonDir, "vibestack.json"), { defaults: { lang: "python" } });
    expect(projectNeedsChromium(pythonDir)).toBe(false);

    const solidityDir = makeTempDir("vs-doc-sol-");
    writeJson(path.join(solidityDir, "vibestack.json"), {
      spec: { owners: { vault: { dir: "contracts", lang: "solidity" } } },
    });
    expect(projectNeedsChromium(solidityDir)).toBe(false);

    const solanaDir = makeTempDir("vs-doc-solana-");
    fs.writeFileSync(path.join(solanaDir, "Anchor.toml"), '[toolchain]\nanchor_version = "0.30.1"\n', "utf8");
    expect(projectNeedsChromium(solanaDir)).toBe(false);

    const specsOnlyDir = makeTempDir("vs-doc-specs-");
    writeJson(path.join(specsOnlyDir, "vibestack.json"), { mode: "specs-only" });
    expect(projectNeedsChromium(specsOnlyDir)).toBe(false);

    const hybridDir = makeTempDir("vs-doc-hybrid-");
    writeJson(path.join(hybridDir, "vibestack.json"), {
      spec: {
        owners: {
          api: { dir: "apps/api", lang: "rust" },
          web: { dir: "apps/web", lang: "ts" },
        },
      },
    });
    expect(projectNeedsChromium(hybridDir)).toBe(true);

    const webDir = makeTempDir("vs-doc-web-");
    writeJson(path.join(webDir, "package.json"), { name: "web-app", type: "module" });
    expect(projectNeedsChromium(webDir)).toBe(true);
  });

  it("omits Chromium check from doctor() on pure Rust, Python, and Solidity repos", async () => {
    const rustDir = makeTempDir("vs-doctor-run-rust-");
    writeJson(path.join(rustDir, "vibestack.json"), { defaults: { lang: "rust" } });
    const rustReport = await doctor(rustDir);
    expect(rustReport.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(rustReport.checks.some((c) => c.name === "cargo")).toBe(true);
    expect(rustReport.checks.some((c) => c.name === "rustc")).toBe(true);

    const solDir = makeTempDir("vs-doctor-run-sol-");
    writeJson(path.join(solDir, "vibestack.json"), {
      spec: { owners: { protocol: { dir: "contracts", lang: "solidity" } } },
    });
    const solReport = await doctor(solDir);
    expect(solReport.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(solReport.checks.some((c) => c.name === "forge")).toBe(true);
    expect(solReport.checks.some((c) => c.name === "halmos")).toBe(true);
  });

  it("checks Rust, Python, Solidity, Solana, Swift, and Kotlin toolchains accurately", async () => {
    const makeMockOptions = (present: Record<string, string>, ci = false) => ({
      ci,
      findBinary: (name: string) => (name in present ? `/mock/bin/${name}` : undefined),
      readVersion: (bin: string) => Promise.resolve(present[path.basename(bin)]),
    });

    const rustDir = makeTempDir("vs-tc-rust-");
    writeJson(path.join(rustDir, "vibestack.json"), { defaults: { lang: "rust" } });
    const rustOk = await checkTargetToolchains(rustDir, makeMockOptions({ cargo: "cargo 1.85.0", rustc: "rustc 1.85.0" }));
    expect(rustOk.map((c) => [c.name, c.status])).toEqual([["cargo", "ok"], ["rustc", "ok"]]);
    const rustMissing = await checkTargetToolchains(rustDir, makeMockOptions({}));
    expect(rustMissing.map((c) => [c.name, c.status])).toEqual([["cargo", "fail"], ["rustc", "fail"]]);

    const pyDir = makeTempDir("vs-tc-py-");
    writeJson(path.join(pyDir, "vibestack.json"), { defaults: { lang: "python" } });
    const pyWithUv = await checkTargetToolchains(pyDir, makeMockOptions({ uv: "uv 0.6.0" }));
    expect(pyWithUv.map((c) => [c.name, c.status])).toEqual([
      ["uv", "ok"],
      ["python3", "warn"],
      ["ruff", "warn"],
      ["pyright", "warn"],
    ]);
    const pyNone = await checkTargetToolchains(pyDir, makeMockOptions({}));
    expect(pyNone.find((c) => c.name === "python3")?.status).toBe("fail");

    const solDir = makeTempDir("vs-tc-sol-");
    writeJson(path.join(solDir, "vibestack.json"), {
      spec: { owners: { vault: { dir: "contracts", lang: "solidity", verify: "halmos" } } },
    });
    const solLocal = await checkTargetToolchains(solDir, makeMockOptions({ forge: "forge 1.0.0" }, false));
    expect(solLocal.map((c) => [c.name, c.status])).toEqual([["forge", "ok"], ["halmos", "warn"]]);
    const solCi = await checkTargetToolchains(solDir, makeMockOptions({ forge: "forge 1.0.0" }, true));
    expect(solCi.map((c) => [c.name, c.status])).toEqual([["forge", "ok"], ["halmos", "fail"]]);

    const solanaDir = makeTempDir("vs-tc-solana-");
    writeJson(path.join(solanaDir, "vibestack.json"), {
      spec: {
        owners: {
          core: { dir: "crates/core", lang: "rust" },
          program: { dir: "programs/vault", lang: "solana" },
        },
      },
    });
    const solanaChecks = await checkTargetToolchains(solanaDir, makeMockOptions({ cargo: "cargo 1.85.0", rustc: "rustc 1.85.0" }));
    expect(solanaChecks.filter((c) => c.name === "cargo")).toHaveLength(1);
    expect(solanaChecks.find((c) => c.name === "anchor")?.status).toBe("warn");

    const nativeDir = makeTempDir("vs-tc-native-");
    fs.mkdirSync(path.join(nativeDir, "android"), { recursive: true });
    fs.writeFileSync(path.join(nativeDir, "android", "gradlew"), "#!/bin/sh\n", "utf8");
    writeJson(path.join(nativeDir, "vibestack.json"), {
      spec: {
        owners: {
          ios: { dir: "ios", lang: "swift" },
          android: { dir: "android", lang: "kotlin" },
        },
      },
    });
    const nativeChecks = await checkTargetToolchains(nativeDir, makeMockOptions({ swift: "swift 6.1", gradlew: "Gradle 8.12" }));
    expect(nativeChecks.map((c) => [c.name, c.status])).toEqual([["swift", "ok"], ["gradle", "ok"]]);
    const swiftMissing = await checkTargetToolchains(nativeDir, makeMockOptions({}));
    expect(swiftMissing.find((c) => c.name === "swift")?.status).toBe("fail");
  });
});

describe("initProject and upgradeProject on non-Node / polyglot repos", () => {
  it("initializes pure Rust, Python, Solidity, and Solana repos without creating package.json or forcing VibeLang", () => {
    const cases: { name: string; manifest: string; content: string; expectedLang: string }[] = [
      { name: "rust", manifest: "Cargo.toml", content: '[package]\nname = "demo"\nversion = "0.1.0"\n', expectedLang: "rust" },
      { name: "python", manifest: "pyproject.toml", content: '[project]\nname = "demo"\nversion = "0.1.0"\n', expectedLang: "python" },
      { name: "solidity", manifest: "foundry.toml", content: '[profile.default]\nsrc = "src"\n', expectedLang: "solidity" },
      { name: "solana", manifest: "Anchor.toml", content: '[toolchain]\nanchor_version = "0.30.1"\n', expectedLang: "solana" },
    ];

    for (const tc of cases) {
      const dir = makeTempDir(`vs-init-${tc.name}-`);
      fs.writeFileSync(path.join(dir, tc.manifest), tc.content, "utf8");

      const first = initProject(dir, { yes: true, warn: () => {} });
      expect(first).toContain("vibestack.json");
      expect(first).toContain("spec/index.md");
      expect(fs.existsSync(path.join(dir, "package.json"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "tsconfig.json"))).toBe(false);
      expect(fs.existsSync(path.join(dir, "vitest.config.ts"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".agents", ".vibestack-manifest.json"))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(dir, "vibestack.json"), "utf8"))).toEqual({
        defaults: { lang: tc.expectedLang },
      });

      const second = initProject(dir, { yes: true, warn: () => {} });
      expect(second).toEqual([]);
    }
  });

  it("does not force module type, pnpm@10.24.0, or vibelang deps when default target is non-JS even if package.json exists", () => {
    const dir = makeTempDir("vs-init-sol-with-pkg-");
    writeJson(path.join(dir, "vibestack.json"), { defaults: { lang: "solidity" } });
    const originalPkg = { name: "contracts-companion", private: true };
    writeJson(path.join(dir, "package.json"), originalPkg);

    initProject(dir, { yes: true, warn: () => {} });
    const afterPkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
    expect(afterPkg).toEqual(originalPkg);
    expect(afterPkg.type).toBeUndefined();
    expect(afterPkg.packageManager).toBeUndefined();
    expect(afterPkg.dependencies).toBeUndefined();
    expect(afterPkg.devDependencies).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "tsconfig.json"))).toBe(false);
  });

  it("upgrades a pure Rust repo cleanly without creating package.json or running pnpm install", async () => {
    const dir = makeTempDir("vs-upgrade-rust-");
    fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    initProject(dir, { yes: true, warn: () => {} });

    const dry = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: true, warn: () => {} });
    expect(dry.bumped).toEqual([]);
    expect(dry.pinned).toEqual([]);
    expect(fs.existsSync(path.join(dir, "package.json"))).toBe(false);

    const live = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: false, warn: () => {} });
    expect(live.bumped).toEqual([]);
    expect(live.pinned).toEqual([]);
    expect(fs.existsSync(path.join(dir, "package.json"))).toBe(false);
    expect(live.doctor).toBeDefined();
    expect(live.doctor?.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(live.doctor?.checks.some((c) => c.name === "cargo")).toBe(true);
  });
});
