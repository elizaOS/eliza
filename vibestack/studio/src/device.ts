// spec/index.md, "Story: Preview the app"
import fs from "node:fs";
import path from "node:path";
import { encode } from "uqr";
import { loadConfig } from "../../config.ts";
import { EXPOSURE, accepts, appDirAt, detectNativeMode, lanAddresses, parseAppDirResponse, type NativeMode } from "../../device.ts";
import { packageScripts } from "../../util.ts";

type NonEmpty<T> = readonly [T, ...T[]];

/** A device the app can be opened on, and the project's command that opens it there. */
export interface DeviceCommand { readonly device: "phone" | "ios" | "android"; readonly command: string }

/** Where a phone, simulator or emulator opens the project's app, as Studio found it answering. */
export interface DeviceView {
  /** The app on this computer, when one of the project's apps answers here. */
  readonly local?: string;
  /** The app on this computer's networks, when it answers there: a phone on the same Wi-Fi opens the first. */
  readonly network?: { readonly urls: NonEmpty<string>; readonly warning: string; readonly qr: QrCode };
  /** What serves the app to each device, when the project has `pnpm cli` and an app it can name: a phone's only while it is not on the network, and a simulator's on the server already there while that one is served over http. */
  readonly commands: readonly DeviceCommand[];
}

/** The first network address as a QR code: its width in modules, and an SVG path that draws its dark ones. */
export interface QrCode { readonly size: number; readonly modules: string }

/** `text` as a QR code with a two-module border. */
function qrCodeOf(text: string): QrCode {
  const { data, size } = encode(text, { border: 2 });
  return { size, modules: data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${String(x)} ${String(y)}h1v1h-1z`] : []))).join("") };
}

export { parseAppDirResponse };

interface Served { readonly dir: string; readonly local?: string; readonly network: readonly string[]; readonly reusePort?: number }

const VITE_PORT = 5173;
const VITE_PORTS_TRIED = 8;
const PYTHON_DEFAULT_PORTS = [8000] as const;
const API_DEFAULT_PORTS = [3000, 8080] as const;
const DEFAULT_APP = "apps/app";

export function deviceText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim();
}

export function parseCommandPort(command: string | undefined): number | undefined {
  if (!command) return undefined;
  const match = /(?:^|\s)(?:--port|-p)(?:\s+|=)(\d+)\b/i.exec(deviceText(command));
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

const shellWord = (word: string) => (/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
const realDir = (dir: string) => { try { return fs.realpathSync(dir); } catch { return undefined; } };
const inside = (root: string, dir: string) => { const relative = path.relative(root, dir); return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."; };

async function servedAt(root: string, port: number, addresses: readonly string[]): Promise<Served | undefined> {
  const reachableLan = (await Promise.all(addresses.map(async (host) => (await accepts(host, port)) ? [host] : []))).flat();
  const reachable = ["localhost", ...reachableLan];
  for (const protocol of ["http", "https"]) {
    const at = (host: string) => `${protocol}://${host}:${String(port)}/`;
    const folderAt = async (host: string) => {
      const answered = await appDirAt(at(host));
      const parsed = answered === undefined ? undefined : parseAppDirResponse(answered);
      return parsed === undefined ? undefined : realDir(parsed.root);
    };
    const endpoints = (await Promise.all(reachable.map(async (host) => {
      const dir = await folderAt(host);
      return dir === undefined || !inside(root, dir) ? [] : [{ host, dir }];
    }))).flat();
    const first = endpoints[0];
    if (first === undefined) continue;
    const { dir } = first;
    const local = first.host === "localhost" ? at(first.host) : undefined;
    const network = endpoints.filter((endpoint) => endpoint.dir === dir && endpoint.host !== "localhost").map(({ host }) => at(host));
    const reuse = protocol === "http" && local !== undefined && addresses[0] !== undefined && network[0] === at(addresses[0]) && await folderAt("127.0.0.1") === dir;
    return { dir, ...(local === undefined ? {} : { local }), network, ...(reuse ? { reusePort: port } : {}) };
  }
  return undefined;
}

export function portOfUrl(raw: string): number | undefined {
  try {
    const parsed = new URL(deviceText(raw));
    if (parsed.port) {
      const port = Number(parsed.port);
      return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
    }
    return parsed.protocol === "https:" ? 443 : parsed.protocol === "http:" ? 80 : undefined;
  } catch {
    return undefined;
  }
}

