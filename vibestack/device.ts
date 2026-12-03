import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import { text } from "node:stream/consumers";
import type { Plugin } from "vite";

/** Where an app's development server answers with the folder it serves, so a tool tells it from another server. */
export const APP_DIR_PATH = "__vibestack/app-dir";

/** What serving the app on this computer's networks lets others do. */
export const EXPOSURE = "Anyone on this network can open this server and read the project's files through it while it runs.";

const VIRTUAL_INTERFACE = /^(utun|tun|tap|ppp|docker|br-|bridge|virbr|veth|vmnet|vboxnet|tailscale|zt|wg|awdl|llw|anpi|ap\d)/i;
const WIFI_INTERFACE = "en0";
const TCP_PROBE_MS = 250;
const PROBE_MS = 2000;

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

/** The folder the development server at `baseUrl` serves, when it is an app's that `answerAppDir` answers for. */
export function appDirAt(baseUrl: string): Promise<string | undefined> {
  const url = new URL(APP_DIR_PATH, baseUrl);
  return new Promise((resolve) => {
    const read = (response: http.IncomingMessage) => {
      if (response.statusCode === 200) resolve(text(response).catch(() => undefined));
      else resolve(undefined);
      response.resume();
    };
    const request = url.protocol === "https:" ? https.get(url, { agent: false, timeout: PROBE_MS, rejectUnauthorized: false }, read) : http.get(url, { agent: false, timeout: PROBE_MS }, read);
    request.once("timeout", () => { request.destroy(); });
    request.once("error", () => { resolve(undefined); });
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
