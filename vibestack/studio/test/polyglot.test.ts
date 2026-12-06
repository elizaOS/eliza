import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deviceView } from "../src/device.ts";
import { closeSimWorker, locateGenModule, simulateModule } from "../src/graph.ts";
import { ensurePreview } from "../src/preview.ts";
import {
  appScript,
  buildCommand,
  checkCommand,
  componentsOf,
  devCommand,
  hasReactOwner,
  parseCommandString,
  projectName,
} from "../src/project.ts";

const tmpDirs: string[] = [];

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await closeSimWorker();
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('polyglot Studio project metadata (spec/index.md, "Story: Preview the app")', () => {
  it("resolves projectName across package.json, Cargo.toml, pyproject.toml, foundry.toml, and dirname", () => {
    const pkgDir = makeTempDir("studio-name-pkg-");
    writeFiles(pkgDir, { "package.json": JSON.stringify({ name: "@acme/web" }) });
    expect(projectName(pkgDir)).toBe("@acme/web");

    const rustDir = makeTempDir("studio-name-rust-");
    writeFiles(rustDir, {
      "Cargo.toml": '[package]\n# comment\nname = "ledger-core"\nversion = "0.1.0"\n\n[dependencies]\nserde = "1"\n',
    });
    expect(projectName(rustDir)).toBe("ledger-core");

    const pyDir = makeTempDir("studio-name-py-");
    writeFiles(pyDir, {
      "pyproject.toml": '[project]\nname = "forecast-engine"\nversion = "0.2.0"\n',
    });
    expect(projectName(pyDir)).toBe("forecast-engine");

    const foundryDir = makeTempDir("studio-name-foundry-");
    writeFiles(foundryDir, {
      "foundry.toml": '[profile.default]\nsrc = "src"\nout = "out"\n',
    });
    expect(projectName(foundryDir)).toBe(path.basename(foundryDir));
  });

  it('supports vibestack.json#studio.{dev,build,check} and polyglot build/check fallbacks (spec/index.md, "Story: Build the app"; spec/index.md, "Story: Check")', () => {
    expect(parseCommandString('uv run uvicorn "app:app" --reload')).toEqual(["uv", ["run", "uvicorn", "app:app", "--reload"]]);

    const configuredDir = makeTempDir("studio-cfg-");
    writeFiles(configuredDir, {
      "vibestack.json": JSON.stringify({
        studio: {
          dev: "cargo run --bin server",
          build: "cargo build --release",
          check: "vibestack check --strict",
        },
      }),
    });
    expect(appScript(configuredDir)).toBe("cargo run --bin server");
    expect(devCommand(configuredDir)).toEqual(["cargo", ["run", "--bin", "server"]]);
    expect(buildCommand(configuredDir)).toEqual(["cargo", ["build", "--release"]]);
    expect(checkCommand(configuredDir)).toBe("vibestack check --strict");

    const rustDir = makeTempDir("studio-rust-auto-");
    writeFiles(rustDir, {
      "Cargo.toml": '[package]\nname = "engine"\nversion = "0.1.0"\n',
    });
    expect(buildCommand(rustDir)).toEqual(["cargo", ["build"]]);
    expect(checkCommand(rustDir)).toBe("vibestack check");

    const foundryDir = makeTempDir("studio-foundry-auto-");
    writeFiles(foundryDir, {
      "foundry.toml": '[profile.default]\nsrc = "src"\n',
    });
    expect(buildCommand(foundryDir)).toEqual(["forge", ["build"]]);
    expect(checkCommand(foundryDir)).toBe("vibestack check");
  });

  it("hides Components and returns mode 'none' preview when no React owner exists or studio.components is false", async () => {
    const rustDir = makeTempDir("studio-no-react-");
    writeFiles(rustDir, {
      "Cargo.toml": '[package]\nname = "vault"\nversion = "0.1.0"\n',
      "vibestack.json": JSON.stringify({
        spec: { owners: { vault: { dir: "crates/vault", lang: "rust" } } },
      }),
      "crates/vault/Cargo.toml": '[package]\nname = "vault"\nversion = "0.1.0"\n',
      "generated/stories/catalog.json": JSON.stringify({ version: 1, components: [{ id: "c1", name: "Card", source: { file: "src/Card.tsx" }, stories: [] }] }),
    });

    expect(hasReactOwner(rustDir)).toBe(false);
    expect(componentsOf(rustDir)).toBeUndefined();
    expect(await ensurePreview(rustDir)).toEqual({ url: null, mode: "none" });

    const disabledReactDir = makeTempDir("studio-components-false-");
    writeFiles(disabledReactDir, {
      "package.json": JSON.stringify({ name: "web-app" }),
      "vibestack.json": JSON.stringify({ studio: { components: false } }),
      "generated/stories/catalog.json": JSON.stringify({ version: 1, components: [{ id: "c1", name: "Button", source: { file: "src/Button.tsx" }, stories: [] }] }),
    });
    expect(hasReactOwner(disabledReactDir)).toBe(false);
    expect(componentsOf(disabledReactDir)).toBeUndefined();

    const enabledReactDir = makeTempDir("studio-react-ok-");
    writeFiles(enabledReactDir, {
      "package.json": JSON.stringify({ name: "web-app" }),
      "generated/stories/catalog.json": JSON.stringify({ version: 1, components: [{ id: "c1", name: "Button", source: { file: "src/Button.tsx" }, stories: [] }] }),
    });
    expect(hasReactOwner(enabledReactDir)).toBe(true);
    expect(componentsOf(enabledReactDir)?.components).toHaveLength(1);
  });
});

