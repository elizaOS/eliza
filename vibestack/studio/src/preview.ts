import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { detectOwnerLang, loadConfig } from "../../config.ts";
import { themeCss, tokensCss } from "../../design/generate.ts";
import { parseTokens, type Tokens } from "../../design/tokens.ts";
import type { ComponentIndex } from "../../stories/emit.ts";
import { short } from "../../util.ts";
import { vibelangHmrGuard } from "../../vite.ts";

export interface PreviewInfo {
  url: string | null;
  mode: "embedded" | "storybook" | "none";
  error?: string;
}

interface PreviewModuleNode {
  url?: string;
  type?: string;
}

interface PreviewModuleGraph {
  getModuleById(id: string): PreviewModuleNode | undefined;
  invalidateModule(mod: unknown, invalidatedModules?: Set<unknown>, timestamp?: number, isHmr?: boolean): void;
}

interface PreviewHotChannel {
  send(payload: unknown): void;
}

interface PreviewServer {
  httpServer?: {
    address(): { port: number } | string | null;
    once?(event: string, listener: () => void): void;
  } | null;
  watcher?: {
    add(paths: string | readonly string[]): void;
    on(event: string, listener: (file: string) => void): void;
    off?(event: string, listener: (file: string) => void): void;
  };
  moduleGraph?: PreviewModuleGraph;
  ws?: PreviewHotChannel;
  environments?: {
    client?: {
      moduleGraph?: PreviewModuleGraph;
      hot?: PreviewHotChannel;
    };
  };
  middlewares: {
    use(
      fn: (
        req: { url?: string; headers?: Record<string, string | string[] | undefined> },
        res: { statusCode: number; setHeader(name: string, value: string): void; end(body: string): void },
        next: (err?: unknown) => void,
      ) => void,
    ): void;
  };
  transformIndexHtml(url: string, html: string): Promise<string>;
  listen(): Promise<unknown>;
  close(): Promise<void>;
}

interface PreviewPlugin {
  name: string;
  enforce?: "pre" | "post";
  configureServer?(server: PreviewServer): void;
  closeWatcher?(): void;
  resolveId?(id: string): string | undefined;
  load?(this: { addWatchFile?: (file: string) => void }, id: string): string | undefined;
}

type CreateViteServer = (config: Record<string, unknown>) => Promise<PreviewServer>;
type PluginFactory = () => unknown;

interface PreviewEntry {
  ready: Promise<PreviewInfo>;
  server?: PreviewServer;
  allowedOrigins: Set<string>;
}

const VIRTUAL_ENTRY = "/@studio-preview/main.tsx";
const VIRTUAL_THEME = "virtual:studio-preview-theme.css";
const VIRTUAL_SB_TEST = "\0virtual:studio-storybook-test";
const LOCAL_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/i;
const LOCAL_HOST_RE = /^(?:localhost|127\.0\.0\.1):\d+$/i;
const servers = new Map<string, PreviewEntry>();

function firstHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | undefined {
  const value = headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function isAllowedOrigin(origin: string | undefined, allowedOrigins: Set<string>): boolean {
  if (!origin) return false;
  return allowedOrigins.size > 0 ? allowedOrigins.has(origin) : LOCAL_ORIGIN_RE.test(origin);
}

function siblingMetaFile(root: string, relFile: string): string | null {
  if (!relFile || relFile.includes("\0") || relFile.includes("\\")) return null;
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }
  const clean = relFile.replace(/^\/+/, "");
  const stem = clean.replace(/\.[jt]sx?$/, "");
  for (const ext of [".meta.tsx", ".meta.ts"]) {
    const resolved = path.resolve(realRoot, `${stem}${ext}`);
    if (!resolved.startsWith(realRoot + path.sep)) continue;
    if (!fs.existsSync(resolved)) continue;
    try {
      const realCandidate = fs.realpathSync(resolved);
      if (!realCandidate.startsWith(realRoot + path.sep)) continue;
      return path.relative(realRoot, realCandidate).split(path.sep).join("/");
    } catch {
      continue;
    }
  }
  return null;
}

const STORYBOOK_TEST_SHIM = `
export const fn = () => {
  const f = (...args) => undefined;
  f.mockClear = () => {};
  f.mock = { calls: [] };
  return f;
};
export const expect = () => new Proxy({}, { get: () => () => {} });
export const userEvent = { click: async () => {}, keyboard: async () => {}, type: async () => {} };
export const within = () => ({ getByRole: () => null, getByText: () => null });
export const isMockFunction = () => false;
`;

