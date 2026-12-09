// spec/index.md, "Story: Preview the app"
import fs from "node:fs";
import path from "node:path";
import { encode } from "uqr";
import { loadConfig } from "../../config.ts";
import { EXPOSURE, accepts, appDirAt, detectNativeMode, lanAddresses, type NativeMode } from "../../device.ts";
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

interface Served { readonly dir: string; readonly local?: string; readonly network: readonly string[]; readonly reusePort?: number }

const VITE_PORT = 5173;
const PORTS_TRIED = 20;
const DEFAULT_APP = "apps/app";

const shellWord = (word: string) => (/^[\w./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
const realDir = (dir: string) => { try { return fs.realpathSync(dir); } catch { return undefined; } };
const inside = (root: string, dir: string) => { const relative = path.relative(root, dir); return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== ".."; };

async function servedAt(root: string, port: number, addresses: readonly string[]): Promise<Served | undefined> {
  const reachable = (await Promise.all(["localhost", ...addresses].map(async (host) => (await accepts(host, port)) ? [host] : []))).flat();
  for (const protocol of ["http", "https"]) {
    const at = (host: string) => `${protocol}://${host}:${String(port)}/`;
    const folderAt = async (host: string) => {
      const answered = await appDirAt(at(host));
      return answered === undefined ? undefined : realDir(answered);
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

function portOfUrl(raw: string): number | undefined {
  try {
    const parsed = new URL(raw);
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

/** Where an app of `project` answers, on Vite's ports or at `started`, the address of the app Studio runs. */
export async function deviceView(
  project: string,
  started?: string,
  options?: { platform?: NodeJS.Platform },
): Promise<DeviceView> {
  const root = realDir(project) ?? project;
  const platform = options?.platform ?? process.platform;
  const tried = Array.from({ length: PORTS_TRIED }, (_, offset) => VITE_PORT + offset);
  const startedPort = started === undefined ? undefined : portOfUrl(started);
  const ports = [...new Set([...(startedPort === undefined ? [] : [startedPort]), ...tried])];
  const addresses = lanAddresses();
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
  } else {
    const named = served === undefined ? (fs.existsSync(path.join(root, DEFAULT_APP, "package.json")) ? DEFAULT_APP : undefined) : path.relative(root, served.dir) || ".";
    const chosen = named === undefined || named === DEFAULT_APP ? "" : ` --app ${shellWord(named)}`;
    const simulated = shared?.reusePort === undefined ? ` --host 127.0.0.1${chosen}` : `${chosen} --port ${String(shared.reusePort)}`;
    commands = named === undefined || !hasCli ? [] : [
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
