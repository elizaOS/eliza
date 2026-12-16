import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { candidatePortsFor, deviceView, parseAppDirResponse } from "../src/device.ts";
import { Simulator, locateGenModule } from "../src/graph.ts";
import { formatAppCommand, markComponentsUnavailable, shouldFetchComponents } from "../src/page/projectView.ts";
import { ensurePreview } from "../src/preview.ts";
import {
  appScript,
  buildCommand,
  checkCommand,
  checkRunCommand,
  componentsOf,
  devCommand,
  hasReactOwner,
  parseCommandString,
  projectName,
  specCommand,
  type Snapshot,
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

afterEach(() => {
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

  it('supports vibestack.json#studio.{dev,build,check}, inline ENV=VAL prefixes, and polyglot build/check/spec fallbacks (spec/index.md, "Story: Build the app"; spec/index.md, "Story: Check")', () => {
    expect(parseCommandString('uv run uvicorn "app:app" --reload')).toEqual({
      command: "uv",
      args: ["run", "uvicorn", "app:app", "--reload"],
      env: {},
    });
    expect(
      parseCommandString('PYTHONPATH=.:src APP_ENV="dev mode" FLAG=\'a=b\' uv run --no-sync python -m mini_llm.server --port=8000'),
    ).toEqual({
      command: "uv",
      args: ["run", "--no-sync", "python", "-m", "mini_llm.server", "--port=8000"],
      env: { PYTHONPATH: ".:src", APP_ENV: "dev mode", FLAG: "a=b" },
    });
    expect(parseCommandString("ONLY_ENV=1")).toBeUndefined();

    const configuredDir = makeTempDir("studio-cfg-");
    writeFiles(configuredDir, {
      "vibestack.json": JSON.stringify({
        studio: {
          dev: "PYTHONPATH=.:src uv run uvicorn app:app",
          build: "RUSTFLAGS=-Dwarnings cargo build --release",
          check: "MODE=ci vibestack check --strict",
        },
      }),
    });
    expect(appScript(configuredDir)).toBe("PYTHONPATH=.:src uv run uvicorn app:app");
    expect(devCommand(configuredDir)).toEqual({
      command: "uv",
      args: ["run", "uvicorn", "app:app"],
      env: { PYTHONPATH: ".:src" },
    });
    expect(buildCommand(configuredDir)).toEqual({
      command: "cargo",
      args: ["build", "--release"],
      env: { RUSTFLAGS: "-Dwarnings" },
    });
    expect(checkCommand(configuredDir)).toBe("MODE=ci vibestack check --strict");
    expect(checkRunCommand(configuredDir)).toEqual({
      command: { command: "vibestack", args: ["check", "--strict"], env: { MODE: "ci" } },
      custom: true,
    });

    const rustDir = makeTempDir("studio-rust-auto-");
    writeFiles(rustDir, {
      "Cargo.toml": '[package]\nname = "engine"\nversion = "0.1.0"\n',
    });
    expect(buildCommand(rustDir)).toEqual({ command: "cargo", args: ["build"], env: {} });
    expect(checkCommand(rustDir)).toBe("vibestack check");
    expect(checkRunCommand(rustDir).custom).toBe(false);

    // specCommand falls back to global vibestack on PATH for standalone non-Node repos before pnpm dlx
    expect(
      specCommand(rustDir, ["check", "--json"], {
        includeMonorepoSibling: false,
        resolveOnPath: (name) => (name === "vibestack" ? "/usr/local/bin/vibestack" : undefined),
      }),
    ).toEqual(["/usr/local/bin/vibestack", ["check", "--json"]]);
    expect(
      specCommand(rustDir, ["check", "--json"], {
        includeMonorepoSibling: false,
        resolveOnPath: () => undefined,
      })[0],
    ).toBe("pnpm");

    const foundryDir = makeTempDir("studio-foundry-auto-");
    writeFiles(foundryDir, {
      "foundry.toml": '[profile.default]\nsrc = "src"\n',
    });
    expect(buildCommand(foundryDir)).toEqual({ command: "forge", args: ["build"], env: {} });
    expect(checkCommand(foundryDir)).toBe("vibestack check");

    const pyDir = makeTempDir("studio-python-auto-");
    writeFiles(pyDir, {
      "pyproject.toml": '[project]\nname = "mini-llm"\nversion = "0.1.0"\n',
    });
    expect(buildCommand(pyDir)).toEqual({ command: "uv", args: ["build"], env: {} });
    expect(checkCommand(pyDir)).toBe("vibestack check");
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

  it("parses both legacy plain-text and JSON /__vibestack/app-dir responses", () => {
    expect(parseAppDirResponse("/tmp/my-app\n")).toEqual({ root: "/tmp/my-app" });
    expect(parseAppDirResponse('{"root":"/tmp/vault","name":"vaultbound","lang":"rust"}')).toEqual({
      root: "/tmp/vault",
      name: "vaultbound",
      lang: "rust",
    });
    expect(parseAppDirResponse("   ")).toBeUndefined();
    expect(parseAppDirResponse("{not json")).toBeUndefined();
    expect(parseAppDirResponse('{"name":"missing-root"}')).toBeUndefined();
  });

  it("scans configured studio.dev port, parses JSON app-dir, and emits vibestack device commands when !hasCli", async () => {
    const root = makeTempDir("studio-polyglot-web-");
    const server = http.createServer((req, res) => {
      if (req.url === "/__vibestack/app-dir") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ root, name: "mini-llm", lang: "python" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(address && typeof address === "object" ? address.port : 0);
      });
    });

    try {
      writeFiles(root, {
        "pyproject.toml": '[project]\nname = "mini-llm"\nversion = "0.1.0"\n',
        "vibestack.json": JSON.stringify({
          defaults: { lang: "python" },
          studio: { dev: `PYTHONPATH=.:src uv run --no-sync python -m mini_llm.server --port ${port}` },
        }),
      });

      const macView = await deviceView(root, undefined, { platform: "darwin" });
      expect(macView.local).toBe(`http://localhost:${port}/`);
      expect(macView.commands).toEqual([
        { device: "phone", command: "vibestack device" },
        { device: "ios", command: "vibestack device --ios --host 127.0.0.1" },
        { device: "android", command: "vibestack device --android --host 127.0.0.1" },
      ]);

      const linuxView = await deviceView(root, undefined, { platform: "linux" });
      expect(linuxView.local).toBe(`http://localhost:${port}/`);
      expect(linuxView.commands).toEqual([
        { device: "phone", command: "vibestack device" },
        { device: "android", command: "vibestack device --android --host 127.0.0.1" },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const emptyRoot = makeTempDir("studio-empty-nocli-");
    const emptyView = await deviceView(emptyRoot, undefined, { platform: "darwin" });
    expect(emptyView.commands).toEqual([]);
  });

  it("scopes candidatePortsFor by ecosystem, skips /api/components on non-React repos, and formats non-Node app commands without pnpm", () => {
    const pyDir = makeTempDir("studio-ports-py-");
    writeFiles(pyDir, { "pyproject.toml": '[project]\nname = "demo"\n' });
    expect(candidatePortsFor(pyDir)).toEqual([8000]);

    const rustDir = makeTempDir("studio-ports-rust-");
    writeFiles(rustDir, { "Cargo.toml": '[package]\nname = "demo"\n' });
    expect(candidatePortsFor(rustDir)).toEqual([3000, 8080]);

    const viteDir = makeTempDir("studio-ports-vite-");
    writeFiles(viteDir, {
      "package.json": JSON.stringify({ name: "web", devDependencies: { vite: "8.3.5" } }),
      "vite.config.ts": "export default {};\n",
    });
    expect(candidatePortsFor(viteDir)).toEqual([5173, 5174, 5175, 5176, 5177, 5178, 5179, 5180]);

    const configuredDir = makeTempDir("studio-ports-cfg-");
    writeFiles(configuredDir, {
      "Cargo.toml": '[package]\nname = "game"\n',
      "vibestack.json": JSON.stringify({ studio: { dev: "cargo run -p game -- serve --port 4123" } }),
    });
    expect(candidatePortsFor(configuredDir)).toEqual([4123]);

    const solDir = makeTempDir("studio-ports-sol-");
    writeFiles(solDir, { "foundry.toml": "[profile.default]\n" });
    expect(candidatePortsFor(solDir)).toEqual([]);

    const makeSnap = (overrides: Partial<Snapshot>): Snapshot => ({
      project: { id: "p", name: "p", root: "/tmp/p" },
      specDir: "spec",
      session: { unpublished: false, waiting: 0, job: "Idle", verdict: "Unknown", previewing: false },
      heard: true,
      specs: [],
      graphs: {},
      review: [],
      signOff: false,
      prompt: "Run `pnpm check`",
      jobs: {},
      agents: [],
      app: { log: [], buildable: false },
      ...overrides,
    });
    expect(shouldFetchComponents(makeSnap({ project: { id: "rust", name: "rust", root: "/tmp/r" }, prompt: "Run `vibestack check`", app: { script: "cargo run -p game -- serve --port 5173", log: [], buildable: true } }))).toBe(false);
    expect(shouldFetchComponents(makeSnap({ project: { id: "py", name: "py", root: "/tmp/py" }, prompt: "Run `vibestack check`", app: { script: "PYTHONPATH=.:src uv run uvicorn app:app --port 8000", log: [], buildable: true } }))).toBe(false);
    expect(shouldFetchComponents(makeSnap({ project: { id: "react", name: "react", root: "/tmp/web" }, prompt: "Run `pnpm check`", app: { script: "dev", log: [], buildable: true } }))).toBe(true);
    const headlessSnap = makeSnap({ project: { id: "headless", name: "headless", root: "/tmp/h" } });
    expect(shouldFetchComponents(headlessSnap)).toBe(true);
    markComponentsUnavailable("headless");
    expect(shouldFetchComponents(headlessSnap)).toBe(false);

    expect(formatAppCommand("dev")).toBe("pnpm dev");
    expect(formatAppCommand("start")).toBe("pnpm start");
    expect(formatAppCommand("cargo run -p vaultbound --bin vaultbound -- serve --port 5173")).toBe("cargo run -p vaultbound --bin vaultbound -- serve --port 5173");
    expect(formatAppCommand("PYTHONPATH=.:src uv run --no-sync python -m mini_llm.server --port 8000")).toBe("PYTHONPATH=.:src uv run --no-sync python -m mini_llm.server --port 8000");
  });
});

describe('polyglot Studio model simulation (spec/index.md, "Story: Preview the app")', () => {
  it("prefers the oracle, keeps model files inside the project, and preserves wide integers", async ({ onTestFinished }) => {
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

    const simulator = new Simulator();
    onTestFinished(() => simulator.close());
    const simInit = await simulator.simulate(root, "vault", {});
    expect(simInit.available).toBe(true);
    expect(simInit.state).toEqual({ balance: "115792089237316195423570985008687907853269984665640564039457584007913129639930" });
    expect(() => JSON.stringify(simInit)).not.toThrow();

    const simStep = await simulator.simulate(root, "vault", {
      state: simInit.state,
      event: { type: "bump", delta: "5" },
    });
    expect(simStep.available).toBe(true);
    expect(simStep.state).toEqual({ balance: "115792089237316195423570985008687907853269984665640564039457584007913129639935" });
  });
});