function hasRunnableComponents(root: string, components?: ComponentIndex): boolean {
  if (!components?.components.length) return false;
  return components.components.some((c) => /\.[jt]sx$/.test(c.source.file) && fs.existsSync(path.join(root, c.source.file)));
}

function configuredTokenPaths(root: string): string[] {
  const configFile = path.join(root, "vibestack.json");
  if (!fs.existsSync(configFile)) return [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(configFile, "utf8"));
    if (!raw || typeof raw !== "object") return [];
    const record = raw as Record<string, unknown>;
    const found: string[] = [];
    if (typeof record.tokens === "string") found.push(path.resolve(root, record.tokens));
    if (record.design && typeof record.design === "object") {
      const design = record.design as Record<string, unknown>;
      if (typeof design.tokens === "string") found.push(path.resolve(root, design.tokens));
    }
    return found;
  } catch {
    return [];
  }
}

function findProjectTokensFile(root: string): string | undefined {
  const candidates = [
    ...configuredTokenPaths(root),
    path.join(root, "tokens.json"),
    path.join(root, "packages", "design-system", "tokens.json"),
    path.join(root, "template", "packages", "design-system", "tokens.json"),
  ];
  return candidates.find((file) => fs.existsSync(file));
}

interface CachedTokens {
  file: string;
  mtimeMs: number;
  size: number;
  tokens: Tokens;
  tokensCssText: string;
  themeCssText: string;
}

const tokensCache = new Map<string, CachedTokens>();

function readProjectTokensCached(root: string): CachedTokens | undefined {
  const cached = tokensCache.get(root);
  const tokenFile = cached && fs.existsSync(cached.file) ? cached.file : findProjectTokensFile(root);
  if (!tokenFile) {
    tokensCache.delete(root);
    return undefined;
  }
  const stat = fs.statSync(tokenFile, { throwIfNoEntry: false });
  if (!stat?.isFile()) {
    tokensCache.delete(root);
    return undefined;
  }
  if (cached && cached.file === tokenFile && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  try {
    const tokens = parseTokens(JSON.parse(fs.readFileSync(tokenFile, "utf8")));
    const entry: CachedTokens = {
      file: tokenFile,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      tokens,
      tokensCssText: tokensCss(tokens),
      themeCssText: themeCss(tokens),
    };
    tokensCache.set(root, entry);
    return entry;
  } catch {
    return undefined;
  }
}

function ownerDirsFor(root: string): string[] {
  const dirs = new Set<string>();
  for (const group of ["apps", "packages"]) {
    const dir = path.join(root, group);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) dirs.add(path.join(dir, entry.name));
      }
    } catch { /* ignore */ }
  }
  try {
    for (const rel of Object.values(loadConfig(root).spec.owners)) {
      const full = path.join(root, rel);
      if (fs.existsSync(full)) dirs.add(full);
    }
  } catch { /* ignore */ }
  return [...dirs];
}

export interface StudioOverrides {
  readonly dev?: string;
  readonly build?: string;
  readonly check?: string;
  readonly components?: boolean;
}

export function studioCommandWritten(value: string): boolean {
  return value.replace(/[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "").trim().length > 0;
}

/** Read `vibestack.json#studio` (or `package.json#vibestack.studio`) overrides. @throws {never} */
export function readStudioConfig(root: string): StudioOverrides {
  const readFileJson = (file: string): unknown => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined);
  const pick = (raw: unknown): StudioOverrides | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const studio = (raw as Record<string, unknown>).studio;
    if (!studio || typeof studio !== "object" || Array.isArray(studio)) return undefined;
    const rec = studio as Record<string, unknown>;
    const out: { dev?: string; build?: string; check?: string; components?: boolean } = {};
    for (const key of ["dev", "build", "check"] as const) {
      if (typeof rec[key] === "string" && studioCommandWritten(rec[key])) out[key] = rec[key].trim();
    }
    if (typeof rec.components === "boolean") out.components = rec.components;
    return out;
  };
  try {
    const fromVs = pick(readFileJson(path.join(root, "vibestack.json")));
    if (fromVs) return fromVs;
  } catch { /* fall through */ }
  try {
    const pkg = readFileJson(path.join(root, "package.json")) as Record<string, unknown> | undefined;
    const fromPkg = pick(pkg?.vibestack);
    if (fromPkg) return fromPkg;
  } catch { /* fall through */ }
  return {};
}

