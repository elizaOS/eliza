import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { installChromium, MISSING_PLAYWRIGHT_MESSAGE, resolveChromiumPath } from "../../chromium.ts";
import { explore, MISSING_BOMBADIL_MESSAGE } from "../../explore.ts";
import { genManifestInputs, tryFastCheck, tryFastGen, writeCheckManifest, writeGenManifest } from "../../gen-fast.ts";
import { loadConfig } from "../../config.ts";
import { toolchainFingerprint } from "../../toolchain.ts";
import type { TargetBackend } from "../../targets/types.ts";
import { readProjectLayers } from "../machine.ts";
import { detectTargetPresets, mergePresetLayers } from "../presets.ts";
import { requirementsFor, route, type Requirements } from "../project.ts";

const GB = 1024 ** 3;
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("detectTargetPresets & remote layering", () => {
  it("keeps default resources, setup and implicit provisioning in Node projects", () => {
    const root = makeTempDir("vs-preset-node-");
    writeFiles(root, { "package.json": JSON.stringify({ dependencies: { vibestack: "0.3.4" } }) });

    const layers = readProjectLayers({ path: root, commonDir: root });
    const needs = requirementsFor(layers, "check");
    expect(needs.memoryBytes).toBe(6 * GB);
    expect(needs.cpus).toBe(4);
    expect(needs.setup).toEqual(["pnpm install --frozen-lockfile --prefer-offline"]);
    expect(layers.some((layer) => layer.provision)).toBe(false);
  });

  it("detects Rust preset with cargo fetch, target lazyOutputs, sccache, and 8 GB memory", () => {
    const root = makeTempDir("vs-preset-rust-");
    writeFiles(root, {
      "Cargo.toml": '[package]\nname = "vault"\nversion = "0.1.0"\n',
    });

    const preset = detectTargetPresets(root);
    expect(preset.setup).toEqual(["cargo fetch --locked"]);
    expect(preset.setupInputs).toEqual(expect.arrayContaining(["Cargo.toml", "Cargo.lock", "**/Cargo.toml", "rust-toolchain.toml"]));
    expect(preset.lazyOutputs).toEqual(expect.arrayContaining(["target/**", "**/target/**", "gen/traces/**"]));
    expect(preset.provision).toContain("which sccache || cargo install sccache --locked");
    expect(preset.env).toEqual(["RUSTC_WRAPPER=sccache", "CARGO_INCREMENTAL=0"]);
    expect(preset.memoryGb).toBe(8);
  });

  it("detects Python preset with uv sync and .venv lazyOutputs", () => {
    const root = makeTempDir("vs-preset-py-");
    writeFiles(root, {
      "pyproject.toml": '[project]\nname = "analytics"\nversion = "0.1.0"\n',
    });

    const preset = detectTargetPresets(root);
    expect(preset.setup).toEqual(["uv sync --frozen"]);
    expect(preset.setupInputs).toEqual(expect.arrayContaining(["pyproject.toml", "uv.lock", ".python-version"]));
    expect(preset.lazyOutputs).toEqual(expect.arrayContaining([".venv/**", "**/.venv/**", "**/__pycache__/**", "gen/traces/**"]));
    expect(preset.provision).toContain("which uv || curl -LsSf https://astral.sh/uv/install.sh | sh");
    expect(preset.memoryGb).toBe(6);
  });

  it("detects Foundry preset with forge install and out/cache lazyOutputs", () => {
    const root = makeTempDir("vs-preset-foundry-");
    writeFiles(root, {
      "foundry.toml": "[profile.default]\nsrc = \"src\"\n",
    });

    const preset = detectTargetPresets(root);
    expect(preset.setup).toEqual(["forge install --no-commit"]);
    expect(preset.setupInputs).toEqual(expect.arrayContaining(["foundry.toml", "remappings.txt", ".gitmodules"]));
    expect(preset.lazyOutputs).toEqual(expect.arrayContaining(["out/**", "cache/**", "**/out/**", "**/cache/**", "gen/traces/**"]));
    expect(preset.provision).toEqual(expect.arrayContaining(["which forge || foundryup", "which halmos || uv tool install halmos"]));
    expect(preset.memoryGb).toBe(8);
  });

  it("detects Solana preset with 10 GB memory and cargo fetch", () => {
    const root = makeTempDir("vs-preset-solana-");
    writeFiles(root, {
      "Anchor.toml": "[programs.localnet]\nvault = \"11111111111111111111111111111111\"\n",
      "Cargo.toml": "[workspace]\nmembers = [\"programs/*\"]\n",
    });

    const preset = detectTargetPresets(root);
    expect(preset.setup).toEqual(["cargo fetch --locked"]);
    expect(preset.setupInputs).toEqual(expect.arrayContaining(["Anchor.toml", "Cargo.toml", "Cargo.lock"]));
    expect(preset.lazyOutputs).toEqual(expect.arrayContaining(["target/**", "gen/traces/**"]));
    expect(preset.memoryGb).toBe(10);
    expect(preset.cpus).toBe(4);
  });

  it("union-merges hybrid Rust + TS repositories without duplicating shared entries", () => {
    const root = makeTempDir("vs-preset-hybrid-");
    writeFiles(root, {
      "package.json": JSON.stringify({ name: "hybrid-app", private: true }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            api: { dir: "crates/api", lang: "rust" },
            web: { dir: "apps/web", lang: "ts" },
          },
        },
      }),
      "crates/api/Cargo.toml": '[package]\nname = "api"\nversion = "0.1.0"\n',
      "apps/web/package.json": JSON.stringify({ name: "web" }),
    });

    const preset = detectTargetPresets(root);
    expect(preset.setup).toEqual(["pnpm install --frozen-lockfile --prefer-offline", "cargo fetch --locked"]);
    expect(preset.lazyOutputs?.filter((item) => item === "gen/traces/**")).toHaveLength(1);
    expect(preset.lazyOutputs).toEqual(expect.arrayContaining(["target/**", "gen/traces/**"]));
    expect(preset.memoryGb).toBe(8);
    expect(preset.cpus).toBe(4);
    expect(preset.env).toEqual(["RUSTC_WRAPPER=sccache", "CARGO_INCREMENTAL=0"]);
  });

  it("applies automatic presets beneath marker fallback and checked-out project overrides", () => {
    const root = makeTempDir("vs-preset-precedence-");
    writeFiles(root, {
      "Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
      "vibestack-remote.json": JSON.stringify({ project: { memoryGb: 24, cpus: 8 } }),
      "vibestack.json": JSON.stringify({ remote: { memoryGb: 16, setup: ["cargo fetch --offline"] } }),
    });

    const needs = requirementsFor(readProjectLayers({ path: root, commonDir: root }), "check");
    expect(needs.memoryBytes).toBe(16 * GB);
    expect(needs.cpus).toBe(8);
    expect(needs.setup).toEqual(["cargo fetch --offline"]);
    expect(needs.envValues).toEqual({ RUSTC_WRAPPER: "sccache", CARGO_INCREMENTAL: "0" });
  });

  it("adds normal doctor provisioning to a hybrid unless either project layer declares its own", () => {
    const root = makeTempDir("vs-preset-hybrid-provision-");
    writeFiles(root, { "package.json": "{}", "Cargo.toml": "[workspace]\n" });
    const worktree = { path: root, commonDir: root };
    const doctor = "pnpm exec vibestack doctor --install";
    const defaults = (project: string) => {
      expect(project).toBe(root);
      return [doctor];
    };
    const implicit = requirementsFor(readProjectLayers(worktree, defaults), "check");
    expect(implicit.provision).toEqual(["which sccache || cargo install sccache --locked", doctor]);

    const failIfDefaultRead = () => { throw new Error("the explicit provision should override the fallback"); };
    writeFiles(root, { "vibestack-remote.json": JSON.stringify({ project: { provision: ["install-from-marker"] } }) });
    const marker = requirementsFor(readProjectLayers(worktree, failIfDefaultRead), "check");
    expect(marker.provision).toEqual(["install-from-marker"]);

    writeFiles(root, { "vibestack.json": JSON.stringify({ remote: { provision: [] } }) });
    const checkedOut = requirementsFor(readProjectLayers(worktree, failIfDefaultRead), "check");
    expect(checkedOut.provision).toEqual([]);
  });

  it("routes polyglot tools through vsr remotely while keeping vibestack device local", () => {
    const needs = (script: string | null): Requirements => requirementsFor([], script);
    expect(route("vsr", ["cargo", "test"], needs)).toEqual({ where: "remote", argv: ["cargo", "test"], script: "cargo" });
    expect(route("vsr", ["uv", "run", "pytest"], needs)).toEqual({ where: "remote", argv: ["uv", "run", "pytest"], script: "uv" });
    expect(route("vsr", ["forge", "test"], needs)).toEqual({ where: "remote", argv: ["forge", "test"], script: "forge" });
    expect(route("vsr", ["vibestack", "check"], needs)).toEqual({ where: "remote", argv: ["vibestack", "check"], script: "vibestack" });

    expect(route("vsr", ["vibestack", "device", "--ios"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["exec", "vibestack", "device", "--capacitor", "--android"], needs)).toEqual({ where: "local" });
    expect(route("pnpm", ["cli", "device", "--ios"], needs)).toEqual({ where: "local" });
  });

  it("merges empty preset layers cleanly", () => {
    expect(mergePresetLayers([])).toEqual({});
  });
});

