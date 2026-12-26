import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import type { Plugin } from "vite";

/** Where an app's development server answers with the folder it serves, so a tool tells it from another server. */
export const APP_DIR_PATH = "__vibestack/app-dir";

const VIRTUAL_INTERFACE = /^(utun|tun|tap|ppp|docker|br-|bridge|virbr|veth|vmnet|vboxnet|tailscale|zt|wg|awdl|llw|anpi|ap\d)/i;
const WIFI_INTERFACE = "en0";
const TCP_PROBE_MS = 250;
const PROBE_MS = 2000;
const MAX_APP_DIR_BYTES = 8 * 1024;

/** This computer's IPv4 addresses on its networks, Wi-Fi first and virtual interfaces last. */
export function lanAddresses(): string[] {
  return Object.entries(os.networkInterfaces())
    .flatMap(([name, entries]) => (entries ?? []).map((entry) => ({ ...entry, wifi: name === WIFI_INTERFACE, virtual: VIRTUAL_INTERFACE.test(name) || entry.address.startsWith("169.254.") })))
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .sort((a, b) => Number(a.virtual) - Number(b.virtual) || Number(b.wifi) - Number(a.wifi))
    .map((entry) => entry.address);
}

/** Whether a server accepts a connection at `host` and `port`. */
export function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: TCP_PROBE_MS });
    const settle = (isOpen: boolean) => {
      socket.destroy();
      resolve(isOpen);
    };
    socket.once("connect", () => { settle(true); });
    socket.once("error", () => { settle(false); });
    socket.once("timeout", () => { settle(false); });
  });
}

/** Parsed response from `/__vibestack/app-dir` (plain root path or JSON metadata). */
export interface AppDirInfo {
  readonly root: string;
  readonly name?: string;
  readonly lang?: string;
}

/** Parse a `/__vibestack/app-dir` body, accepting either a plain-text root path or JSON `{ root, name?, lang? }`. */
export function parseAppDirResponse(raw: string): AppDirInfo | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.root === "string" && parsed.root.trim()) {
        return {
          root: parsed.root.trim(),
          ...(typeof parsed.name === "string" && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
          ...(typeof parsed.lang === "string" && parsed.lang.trim() ? { lang: parsed.lang.trim() } : {}),
        };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  return { root: trimmed };
}

/** The folder the development server at `baseUrl` serves, when it is an app's that `answerAppDir` answers for. */
export function appDirAt(baseUrl: string): Promise<string | undefined> {
  const start = new URL(APP_DIR_PATH, baseUrl);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: string | undefined) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const request = (url: URL, redirects: number) => {
      const read = (response: http.IncomingMessage) => {
        const location = response.headers.location;
        if (location && redirects > 0 && [301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) {
          response.resume();
          let next: URL;
          try {
            next = new URL(location, url);
          } catch {
            finish(undefined);
            return;
          }
          if (next.origin !== start.origin) {
            finish(undefined);
            return;
          }
          request(next, redirects - 1);
          return;
        }
        if (response.statusCode !== 200) {
          response.resume();
          finish(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        response.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          total += buf.byteLength;
          if (total > MAX_APP_DIR_BYTES) {
            response.destroy();
            finish(undefined);
            return;
          }
          chunks.push(buf);
        });
        response.once("end", () => finish(Buffer.concat(chunks, total).toString("utf8")));
        response.once("error", () => finish(undefined));
      };
      const probe = url.protocol === "https:" ? https.get(url, { agent: false, timeout: PROBE_MS, rejectUnauthorized: false }, read) : http.get(url, { agent: false, timeout: PROBE_MS }, read);
      probe.once("timeout", () => { probe.destroy(); finish(undefined); });
      probe.once("error", () => { finish(undefined); });
    };
    request(start, 3);
  });
}

function namesAnAddress(host: string | undefined): boolean {
  const name = URL.parse(`http://${host ?? ""}`)?.hostname.replace(/^\[(.*)\]$/, "$1") ?? "";
  return name === "localhost" || net.isIP(name) !== 0;
}

function fromThisComputer(address: string | undefined): boolean {
  const own = (address ?? "").replace(/^::ffff:/, "");
  return own === "::1" || own.startsWith("127.") || Object.values(os.networkInterfaces()).some((entries) => (entries ?? []).some((entry) => entry.address === own));
}

function askedByABrowser(req: http.IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  return req.headers.origin !== undefined || (site !== undefined && site !== "none");
}

/**
 * A development server's answer at `APP_DIR_PATH`, under its base or at its root: the folder it serves. Only a program
 * on this computer that names the server by an address or `localhost` is answered: never another computer, never a
 * page, which sends its origin, and never a page on another site that points its own name at this computer.
 */
export function answerAppDir(): Plugin {
  return {
    name: "vibestack:app-dir",
    apply: "serve",
    configureServer(server) {
      const root = fs.realpathSync(server.config.root);
      const paths = new Set([`/${APP_DIR_PATH}`, `${server.config.base}${APP_DIR_PATH}`]);
      server.middlewares.use((req, res, next) => {
        if (!paths.has(req.url ?? "")) return next();
        if (!namesAnAddress(req.headers.host) || askedByABrowser(req) || !fromThisComputer(req.socket.remoteAddress)) return next();
        res.end(root);
      });
    },
  };
}

export {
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
  type CapacitorDevOptions,
  type NativeCommandExecutor,
  type NativeCommandStep,
  type NativeDeviceErrorCode,
  type NativeDevicePlan,
  type NativeMode,
  type NativePlatform,
  type NativeRunOptions,
  type NativeRunResult,
  type NativeStepResult,
  type TauriDevOptions,
  type UniffiDevOptions,
} from "./device-native.ts";
