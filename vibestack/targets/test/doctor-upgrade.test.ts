import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkLint, checkPolyglotLintConfigs, checkPolyglotToolchainExtras, checkSkillLinks, checkTargetToolchains, doctor, installPolyglotToolchains, projectNeedsChromium } from "../../doctor.ts";
import { parseAppDirResponse, planWebDevice, renderTerminalQr, runWebDevice } from "../../device-web.ts";
import { planPackage, runPackage } from "../../package.ts";
import { parseInitArgs } from "../../pipeline.ts";
import { detectTargetPresets } from "../../remote/presets.ts";
import {
  allCodeExtensions,
  allIgnoreDirs,
  allTargets,
  getTarget,
  loadTarget,
  REGISTERED_TARGET_LANGS,
  requireTarget,
} from "../index.ts";
import { resolveKaniTargetInvocations, rustTarget } from "../rust.ts";
import { openCache } from "../../cache.ts";
import { ownerConfigFor } from "../../config.ts";
import { gitignoreEntriesFor, initProject, upgradeProject } from "../../upgrade.ts";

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
  it("registers and lazily loads all 8 built-in targets", async () => {
    expect([...REGISTERED_TARGET_LANGS].sort()).toEqual(["kotlin", "python", "rust", "solana", "solidity", "swift", "ts", "vibelang"]);

    for (const lang of REGISTERED_TARGET_LANGS) {
      const backend = await loadTarget(lang);
      expect(backend?.id).toBe(lang);
      expect(getTarget(lang)).toBe(backend);
    }

    const ids = allTargets().map((t) => t.id).sort();
    expect(ids).toEqual(["kotlin", "python", "rust", "solana", "solidity", "swift", "ts", "vibelang"]);

    expect(requireTarget("solidity").mode).toBe("contract-conformance");
    expect(requireTarget("solana").mode).toBe("contract-conformance");
    expect(requireTarget("swift").mode).toBe("native-core");
    expect(requireTarget("kotlin").mode).toBe("native-core");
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
    fs.mkdirSync(path.join(hybridDir, "apps/web"), { recursive: true });
    fs.writeFileSync(path.join(hybridDir, "apps/web/index.html"), "<!doctype html><html></html>\n", "utf8");
    expect(projectNeedsChromium(hybridDir)).toBe(true);

    const webDir = makeTempDir("vs-doc-web-");
    writeJson(path.join(webDir, "package.json"), { name: "web-app", type: "module", dependencies: { react: "^19.0.0" } });
    expect(projectNeedsChromium(webDir)).toBe(true);

    const backendOnlyTs = makeTempDir("vs-doc-backend-ts-");
    writeJson(path.join(backendOnlyTs, "package.json"), {
      name: "order-worker",
      type: "module",
      devDependencies: { vibelang: "0.0.13", "vibelang-vite": "0.0.13", vite: "8.3.5", vitest: "5.1.0" },
    });
    expect(projectNeedsChromium(backendOnlyTs)).toBe(false);

    const examples = path.join(VIBESTACK_PKG_DIR, "vibestack", "examples");
    expect(projectNeedsChromium(path.join(examples, "order"))).toBe(false);
    expect(projectNeedsChromium(path.join(examples, "dashboard"))).toBe(false);
    expect(projectNeedsChromium(path.join(examples, "fullstack"))).toBe(true);
    for (const [lang, command, page] of [
      ["ts", "pnpm --filter @every/counter-api run serve:explore", "apps/app/ui/index.html"],
      ["rust", "cargo run -- serve --port 0", "crates/game/assets/index.html"],
      ["python", "uv run python -m mini_llm.server --port 0", "src/mini_llm/web/index.html"],
    ]) {
      const project = makeTempDir("vs-explore-" + lang + "-");
      writeJson(path.join(project, "vibestack.json"), { defaults: { lang }, explore: { command, page, spec: "test/bombadil.ts" } });
      expect(projectNeedsChromium(project)).toBe(true);
    }
  });

  it("stops before installing tools for an invalid owner instead of assuming a Node project", async () => {
    const root = makeTempDir("vs-doctor-invalid-");
    writeJson(path.join(root, "vibestack.json"), { spec: { owners: { bad: { dir: "..", lang: "rust" } } } });
    const report = await doctor(root, { install: "all" });
    expect(report.ok).toBe(false);
    expect(report.checks.at(-1)).toMatchObject({ name: "configuration", status: "fail" });
    expect(report.next).toContain("vibestack doctor");
    expect(report.next).not.toContain("pnpm");
  });

  it("omits Chromium, pnpm, stack, and unconfigured optional tools from doctor() on pure Rust, Python, and Solidity repos", async () => {
    const rustDir = makeTempDir("vs-doctor-run-rust-");
    writeJson(path.join(rustDir, "vibestack.json"), { defaults: { lang: "rust" } });
    const pyDir = makeTempDir("vs-doctor-run-py-");
    writeJson(path.join(pyDir, "vibestack.json"), { defaults: { lang: "python" } });
    const solDir = makeTempDir("vs-doctor-run-sol-");
    writeJson(path.join(solDir, "vibestack.json"), {
      spec: { owners: { protocol: { dir: "contracts", lang: "solidity" } } },
    });

    const [rustReport, pyReport, solReport] = await Promise.all([
      doctor(rustDir),
      doctor(pyDir),
      doctor(solDir),
    ]);

    expect(rustReport.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(rustReport.checks.find((c) => c.name === "pnpm")).toBeUndefined();
    expect(rustReport.checks.find((c) => c.name === "stack")).toBeUndefined();
    expect(rustReport.checks.find((c) => c.name === "cargo-nextest")).toBeUndefined();
    expect(rustReport.checks.find((c) => c.name === "cargo-audit")).toBeUndefined();
    expect(rustReport.checks.find((c) => c.name === "cargo-deny")).toBeUndefined();
    expect(rustReport.checks.some((c) => c.name === "cargo")).toBe(true);
    expect(rustReport.checks.some((c) => c.name === "rustc")).toBe(true);

    expect(pyReport.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(pyReport.checks.find((c) => c.name === "pnpm")).toBeUndefined();
    expect(pyReport.checks.find((c) => c.name === "stack")).toBeUndefined();
    expect(pyReport.checks.find((c) => c.name === "ty")).toBeUndefined();

    expect(solReport.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(solReport.checks.find((c) => c.name === "pnpm")).toBeUndefined();
    expect(solReport.checks.find((c) => c.name === "stack")).toBeUndefined();
    expect(solReport.checks.some((c) => c.name === "forge")).toBe(true);
    expect(solReport.checks.find((c) => c.name === "solc")).toBeUndefined();
    expect(solReport.checks.find((c) => c.name === "halmos")).toBeUndefined();
    expect(solReport.checks.find((c) => c.name === "slither")).toBeUndefined();
    expect(solReport.checks.find((c) => c.name === "aderyn")).toBeUndefined();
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
    for (const [verify, binary] of [["kani", "cargo-kani"], ["verus", "verus"]] as const) {
      const dir = makeTempDir("vs-tc-verifier-");
      writeJson(path.join(dir, "vibestack.json"), { defaults: { lang: "rust" }, stages: { verify } });
      const probes = await checkTargetToolchains(dir, { findBinary: () => process.execPath, readVersion: () => Promise.resolve(undefined) });
      expect(probes.find((probe) => probe.name === binary)).toMatchObject({ status: "fail", detail: expect.stringContaining("--version failed") });
    }

    const pyDir = makeTempDir("vs-tc-py-");
    writeJson(path.join(pyDir, "vibestack.json"), { defaults: { lang: "python" } });
    const pyWithUv = await checkTargetToolchains(pyDir, makeMockOptions({ uv: "uv 0.6.0" }));
    expect(pyWithUv.map((c) => [c.name, c.status])).toEqual([
      ["uv", "ok"],
      ["python3", "warn"],
      ["ruff", "fail"],
      ["pyright", "fail"],
      ["pytest", "fail"],
    ]);
    const pyNone = await checkTargetToolchains(pyDir, makeMockOptions({}));
    expect(pyNone.find((c) => c.name === "python3")?.status).toBe("fail");

    const solDir = makeTempDir("vs-tc-sol-");
    writeJson(path.join(solDir, "vibestack.json"), {
      spec: { owners: { vault: { dir: "contracts", lang: "solidity", verify: "halmos" } } },
    });
    const solLocal = await checkTargetToolchains(solDir, makeMockOptions({ forge: "forge 1.0.0", anvil: "anvil 1.0.0" }, false));
    expect(solLocal.map((c) => [c.name, c.status])).toEqual([["forge", "ok"], ["anvil", "ok"], ["halmos", "warn"]]);
    const solCi = await checkTargetToolchains(solDir, makeMockOptions({ forge: "forge 1.0.0" }, true));
    expect(solCi.map((c) => [c.name, c.status])).toEqual([["forge", "ok"], ["anvil", "warn"], ["halmos", "fail"]]);

    const solanaDir = makeTempDir("vs-tc-solana-");
    fs.writeFileSync(path.join(solanaDir, "Anchor.toml"), '[toolchain]\nanchor_version = "0.30.1"\n', "utf8");
    fs.mkdirSync(path.join(solanaDir, "programs/vault"), { recursive: true });
    fs.writeFileSync(path.join(solanaDir, "programs/vault/Cargo.toml"), '[package]\nname = "vault"\n[dependencies]\nanchor-lang = "0.30"\n', "utf8");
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

    const pinocchioDir = makeTempDir("vs-tc-pinocchio-");
    fs.writeFileSync(path.join(pinocchioDir, "Anchor.toml"), '[toolchain]\n', "utf8");
    fs.writeFileSync(path.join(pinocchioDir, "Cargo.toml"), '[package]\nname = "pin"\n[dependencies]\npinocchio = "0.8"\n', "utf8");
    writeJson(path.join(pinocchioDir, "vibestack.json"), { defaults: { lang: "solana" } });
    const pinChecks = await checkTargetToolchains(pinocchioDir, makeMockOptions({ cargo: "cargo 1.85.0" }));
    expect(pinChecks.find((c) => c.name === "anchor")).toBeUndefined();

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
    const nativeChecks = await checkTargetToolchains(nativeDir, makeMockOptions({ swift: "swift 6.1", swiftc: "swiftc 6.1", gradlew: "Gradle 8.12", java: "openjdk 21", kotlinc: "kotlinc 2.1" }));
    expect(nativeChecks.map((c) => [c.name, c.status])).toEqual([["swift", "ok"], ["swiftc", "ok"], ["gradle", "ok"], ["java", "ok"], ["kotlinc", "ok"]]);
    const swiftMissing = await checkTargetToolchains(nativeDir, makeMockOptions({}));
    expect(swiftMissing.find((c) => c.name === "swift")?.status).toBe("fail");
    expect(swiftMissing.find((c) => c.name === "swiftc")?.status).toBe("fail");
    expect(swiftMissing.find((c) => c.name === "java")?.status).toBe("fail");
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
      expect(fs.existsSync(path.join(dir, ".agents/skills/alchemy/SKILL.md"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".agents/skills/benchmark-checklist/SKILL.md"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".agents/skills/LICENSE.pstack"))).toBe(false);
      expect(fs.existsSync(path.join(dir, ".agents/skills/prove/SKILL.md"))).toBe(true);
      const agentsMd = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
      expect(agentsMd).toContain("vibestack check");
      expect(agentsMd).toContain("reuse the launcher and pinned package");
      expect(agentsMd).not.toContain("pnpm check");
      expect(agentsMd).not.toContain("pnpm selftest");
      expect(agentsMd).not.toContain("Alchemy");
      expect(agentsMd).not.toContain("CONTRIBUTING.md");
      expect(JSON.parse(fs.readFileSync(path.join(dir, "vibestack.json"), "utf8"))).toEqual({
        defaults: { lang: tc.expectedLang },
      });

      const second = initProject(dir, { yes: true, warn: () => {} });
      expect(second).toEqual([]);
    }
  });

  it.each(["rust", "python"])("keeps the local check command and both targets in a hybrid %s workspace through upgrades", async (lang) => {
    const dir = makeTempDir("vs-hybrid-agents-");
    const pkg = {
      name: "hybrid", packageManager: "pnpm@10.24.0", devDependencies: { vibestack: "file:" + VIBESTACK_PKG_DIR },
      scripts: { check: "spec check", accept: "spec accept" },
    };
    writeJson(path.join(dir, "package.json"), pkg);
    fs.writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages:\n  - apps/web\n");
    writeJson(path.join(dir, "apps/web/package.json"), { name: "@hybrid/web" });
    writeJson(path.join(dir, "vibestack.json"), {
      defaults: { lang: "specs-only" },
      spec: { owners: { counter: { dir: "apps/api", lang, targets: [lang, "ts"] }, web: { dir: "apps/web", lang: "ts" } } },
    });
    initProject(dir, { yes: true, warn: () => {} });
    const instructions = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    expect(instructions).toContain("`pnpm check`");
    expect(instructions).toContain("`pnpm accept unproved` (always the user's call)");
    expect(instructions).toContain("`pnpm exec vibestack qa trace`");
    expect(instructions).toContain("`pnpm exec vibestack qa run --changed`");
    expect(instructions).toContain(lang === "rust" ? "cargo nextest" : "pytest");
    expect(instructions).toContain("TypeScript and Vitest");
    expect(instructions).not.toContain("targets `specs-only`");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))).toEqual(pkg);
    const dry = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: true, warn: () => {} });
    expect(dry.updated).not.toContain("AGENTS.md (Vibestack instructions)");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), instructions.replaceAll("pnpm check", "vibestack check"));
    const stale = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: true, warn: () => {} });
    expect(stale.updated).toContain("AGENTS.md (Vibestack instructions)");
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
    expect(fs.existsSync(path.join(dir, ".agents/skills/alchemy/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(dir, ".agents/skills/benchmark-checklist/SKILL.md"))).toBe(false);
    const agentsText = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8").replace(/\s+/g, " ");
    expect(agentsText).toMatch(/always read out[^.]*?explanation/i);
    expect(agentsText).toMatch(/explicitly asked to change a feature or how it works[^.]*?accurately reflect/i);
    expect(agentsText).toMatch(/do not auto-accept[^.]*?prompt the user to accept to finish/i);
    expect(agentsText).toContain("vibestack accept");
    expect(live.doctor).toBeDefined();
    expect(live.doctor?.checks.find((c) => c.name === "chromium")).toBeUndefined();
    expect(live.doctor?.checks.find((c) => c.name === "pnpm")).toBeUndefined();
    expect(live.doctor?.checks.find((c) => c.name === "stack")).toBeUndefined();
    expect(live.doctor?.checks.some((c) => c.name === "cargo")).toBe(true);
  });

  it("keeps a project's own .agents/claude-settings.json, which was there before init, through init and two upgrades", async () => {
    const dir = makeTempDir("vs-upgrade-own-settings-");
    fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    writeJson(path.join(dir, ".agents/claude-settings.json"), { permissions: { deny: ["Edit(/secrets/**)"] } });
    initProject(dir, { yes: true, warn: () => {} });
    expect(fs.readFileSync(path.join(dir, ".agents/claude-settings.json"), "utf8")).toContain("Edit(/secrets/**)");
    for (const run of [1, 2]) {
      const upgraded = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: false, warn: () => {} });
      expect(upgraded.updated, `upgrade ${run}`).not.toContain(".agents/claude-settings.json");
      expect(upgraded.conflicts, `upgrade ${run}`).toContain(".agents/claude-settings.json");
      expect(fs.readFileSync(path.join(dir, ".agents/claude-settings.json"), "utf8"), `upgrade ${run}`).toContain("Edit(/secrets/**)");
    }
  });

  const setupClaudeCopy = (prefix: string) => {
    const dir = makeTempDir(prefix);
    fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# AGENTS.md\n\nTeam rules.\n", "utf8");
    fs.copyFileSync(path.join(dir, "AGENTS.md"), path.join(dir, "CLAUDE.md"));
    const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
    return { dir, read };
  };

  it("keeps a CLAUDE.md that copies AGENTS.md a copy through init and upgrade, without a stale copy plus an import", async () => {
    const { dir, read } = setupClaudeCopy("vs-upgrade-claude-copy-");
    const done = initProject(dir, { yes: true, warn: () => {} });
    expect(read("AGENTS.md")).toContain("<!-- vibestack:start -->");
    expect(read("CLAUDE.md")).toBe(read("AGENTS.md"));
    expect(fs.lstatSync(path.join(dir, "CLAUDE.md")).isFile()).toBe(true);
    expect(JSON.stringify(done)).not.toContain("imports AGENTS.md");
    const stale = read("AGENTS.md").replace(/<!-- vibestack:start -->[\s\S]*?<!-- vibestack:end -->/, "<!-- vibestack:start -->\nAn older procedure.\n<!-- vibestack:end -->");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), stale, "utf8");
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), stale, "utf8");
    const planned = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: true, warn: () => {} });
    expect(planned.updated, "a dry run lists the copy the upgrade rewrites").toContain("CLAUDE.md (copy of AGENTS.md)");
    expect(read("CLAUDE.md")).toBe(stale);
    const upgraded = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: false, warn: () => {} });
    expect(upgraded.updated).toContain("CLAUDE.md (copy of AGENTS.md)");
    expect(read("AGENTS.md")).not.toContain("An older procedure.");
    expect(read("CLAUDE.md")).toBe(read("AGENTS.md"));
  });

  it("tells a CLAUDE.md copy that AGENTS.md outgrew to copy again, and on init imports AGENTS.md in place of its older Vibestack block", () => {
    const { dir, read } = setupClaudeCopy("vs-init-claude-stale-");
    initProject(dir, { yes: true, warn: () => {} });
    fs.appendFileSync(path.join(dir, "AGENTS.md"), "\nMore rules.\n", "utf8");
    expect(checkSkillLinks(dir, false).detail).toMatch(/^CLAUDE\.md is an older copy of AGENTS\.md/);
    expect(initProject(dir, { yes: true, warn: () => {} })).toContain("CLAUDE.md (imports AGENTS.md in place of its older Vibestack instructions)");
    expect(read("CLAUDE.md")).toBe("# AGENTS.md\n\nTeam rules.\n\n@AGENTS.md\n");
    expect(checkSkillLinks(dir, false).detail).not.toMatch(/CLAUDE\.md/);
  });

  it("tells a CLAUDE.md that imports AGENTS.md beside an older Vibestack block, as init once wrote, and on init takes the block out", () => {
    const dir = makeTempDir("vs-init-claude-imports-stale-");
    const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
    fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# AGENTS.md\n\nTeam rules.\n", "utf8");
    initProject(dir, { yes: true, warn: () => {} });
    const older = read("AGENTS.md").replace(/(<!-- vibestack:start -->\n)[\s\S]*?(<!-- vibestack:end -->)/, "$1# Vibestack (old)\n\nRun pnpm old-command before every commit.\n$2");
    fs.rmSync(path.join(dir, "CLAUDE.md"));
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), `${older.trimEnd()}\n\n@AGENTS.md\n`, "utf8");
    expect(checkSkillLinks(dir, false).detail).toMatch(/^CLAUDE\.md imports AGENTS\.md but still holds an older copy of Vibestack's block/);
    expect(initProject(dir, { yes: true, warn: () => {} })).toContain("CLAUDE.md (imports AGENTS.md in place of its older Vibestack instructions)");
    expect([read("CLAUDE.md").includes("old-command"), read("CLAUDE.md").includes("Team rules."), read("CLAUDE.md").match(/@AGENTS\.md/g)?.length]).toEqual([false, true, 1]);
    expect(checkSkillLinks(dir, false).detail).not.toMatch(/CLAUDE\.md/);
    fs.writeFileSync(path.join(dir, "CLAUDE.md"), "<!-- vibestack:start -->\nAn older procedure.\n<!-- vibestack:end -->\n\n@AGENTS.md\n", "utf8");
    expect(initProject(dir, { yes: true, warn: () => {} })).toContain("CLAUDE.md (symlink to AGENTS.md)");
    expect(fs.readlinkSync(path.join(dir, "CLAUDE.md"))).toBe("AGENTS.md");
  });

  it("keeps a CLAUDE.md copy of an AGENTS.md that holds Vibestack's procedure unmarked a copy once AGENTS.md gains the markers", async () => {
    const source = makeTempDir("vs-init-procedure-");
    fs.writeFileSync(path.join(source, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    initProject(source, { yes: true, warn: () => {} });
    const procedure = /<!-- vibestack:start -->\n([\s\S]*?)\n<!-- vibestack:end -->/.exec(fs.readFileSync(path.join(source, "AGENTS.md"), "utf8"))?.[1] ?? "";
    expect(procedure).toContain("# ");
    const dir = makeTempDir("vs-init-claude-unmarked-");
    const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
    fs.writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), `# Team\n\nRules.\n\n${procedure}\n`, "utf8");
    fs.copyFileSync(path.join(dir, "AGENTS.md"), path.join(dir, "CLAUDE.md"));
    const warned: string[] = [];
    initProject(dir, { yes: true, warn: (message) => warned.push(message) });
    expect(warned.join("\n")).toContain("AGENTS.md and CLAUDE.md, which copies it, hold Vibestack's instructions without markers");
    fs.writeFileSync(path.join(dir, "AGENTS.md"), `# Team\n\nRules.\n\n<!-- vibestack:start -->\n${procedure}\n<!-- vibestack:end -->\n`, "utf8");
    const upgraded = await upgradeProject(dir, { from: VIBESTACK_PKG_DIR, dryRun: false, warn: () => {} });
    expect(upgraded.updated).toContain("CLAUDE.md (copy of AGENTS.md)");
    expect(read("CLAUDE.md")).toBe(read("AGENTS.md"));
    expect(read("CLAUDE.md")).not.toContain("@AGENTS.md");
    expect(initProject(dir, { yes: true, warn: () => {} })).not.toContain("CLAUDE.md (imports AGENTS.md)");
  });

  it("classifies Anchor and Foundry repos with companion package.json as solana/solidity in initProject", () => {
    const anchorDir = makeTempDir("vs-init-anchor-pkg-");
    fs.writeFileSync(path.join(anchorDir, "Anchor.toml"), '[toolchain]\nanchor_version = "0.30.1"\n', "utf8");
    const origPkg = { name: "anchor-ts-tests", private: true };
    writeJson(path.join(anchorDir, "package.json"), origPkg);
    initProject(anchorDir, { yes: true, warn: () => {} });
    expect(JSON.parse(fs.readFileSync(path.join(anchorDir, "vibestack.json"), "utf8"))).toEqual({
      defaults: { lang: "solana" },
    });
    expect(JSON.parse(fs.readFileSync(path.join(anchorDir, "package.json"), "utf8"))).toEqual(origPkg);
    expect(fs.existsSync(path.join(anchorDir, "tsconfig.json"))).toBe(false);

    const foundryDir = makeTempDir("vs-init-foundry-pkg-");
    fs.writeFileSync(path.join(foundryDir, "foundry.toml"), '[profile.default]\nsrc = "src"\n', "utf8");
    writeJson(path.join(foundryDir, "package.json"), origPkg);
    initProject(foundryDir, { yes: true, warn: () => {} });
    expect(JSON.parse(fs.readFileSync(path.join(foundryDir, "vibestack.json"), "utf8"))).toEqual({
      defaults: { lang: "solidity" },
    });
    expect(JSON.parse(fs.readFileSync(path.join(foundryDir, "package.json"), "utf8"))).toEqual(origPkg);
    expect(fs.existsSync(path.join(foundryDir, "tsconfig.json"))).toBe(false);
  });

  it("honors explicit <version> on non-Node repos in upgradeProject", async () => {
    const dir = makeTempDir("vs-upgrade-py-ver-");
    fs.writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
    initProject(dir, { yes: true, warn: () => {} });

    const fakePkgParent = makeTempDir("vs-fake-pkg-");
    const fakePkg = path.join(fakePkgParent, "package");
    writeJson(path.join(fakePkg, "package.json"), { name: "vibestack", version: "9.8.7" });
    fs.writeFileSync(path.join(fakePkg, "SPEC.md"), "# Spec 9.8.7\n", "utf8");
    fs.writeFileSync(path.join(fakePkg, "AGENTS.md"), "# Agents 9.8.7\n", "utf8");
    fs.mkdirSync(path.join(fakePkg, ".agents", "skills", "sync"), { recursive: true });
    fs.writeFileSync(path.join(fakePkg, ".agents", "skills", "sync", "SKILL.md"), "# Sync 9.8.7\n", "utf8");
    const tgzPath = path.join(fakePkgParent, "vibestack-9.8.7.tgz");
    execFileSync("tar", ["-czf", tgzPath, "-C", fakePkgParent, "package"]);

    const upgraded = await upgradeProject(dir, { version: tgzPath, dryRun: true, warn: () => {} });
    expect(upgraded.toVersion).toBe("9.8.7");
    expect(upgraded.bumped).toContain("vibestack -> 9.8.7");
  });
});