describe("optional Playwright & Bombadil graceful fallbacks", () => {
  it("declares playwright and @antithesishq/bombadil as optional peerDependencies or devDependencies (never required dependencies)", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const vsPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };

    const tplPath = path.join(repoRoot, "template/package.json");
    if (fs.existsSync(tplPath)) {
      const tplPkg = JSON.parse(fs.readFileSync(tplPath, "utf8")) as { devDependencies?: Record<string, string> };
      expect(vsPkg.dependencies?.playwright).toBeUndefined();
      expect(vsPkg.dependencies?.["@antithesishq/bombadil"]).toBeUndefined();
      expect(vsPkg.peerDependencies?.playwright).toBeTruthy();
      expect(vsPkg.peerDependencies?.["@antithesishq/bombadil"]).toBeTruthy();
      expect(vsPkg.peerDependenciesMeta?.playwright?.optional).toBe(true);
      expect(vsPkg.peerDependenciesMeta?.["@antithesishq/bombadil"]?.optional).toBe(true);
      expect(tplPkg.devDependencies?.playwright).toBe("catalog:");
      expect(tplPkg.devDependencies?.["@antithesishq/bombadil"]).toBe("catalog:");
    } else {
      expect(vsPkg.dependencies?.playwright ?? vsPkg.devDependencies?.playwright ?? vsPkg.peerDependencies?.playwright).toBeTruthy();
      expect(vsPkg.dependencies?.["@antithesishq/bombadil"] ?? vsPkg.devDependencies?.["@antithesishq/bombadil"] ?? vsPkg.peerDependencies?.["@antithesishq/bombadil"]).toBeTruthy();
    }
  });

  it("returns actionable message instead of MODULE_NOT_FOUND when Playwright is absent", async () => {
    const root = makeTempDir("vs-no-pw-");
    await expect(installChromium("full", root, { resolvePlaywright: () => undefined })).rejects.toThrow(MISSING_PLAYWRIGHT_MESSAGE);
    expect(await resolveChromiumPath(root, { resolvePlaywright: () => undefined })).toBeUndefined();
  });

  it("skips explore cleanly with an actionable message when Bombadil is absent", async () => {
    const root = makeTempDir("vs-no-bombadil-");
    writeFiles(root, {
      "index.html": "<!doctype html><html><body>Hello</body></html>\n",
      "package.json": JSON.stringify({ name: "web-app", scripts: { dev: "vite" } }),
    });
    const rows = await explore(
      root,
      async (_key, run) => run(),
      "normal",
      root,
      { findBombadil: () => undefined },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]![0]).toBe(true);
    expect(rows[0]![1]).toBe("skipped");
    expect(rows[0]![2]).toContain(MISSING_BOMBADIL_MESSAGE);
  });
});