/** Whether `root` should expose React/UI Components and embedded preview in Studio. @throws {never} */
export function hasReactOwner(root: string): boolean {
  const studio = readStudioConfig(root);
  if (studio.components === false) return false;
  if (studio.components === true) return true;
  try {
    const config = loadConfig(root);
    const owners = Object.values(config.spec.ownerConfigs);
    if (owners.length > 0) {
      return owners.some((owner) =>
        (owner.lang === "vibelang" || owner.lang === "ts" || owner.targets.includes("vibelang") || owner.targets.includes("ts"))
        && owner.faces.react !== false,
      );
    }
    if (config.rootOwner.faces.react === false) return false;
    const isTsLike = config.rootOwner.lang === "vibelang"
      || config.rootOwner.lang === "ts"
      || config.rootOwner.targets.includes("vibelang")
      || config.rootOwner.targets.includes("ts");
    if (!isTsLike) return false;
    if (!fs.existsSync(path.join(root, "package.json")) && detectOwnerLang(root) !== undefined) return false;
    return true;
  } catch {
    return fs.existsSync(path.join(root, "package.json")) || detectOwnerLang(root) === undefined;
  }
}

function searchDirs(root: string, studioRoot: string): string[] {
  const workspaceChildren = ownerDirsFor(root);
  const repoRoot = path.resolve(studioRoot, "..", "..");
  return [...new Set([root, ...workspaceChildren, studioRoot, repoRoot])];
}

function esmEntryFromExports(exp: unknown): string | undefined {
  if (typeof exp === "string") return exp;
  if (!exp || typeof exp !== "object") return undefined;
  const record = exp as Record<string, unknown>;
  if ("." in record) return esmEntryFromExports(record["."]);
  for (const key of ["import", "node", "default"]) {
    if (key in record) {
      const found = esmEntryFromExports(record[key]);
      if (found) return found;
    }
  }
  return undefined;
}

function resolvePackageFromDir(dir: string, specifier: string): string | undefined {
  const pkgJson = path.join(dir, "package.json");
  if (fs.existsSync(pkgJson)) {
    try {
      return createRequire(pkgJson).resolve(specifier);
    } catch {
      // Fall through to ESM entry inspection for packages without a require export condition.
    }
  }
  const depDir = path.join(dir, "node_modules", ...specifier.split("/"));
  const depPkgFile = path.join(depDir, "package.json");
  if (!fs.existsSync(depPkgFile)) return undefined;
  try {
    const depPkg = JSON.parse(fs.readFileSync(depPkgFile, "utf8")) as Record<string, unknown>;
    const entry = esmEntryFromExports(depPkg.exports)
      ?? (typeof depPkg.module === "string" ? depPkg.module : undefined)
      ?? (typeof depPkg.main === "string" ? depPkg.main : undefined)
      ?? "index.js";
    const resolved = path.resolve(depDir, entry);
    return fs.existsSync(resolved) ? resolved : undefined;
  } catch {
    return undefined;
  }
}

async function loadFromDirs(dirs: string[], specifier: string): Promise<unknown> {
  for (const dir of dirs) {
    const resolved = resolvePackageFromDir(dir, specifier);
    if (!resolved) continue;
    try {
      return await import(pathToFileURL(resolved).href);
    } catch {
      continue;
    }
  }
  return undefined;
}

function extractCreateServer(mod: unknown): CreateViteServer | undefined {
  if (mod && typeof mod === "object" && "createServer" in mod) {
    const fn = (mod as { createServer: unknown }).createServer;
    if (typeof fn === "function") return fn as CreateViteServer;
  }
  return undefined;
}

function extractPluginFactory(mod: unknown): PluginFactory | undefined {
  if (typeof mod === "function") return mod as PluginFactory;
  if (mod && typeof mod === "object" && "default" in mod) {
    const def = (mod as { default: unknown }).default;
    if (typeof def === "function") return def as PluginFactory;
    if (def && typeof def === "object" && "default" in def) {
      const inner = (def as { default: unknown }).default;
      if (typeof inner === "function") return inner as PluginFactory;
    }
  }
  return undefined;
}

function resolveDepBase(dirs: string[], dep: string): string | undefined {
  return dirs.find((dir) => fs.existsSync(path.join(dir, "node_modules", dep)));
}