function detectProjectNative(root: string, servedDir?: string): { mode: Exclude<NativeMode, "web">; relDir: string } | undefined {
  const candidates: string[] = [];
  const add = (dir: string) => {
    const abs = realDir(dir);
    if (abs !== undefined && inside(root, abs) && !candidates.includes(abs)) candidates.push(abs);
  };
  if (servedDir) add(servedDir);
  add(root);
  add(path.join(root, DEFAULT_APP));
  try {
    for (const rel of Object.values(loadConfig(root).spec.owners)) add(path.join(root, rel));
  } catch { /* ignore unreadable config */ }
  const appsDir = path.join(root, "apps");
  if (fs.existsSync(appsDir)) {
    try {
      for (const entry of fs.readdirSync(appsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isDirectory()) add(path.join(appsDir, entry.name));
      }
    } catch { /* ignore */ }
  }
  for (const dir of candidates) {
    const mode = detectNativeMode(dir);
    if (mode !== "web") {
      const rel = path.relative(root, dir).split(path.sep).join("/") || ".";
      return { mode, relDir: rel };
    }
  }
  return undefined;
}

const VITE_CONFIG_FILES = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs", "index.html", "public/index.html"] as const;

function dirHasVite(dir: string): boolean {
  if (VITE_CONFIG_FILES.some((f) => fs.existsSync(path.join(dir, f)))) return true;
  const scripts = packageScripts(dir);
  if (scripts.cli !== undefined || scripts.dev?.toLowerCase().includes("vite") === true) return true;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
    const deps = [...Object.keys(raw.dependencies ?? {}), ...Object.keys(raw.devDependencies ?? {})].map((dep) => deviceText(dep).toLowerCase());
    return ["vite", "vibelang-vite", "react"].some((dep) => deps.includes(dep));
  } catch {
    return false;
  }
}

/** Ports relevant to `project` for device preview probing, scoped by configured command or active ecosystem. */
export function candidatePortsFor(project: string, started?: string): number[] {
  const root = realDir(project) ?? project;
  let studioDev: string | undefined;
  let exploreCommand: string | undefined;
  let exploreUrl: string | undefined;
  const langs = new Set<string>();
  const ownerDirs: string[] = [];
  try {
    const config = loadConfig(root);
    studioDev = config.studio.dev;
    exploreCommand = config.explore?.command;
    exploreUrl = config.explore?.url;
    const ownerConfigs = Object.values(config.spec.ownerConfigs);
    if (ownerConfigs.length > 0) {
      for (const owner of ownerConfigs) {
        for (const t of owner.targets) langs.add(deviceText(t).toLowerCase());
        ownerDirs.push(owner.dir ? path.join(root, owner.dir) : root);
      }
    } else if (fs.existsSync(path.join(root, "vibestack.json"))) {
      langs.add(deviceText(config.defaults.lang).toLowerCase());
    }
  } catch { /* ignore unreadable config */ }

  const startedPort = started === undefined ? undefined : portOfUrl(started);
  const configuredPort = parseCommandPort(studioDev)
    ?? parseCommandPort(exploreCommand)
    ?? (exploreUrl ? portOfUrl(exploreUrl) : undefined);
  if (configuredPort !== undefined) {
    return [...new Set([
      ...(startedPort !== undefined ? [startedPort] : []),
      configuredPort,
    ])];
  }

  const hasNode = fs.existsSync(path.join(root, "package.json"))
    || fs.existsSync(path.join(root, "pnpm-workspace.yaml"))
    || langs.has("vibelang")
    || langs.has("ts");
  const hasPython = fs.existsSync(path.join(root, "pyproject.toml")) || langs.has("python");
  const hasAnchor = fs.existsSync(path.join(root, "Anchor.toml"));
  const hasRust = (fs.existsSync(path.join(root, "Cargo.toml")) && !hasAnchor) || langs.has("rust");

  const ports: number[] = [];
  if (startedPort !== undefined) ports.push(startedPort);

  if (hasNode) {
    const appDirs = [root, path.join(root, DEFAULT_APP), ...ownerDirs];
    const appsDir = path.join(root, "apps");
    if (fs.existsSync(appsDir)) {
      try {
        for (const entry of fs.readdirSync(appsDir, { withFileTypes: true })) {
          if (entry.isDirectory()) appDirs.push(path.join(appsDir, entry.name));
        }
      } catch { /* ignore */ }
    }
    const isVite = appDirs.some((dir) => dirHasVite(dir));
    if (isVite) {
      ports.push(...Array.from({ length: VITE_PORTS_TRIED }, (_, offset) => VITE_PORT + offset));
    } else {
      ports.push(...API_DEFAULT_PORTS);
    }
  }
  if (hasPython) ports.push(...PYTHON_DEFAULT_PORTS);
  if (hasRust) ports.push(...API_DEFAULT_PORTS);

  return [...new Set(ports)];
}