describe("polyglot toolchainFingerprint and gen-fast v3", () => {
  it("omits targetToolchains for TS-only targets and caches non-TS target fingerprints via lasting()", async () => {
    const tsOnly = await toolchainFingerprint({ formal: false, targets: ["ts"] });
    expect("targetToolchains" in tsOnly).toBe(false);
    expect(tsOnly.vibelang).toBeNull();

    const rustRoot = makeTempDir("vs-tc-rust-");
    writeFiles(rustRoot, {
      "Cargo.toml": '[package]\nname = "engine"\nversion = "0.1.0"\n',
    });

    let calls = 0;
    const mockRustBackend: TargetBackend = {
      id: "rust",
      label: "Rust",
      mode: "native-core",
      extensions: [".rs"],
      manifestFiles: ["Cargo.toml"],
      lockFiles: ["Cargo.lock"],
      ignoreDirs: ["target"],
      emitOwner: () => ({ files: [] }),
      typecheck: () => Promise.resolve(undefined),
      fingerprint: () => {
        calls++;
        return Promise.resolve({ id: "rust", version: "rustc 1.85.0-test" });
      },
    };

    const first = await toolchainFingerprint({
      formal: false,
      root: rustRoot,
      targets: ["rust"],
      resolveTarget: (lang) => (lang === "rust" ? mockRustBackend : undefined),
    });
    expect(first.vibelang).toBeNull();
    expect(first.targetToolchains).toEqual({ rust: { id: "rust", version: "rustc 1.85.0-test" } });
    expect(calls).toBe(1);

    const second = await toolchainFingerprint({
      formal: false,
      root: rustRoot,
      targets: ["rust"],
      resolveTarget: (lang) => (lang === "rust" ? mockRustBackend : undefined),
    });
    expect(second.targetToolchains).toEqual({ rust: { id: "rust", version: "rustc 1.85.0-test" } });
    expect(calls).toBe(1);
  });

  it("discovers arbitrary polyglot owner dirs in gen-fast and writes version 3 manifests", () => {
    const root = makeTempDir("vs-gen-fast-poly-");
    writeFiles(root, {
      "vibestack.json": JSON.stringify({
        spec: {
          owners: {
            vault: { dir: "crates/vault", lang: "rust" },
          },
        },
      }),
      "spec/index.md": "# Vault\n",
      "spec/vault/index.md": "# Vault Core\n",
      "crates/vault/Cargo.toml": '[package]\nname = "vault"\nversion = "0.1.0"\n',
      "crates/vault/src/lib.rs": "pub fn ok() -> bool { true }\n",
      "crates/vault/gen/vault.rs": "pub struct State;\n",
      "gen/index.ts": "export const ok = true;\n",
    });

    const inputs = genManifestInputs(root);
    expect(inputs).toBeDefined();
    expect(inputs!.dirs).toEqual(["", "crates/vault/"]);

    const keyBefore = inputs!.key;
    writeFiles(root, {
      "crates/vault/Cargo.toml": '[package]\nname = "vault"\nversion = "0.2.0"\n',
    });
    const afterEdit = genManifestInputs(root);
    expect(afterEdit).toBeDefined();
    expect(afterEdit!.key).not.toBe(keyBefore);

    const pastMs = Date.now() + 60_000;
    writeGenManifest(root, afterEdit!.key, pastMs);
    const savedGen = JSON.parse(fs.readFileSync(path.join(root, ".spec-cache/gen-manifest.json"), "utf8")) as { version: number; key: string };
    expect(savedGen.version).toBe(3);
    expect(savedGen.key).toBe(afterEdit!.key);

    const config = loadConfig(root);
    writeCheckManifest(
      root,
      afterEdit!.dirs,
      config.spec,
      [],
      [{ ok: true, stage: "model", summary: "ok", detail: "" }],
      "done",
      pastMs,
      [],
      false,
    );
    const savedCheck = JSON.parse(fs.readFileSync(path.join(root, ".spec-cache/check-manifest.json"), "utf8")) as {
      version: number;
      toolchainStamps: [string, string][];
    };
    expect(savedCheck.version).toBe(3);
    expect(savedCheck.toolchainStamps.some(([k]) => k.startsWith("target:rust:crates/vault:"))).toBe(true);

    // Backdate manifest inputs relative to timeOrigin is not guaranteed in vitest; verify v2 manifests are rejected cleanly.
    fs.writeFileSync(path.join(root, ".spec-cache/gen-manifest.json"), JSON.stringify({ ...savedGen, version: 2 }), "utf8");
    expect(tryFastGen(root)).toBe(false);
    fs.writeFileSync(path.join(root, ".spec-cache/check-manifest.json"), JSON.stringify({ ...savedCheck, version: 2 }), "utf8");
    expect(tryFastCheck(root)).toBeUndefined();
  });
});