function loadThemeCss(root: string, dirs: string[], useTailwind: boolean): string {
  const cached = readProjectTokensCached(root);
  if (!useTailwind) {
    return cached ? `${cached.tokensCssText}\n` : "";
  }
  const sources = ["src", "packages", "apps"]
    .filter((dir) => fs.existsSync(path.join(root, dir)))
    .map((dir) => `@source "${path.join(root, dir).replaceAll("\\", "/")}";`)
    .join("\n");
  const twBase = resolveDepBase(dirs, "tailwindcss");
  const twImport = twBase
    ? `@import "${path.join(twBase, "node_modules", "tailwindcss", "index.css").replaceAll("\\", "/")}" source(none);`
    : '@import "tailwindcss" source(none);';
  if (!cached) return `${twImport}\n${sources}\n`;
  const body = cached.themeCssText
    .replace(/@import "tailwindcss"(?:\s+source\([^)]*\))?;/, twImport)
    .replace('@import "./tokens.css";', sources);
  return `${body}\n${cached.tokensCssText}\n`;
}

function inlinePreviewTokensCss(tokensCssText: string): string {
  return `${tokensCssText}html,body{background:var(--background);color:var(--foreground);}`.replace(/<\/style/gi, "<\\/style");
}

function previewHtml(root: string, reqUrl: string): string {
  const theme = new URL(reqUrl, "http://127.0.0.1").searchParams.get("theme");
  const htmlClass = theme === "dark" || theme === "light" ? ` class="${theme}"` : "";
  const cached = readProjectTokensCached(root);
  const inlineCss = cached ? inlinePreviewTokensCss(cached.tokensCssText) : "";
  return [
    "<!doctype html>",
    `<html lang="en"${htmlClass}>`,
    "<head>",
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    "  <title>Studio Preview</title>",
    ...(inlineCss ? [`  <style id="vibestack-preview-tokens">${inlineCss}</style>`] : []),
    "</head>",
    '<body class="min-h-screen bg-background text-foreground antialiased">',
    '  <div id="root"></div>',
    `  <script type="module" src="${VIRTUAL_ENTRY}"></script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function previewEntryCode(allowedOrigins: Set<string>): string {
  const originsLiteral = JSON.stringify([...allowedOrigins]);
  return `
import React, { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactDomClient from "react-dom/client";
import "${VIRTUAL_THEME}";

if (import.meta.hot) {
  import.meta.hot.on("vibestack:preview-tokens", (data) => {
    if (!data || typeof data.css !== "string") return;
    let el = document.getElementById("vibestack-preview-tokens");
    if (!el) {
      el = document.createElement("style");
      el.id = "vibestack-preview-tokens";
    }
    el.textContent = data.css;
    document.head.appendChild(el);
  });
}

const mountRoot = ReactDomClient.createRoot || ReactDomClient.default?.createRoot;
const ALLOWED_ORIGINS = new Set(${originsLiteral});
const LOCAL_ORIGIN_RE = /^http:\\/\\/(?:localhost|127\\.0\\.0\\.1):\\d+$/i;
const isAllowedOrigin = (origin) => typeof origin === "string" && (ALLOWED_ORIGINS.size > 0 ? ALLOWED_ORIGINS.has(origin) : LOCAL_ORIGIN_RE.test(origin));

const SKIP_NAMES = new Set(["PreviewApp", "PreviewBoundary", "Fragment", "Suspense", "StrictMode", "Provider", "Consumer"]);

function fiberComponentName(el, known) {
  let cur = el;
  while (cur && cur !== document.body) {
    const tagged = cur.getAttribute && cur.getAttribute("data-vs-component");
    if (tagged) return { name: tagged, el: cur };
    const fiberKey = Object.keys(cur).find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
    if (fiberKey) {
      let fiber = cur[fiberKey];
      let firstNamed = null;
      while (fiber) {
        const t = fiber.type;
        const name = typeof t === "function" ? (t.displayName || t.name) : (t && typeof t === "object" ? (t.displayName || t.render?.displayName || t.render?.name) : null);
        if (name && /^[A-Z]/.test(name) && !SKIP_NAMES.has(name)) {
          if (known && known.size > 0 && known.has(name)) return { name, el: cur };
          if (!firstNamed) firstNamed = name;
        }
        fiber = fiber.return;
      }
      if (firstNamed) return { name: firstNamed, el: cur };
    }
    cur = cur.parentElement;
  }
  return null;
}

class PreviewBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  componentDidUpdate(prevProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }
  render() {
    if (this.state.error) {
      return React.createElement("div", { className: "m-4 rounded-md border border-destructive bg-card p-4 text-sm text-destructive" }, this.state.error);
    }
    return this.props.children;
  }
}

function bindArgs(raw, propNames, postToParent) {
  const out = {};
  const src = raw && typeof raw === "object" ? raw : {};
  for (const [k, v] of Object.entries(src)) {
    if (v === "__fn__" || (typeof k === "string" && /^on[A-Z]/.test(k) && typeof v !== "function")) {
      out[k] = (...a) => postToParent({ type: "studio:action", prop: k, args: a });
    } else {
      out[k] = v;
    }
  }
  for (const name of propNames || []) {
    if (/^on[A-Z]/.test(name) && typeof out[name] !== "function") {
      out[name] = (...a) => postToParent({ type: "studio:action", prop: name, args: a });
    }
  }
  return out;
}

function PreviewApp() {
  const params = new URLSearchParams(window.location.search);
  const initialOrigin = params.get("origin");
  const parentOriginRef = useRef(isAllowedOrigin(initialOrigin) ? initialOrigin : null);
  const postToParent = useCallback((msg) => {
    const target = parentOriginRef.current;
    if (target) {
      window.parent.postMessage(msg, target);
      return;
    }
    for (const origin of ALLOWED_ORIGINS) window.parent.postMessage(msg, origin);
  }, []);
  const [spec, setSpec] = useState(() => ({
    file: "",
    name: "",
    args: {},
    props: [],
    children: [],
    inspect: params.get("inspect") === "1",
    theme: params.get("theme") || "system",
  }));
  const [loaded, setLoaded] = useState({ key: "", Comp: null, metaArgs: {}, error: null });
  const [hoverBox, setHoverBox] = useState(null);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove("dark", "light");
    if (spec.theme === "dark" || spec.theme === "light") root.classList.add(spec.theme);
  }, [spec.theme]);

  useEffect(() => {
    const onMsg = (ev) => {
      if (ev.source !== window.parent || !isAllowedOrigin(ev.origin)) return;
      parentOriginRef.current = ev.origin;
      const data = ev.data;
      if (!data || typeof data !== "object" || data.type !== "studio:preview") return;
      setSpec((prev) => ({
        file: typeof data.file === "string" ? data.file : prev.file,
        name: typeof data.name === "string" ? data.name : prev.name,
        args: data.args && typeof data.args === "object" ? data.args : prev.args,
        props: Array.isArray(data.props) ? data.props : prev.props,
        children: Array.isArray(data.children) ? data.children : prev.children,
        inspect: typeof data.inspect === "boolean" ? data.inspect : prev.inspect,
        theme: typeof data.theme === "string" ? data.theme : prev.theme,
      }));
    };
    window.addEventListener("message", onMsg);
    postToParent({ type: "studio:ready" });
    return () => window.removeEventListener("message", onMsg);
  }, []);

  useEffect(() => {
    if (!spec.file || !spec.name) return;
    let cancelled = false;
    const key = spec.file + "#" + spec.name;
    const clean = spec.file.replace(/^\\/+/, "");
    const segs = clean.split("/");
    const unsafe = !clean || clean.includes("\\0") || clean.includes("\\\\") || clean.includes("://") || clean.startsWith("@")
      || segs.some((s) => !s || s === "." || s === ".." || s.startsWith("@"));
    if (unsafe) {
      setLoaded({ key, Comp: null, metaArgs: {}, error: "Refused unsafe component path: " + spec.file });
      return;
    }
    Promise.all([
      import(/* @vite-ignore */ "/" + clean),
      fetch("/@studio-preview/meta?file=" + encodeURIComponent(clean))
        .then((r) => (r.ok ? r.json() : { metaFile: null }))
        .then((info) => (info && info.metaFile ? import(/* @vite-ignore */ "/" + info.metaFile).catch(() => null) : null))
        .catch(() => null),
    ]).then(([mod, metaMod]) => {
      if (cancelled) return;
      const Comp = mod[spec.name] || mod.default || null;
      const metaArgs = metaMod && metaMod.meta && metaMod.meta.args && typeof metaMod.meta.args === "object" ? metaMod.meta.args : {};
      setLoaded({ key, Comp, metaArgs, error: Comp ? null : "Export " + spec.name + " not found in " + spec.file });
    }).catch((err) => {
      if (cancelled) return;
      setLoaded({ key, Comp: null, metaArgs: {}, error: err instanceof Error ? err.message : String(err) });
    });
    return () => { cancelled = true; };
  }, [spec.file, spec.name]);

  useEffect(() => {
    if (!spec.inspect) {
      setHoverBox(null);
      return;
    }
    const known = new Set([...(spec.children || []), spec.name].filter(Boolean));
    let raf = 0;
    let pendingTarget = null;
    let lastTarget = null;
    const onMove = (ev) => {
      if (ev.target === lastTarget) return;
      lastTarget = ev.target;
      pendingTarget = ev.target;
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const hit = fiberComponentName(pendingTarget, known);
        if (!hit || !hit.el) { setHoverBox(null); return; }
        const rect = hit.el.getBoundingClientRect();
        setHoverBox((prev) =>
          prev && prev.name === hit.name && prev.top === rect.top && prev.left === rect.left && prev.width === rect.width && prev.height === rect.height
            ? prev
            : { name: hit.name, top: rect.top, left: rect.left, width: rect.width, height: rect.height },
        );
      });
    };
    const onClick = (ev) => {
      const hit = fiberComponentName(ev.target, known);
      ev.preventDefault();
      ev.stopPropagation();
      if (hit) postToParent({ type: "studio:select", componentName: hit.name });
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("click", onClick, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("click", onClick, true);
    };
  }, [spec.inspect, spec.children, spec.name]);

  const Comp = loaded.Comp;
  const bound = useMemo(
    () => ({ ...loaded.metaArgs, ...bindArgs(spec.args, spec.props, postToParent) }),
    [loaded.metaArgs, spec.args, spec.props, postToParent],
  );
  const resetKey = useMemo(
    () => loaded.key + JSON.stringify(spec.args),
    [loaded.key, spec.args],
  );
  return React.createElement(
    "div",
    { className: "relative min-h-screen p-6" },
    loaded.error
      ? React.createElement("div", { className: "rounded-md border border-destructive bg-card p-4 text-sm text-destructive" }, loaded.error)
      : Comp
        ? React.createElement(PreviewBoundary, { resetKey }, React.createElement(Comp, bound))
        : React.createElement("div", { className: "text-sm text-muted-foreground" }, "Waiting for component…"),
    hoverBox
      ? React.createElement(
          "div",
          {
            style: { position: "fixed", top: hoverBox.top, left: hoverBox.left, width: hoverBox.width, height: hoverBox.height, pointerEvents: "none", zIndex: 9999 },
            className: "rounded border-2 border-primary bg-primary/10",
          },
          React.createElement("span", { className: "absolute -top-6 left-0 rounded bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground" }, hoverBox.name),
        )
      : null,
  );
}

