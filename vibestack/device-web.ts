import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, type ResolvedVibestackConfig } from "./config.ts";
import { accepts, appDirAt, lanAddresses, parseAppDirResponse, type AppDirInfo } from "./device.ts";
import {
  execNativeStep,
  EXPOSURE,
  isLoopbackHost,
  NativeDeviceError,
  type NativeCommandExecutor,
  type NativeCommandStep,
  type NativeStepResult,
} from "./device-native.ts";
import { onPath, parseCommandString } from "./run.ts";
import { packageScripts, servedAt } from "./util.ts";

export { parseAppDirResponse, type AppDirInfo };

export interface WebDeviceOptions {
  readonly appDir: string;
  readonly platform?: "ios" | "android";
  readonly host?: string;
  readonly port?: number;
  readonly target?: string;
  readonly serverUrl?: string;
  readonly reused?: boolean;
  readonly adbBin?: string;
  readonly runtimePlatform?: NodeJS.Platform;
  readonly lanIps?: readonly string[];
}

export interface WebDevicePlan {
  readonly mode: "web";
  readonly platform: "ios" | "android" | "web";
  readonly appDir: string;
  readonly host: string;
  readonly port: number;
  readonly localUrl: string;
  readonly networkUrls: readonly string[];
  readonly reused: boolean;
  readonly serverCommand?: NativeCommandStep;
  readonly launcherSteps: readonly NativeCommandStep[];
  readonly warning?: string;
  readonly qr?: string;
}

export interface WebDeviceRunOptions extends WebDeviceOptions {
  readonly executor?: NativeCommandExecutor;
  readonly probeAppDir?: (baseUrl: string) => Promise<AppDirInfo | undefined>;
  readonly probeAccepts?: (host: string, port: number) => Promise<boolean>;
  readonly startServer?: (step: NativeCommandStep, port: number) => Promise<{ localUrl: string; child?: ChildProcess }>;
}

export interface WebDeviceResult {
  readonly mode: "web";
  readonly platform: "ios" | "android" | "web";
  readonly appDir: string;
  readonly localUrl: string;
  readonly networkUrls: readonly string[];
  readonly port: number;
  readonly reused: boolean;
  readonly warning?: string;
  readonly qr?: string;
  readonly steps: readonly NativeStepResult[];
  readonly child?: ChildProcess;
}

const DEFAULT_WEB_PORT = 5173;
const READY_TIMEOUT_MS = 30_000;
const READY_POLL_MS = 150;

export async function appInfoAt(baseUrl: string): Promise<AppDirInfo | undefined> {
  const raw = await appDirAt(baseUrl);
  return raw === undefined ? undefined : parseAppDirResponse(raw);
}

// --- Zero-dependency QR Code (ISO/IEC 18004, Byte mode, EC Level L, Versions 1-4) ---

const QR_VERSIONS: readonly { readonly ver: number; readonly size: number; readonly dataBytes: number; readonly ecBytes: number; readonly align?: number }[] = [
  { ver: 1, size: 21, dataBytes: 19, ecBytes: 7 },
  { ver: 2, size: 25, dataBytes: 34, ecBytes: 10, align: 18 },
  { ver: 3, size: 29, dataBytes: 55, ecBytes: 15, align: 22 },
  { ver: 4, size: 33, dataBytes: 80, ecBytes: 20, align: 26 },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function reedSolomonRemainder(data: readonly number[], ecBytes: number): number[] {
  let gen = [1];
  for (let i = 0; i < ecBytes; i++) {
    const next = new Array<number>(gen.length + 1).fill(0);
    const root = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j]!;
      next[j + 1] ^= gfMul(gen[j]!, root);
    }
    gen = next;
  }
  const rem = new Array<number>(ecBytes).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift()!;
    rem.push(0);
    for (let j = 0; j < ecBytes; j++) rem[j] ^= gfMul(gen[j + 1]!, factor);
  }
  return rem;
}