/** Where an app of `project` answers, on ecosystem-scoped ports or at `started`, the address of the app Studio runs. */
export async function deviceView(
  project: string,
  started?: string,
  options?: { platform?: NodeJS.Platform },
): Promise<DeviceView> {
  const root = realDir(project) ?? project;
  const platform = options?.platform ?? process.platform;
  let studioDev: string | undefined;
  let exploreCommand: string | undefined;
  try {
    const config = loadConfig(root);
    studioDev = config.studio.dev;
    exploreCommand = config.explore?.command;
  } catch { /* ignore unreadable config */ }
  const ports = candidatePortsFor(root, started);
  const addresses = ports.length > 0 ? lanAddresses() : [];
  const found = (await Promise.all(ports.map((port) => servedAt(root, port, addresses)))).filter((served) => served !== undefined);
  const shared = found.find((served) => served.network.length > 0);
  const app = found.find((served) => served.network.length === 0 && (shared === undefined || served.dir === shared.dir)) ?? shared;
  const served = shared ?? app;
  const hasCli = packageScripts(root).cli !== undefined;
  const native = detectProjectNative(root, served?.dir);

  let commands: DeviceCommand[];
  if (native !== undefined) {
    const appRel = native.relDir;
    const isDefaultOrRoot = appRel === "." || appRel === DEFAULT_APP;
    const appFlag = isDefaultOrRoot ? "" : ` --app ${shellWord(appRel)}`;
    if (native.mode === "capacitor") {
      const chosen = appRel === DEFAULT_APP ? "" : (appRel === "." && !hasCli ? "" : ` --app ${shellWord(appRel)}`);
      const simulated = shared?.reusePort === undefined ? ` --host 127.0.0.1${chosen}` : `${chosen} --port ${String(shared.reusePort)}`;
      const base = hasCli ? "pnpm cli device" : "vibestack device";
      commands = [
        ...(hasCli && shared === undefined ? [{ device: "phone" as const, command: `pnpm cli device${chosen}` }] : []),
        ...(platform === "darwin" ? [{ device: "ios" as const, command: `${base} --capacitor --ios${hasCli ? simulated : chosen}` }] : []),
        { device: "android", command: `${base} --capacitor --android${hasCli ? simulated : chosen}` },
      ];
    } else if (native.mode === "tauri") {
      const base = hasCli ? "pnpm cli device" : "vibestack device";
      commands = [
        ...(platform === "darwin" ? [{ device: "ios" as const, command: `${base} --tauri --ios${appFlag}` }] : []),
        { device: "android", command: `${base} --tauri --android${appFlag}` },
      ];
    } else {
      commands = [
        ...(platform === "darwin" ? [{ device: "ios" as const, command: `vibestack device --uniffi --ios${appFlag}` }] : []),
        { device: "android", command: `vibestack device --uniffi --android${appFlag}` },
      ];
    }
  } else if (!hasCli) {
    const hasWebServer = served !== undefined || Boolean(studioDev) || Boolean(exploreCommand);
    if (!hasWebServer) {
      commands = [];
    } else {
      const portFlag = shared?.reusePort !== undefined ? ` --port ${String(shared.reusePort)}` : "";
      commands = [
        ...(shared === undefined ? [{ device: "phone" as const, command: "vibestack device" }] : []),
        ...(platform === "darwin" ? [{ device: "ios" as const, command: `vibestack device --ios${portFlag || " --host 127.0.0.1"}` }] : []),
        { device: "android", command: `vibestack device --android${portFlag || " --host 127.0.0.1"}` },
      ];
    }
  } else {
    const named = served === undefined ? (fs.existsSync(path.join(root, DEFAULT_APP, "package.json")) ? DEFAULT_APP : undefined) : path.relative(root, served.dir) || ".";
    const chosen = named === undefined || named === DEFAULT_APP ? "" : ` --app ${shellWord(named)}`;
    const simulated = shared?.reusePort === undefined ? ` --host 127.0.0.1${chosen}` : `${chosen} --port ${String(shared.reusePort)}`;
    commands = named === undefined ? [] : [
      ...(shared === undefined ? [{ device: "phone" as const, command: `pnpm cli device${chosen}` }] : []),
      ...(platform === "darwin" ? [{ device: "ios" as const, command: `pnpm cli device --ios${simulated}` }] : []),
      { device: "android", command: `pnpm cli device --android${simulated}` },
    ];
  }

  const [first, ...more] = shared?.network ?? [];
  return {
    ...(app?.local === undefined ? {} : { local: app.local }),
    ...(first === undefined ? {} : { network: { urls: [first, ...more], warning: EXPOSURE, qr: qrCodeOf(first) } }),
    commands,
  };
}