mountRoot(document.getElementById("root")).render(React.createElement(PreviewApp));
`;
}

function previewPlugin(root: string, dirs: string[], useTailwind: boolean, allowedOrigins: Set<string>): PreviewPlugin {
  const themeFile = path.join(root, "__studio_preview_theme.css");
  const entryId = `\0${VIRTUAL_ENTRY}`;
  let lastThemeCss = readProjectTokensCached(root)?.themeCssText;
  let detachWatcher: (() => void) | undefined;

  return {
    name: "studio-embedded-preview",
    enforce: "pre",
    configureServer(server) {
      detachWatcher?.();
      detachWatcher = undefined;
      const canonical = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
      const tokensFile = findProjectTokensFile(root);
      if (tokensFile && server.watcher) {
        const resolvedTokens = canonical(tokensFile);
        server.watcher.add(resolvedTokens);
        const onTokenChange = (file: string) => {
          if (canonical(file) !== resolvedTokens) return;
          const next = readProjectTokensCached(root);
          if (!next) return;
          const hot = server.environments?.client?.hot ?? server.ws;
          const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
          const inlineCss = inlinePreviewTokensCss(next.tokensCssText);
          if (lastThemeCss !== undefined && next.themeCssText === lastThemeCss) {
            const mod = graph?.getModuleById(themeFile);
            if (mod) graph?.invalidateModule(mod, undefined, Date.now(), true);
            hot?.send({ type: "custom", event: "vibestack:preview-tokens", data: { css: inlineCss } });
            return;
          }
          lastThemeCss = next.themeCssText;
          hot?.send({ type: "custom", event: "vibestack:preview-tokens", data: { css: inlineCss } });
          const mod = graph?.getModuleById(themeFile);
          if (mod) {
            const now = Date.now();
            graph?.invalidateModule(mod, undefined, now, true);
            if (mod.url) {
              hot?.send({
                type: "update",
                updates: [{ type: mod.type === "css" ? "css-update" : "js-update", path: mod.url, acceptedPath: mod.url, timestamp: now }],
              });
              return;
            }
          }
          hot?.send({ type: "full-reload", path: "*" });
        };
        server.watcher.on("change", onTokenChange);
        server.watcher.on("add", onTokenChange);
        detachWatcher = () => {
          server.watcher?.off?.("change", onTokenChange);
          server.watcher?.off?.("add", onTokenChange);
        };
        server.httpServer?.once?.("close", () => {
          detachWatcher?.();
          detachWatcher = undefined;
        });
      }
      server.middlewares.use((req, res, next) => {
        const addr = server.httpServer?.address();
        const boundPort = addr && typeof addr === "object" ? addr.port : undefined;
        const host = firstHeader(req.headers, "host")?.toLowerCase();
        const validHost = Boolean(
          host && (boundPort !== undefined ? host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}` : LOCAL_HOST_RE.test(host)),
        );
        if (!validHost) {
          res.statusCode = 403;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("use the local preview address");
          return;
        }
        const origin = firstHeader(req.headers, "origin");
        if (origin !== undefined && origin !== `http://${host}` && !isAllowedOrigin(origin, allowedOrigins)) {
          res.statusCode = 403;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("cross-origin requests are not allowed");
          return;
        }
        res.setHeader("x-content-type-options", "nosniff");
        const fetchSite = firstHeader(req.headers, "sec-fetch-site");
        if (fetchSite === "cross-site" || fetchSite === "same-site") {
          const referer = firstHeader(req.headers, "referer");
          let refererOrigin: string | undefined;
          try { refererOrigin = referer ? new URL(referer).origin : undefined; } catch { refererOrigin = undefined; }
          if (!isAllowedOrigin(refererOrigin, allowedOrigins) && !isAllowedOrigin(origin, allowedOrigins)) {
            res.statusCode = 403;
            res.setHeader("content-type", "text/plain; charset=utf-8");
            res.end("cross-site requests are not allowed");
            return;
          }
        }
        const pathname = (req.url ?? "/").split("?")[0];
        if (pathname === "/@studio-preview/meta") {
          const file = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("file") ?? "";
          res.statusCode = 200;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ metaFile: file ? siblingMetaFile(root, file) : null }));
          return;
        }
        if (pathname === "/" || pathname === "/index.html") {
          void server.transformIndexHtml(req.url ?? "/", previewHtml(root, req.url ?? "/")).then((html) => {
            res.statusCode = 200;
            res.setHeader("content-type", "text/html; charset=utf-8");
            res.end(html);
          }, next);
          return;
        }
        next();
      });
    },
    closeWatcher() {
      detachWatcher?.();
      detachWatcher = undefined;
    },
    resolveId(id) {
      if (id === VIRTUAL_ENTRY || id === entryId) return entryId;
      if (id === VIRTUAL_THEME || id === themeFile) return themeFile;
      if (id === "storybook/test" || id === VIRTUAL_SB_TEST) return VIRTUAL_SB_TEST;
      return undefined;
    },
    load(id) {
      if (id === entryId) return previewEntryCode(allowedOrigins);
      if (id === themeFile) {
        const tokensFile = findProjectTokensFile(root);
        if (tokensFile) this?.addWatchFile?.(tokensFile);
        return loadThemeCss(root, dirs, useTailwind);
      }
      if (id === VIRTUAL_SB_TEST) return STORYBOOK_TEST_SHIM;
      return undefined;
    },
  };
}