describe("doctor Chromium for polyglot explore, toolchain extras, CLI help, device --uniffi flags, and remote lockfile guard", () => {
  it("requires Chromium in doctor whenever a Rust or Python owner enables explore", () => {
    const rustExplore = makeTempDir("vs-doc-rust-explore-");
    writeJson(path.join(rustExplore, "vibestack.json"), {
      defaults: { lang: "rust" },
      explore: { command: "cargo run --quiet -p game --bin game -- serve --port 0" },
    });
    expect(projectNeedsChromium(rustExplore)).toBe(true);

    const pyExplore = makeTempDir("vs-doc-py-explore-");
    writeJson(path.join(pyExplore, "vibestack.json"), {
      defaults: { lang: "python" },
      explore: { url: "http://127.0.0.1:8000", command: "uv run python -m app" },
    });
    expect(projectNeedsChromium(pyExplore)).toBe(true);

    const rustOwnerExplore = makeTempDir("vs-doc-rust-owner-explore-");
    writeJson(path.join(rustOwnerExplore, "vibestack.json"), {
      spec: {
        owners: {
          game: { dir: ".", lang: "rust", explore: { command: "cargo run --bin game" } },
        },
      },
    });
    expect(projectNeedsChromium(rustOwnerExplore)).toBe(true);
  });

  it("reports optional rustfmt and configured ty checks in checkPolyglotToolchainExtras", async () => {
    const makeMockOptions = (present: Record<string, string>) => ({
      findBinary: (name: string) => (name in present ? `/mock/bin/${name}` : undefined),
      readVersion: (bin: string) => Promise.resolve(present[path.basename(bin)]),
    });

    const rustDir = makeTempDir("vs-extra-rust-");
    writeJson(path.join(rustDir, "vibestack.json"), { defaults: { lang: "rust" } });
    const rustExtras = await checkPolyglotToolchainExtras(rustDir, { ...makeMockOptions({}), includeOptionalNextest: false });
    expect(rustExtras.find((c) => c.name === "rustfmt")?.status).toBe("fail");
    expect(rustExtras.find((c) => c.name === "cargo-nextest")).toBeUndefined();
    expect(rustExtras.find((c) => c.name === "cargo-audit")).toBeUndefined();
    expect(rustExtras.find((c) => c.name === "cargo-deny")).toBeUndefined();

    const pyDir = makeTempDir("vs-extra-py-");
    writeJson(path.join(pyDir, "vibestack.json"), { defaults: { lang: "python" } });
    const pyExtras = await checkPolyglotToolchainExtras(pyDir, makeMockOptions({}));
    expect(pyExtras.find((c) => c.name === "ty")).toBeUndefined();

    const pyTyDir = makeTempDir("vs-extra-py-ty-");
    writeJson(path.join(pyTyDir, "vibestack.json"), { defaults: { lang: "python" }, stages: { types: "ty" } });
    const pyExtrasFail = await checkPolyglotToolchainExtras(pyTyDir, makeMockOptions({}));
    expect(pyExtrasFail.find((c) => c.name === "ty")?.status).toBe("fail");
    const pyTyToolchains = await checkTargetToolchains(pyTyDir, makeMockOptions({}));
    expect(pyTyToolchains.find((c) => c.name === "pyright")).toBeUndefined();
  });

  it("documents compare, mutate, and device in vibestack --help and accepts UniFFI flags on vibestack device", async () => {
    const dir = makeTempDir("vs-cli-help-");
    const helpRes = await runSpecCli(["--help"], dir);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("compare");
    expect(helpRes.stdout).toContain("mutate");
    expect(helpRes.stdout).toContain("device");

    const devHelp = await runSpecCli(["device", "--help"], dir);
    expect(devHelp.code).toBe(0);
    expect(devHelp.stdout).toContain("--scheme");
    expect(devHelp.stdout).toContain("--bundle-id");
    expect(devHelp.stdout).toContain("--simulator");

    const conflict = await runSpecCli(
      ["device", "--uniffi", "--ios", "--target", "sim-a", "--simulator", "sim-b", "--scheme", "MyApp", "--bundle-id", "com.example.app", "--json"],
      dir,
    );
    expect(conflict.code).toBe(2);
    expect(JSON.parse(conflict.stdout)).toMatchObject({ ok: false, code: "INVALID_OPTION" });

    const missingPlatform = await runSpecCli(
      ["device", "--uniffi", "--scheme", "MyApp", "--bundle-id", "com.example.app", "--simulator", "sim-a", "--json"],
      dir,
    );
    expect(missingPlatform.code).toBe(2);
    expect(JSON.parse(missingPlatform.stdout).message).toContain("--ios or --android");
  });

  it("uses --locked/--frozen in remote detectTargetPresets only when Cargo.lock/uv.lock exist", () => {
    const rustNoLock = makeTempDir("vs-remote-rust-nolock-");
    fs.writeFileSync(path.join(rustNoLock, "Cargo.toml"), '[package]\nname = "demo"\n', "utf8");
    expect(detectTargetPresets(rustNoLock).setup).toEqual(["cargo fetch"]);

    const rustWithLock = makeTempDir("vs-remote-rust-lock-");
    fs.writeFileSync(path.join(rustWithLock, "Cargo.toml"), '[package]\nname = "demo"\n', "utf8");
    fs.writeFileSync(path.join(rustWithLock, "Cargo.lock"), "# lock\n", "utf8");
    expect(detectTargetPresets(rustWithLock).setup).toEqual(["cargo fetch --locked"]);

    const pyNoLock = makeTempDir("vs-remote-py-nolock-");
    fs.writeFileSync(path.join(pyNoLock, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
    expect(detectTargetPresets(pyNoLock).setup).toEqual(["uv sync"]);

    const pyWithLock = makeTempDir("vs-remote-py-lock-");
    fs.writeFileSync(path.join(pyWithLock, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
    fs.writeFileSync(path.join(pyWithLock, "uv.lock"), "version = 1\n", "utf8");
    expect(detectTargetPresets(pyWithLock).setup).toEqual(["uv sync --frozen"]);
  });
});

describe("init --lang, target-aware .gitignore, doctor polyglot --install, device-web, and vibestack package", () => {
  it("parses init --lang and writes ecosystem-specific .gitignore entries without JS boilerplate on non-Node repos", () => {
    expect(parseInitArgs(["--lang", "rust", "--yes"])).toEqual({
      dir: undefined,
      options: { lang: "rust", yes: true },
    });
    expect(parseInitArgs(["--lang=python", "my-dir"])).toEqual({
      dir: "my-dir",
      options: { lang: "python" },
    });
    expect(() => parseInitArgs(["--lang", "rust", "--mode", "vibelang"])).toThrow(/cannot be combined/);
    expect(() => parseInitArgs(["--lang", "bogus"])).toThrow(/--lang must be one of/);

    const rustDir = makeTempDir("vs-init-lang-rust-");
    initProject(rustDir, { lang: "rust", yes: true, warn: () => {} });
    const rustIgnore = fs.readFileSync(path.join(rustDir, ".gitignore"), "utf8");
    expect(rustIgnore).toContain("target/");
    expect(rustIgnore).toContain(".spec-cache/");
    expect(rustIgnore).not.toContain("node_modules/");
    expect(rustIgnore).not.toContain(".vibe/");
    expect(rustIgnore).not.toContain("test/__traces__/");
    expect(JSON.parse(fs.readFileSync(path.join(rustDir, "vibestack.json"), "utf8"))).toEqual({
      defaults: { lang: "rust" },
    });

    const pyDir = makeTempDir("vs-init-lang-py-");
    initProject(pyDir, { lang: "python", yes: true, warn: () => {} });
    expect(fs.existsSync(path.join(pyDir, "pyproject.toml"))).toBe(true);
    expect(fs.readFileSync(path.join(pyDir, "pyproject.toml"), "utf8")).toContain("[build-system]");
    expect(fs.readFileSync(path.join(pyDir, "pyproject.toml"), "utf8")).toMatch(/^dev = .*"hypothesis>=6\.122"/m);
    expect(fs.readFileSync(path.join(pyDir, "pyproject.toml"), "utf8")).toContain(`packages = ["src/${path.basename(pyDir).toLowerCase().replaceAll("-", "_")}"]`);
    expect(fs.existsSync(path.join(pyDir, "pyrightconfig.json"))).toBe(true);
    const pyEntries = gitignoreEntriesFor(pyDir, "python");
    expect(pyEntries).toEqual(expect.arrayContaining([".venv/", "__pycache__/", "*.pyc", "*.egg-info/", ".coverage", ".ty_cache/", ".pytest_cache/", ".spec-cache/"]));
    expect(pyEntries).not.toContain("node_modules/");
    expect(fs.existsSync(path.join(rustDir, "Cargo.toml"))).toBe(true);
    expect(fs.existsSync(path.join(rustDir, "rust-toolchain.toml"))).toBe(true);

    const solDir = makeTempDir("vs-init-lang-sol-");
    const solEntries = gitignoreEntriesFor(solDir, "solidity");
    expect(solEntries).toEqual(expect.arrayContaining(["out/", "cache/", "broadcast/", ".spec-cache/"]));
    expect(solEntries).not.toContain("node_modules/");

    const specsDir = makeTempDir("vs-init-lang-specs-");
    initProject(specsDir, { lang: "specs-only", yes: true, warn: () => {} });
    expect(JSON.parse(fs.readFileSync(path.join(specsDir, "vibestack.json"), "utf8"))).toEqual({ mode: "specs-only" });
    expect(fs.readFileSync(path.join(specsDir, ".gitignore"), "utf8")).not.toContain("node_modules/");

    const plainTsDir = makeTempDir("vs-init-plain-ts-");
    writeJson(path.join(plainTsDir, "package.json"), { name: "plain-ts", type: "module" });
    initProject(plainTsDir, { mode: "typescript", yes: true, warn: () => {} });
    const plainTsIgnore = fs.readFileSync(path.join(plainTsDir, ".gitignore"), "utf8");
    expect(plainTsIgnore).toContain("node_modules/");
    expect(plainTsIgnore).toContain("dist/");
    expect(plainTsIgnore).not.toContain(".vibe/");
    expect(plainTsIgnore).not.toContain(".turbo/");
    expect(plainTsIgnore).not.toContain(".alchemy/");
    expect(plainTsIgnore).not.toContain(".wrangler/");
    expect(fs.existsSync(path.join(plainTsDir, ".agents/skills/alchemy/SKILL.md"))).toBe(false);
    expect(fs.existsSync(path.join(plainTsDir, ".agents/skills/benchmark-checklist/SKILL.md"))).toBe(false);

    const specsWithPkg = makeTempDir("vs-init-specs-pkg-");
    writeJson(path.join(specsWithPkg, "package.json"), { name: "specs-pkg" });
    writeJson(path.join(specsWithPkg, "vibestack.json"), { mode: "specs-only" });
    const specsPkgEntries = gitignoreEntriesFor(specsWithPkg);
    expect(specsPkgEntries).toContain("node_modules/");
    expect(specsPkgEntries).not.toContain(".vibe/");
    expect(specsPkgEntries).not.toContain(".alchemy/");
    expect(specsPkgEntries).not.toContain(".wrangler/");
    expect(specsPkgEntries).not.toContain(".turbo/");
  });

  it("uses non-Node command hints in doctor(), probes advisory tools, and installs Rust/Python toolchains on --install", async () => {
    const rustDir = makeTempDir("vs-doc-nonnode-");
    writeJson(path.join(rustDir, "vibestack.json"), { defaults: { lang: "rust" } });
    const report = await doctor(rustDir);
    expect(report.next).toContain("vibestack ");
    expect(report.next).not.toContain("pnpm exec vibestack");
    const skills = report.checks.find((c) => c.name === "skills");
    const manifest = report.checks.find((c) => c.name === "manifest");
    expect(skills?.detail).toContain("vibestack init");
    expect(skills?.detail).not.toContain("pnpm exec vibestack");
    expect(manifest?.detail).toContain("vibestack init");
    expect(manifest?.detail).not.toContain("pnpm exec vibestack");

    const mockMissing = {
      ci: false,
      findBinary: () => undefined,
      readVersion: () => Promise.resolve(undefined),
    };
    const pyCrosshairDir = makeTempDir("vs-doc-crosshair-");
    writeJson(path.join(pyCrosshairDir, "vibestack.json"), {
      defaults: { lang: "python" },
      stages: { verify: "crosshair" },
    });
    const pyProbes = await checkTargetToolchains(pyCrosshairDir, mockMissing);
    expect(pyProbes.find((c) => c.name === "crosshair")?.status).toBe("fail");

    const solKontrolDir = makeTempDir("vs-doc-kontrol-");
    writeJson(path.join(solKontrolDir, "vibestack.json"), {
      spec: {
        owners: {
          vault: { dir: "contracts", lang: "solidity", verify: "kontrol" },
          auditor: { dir: "audits", lang: "solidity", verify: "slither" },
          staticCheck: { dir: "static", lang: "solidity", verify: "aderyn" },
        },
      },
    });
    const solProbes = await checkTargetToolchains(solKontrolDir, { ...mockMissing, ci: true });
    expect(solProbes.find((c) => c.name === "kontrol")?.status).toBe("fail");
    const solExtras = await checkPolyglotToolchainExtras(solKontrolDir, mockMissing);
    expect(solExtras.map((c) => c.name)).toEqual(expect.arrayContaining(["slither", "aderyn"]));

    const solanaDir = makeTempDir("vs-doc-solana-extras-");
    writeJson(path.join(solanaDir, "vibestack.json"), { defaults: { lang: "solana" }, stages: { verify: "audit" } });
    fs.writeFileSync(path.join(solanaDir, "Anchor.toml"), '[toolchain]\n', "utf8");
    fs.writeFileSync(path.join(solanaDir, "Cargo.toml"), '[package]\nname = "sol"\n[dependencies]\nanchor-lang = "0.30"\n', "utf8");
    fs.mkdirSync(path.join(solanaDir, "trident-tests"), { recursive: true });
    const solanaProbes = await checkTargetToolchains(solanaDir, mockMissing);
    expect(solanaProbes.map((c) => c.name)).toEqual(expect.arrayContaining(["cargo", "solana", "cargo-build-sbf", "anchor"]));
    const solanaExtras = await checkPolyglotToolchainExtras(solanaDir, mockMissing);
    expect(solanaExtras.map((c) => c.name)).toEqual(expect.arrayContaining(["cargo-audit", "cargo-deny", "trident"]));

    const installedCalls: { cmd: string; args: readonly string[]; cwd: string }[] = [];
    const rustInstallActions = await installPolyglotToolchains(rustDir, {
      findBinary: (name) => (name === "rustup" ? "/mock/rustup" : undefined),
      readVersion: () => Promise.resolve(undefined),
      runInstall: (cmd, args, cwd) => {
        installedCalls.push({ cmd, args, cwd });
        return Promise.resolve({ ok: true, output: "" });
      },
    });
    expect(rustInstallActions).toEqual(["rustup component add clippy rustfmt"]);
    expect(installedCalls[0]).toMatchObject({ cmd: "/mock/rustup", args: ["component", "add", "clippy", "rustfmt"] });

    const pyInstallDir = makeTempDir("vs-doc-py-install-");
    writeJson(path.join(pyInstallDir, "vibestack.json"), { defaults: { lang: "python" } });
    fs.writeFileSync(path.join(pyInstallDir, "pyproject.toml"), '[project]\nname = "demo"\n', "utf8");
    const pyCalls: { cmd: string; args: readonly string[] }[] = [];
    const pyActions = await installPolyglotToolchains(pyInstallDir, {
      findBinary: (name) => (name === "uv" ? "/mock/uv" : undefined),
      readVersion: () => Promise.resolve(undefined),
      runInstall: (cmd, args) => {
        pyCalls.push({ cmd, args });
        return Promise.resolve({ ok: true, output: "" });
      },
    });
    expect(pyActions.some((a) => a.startsWith("uv sync --dev"))).toBe(true);
    expect(pyActions).toContain("uv tool install ruff");
    expect(pyActions).toContain("uv tool install pyright");
    expect(pyCalls.map((c) => c.args)).toEqual([
      ["sync", "--dev"],
      ["tool", "install", "ruff"],
      ["tool", "install", "pyright"],
    ]);
  });

  it("plans and runs device-web LAN/QR preview, parses JSON/plain app-dir responses, and preserves UNSUPPORTED_MODE on empty dirs", async () => {
    expect(parseAppDirResponse(" /srv/web-app \n")).toEqual({ root: "/srv/web-app" });
    expect(parseAppDirResponse('{"root":"/srv/mini-llm","name":"mini-llm","lang":"python"}')).toEqual({
      root: "/srv/mini-llm",
      name: "mini-llm",
      lang: "python",
    });
    expect(parseAppDirResponse("")).toBeUndefined();

    const qr = renderTerminalQr("http://192.168.1.42:8000");
    expect(qr.split("\n").length).toBeGreaterThan(8);
    expect(/[█▀▄]/.test(qr)).toBe(true);

    const emptyDir = makeTempDir("vs-web-empty-");
    expect(() => planWebDevice({ appDir: emptyDir })).toThrow(/No native app configuration or web server command/);

    const pyWebDir = makeTempDir("vs-web-py-");
    writeJson(path.join(pyWebDir, "vibestack.json"), {
      defaults: { lang: "python" },
      studio: { dev: "PYTHONPATH=.:src uv run --no-sync python -m mini_llm.server --port 8000" },
    });
    const lanPlan = planWebDevice({ appDir: pyWebDir, lanIps: ["192.168.1.50"] });
    expect(lanPlan.mode).toBe("web");
    expect(lanPlan.port).toBe(8000);
    expect(lanPlan.host).toBe("0.0.0.0");
    expect(lanPlan.networkUrls).toEqual(["http://192.168.1.50:8000"]);
    expect(lanPlan.warning).toBeTruthy();
    expect(lanPlan.qr).toBeTruthy();
    expect(lanPlan.serverCommand?.command).toBe("uv");
    expect(lanPlan.serverCommand?.env?.PYTHONPATH).toBe(".:src");
    expect(lanPlan.serverCommand?.args).toContain("--host");

    const androidSteps: string[] = [];
    const reusedResult = await runWebDevice({
      appDir: pyWebDir,
      platform: "android",
      target: "emulator-5554",
      probeAppDir: () => Promise.resolve({ root: pyWebDir, name: "mini-llm", lang: "python" }),
      executor: (step) => {
        androidSteps.push(`${step.command} ${step.args.join(" ")}`);
        return Promise.resolve({ ok: true, exitCode: 0, stdout: "", stderr: "" });
      },
    });
    expect(reusedResult.reused).toBe(true);
    expect(reusedResult.port).toBe(8000);
    expect(androidSteps.some((s) => s.includes("reverse tcp:8000 tcp:8000"))).toBe(true);
    expect(androidSteps.some((s) => s.includes("android.intent.action.VIEW"))).toBe(true);
  });

  it("fails cleanly when the web server command cannot be spawned", async () => {
    const dir = makeTempDir("vs-web-missing-bin-");
    writeJson(path.join(dir, "vibestack.json"), {
      defaults: { lang: "python" },
      studio: { dev: "vibestack-missing-binary-xyz --port 8123" },
    });
    await expect(runWebDevice({
      appDir: dir,
      lanIps: [],
      probeAppDir: () => Promise.resolve(undefined),
      probeAccepts: () => Promise.resolve(false),
    })).rejects.toThrow(/Web server could not be started \(vibestack-missing-binary-xyz\)/);
  });

  it("does not report a missing web server command as started when the port already accepts", async () => {
    const dir = makeTempDir("vs-web-missing-bin-port-open-");
    writeJson(path.join(dir, "vibestack.json"), {
      defaults: { lang: "python" },
      studio: { dev: "vibestack-missing-binary-xyz --port 8124" },
    });
    await expect(runWebDevice({
      appDir: dir,
      lanIps: [],
      probeAppDir: () => Promise.resolve(undefined),
      probeAccepts: () => Promise.resolve(true),
    })).rejects.toThrow(/Web server could not be started \(vibestack-missing-binary-xyz\)/);
  });

  it("plans and executes vibestack package --dry-run --json across polyglot targets and Dockerfiles", async () => {
    const hybridDir = makeTempDir("vs-pkg-hybrid-");
    writeJson(path.join(hybridDir, "vibestack.json"), {
      spec: {
        owners: {
          api: { dir: "crates/api", lang: "rust" },
          ml: { dir: "services/ml", lang: "python" },
          contracts: { dir: "contracts", lang: "solidity" },
          program: { dir: "programs/vault", lang: "solana" },
        },
      },
    });
    fs.mkdirSync(path.join(hybridDir, "crates", "api"), { recursive: true });
    fs.writeFileSync(path.join(hybridDir, "crates", "api", "Cargo.toml"), '[package]\nname = "api"\n', "utf8");
    fs.writeFileSync(path.join(hybridDir, "crates", "api", "Cargo.lock"), "version = 4\n", "utf8");
    fs.mkdirSync(path.join(hybridDir, "services", "ml"), { recursive: true });
    fs.writeFileSync(path.join(hybridDir, "services", "ml", "pyproject.toml"), '[project]\nname = "ml"\n', "utf8");
    fs.mkdirSync(path.join(hybridDir, "contracts", "script"), { recursive: true });
    fs.writeFileSync(path.join(hybridDir, "contracts", "foundry.toml"), "[profile.default]\n", "utf8");
    fs.writeFileSync(path.join(hybridDir, "contracts", "script", "Deploy.s.sol"), "// deploy\n", "utf8");
    fs.mkdirSync(path.join(hybridDir, "programs", "vault"), { recursive: true });
    fs.writeFileSync(path.join(hybridDir, "programs", "vault", "Anchor.toml"), "[programs.localnet]\n", "utf8");
    fs.writeFileSync(path.join(hybridDir, "Dockerfile"), "FROM debian:bookworm-slim\nCMD [\"true\"]\n", "utf8");

    const planned = planPackage(hybridDir, { hasBin: (bin) => bin === "uv" || bin === "anchor" });
    expect(planned.map((s) => `${s.target}:${s.label}`)).toEqual(expect.arrayContaining([
      "rust:cargo build --release",
      "python:uv build",
      "solidity:forge build --sizes",
      "solidity:forge script dry-run (script/Deploy.s.sol)",
      "solana:anchor build",
      "docker:verify Dockerfile",
    ]));
    expect(planned.find((s) => s.target === "rust")?.args).toContain("--locked");

    const cliDry = await runSpecCli(["package", "--dry-run", "--json"], hybridDir);
    expect(cliDry.code).toBe(0);
    const parsedDry = JSON.parse(cliDry.stdout) as { ok: boolean; dryRun: boolean; steps: { step: { target: string } }[] };
    expect(parsedDry.ok).toBe(true);
    expect(parsedDry.dryRun).toBe(true);
    expect(parsedDry.steps.map((s) => s.step.target)).toEqual(expect.arrayContaining(["rust", "python", "solidity", "solana", "docker"]));

    const everyDir = makeTempDir("vs-pkg-every-");
    writeJson(path.join(everyDir, "package.json"), { name: "every-demo", type: "module", scripts: { build: "echo ok" } });
    fs.writeFileSync(
      path.join(everyDir, "bos.app.ts"),
      'export const bosApp = { id: "demo-plugin", contract: {}, mounts: [{ route: "/demo" }] };\n',
      "utf8",
    );
    fs.writeFileSync(path.join(everyDir, "Dockerfile"), "FROM node:26-slim\n", "utf8");
    const liveEvery = await runPackage(everyDir, {
      runCommand: () => Promise.resolve({ ok: true, exitCode: 0, output: "built" }),
    });
    expect(liveEvery.ok).toBe(true);
    expect(liveEvery.steps.map((s) => s.step.target)).toEqual(["everything-dev", "everything-dev", "docker"]);

    const helpRes = await runSpecCli(["--help"], hybridDir);
    expect(helpRes.stdout).toContain("package");
    expect(helpRes.stdout).toContain("--only");
    expect(helpRes.stdout).toContain("--lang");
  });

  it("skips checkLint on polyglot repos without ESLint config or dependency even under a parent with node_modules/eslint", async () => {
    const parent = makeTempDir("vs-lint-parent-");
    const repoNodeModules = path.join(VIBESTACK_PKG_DIR, "node_modules");
    fs.symlinkSync(repoNodeModules, path.join(parent, "node_modules"), "dir");
    fs.writeFileSync(path.join(parent, "eslint.config.js"), "export default [];\n", "utf8");

    const polyglot = path.join(parent, "polyglot-app");
    writeJson(path.join(polyglot, "package.json"), { name: "polyglot-evm", type: "module" });
    fs.writeFileSync(path.join(polyglot, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n", "utf8");
    writeJson(path.join(polyglot, "apps/web/package.json"), { name: "@poly/web", type: "module" });
    fs.mkdirSync(path.join(polyglot, "apps/web/src"), { recursive: true });
    fs.writeFileSync(path.join(polyglot, "apps/web/src/App.tsx"), "export function App() { return null; }\n", "utf8");

    expect(await checkLint(polyglot)).toBeUndefined();

    writeJson(path.join(polyglot, "package.json"), { name: "polyglot-evm", type: "module", devDependencies: { eslint: "^10.14.0" } });
    const missingOwnConfig = await checkLint(polyglot);
    expect(missingOwnConfig?.status).toBe("fail");
    expect(missingOwnConfig?.detail).toContain("has no ESLint config in the project");
  });

  it("audits weakened Python and Rust lint/typecheck configs and probes Solidity audit + Solana Trident/Codama", async () => {
    const pyWeak = makeTempDir("vs-poly-lint-py-");
    writeJson(path.join(pyWeak, "vibestack.json"), { defaults: { lang: "python" } });
    writeJson(path.join(pyWeak, "pyrightconfig.json"), { typeCheckingMode: "basic", ignore: ["gen"] });
    const pyLint = checkPolyglotLintConfigs(pyWeak);
    expect(pyLint?.status).toBe("fail");
    expect(pyLint?.detail).toContain("typeCheckingMode");
    expect(pyLint?.detail).toContain("ignores gen/");

    const rustWeak = makeTempDir("vs-poly-lint-rust-");
    writeJson(path.join(rustWeak, "vibestack.json"), { defaults: { lang: "rust" } });
    fs.writeFileSync(path.join(rustWeak, "Cargo.toml"), '[package]\nname = "x"\n[lints.rust]\nunsafe_code = "allow"\n', "utf8");
    const rustLint = checkPolyglotLintConfigs(rustWeak);
    expect(rustLint?.status).toBe("fail");
    expect(rustLint?.detail).toContain("unsafe_code");

    const solAudit = makeTempDir("vs-sol-audit-");
    writeJson(path.join(solAudit, "vibestack.json"), { defaults: { lang: "solidity" }, stages: { verify: "audit" } });
    const solAuditExtras = await checkPolyglotToolchainExtras(solAudit, {
      findBinary: () => undefined,
      readVersion: () => Promise.resolve(undefined),
    });
    expect(solAuditExtras.map((c) => c.name)).toEqual(expect.arrayContaining(["slither", "aderyn"]));

    const solanaTrident = makeTempDir("vs-sol-trident-");
    writeJson(path.join(solanaTrident, "vibestack.json"), { defaults: { lang: "solana" } });
    fs.writeFileSync(path.join(solanaTrident, "Trident.toml"), "[fuzz]\n", "utf8");
    writeJson(path.join(solanaTrident, "codama.json"), { idl: "idl.json" });
    const solanaExtras = await checkPolyglotToolchainExtras(solanaTrident, {
      findBinary: () => undefined,
      readVersion: () => Promise.resolve(undefined),
    });
    expect(solanaExtras.map((c) => c.name)).toEqual(expect.arrayContaining(["trident", "codama"]));
  });

  it("aligns cargo-deny doctor severity/install with deny.toml and checks globbed workspace member lint downgrades", async () => {
    const denyDir = makeTempDir("vs-doc-deny-");
    writeJson(path.join(denyDir, "vibestack.json"), { defaults: { lang: "rust" } });
    fs.writeFileSync(path.join(denyDir, "deny.toml"), "[advisories]\n", "utf8");
    const mockMissing = {
      findBinary: (name: string) => (name === "cargo" ? "/mock/cargo" : undefined),
      readVersion: () => Promise.resolve(undefined),
    };
    const denyExtras = await checkPolyglotToolchainExtras(denyDir, mockMissing);
    expect(denyExtras.find((c) => c.name === "cargo-deny")?.status).toBe("fail");
    const remedy = denyExtras.find((c) => c.name === "cargo-deny")?.detail;
    expect(remedy).toContain("cargo install --locked cargo-deny");
    expect(remedy).not.toContain("skip");

    const installed: { cmd: string; args: readonly string[] }[] = [];
    const actions = await installPolyglotToolchains(denyDir, {
      ...mockMissing,
      runInstall: (cmd, args) => {
        installed.push({ cmd, args });
        return Promise.resolve({ ok: true, output: "" });
      },
    });
    expect(actions).toContain("cargo install --locked cargo-deny");
    expect(installed.some((c) => c.args.includes("cargo-deny"))).toBe(true);

    const skippedDenyDir = makeTempDir("vs-doc-deny-skip-");
    writeJson(path.join(skippedDenyDir, "vibestack.json"), {
      defaults: { lang: "rust" },
      stages: { audit: "skip" },
    });
    fs.writeFileSync(path.join(skippedDenyDir, "deny.toml"), "[advisories]\n", "utf8");
    const skippedExtras = await checkPolyglotToolchainExtras(skippedDenyDir, mockMissing);
    expect(skippedExtras.find((c) => c.name === "cargo-deny")).toBeUndefined();
    const skippedActions = await installPolyglotToolchains(skippedDenyDir, {
      ...mockMissing,
      runInstall: () => Promise.resolve({ ok: true, output: "" }),
    });
    expect(skippedActions).not.toContain("cargo install --locked cargo-deny");

    const wsWeak = makeTempDir("vs-poly-lint-ws-");
    writeJson(path.join(wsWeak, "vibestack.json"), { defaults: { lang: "rust" } });
    fs.writeFileSync(path.join(wsWeak, "Cargo.toml"), '[workspace]\nmembers = ["gen", "crates/*"]\n', "utf8");
    fs.mkdirSync(path.join(wsWeak, "gen"), { recursive: true });
    fs.writeFileSync(path.join(wsWeak, "gen/Cargo.toml"), '[package]\nname = "ws-gen"\n[lints.rust]\nunsafe_code = "allow"\n', "utf8");
    fs.mkdirSync(path.join(wsWeak, "crates/api"), { recursive: true });
    fs.writeFileSync(
      path.join(wsWeak, "crates/api/Cargo.toml"),
      '[package]\nname = "ws-api"\n[lints.rust]\nunsafe_code = "warn"\n[lints.clippy]\nunwrap_used = { level = "warn" }\n',
      "utf8",
    );
    const wsLint = checkPolyglotLintConfigs(wsWeak);
    expect(wsLint?.status).toBe("fail");
    expect(wsLint?.detail).toContain("crates/api/Cargo.toml");
    expect(wsLint?.detail).toContain("unsafe_code");
    expect(wsLint?.detail).toContain("unwrap_used");
    expect(wsLint?.detail).not.toContain("gen/Cargo.toml");
  });

  it("targets Kani verification to crates with harnesses and reports clearly when none exist", async () => {
    const wsDir = makeTempDir("vs-kani-targets-");
    fs.writeFileSync(path.join(wsDir, "Cargo.toml"), '[workspace]\nmembers = ["gen", "crates/*"]\n', "utf8");
    fs.mkdirSync(path.join(wsDir, "gen/src"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "gen/Cargo.toml"), '[package]\nname = "demo-gen"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(wsDir, "gen/src/lib.rs"), "#[cfg(kani)]\nmod kani_proofs {}\n", "utf8");
    fs.mkdirSync(path.join(wsDir, "crates/core/src"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "crates/core/Cargo.toml"), '[package]\nname = "demo-core"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(wsDir, "crates/core/src/lib.rs"), "#[kani::proof]\nfn verify_core() {}\n", "utf8");
    fs.mkdirSync(path.join(wsDir, "crates/cli/src"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "crates/cli/Cargo.toml"), '[package]\nname = "demo-cli"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(wsDir, "crates/cli/src/main.rs"), "fn main() {}\n", "utf8");

    const targeted = resolveKaniTargetInvocations(wsDir);
    expect(targeted).toEqual([
      { args: ["kani", "-p", "demo-core"], label: "demo-core" },
      { args: ["kani", "-p", "demo-gen"], label: "demo-gen" },
    ]);

    const standaloneDir = makeTempDir("vs-kani-standalone-gen-");
    fs.writeFileSync(path.join(standaloneDir, "Cargo.toml"), '[package]\nname = "app"\nversion = "0.1.0"\n', "utf8");
    fs.mkdirSync(path.join(standaloneDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(standaloneDir, "src/lib.rs"), "pub fn ok() {}\n", "utf8");
    fs.mkdirSync(path.join(standaloneDir, "gen/src"), { recursive: true });
    fs.writeFileSync(path.join(standaloneDir, "gen/Cargo.toml"), '[package]\nname = "app-gen"\nversion = "0.1.0"\n', "utf8");
    fs.writeFileSync(path.join(standaloneDir, "gen/src/lib.rs"), "#[cfg(kani)]\nmod kani_proofs {}\n", "utf8");
    expect(resolveKaniTargetInvocations(standaloneDir)).toEqual([
      { args: ["kani", "--manifest-path", path.join(standaloneDir, "gen", "Cargo.toml")], label: "app-gen" },
    ]);

    const emptyDir = makeTempDir("vs-kani-empty-");
    writeJson(path.join(emptyDir, "vibestack.json"), { defaults: { lang: "rust" }, stages: { verify: "kani" } });
    fs.writeFileSync(path.join(emptyDir, "Cargo.toml"), '[package]\nname = "empty"\nversion = "0.1.0"\n', "utf8");
    fs.mkdirSync(path.join(emptyDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(emptyDir, "src/lib.rs"), "pub fn ok() {}\n", "utf8");
    expect(resolveKaniTargetInvocations(emptyDir)).toEqual([]);

    const fakeBin = makeTempDir("vs-kani-bin-");
    const logFile = path.join(fakeBin, "cargo.log");
    fs.writeFileSync(path.join(fakeBin, "cargo-kani"), "#!/bin/sh\necho 'cargo-kani 0.56.0'\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(fakeBin, "cargo"),
      `#!/bin/sh\necho "$*" >> "${logFile}"\nn=1\nif [ "$3" = demo-gen ] && [ -f "${fakeBin}/empty" ]; then n=0; fi\necho "Complete - $n successfully verified harnesses, 0 failures, $n total."\n`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    process.env.PATH = `${fakeBin}:${prevPath ?? ""}`;
    try {
      const memory = { root: emptyDir, dir: openCache(emptyDir), used: new Set<string>(), wrote: false, fresh: true };
      const noHarnessRes = await rustTarget.verify!({
        root: emptyDir,
        ownerDir: emptyDir,
        dirPrefix: "",
        owner: ownerConfigFor(emptyDir, ""),
        specs: [],
        models: new Map(),
        memory,
      });
      expect(noHarnessRes?.ok).toBe(false);
      expect(noHarnessRes?.summary).toContain("no Kani harnesses");

      writeJson(path.join(wsDir, "vibestack.json"), { defaults: { lang: "rust" }, stages: { verify: "kani" } });
      const wsMemory = { root: wsDir, dir: openCache(wsDir), used: new Set<string>(), wrote: false, fresh: true };
      const verifyWorkspace = () => rustTarget.verify!({
        root: wsDir,
        ownerDir: wsDir,
        dirPrefix: "",
        owner: ownerConfigFor(wsDir, ""),
        specs: [],
        models: new Map(),
        memory: wsMemory,
      });
      const wsRes = await verifyWorkspace();
      expect(wsRes?.ok).toBe(true);
      expect(wsRes?.summary).toContain("Kani verified 2 harnesses");
      expect(wsRes?.summary).toContain("demo-core, demo-gen");
      const logged = fs.readFileSync(logFile, "utf8");
      expect(logged).toContain("kani -p demo-core --output-format terse");
      expect(logged).toContain("kani -p demo-gen --output-format terse");
      expect(logged).not.toContain("demo-cli");
      fs.writeFileSync(path.join(fakeBin, "empty"), "");
      const partial = await verifyWorkspace();
      expect(partial?.ok).toBe(false);
      expect(partial?.summary).toContain("Kani did not confirm any complete proof run (demo-gen)");
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