function encodeQrMatrix(text: string): boolean[][] | undefined {
  const bytes = [...Buffer.from(text, "utf8")];
  const spec = QR_VERSIONS.find((v) => bytes.length + 2 <= v.dataBytes);
  if (!spec) return undefined;

  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const capBits = spec.dataBytes * 8;
  pushBits(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const dataCodewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j++) val = (val << 1) | bits[i + j]!;
    dataCodewords.push(val);
  }
  let padIdx = 0;
  while (dataCodewords.length < spec.dataBytes) {
    dataCodewords.push(padIdx++ % 2 === 0 ? 0xec : 0x11);
  }
  const codewords = [...dataCodewords, ...reedSolomonRemainder(dataCodewords, spec.ecBytes)];

  const n = spec.size;
  const grid = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const reserved = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= n || c >= n) return;
    grid[r]![c] = dark;
    reserved[r]![c] = true;
  };
  const placeFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (Math.max(Math.abs(dr - 3), Math.abs(dc - 3)) !== 2);
        setFunc(r0 + dr, c0 + dc, dark);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);
  for (let i = 8; i < n - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  if (spec.align !== undefined) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        setFunc(spec.align + dr, spec.align + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  setFunc(n - 8, 8, true);

  // Format bits for EC Level L (01) + Mask 0 (000) -> 0x77c4 (15 bits).
  const formatBits = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = ((formatBits >>> i) & 1) === 1;
    if (i < 6) setFunc(i, 8, bit);
    else if (i < 8) setFunc(i + 1, 8, bit);
    else setFunc(n - 15 + i, 8, bit);
    if (i < 8) setFunc(8, n - 1 - i, bit);
    else if (i < 9) setFunc(8, 15 - i, bit);
    else setFunc(8, 14 - i, bit);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = n - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < n; step++) {
      const row = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = col - dx;
        if (reserved[row]![c]) continue;
        const cwIdx = bitIdx >>> 3;
        const rawBit = cwIdx < codewords.length ? ((codewords[cwIdx]! >>> (7 - (bitIdx & 7))) & 1) === 1 : false;
        bitIdx++;
        grid[row]![c] = (row + c) % 2 === 0 ? !rawBit : rawBit;
      }
    }
    upward = !upward;
  }
  return grid;
}

export function renderTerminalQr(text: string): string {
  const matrix = encodeQrMatrix(text);
  if (!matrix) return text;
  const n = matrix.length;
  const quiet = 1;
  const total = n + quiet * 2;
  const at = (r: number, c: number): boolean => {
    const rr = r - quiet;
    const cc = c - quiet;
    return rr >= 0 && cc >= 0 && rr < n && cc < n ? matrix[rr]![cc]! : false;
  };
  const rows: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c++) {
      const top = at(r, c);
      const bottom = r + 1 < total ? at(r + 1, c) : false;
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    rows.push(line);
  }
  return rows.join("\n");
}

// --- Web/LAN Device Planning & Execution ---