function reactAliases(root: string, dirs: string[]): Record<string, string> | undefined {
  if (fs.existsSync(path.join(root, "node_modules", "react"))) return undefined;
  const base = resolveDepBase(dirs, "react-dom");
  if (!base || !fs.existsSync(path.join(base, "node_modules", "react"))) return undefined;
  return {
    "react/jsx-dev-runtime": path.join(base, "node_modules", "react", "jsx-dev-runtime.js"),
    "react/jsx-runtime": path.join(base, "node_modules", "react", "jsx-runtime.js"),
    "react-dom/client": path.join(base, "node_modules", "react-dom", "client.js"),
    "react-dom": path.join(base, "node_modules", "react-dom"),
    react: path.join(base, "node_modules", "react"),
  };
}

async function startEmbeddedPreview(root: string, entry: PreviewEntry): Promise<PreviewInfo> {
  const studioRoot = path.resolve(import.meta.dirname, "..");
  const dirs = searchDirs(root, studioRoot);
  const [viteMod, reactMod, tailwindMod, vibelangMod] = await Promise.all([
    loadFromDirs(dirs, "vite"),
    loadFromDirs(dirs, "@vitejs/plugin-react"),
    loadFromDirs(dirs, "@tailwindcss/vite"),
    loadFromDirs(dirs, "vibelang-vite"),
  ]);
  const createViteServer = extractCreateServer(viteMod);
  const reactPlugin = extractPluginFactory(reactMod);
  if (!createViteServer || !reactPlugin) {
    servers.delete(root);
    return { url: null, mode: "none", error: "vite or @vitejs/plugin-react could not be resolved for preview" };
  }
  const tailwindPlugin = extractPluginFactory(tailwindMod);
  const vibelangPlugin = extractPluginFactory(vibelangMod);
  const plugins: unknown[] = [previewPlugin(root, dirs, Boolean(tailwindPlugin), entry.allowedOrigins)];
  if (vibelangPlugin) plugins.push(vibelangPlugin(), vibelangHmrGuard());
  plugins.push(reactPlugin());
  if (tailwindPlugin) plugins.push(tailwindPlugin());

  const optimizeDepsInclude = [
    "react",
    "react-dom",
    "react-dom/client",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
  ];
  for (const dep of ["effect", "effect/Effect", "effect/Layer", "effect/ManagedRuntime", "vibelang-runtime", "vibelang-runtime/internal"]) {
    if (dirs.some((dir) => resolvePackageFromDir(dir, dep) !== undefined)) {
      optimizeDepsInclude.push(dep);
    }
  }

  const alias = reactAliases(root, dirs);
  const allow = [...new Set(dirs.filter((dir) => fs.existsSync(dir)))];
  try {
    const server = await createViteServer({
      root,
      configFile: false,
      cacheDir: path.join(os.tmpdir(), "vibestack-studio-preview", short(root)),
      logLevel: "silent",
      appType: "custom",
      plugins,
      resolve: { dedupe: ["react", "react-dom"], ...(alias ? { alias } : {}) },
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        hmr: { host: "127.0.0.1" },
        fs: { allow },
      },
      optimizeDeps: {
        include: optimizeDepsInclude,
      },
    });
    entry.server = server;
    await server.listen();
    const addr = server.httpServer?.address();
    if (!addr || typeof addr === "string") {
      await server.close();
      servers.delete(root);
      return { url: null, mode: "none", error: "preview server did not bind a TCP port" };
    }
    return { url: `http://127.0.0.1:${addr.port}/`, mode: "embedded" };
  } catch (err) {
    if (entry.server) await entry.server.close().catch(() => undefined);
    servers.delete(root);
    return { url: null, mode: "none", error: err instanceof Error ? err.message : String(err) };
  }
}