describe('polyglot Studio deviceView (spec/index.md, "Story: Preview the app")', () => {
  it("surfaces Capacitor --capacitor commands on macOS and Linux", async () => {
    const root = makeTempDir("studio-cap-");
    writeFiles(root, {
      "package.json": JSON.stringify({ name: "cap-app", scripts: { cli: "node packages/cli/src/main.ts" } }),
      "apps/app/package.json": JSON.stringify({ name: "app" }),
      "apps/app/capacitor.config.ts": 'export default { appId: "dev.vibestack.app", appName: "App" };\n',
    });

    const macView = await deviceView(root, undefined, { platform: "darwin" });
    expect(macView.commands).toEqual([
      { device: "phone", command: "pnpm cli device" },
      { device: "ios", command: "pnpm cli device --capacitor --ios --host 127.0.0.1" },
      { device: "android", command: "pnpm cli device --capacitor --android --host 127.0.0.1" },
    ]);

    const linuxView = await deviceView(root, undefined, { platform: "linux" });
    expect(linuxView.commands).toEqual([
      { device: "phone", command: "pnpm cli device" },
      { device: "android", command: "pnpm cli device --capacitor --android --host 127.0.0.1" },
    ]);
  });

  it("surfaces Tauri device commands without requiring package.json cli script", async () => {
    const root = makeTempDir("studio-tauri-");
    writeFiles(root, {
      "src-tauri/tauri.conf.json": JSON.stringify({ productName: "DeskApp" }),
    });

    const macView = await deviceView(root, undefined, { platform: "darwin" });
    expect(macView.commands).toEqual([
      { device: "ios", command: "vibestack device --tauri --ios" },
      { device: "android", command: "vibestack device --tauri --android" },
    ]);
  });

  it("surfaces UniFFI device commands for Rust Core + UniFFI repositories", async () => {
    const root = makeTempDir("studio-uniffi-");
    writeFiles(root, {
      "crates/core/uniffi.toml": 'cdylib_name = "core"\n',
      "crates/core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
    });

    const macView = await deviceView(root, undefined, { platform: "darwin" });
    expect(macView.commands).toEqual([
      { device: "ios", command: "vibestack device --uniffi --ios" },
      { device: "android", command: "vibestack device --uniffi --android" },
    ]);

    const linuxView = await deviceView(root, undefined, { platform: "linux" });
    expect(linuxView.commands).toEqual([
      { device: "android", command: "vibestack device --uniffi --android" },
    ]);
  });
});

describe('polyglot Studio model simulation (spec/index.md, "Story: Preview the app")', () => {
  it("prefers the oracle, keeps model files inside the project, and preserves wide integers", async () => {
    const root = makeTempDir("studio-oracle-");
    const outside = makeTempDir("studio-outside-");
    writeFiles(outside, { "secret.ts": "export const secret = 42;\n" });
    const wideModule = [
      `export const initial = { balance: 115792089237316195423570985008687907853269984665640564039457584007913129639930n };`,
      `export function enabled(s, e) { return e.type === "bump" && typeof e.delta === "bigint"; }`,
      `export function step(s, e) { return enabled(s, e) ? { balance: s.balance + e.delta } : s; }`,
      `export function inv(s) { return s.balance >= 0n; }`,
      `export function parseState(raw) { return raw && typeof raw === "object" && typeof raw.balance === "string" ? { balance: BigInt(raw.balance) } : undefined; }`,
      `export function parseEvent(raw) { return raw && typeof raw === "object" && raw.type === "bump" && typeof raw.delta === "string" ? { type: "bump", delta: BigInt(raw.delta) } : undefined; }`,
      ``,
    ].join("\n");

    writeFiles(root, {
      "package.json": JSON.stringify({ name: "oracle-test", type: "module" }),
      "vibestack.json": JSON.stringify({
        cacheDir: ".custom-cache",
        spec: { owners: { billing: { dir: "services/billing", lang: "ts" } } },
      }),
      "spec/billing/index.md": "# Billing\n",
      "gen/vault.ts": "export const initial = { balance: 0n };\n",
      "services/billing/gen/billing.ts": "export const initial = { total: 1n };\n",
      ".custom-cache/oracle/vault.ts": wideModule,
    });
    const oracleDir = path.join(root, ".custom-cache", "oracle");

    expect(locateGenModule(root, "vault")).toBe(fs.realpathSync(path.join(oracleDir, "vault.ts")));
    expect(locateGenModule(root, "billing")).toBe(fs.realpathSync(path.join(root, "services/billing/gen/billing.ts")));
    expect(locateGenModule(root, "../secret")).toBeUndefined();
    expect(locateGenModule(root, "vault.ts")).toBeUndefined();
    expect(locateGenModule(root, "a/b")).toBeUndefined();
    expect(locateGenModule(root, "")).toBeUndefined();

    fs.symlinkSync(path.join(outside, "secret.ts"), path.join(oracleDir, "escaped.ts"));
    expect(locateGenModule(root, "escaped")).toBeUndefined();

    const simInit = await simulateModule(root, "vault", {});
    expect(simInit.available).toBe(true);
    expect(simInit.state).toEqual({ balance: "115792089237316195423570985008687907853269984665640564039457584007913129639930" });
    expect(() => JSON.stringify(simInit)).not.toThrow();

    const simStep = await simulateModule(root, "vault", {
      state: simInit.state,
      event: { type: "bump", delta: "5" },
    });
    expect(simStep.available).toBe(true);
    expect(simStep.state).toEqual({ balance: "115792089237316195423570985008687907853269984665640564039457584007913129639935" });
  });
});