function parsePortFromCommand(cmd: string): number | undefined {
  const match = /(?:--port|-p)(?:\s+|=)(\d+)/.exec(cmd);
  if (!match) return undefined;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

function resolveRawWebCommand(appDir: string): string | undefined {
  let config: ResolvedVibestackConfig | undefined;
  try {
    config = loadConfig(appDir);
  } catch {
    config = undefined;
  }
  if (config?.studio.dev) return config.studio.dev;
  if (config?.explore?.command) return config.explore.command;
  const ownerExplore = config
    ? Object.values(config.spec.ownerConfigs).find((o) => o.explore?.command)?.explore?.command
    : undefined;
  if (ownerExplore) return ownerExplore;

  const scripts = packageScripts(appDir);
  for (const key of ["start", "dev"] as const) {
    const script = scripts[key];
    if (script && !/\b(?:spec|vibestack)\s+studio\b/.test(script)) {
      return `pnpm run ${key}`;
    }
  }
  return undefined;
}

function patchServerArgs(args: readonly string[], host: string, port: number): string[] {
  const out = [...args];
  let setPort = false;
  let setHost = false;
  for (let i = 0; i < out.length; i++) {
    const arg = out[i]!;
    if ((arg === "--port" || arg === "-p") && i + 1 < out.length) {
      out[i + 1] = String(port);
      setPort = true;
      i++;
    } else if (arg.startsWith("--port=")) {
      out[i] = `--port=${String(port)}`;
      setPort = true;
    } else if (arg === "--host" && i + 1 < out.length) {
      out[i + 1] = host;
      setHost = true;
      i++;
    } else if (arg.startsWith("--host=")) {
      out[i] = `--host=${host}`;
      setHost = true;
    }
  }
  const joined = out.join(" ");
  if (!setHost && /(?:mini_llm\.server|vaultbound|server\.ts|uvicorn|vite)/.test(joined)) {
    out.push("--host", host);
  }
  if (!setPort && /(?:mini_llm\.server|vaultbound|server\.ts|uvicorn)/.test(joined)) {
    out.push("--port", String(port));
  }
  return out;
}

function resolveAdbBin(explicit?: string): string {
  if (explicit) return explicit;
  const onP = onPath("adb");
  if (onP) return onP;
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (sdk) {
    const candidate = path.join(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
    if (fs.existsSync(candidate)) return candidate;
  }
  return "adb";
}

function buildLauncherSteps(
  appDir: string,
  platform: "ios" | "android" | "web",
  port: number,
  target: string | undefined,
  adbBin: string | undefined,
): NativeCommandStep[] {
  const deviceUrl = `http://localhost:${String(port)}`;
  if (platform === "android") {
    const adb = resolveAdbBin(adbBin);
    const serialArgs = target ? ["-s", target] : [];
    return [
      {
        label: `adb reverse tcp:${String(port)}`,
        command: adb,
        args: [...serialArgs, "reverse", `tcp:${String(port)}`, `tcp:${String(port)}`],
        cwd: appDir,
        shell: false,
      },
      {
        label: `android open ${deviceUrl}`,
        command: adb,
        args: [...serialArgs, "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", deviceUrl],
        cwd: appDir,
        shell: false,
      },
    ];
  }
  if (platform === "ios") {
    const sim = target ?? "booted";
    return [
      {
        label: `ios simulator bootstatus (${sim})`,
        command: "xcrun",
        args: ["simctl", "bootstatus", sim, "-b"],
        cwd: appDir,
        shell: false,
      },
      {
        label: "open iOS Simulator",
        command: "open",
        args: ["-a", "Simulator"],
        cwd: appDir,
        shell: false,
      },
      {
        label: `ios open ${deviceUrl}`,
        command: "xcrun",
        args: ["simctl", "openurl", sim, deviceUrl],
        cwd: appDir,
        shell: false,
      },
    ];
  }
  return [];
}

export function planWebDevice(opts: WebDeviceOptions): WebDevicePlan {
  const appDir = path.resolve(opts.appDir);
  const platform: "ios" | "android" | "web" = opts.platform ?? "web";
  const runtimePlatform = opts.runtimePlatform ?? process.platform;
  if (platform === "ios" && runtimePlatform !== "darwin") {
    throw new NativeDeviceError("UNSUPPORTED_OS", "Web device --ios requires macOS with Xcode Simulator.");
  }

  const rawCommand = resolveRawWebCommand(appDir);
  if (!rawCommand && !opts.serverUrl && !opts.reused) {
    throw new NativeDeviceError(
      "UNSUPPORTED_MODE",
      `No native app configuration or web server command (studio.dev, explore.command, or package.json dev/start script) found in ${appDir}.`,
    );
  }

  let parsedUrlPort: number | undefined;
  if (opts.serverUrl) {
    try {
      const u = new URL(opts.serverUrl);
      parsedUrlPort = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
    } catch {
      throw new NativeDeviceError("INVALID_OPTION", `Invalid --url value: "${opts.serverUrl}".`);
    }
  }

  const ips = opts.lanIps ?? lanAddresses();
  const host = opts.host ?? (platform === "web" ? (ips.length > 0 ? "0.0.0.0" : "127.0.0.1") : "127.0.0.1");
  const port = opts.port ?? parsedUrlPort ?? (rawCommand ? parsePortFromCommand(rawCommand) : undefined) ?? DEFAULT_WEB_PORT;
  const localUrl = opts.serverUrl ?? `http://127.0.0.1:${String(port)}`;
  const exposed = !isLoopbackHost(host);
  const networkUrls = exposed ? ips.map((ip) => `http://${ip}:${String(port)}`) : [];

  let serverCommand: NativeCommandStep | undefined;
  if (rawCommand && !opts.reused && !opts.serverUrl) {
    const parsed = parseCommandString(rawCommand);
    if (!parsed) {
      throw new NativeDeviceError("INVALID_OPTION", `Could not parse web server command: "${rawCommand}".`);
    }
    serverCommand = {
      label: `start web server (${rawCommand})`,
      command: parsed.command,
      args: patchServerArgs(parsed.args, host, port),
      cwd: appDir,
      env: { ...parsed.env, HOST: host, PORT: String(port) },
      shell: false,
    };
  }

  const launcherSteps = buildLauncherSteps(appDir, platform, port, opts.target, opts.adbBin);
  const qr = networkUrls.length > 0 ? renderTerminalQr(networkUrls[0]!) : undefined;

  return {
    mode: "web",
    platform,
    appDir,
    host,
    port,
    localUrl,
    networkUrls,
    reused: Boolean(opts.reused || opts.serverUrl),
    ...(serverCommand ? { serverCommand } : {}),
    launcherSteps,
    ...(exposed ? { warning: EXPOSURE } : {}),
    ...(qr ? { qr } : {}),
  };
}

async function defaultStartServer(
  step: NativeCommandStep,
  port: number,
  probeAccepts: (host: string, p: number) => Promise<boolean>,
): Promise<{ localUrl: string; child: ChildProcess }> {
  const child = spawn(step.command, [...step.args], {
    cwd: step.cwd,
    env: step.env ? { ...process.env, ...step.env } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let announcedUrl: string | undefined;
  let stderrBuf = "";
  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;

  const onChunk = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    const found = servedAt(text);
    if (found) announcedUrl ??= found;
  };
  child.stdout?.on("data", onChunk);
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
    onChunk(chunk);
  });
  child.once("exit", (code, signal) => { exited = { code, signal }; });
  child.once("error", (error) => { spawnError = error; });

  // Wait for the spawn itself before probing the port: otherwise a missing
  // executable can look successful when another process already listens on
  // the candidate port and the first probe returns true.
  await once(child, "spawn").catch((error: Error) => { spawnError = error; });
  if (spawnError) {
    throw new NativeDeviceError(
      "COMMAND_FAILED",
      `Web server could not be started (${step.command}): ${spawnError.message}`,
    );
  }

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (announcedUrl) return { localUrl: announcedUrl, child };
    if (spawnError) {
      throw new NativeDeviceError(
        "COMMAND_FAILED",
        `Web server could not be started (${step.command}): ${spawnError.message}`,
      );
    }
    if (exited) {
      throw new NativeDeviceError(
        "COMMAND_FAILED",
        `Web server exited before listening (code ${String(exited.code)}): ${stderrBuf.trim()}`,
      );
    }
    if (await probeAccepts("127.0.0.1", port)) {
      return { localUrl: `http://127.0.0.1:${String(port)}`, child };
    }
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
  }
  child.kill("SIGTERM");
  throw new NativeDeviceError("COMMAND_FAILED", `Web server did not start listening on port ${String(port)} within ${String(READY_TIMEOUT_MS / 1000)}s.`);
}

function sameRealDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export async function runWebDevice(opts: WebDeviceRunOptions): Promise<WebDeviceResult> {
  const appDir = path.resolve(opts.appDir);
  const probeInfo = opts.probeAppDir ?? appInfoAt;
  const probeOpen = opts.probeAccepts ?? accepts;
  const execute = opts.executor ?? execNativeStep;

  const rawCommand = resolveRawWebCommand(appDir);
  const candidatePort = opts.port ?? (rawCommand ? parsePortFromCommand(rawCommand) : undefined) ?? DEFAULT_WEB_PORT;
  let reused = Boolean(opts.reused || opts.serverUrl);
  if (!reused) {
    const info = await probeInfo(`http://127.0.0.1:${String(candidatePort)}/`);
    if (info && sameRealDir(info.root, appDir)) reused = true;
  }

  const plan = planWebDevice({ ...opts, appDir, reused });
  let localUrl = plan.localUrl;
  let child: ChildProcess | undefined;

  if (!plan.reused && plan.serverCommand) {
    const started = opts.startServer
      ? await opts.startServer(plan.serverCommand, plan.port)
      : await defaultStartServer(plan.serverCommand, plan.port, probeOpen);
    localUrl = started.localUrl;
    child = started.child;
  }

  const steps: NativeStepResult[] = [];
  for (const step of plan.launcherSteps) {
    const outcome = await execute(step);
    const stepResult: NativeStepResult = { step, ...outcome };
    steps.push(stepResult);
    if (!outcome.ok) {
      child?.kill("SIGTERM");
      throw new NativeDeviceError(
        "COMMAND_FAILED",
        `${step.label} (${[step.command, ...step.args].join(" ")}) exited with code ${String(outcome.exitCode)}: ${outcome.stderr.trim()}`,
      );
    }
  }

  return {
    mode: "web",
    platform: plan.platform,
    appDir: plan.appDir,
    localUrl,
    networkUrls: plan.networkUrls,
    port: plan.port,
    reused: plan.reused,
    ...(plan.warning ? { warning: plan.warning } : {}),
    ...(plan.qr ? { qr: plan.qr } : {}),
    steps,
    ...(child ? { child } : {}),
  };
}