/** Lazily start an embedded Vite/React preview server for `root`, or return `{ url: null, mode: "none" }`. */
export function ensurePreview(root: string, components?: ComponentIndex, allowedOrigins: readonly string[] = []): Promise<PreviewInfo> {
  if (!hasReactOwner(root) || !hasRunnableComponents(root, components)) return Promise.resolve({ url: null, mode: "none" });
  const existing = servers.get(root);
  if (existing) {
    let added = false;
    for (const origin of allowedOrigins) {
      if (!existing.allowedOrigins.has(origin)) {
        existing.allowedOrigins.add(origin);
        added = true;
      }
    }
    if (added && existing.server) {
      const graph = existing.server.environments?.client?.moduleGraph ?? existing.server.moduleGraph;
      const mod = graph?.getModuleById(`\0${VIRTUAL_ENTRY}`);
      if (mod) graph?.invalidateModule(mod, undefined, Date.now(), true);
    }
    return existing.ready;
  }
  const entry: PreviewEntry = {
    ready: Promise.resolve({ url: null, mode: "none" }),
    allowedOrigins: new Set(allowedOrigins),
  };
  entry.ready = startEmbeddedPreview(root, entry);
  servers.set(root, entry);
  return entry.ready;
}

/** Shut down the embedded preview Vite server for `root`, if one was started. */
export async function closePreview(root: string): Promise<void> {
  tokensCache.delete(root);
  const entry = servers.get(root);
  if (!entry) return;
  servers.delete(root);
  await entry.ready.catch(() => undefined);
  if (entry.server) await entry.server.close().catch(() => undefined);
}
