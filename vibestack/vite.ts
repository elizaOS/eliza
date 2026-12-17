import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import type { EnvironmentModuleNode, HmrContext, HotUpdateOptions, ModuleNode, Plugin, ResolvedConfig, UserConfig, ViteDevServer } from "vite";
import { answerAppDir } from "./device.ts";

export {
  EXPOSURE,
  NativeDeviceError,
  accepts,
  answerAppDir,
  appDirAt,
  capacitorDepsHash,
  detectNativeMode,
  isLoopbackHost,
  lanAddresses,
  planCapacitorDev,
  planTauriDev,
  planUniffiDev,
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
} from "./device.ts";
import { syncDoc, themeCss, tokensCss } from "./design/generate.ts";
import { buildTokenProject } from "./design/project.ts";
import { parseTokens } from "./design/tokens.ts";

export interface VibelangHmrGuardOptions {
  /** Extra file extensions or globs that should always trigger VibeLang checks. */
  enabled?: boolean;
}

export interface DesignTokensOptions {
  /** Path to `tokens.json` or the directory containing it. Auto-discovered when omitted. */
  tokens?: string;
}

export interface MobileHmrOptions {
  /** Whether to patch `<vite-error-overlay>` with safe-area padding (default `true`). */
  safeAreaOverlay?: boolean;
  /** Whether to inject the wake-epoch reconnect check (default `true`). */
  wakeReconnect?: boolean;
  /** Extra allowed host patterns merged into `server.allowedHosts` (default `[".local"]`). */
  allowedHosts?: string[];
  /** Override warmup client files; defaults to existing `./src/main.tsx` and `./src/App.tsx`. */
  warmup?: string[] | false;
  /** Override pre-bundled dependencies; defaults to resolvable core deps. */
  optimizeDeps?: string[] | false;
}

export interface VibestackViteOptions {
  /** Options for `vibelangHmrGuard`, or `false` to disable. */
  vibelangHmr?: VibelangHmrGuardOptions | false;
  /** Options for `designTokens`, or `false` to disable. */
  tokens?: DesignTokensOptions | false;
  /** Options for `mobileHmr`, or `false` to disable. */
  mobile?: MobileHmrOptions | false;
}

const VIRTUAL_MOBILE_HMR = "/@vibestack-mobile-hmr";
const RESOLVED_MOBILE_HMR = "\0vibestack-mobile-hmr";
const VIRTUAL_TOKENS_HMR = "/@vibestack-tokens-hmr";
const RESOLVED_TOKENS_HMR = "\0vibestack-tokens-hmr";
const HMR_EPOCH_PATH = "/@vibestack-hmr-epoch";

const CORE_OPTIMIZE_DEPS = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "effect",
  "effect/Effect",
  "effect/Layer",
  "effect/Ref",
  "effect/SubscriptionRef",
  "effect/References",
  "effect/ManagedRuntime",
  "effect/Schema",
  "effect/Stream",
  "effect/Cause",
  "effect/Exit",
  "effect/persistence/KeyValueStore",
  "vibelang-runtime",
  "vibelang-runtime/internal",
  "clsx",
  "tailwind-merge",
  "class-variance-authority",
] as const;
const DEFAULT_WARMUP_FILES = ["./src/main.tsx", "./src/App.tsx"] as const;
const LOCAL_AND_LAN_ORIGIN = /^https?:\/\/(?:(?:[^:/]+\.)?localhost|127\.0\.0\.1|\[::1\]|[^:/]+\.local|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})(?::\d+)?$/;
const CAPACITOR_ORIGIN = /^(?:capacitor|ionic):\/\/localhost(?::\d+)?$/;

const VIBE_EXT = /\.vibex?(?:\.jsx)?$/;
const VIBE_MODULE_OUTPUT = /^(.+\.vibex?)\.[^./\\]+\.jsx?$/;
const WATCHED_SCRIPT = /\.[cm]?[jt]sx?$/;
const CONFIG_JSON = /(?:^|\/)(?:(?:ts|js|vibe\.)config(?:\.[^/]+)?|package)\.json$/;
const NON_VIBE_FILE = /\.(?:css|scss|sass|less|md|dfy|jsonl|svg|png|jpe?g|gif|webp|ico|woff2?|ttf)$/i;
const IGNORED_JSON = /(?:^|\/)(?:tokens|lock|catalog|manifest|serving|state)\.json$/;
const VIBE_DECL_DIR = /(?:^|\/)\.vibe\/declarations(?:\/|$)/;
const VIBE_SIDECAR_TMP = /(?:^|\/)\.vibelang-sidecar-[^/]+$/;
const SIDE_EFFECT_IMPORT = /(?:^|[\n;])\s*import\s+["']([^"']+)["']/gm;
const FROM_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[^;{}]*?|\{[^}]*\})\s+from\s+["']([^"']+)["']/gm;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;
const DEP_CACHE_LIMIT = 4_096;
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".vibe", ".vibex", ".js", ".jsx", ".mjs", ".cjs", ".json"] as const;
const INDEX_FILES = ["index.ts", "index.tsx", "index.vibe", "index.vibex", "index.js", "index.jsx"] as const;

const wrappedVibelangPlugins = new WeakSet<Plugin>();

// eslint-disable-next-line no-control-regex
export function viteFileText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u001f\u007f-\u009f]/gu, "").trim()
}

// eslint-disable-next-line no-control-regex
export function viteFileSource(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
}

const viteFileValueIdFields = new Set(["name", "kind", "type", "ext"])
const viteFileValueSourceFields = new Set([])
export function viteFileValue(value: unknown, depth = 0, seen: WeakMap<object, unknown> = new WeakMap(), field = ""): unknown {
  if (typeof value === "string") {
    if (viteFileValueIdFields.has(field)) return viteFileText(value)
    if (viteFileValueSourceFields.has(field)) return viteFileSource(value)
    return value
  }
  if (Array.isArray(value)) {
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const items: unknown[] = []
    seen.set(value, items)
    for (const item of value) items.push(viteFileValue(item, depth + 1, seen, field))
    return items
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return value
    if (depth >= 32) return value
    if (seen.has(value)) return seen.get(value)
    const plain: Record<string, unknown> = {}
    seen.set(value, plain)
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const clean = viteFileText(key)
      if (Object.prototype.hasOwnProperty.call(plain, clean)) continue
      const childField = typeof item === "string" && (viteFileValueIdFields.has(field) || viteFileValueSourceFields.has(field)) ? field : clean
      const cleaned = viteFileValue(item, depth + 1, seen, childField)
      if (clean === "__proto__") Object.defineProperty(plain, clean, { value: cleaned, writable: true, enumerable: true, configurable: true })
      else plain[clean] = cleaned
    }
    return plain
  }
  return value
}

export function viteFileName(value: unknown): string {
  return typeof value === "string" ? viteFileText(value) : ""
}

function slash(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function cleanId(id: string): string {
  const idx = id.indexOf("?");
  return idx < 0 ? id : id.slice(0, idx);
}

function canonicalPaths(filePath: string): string[] {
  const resolved = slash(path.resolve(filePath));
  try {
    const real = slash(fs.realpathSync(filePath));
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
}

export function isVibeFile(filePath: string): boolean {
  const normalized = viteFileText(slash(filePath));
  return VIBE_EXT.test(normalized) || VIBE_MODULE_OUTPUT.test(normalized);
}

export function vibeCacheKey(idOrFile: string): string {
  const cleaned = viteFileText(cleanId(idOrFile));
  const source = cleaned.endsWith(".vibex.jsx") && !fs.existsSync(cleaned) && fs.existsSync(cleaned.slice(0, -4))
    ? cleaned.slice(0, -4)
    : cleaned;
  return slash(path.resolve(source));
}

function isNativeVibeDecl(filePath: string, specifier: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  const quoted = `"${specifier}"`;
  return text === `export * from ${quoted};\n`
    || text === `export * from ${quoted};\nexport { default } from ${quoted};\n`
    || text === `import vibe = require(${quoted});\nexport = vibe;\n`;
}

export function isGeneratedVibeDecl(filePath: string): boolean {
  const normalized = viteFileText(slash(filePath));
  if (VIBE_DECL_DIR.test(normalized) || VIBE_SIDECAR_TMP.test(normalized)) return true;
  if (normalized.endsWith(".d.vibe.ts") || normalized.endsWith(".d.vibex.ts")) return true;
  if (normalized.endsWith(".d.ts") && !/\.d\.[^./\\]+\.ts$/.test(normalized)) {
    const stem = filePath.slice(0, -".d.ts".length);
    for (const ext of [".vibe", ".vibex"]) {
      if (fs.existsSync(stem + ext) && isNativeVibeDecl(filePath, `./${path.basename(stem)}${ext}`)) {
        return true;
      }
    }
  }
  return false;
}

function isCompilerCacheFile(filePath: string): boolean {
  const dir = process.env.VIBELANG_CACHE_DIR;
  return Boolean(dir) && path.dirname(path.resolve(filePath)) === path.resolve(dir!) && /^[A-Za-z0-9_-]{32}\.json$/.test(path.basename(filePath));
}

function resolveRelativeImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates: string[] = [];
  if (/\.[cm]?jsx?$/.test(base)) {
    const stem = base.replace(/\.[cm]?jsx?$/, "");
    for (const ext of [".ts", ".tsx", ".vibe", ".vibex", ".mts", ".cts"]) candidates.push(stem + ext);
  }
  for (const ext of RESOLVE_EXTS) candidates.push(base + ext);
  for (const index of INDEX_FILES) candidates.push(path.join(base, index));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

type AnyModuleNode = ModuleNode | EnvironmentModuleNode;

interface CachedDep {
  readonly file: string;
  readonly paths: readonly string[];
}

interface DepCacheEntry {
  readonly stamp: string;
  readonly deps: readonly CachedDep[];
}

export function extractRelativeSpecifiers(text: string): string[] {
  text = viteFileSource(text);
  const specs = new Set<string>();
  for (const re of [SIDE_EFFECT_IMPORT, FROM_IMPORT, DYNAMIC_IMPORT]) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const spec = match[1];
      if (spec && spec.startsWith(".")) specs.add(spec);
    }
  }
  return [...specs];
}

function createVibeDepTracker() {
  const cache = new Map<string, DepCacheEntry>();

  function directDeps(filePath: string): readonly CachedDep[] {
    let stamp: string;
    try {
      const stat = fs.statSync(filePath);
      stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch {
      cache.delete(filePath);
      return [];
    }
    const hit = cache.get(filePath);
    if (hit && hit.stamp === stamp) return hit.deps;
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return [];
    }
    const deps: CachedDep[] = [];
    for (const spec of extractRelativeSpecifiers(text)) {
      const resolved = resolveRelativeImport(filePath, spec);
      if (resolved) deps.push({ file: resolved, paths: canonicalPaths(resolved) });
    }
    if (cache.size >= DEP_CACHE_LIMIT) cache.clear();
    cache.set(filePath, { stamp, deps });
    return deps;
  }

  function isTransitiveDep(vibeFiles: Iterable<string>, targetPaths: ReadonlySet<string>): boolean {
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const file of vibeFiles) queue.push(file);
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const dep of directDeps(current)) {
        for (const p of dep.paths) {
          if (targetPaths.has(p)) return true;
        }
        const key = dep.paths[0]!;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(dep.file);
        }
      }
    }
    return false;
  }

  return { isTransitiveDep };
}

function hasVibeImporter(modules: readonly AnyModuleNode[]): boolean {
  const visited = new Set<AnyModuleNode>();
  const stack: AnyModuleNode[] = [...modules];
  while (stack.length > 0) {
    const mod = stack.pop()!;
    if (visited.has(mod)) continue;
    visited.add(mod);
    for (const importer of mod.importers) {
      if (importer.file && isVibeFile(importer.file)) return true;
      stack.push(importer);
    }
  }
  return false;
}

function loadedVibeFiles(graph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined): string[] {
  if (!graph) return [];
  const files = new Set<string>();
  for (const mod of graph.idToModuleMap.values()) {
    if (mod.file && isVibeFile(mod.file)) files.add(mod.file);
  }
  return [...files];
}

function extractHook<Fn extends (...args: never[]) => unknown>(hook: Fn | { handler: Fn } | undefined): Fn | undefined {
  if (!hook) return undefined;
  return typeof hook === "function" ? hook : hook.handler;
}

function replaceHook<Fn extends (...args: never[]) => unknown>(
  target: Record<string, unknown>,
  key: string,
  wrapped: Fn,
): void {
  const existing = target[key];
  if (typeof existing === "object" && existing !== null && "handler" in existing) {
    (existing as { handler: Fn }).handler = wrapped;
  } else {
    target[key] = wrapped;
  }
}

type VibeLoadResult = { code?: string; map?: unknown } | string | null | undefined;
type ChannelListener = (payload: unknown) => void;
const channelListeners = new WeakMap<object, Set<ChannelListener>>();

async function runWithVibeErrorSpy<T>(
  channel: { send?: (payload: unknown) => void } | undefined,
  work: () => Promise<T>,
  onError: () => void,
): Promise<{ result: T; sentVibeError: boolean }> {
  let sentVibeError = false;
  let listeners: Set<ChannelListener> | undefined;
  let onSend: ChannelListener | undefined;
  if (channel && typeof channel.send === "function") {
    listeners = channelListeners.get(channel);
    if (!listeners) {
      listeners = new Set();
      channelListeners.set(channel, listeners);
      const rawSend = channel.send;
      const active = listeners;
      channel.send = function spiedSend(this: unknown, payload: unknown) {
        for (const listener of active) listener(payload);
        return rawSend.call(this, payload);
      };
    }
    onSend = (payload: unknown) => {
      if (
        typeof payload === "object" && payload !== null
        && (payload as { type?: unknown }).type === "error"
        && typeof (payload as { err?: { plugin?: unknown } }).err === "object"
        && (payload as { err?: { plugin?: unknown } }).err?.plugin === "vibelang"
      ) {
        sentVibeError = true;
      }
    };
    listeners.add(onSend);
  }
  try {
    const result = await work();
    return { result, sentVibeError };
  } catch (error) {
    onError();
    throw error;
  } finally {
    if (listeners && onSend) listeners.delete(onSend);
  }
}

/**
 * Guards `vibelang-vite`'s `hotUpdate`, `handleHotUpdate`, and `watchChange` hooks so edits to
 * `.tsx`/`.ts`/`.json` files that are not imported by any `.vibe` module (or whose `.vibe` compiled
 * JavaScript output did not change) fall through to Vite's normal React Fast Refresh.
 */
const ALLOWED_VIBE_QUERY_PARAMS = new Set(["import", "v", "t", "worker_file", "type"]);

function hasCustomVibeQuery(id: string): boolean {
  const queryIndex = id.indexOf("?");
  if (queryIndex < 0) return false;
  const rawQuery = id.slice(queryIndex + 1);
  if (!rawQuery) return false;
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq >= 0 ? part.slice(0, eq) : part;
    if (!ALLOWED_VIBE_QUERY_PARAMS.has(key)) return true;
  }
  return false;
}

function cloneVibeLoadResult(result: VibeLoadResult): VibeLoadResult {
  if (typeof result === "string" || !result) return result;
  const map = result.map && typeof result.map === "object" ? { ...result.map } : result.map;
  return { ...result, ...(map !== undefined ? { map } : {}) };
}

interface EnvVibeState {
  compileRev: number;
  lastVibeFailed: boolean;
  compiledCode: Map<string, string>;
  prefetchedLoad: Map<string, { rev: number; result: VibeLoadResult; watchFiles: string[] }>;
}

/**
 * Guards `vibelang-vite` during `vite` dev so edits to unrelated `.tsx`/`.ts` files (or to `.ts` files
 * whose `.vibe` dependents compile to identical JavaScript) do not trigger redundant VibeLang project
 * compiles or unnecessary full reloads; unchanged `.vibe` outputs fall through to React Fast Refresh.
 */
export function vibelangHmrGuard(options: VibelangHmrGuardOptions = {}): Plugin {
  const enabled = options.enabled ?? true;
  const depTracker = createVibeDepTracker();
  const envStates = new Map<string, EnvVibeState>();
  const getEnvState = (name?: string): EnvVibeState => {
    const key = name ?? "client";
    let state = envStates.get(key);
    if (!state) {
      state = { compileRev: 0, lastVibeFailed: false, compiledCode: new Map(), prefetchedLoad: new Map() };
      envStates.set(key, state);
    }
    return state;
  };
  const anyEnvFailed = () => {
    for (const state of envStates.values()) if (state.lastVibeFailed) return true;
    return false;
  };
  const bumpAllEnvs = () => {
    for (const state of envStates.values()) {
      state.compileRev++;
      state.prefetchedLoad.clear();
    }
  };
  let lastGraph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined;

  function isRelevantToVibe(
    file: string,
    modules: readonly AnyModuleNode[],
    graph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined,
    failed: boolean,
  ): boolean {
    const normalized = slash(file);
    if (NON_VIBE_FILE.test(normalized) || IGNORED_JSON.test(normalized)) return false;
    if (failed) return true;
    if (isVibeFile(normalized) || CONFIG_JSON.test(normalized)) return true;
    if (!WATCHED_SCRIPT.test(normalized) && !normalized.endsWith(".json")) return false;
    if (modules.length > 0 && hasVibeImporter(modules)) return true;
    const vibes = loadedVibeFiles(graph);
    if (vibes.length === 0) return false;
    const targetPaths = new Set(canonicalPaths(file));
    return depTracker.isTransitiveDep(vibes, targetPaths);
  }

  return {
    name: "vibestack:vibelang-hmr-guard",
    apply: "serve",
    enforce: "post",
    configureServer(server) {
      lastGraph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
    },
    configResolved(config: ResolvedConfig) {
      if (!enabled) return;
      const vibePlugin = config.plugins.find((plugin) => plugin.name === "vibelang");
      if (!vibePlugin || wrappedVibelangPlugins.has(vibePlugin)) return;
      wrappedVibelangPlugins.add(vibePlugin);

      const mutable = vibePlugin as unknown as Record<string, unknown>;
      const origLoad = extractHook<(this: unknown, id: string) => Promise<VibeLoadResult>>(vibePlugin.load as never);
      const origHotUpdate = extractHook<
        (this: { environment?: { moduleGraph: { idToModuleMap: Map<string, AnyModuleNode> } } }, ctx: HotUpdateOptions) => Promise<EnvironmentModuleNode[] | void>
      >(vibePlugin.hotUpdate as never);
      const origHandleHotUpdate = extractHook<
        (this: unknown, ctx: HmrContext) => Promise<ModuleNode[] | void>
      >(vibePlugin.handleHotUpdate as never);
      const origWatchChange = extractHook<(this: unknown, id: string, change: { event: string }) => void>(
        vibePlugin.watchChange as never,
      );

      if (origLoad) {
        replaceHook(mutable, "load", async function wrappedLoad(
          this: { addWatchFile?: (file: string) => void; environment?: { name?: string } },
          id: string,
        ) {
          const cleaned = cleanId(id);
          const isVibe = isVibeFile(cleaned);
          const key = isVibe ? vibeCacheKey(cleaned) : "";
          const env = getEnvState(this?.environment?.name);
          const revAtStart = env.compileRev;
          if (isVibe && !hasCustomVibeQuery(id)) {
            const cached = env.prefetchedLoad.get(key);
            if (cached && cached.rev === revAtStart) {
              if (typeof this?.addWatchFile === "function") {
                for (const watchFile of cached.watchFiles) this.addWatchFile(watchFile);
              }
              return cloneVibeLoadResult(cached.result);
            }
          }
          try {
            const result = await origLoad.call(this, id);
            if (isVibe && revAtStart === env.compileRev) {
              const code = typeof result === "string" ? result : result?.code;
              if (typeof code === "string") {
                env.compiledCode.set(key, code);
                env.lastVibeFailed = false;
              }
            }
            return result;
          } catch (error) {
            if (isVibe && revAtStart === env.compileRev) env.lastVibeFailed = true;
            throw error;
          }
        });
      }

      if (origWatchChange) {
        replaceHook(mutable, "watchChange", function wrappedWatchChange(this: unknown, id: string, change: { event: string }) {
          if (isCompilerCacheFile(id) || isGeneratedVibeDecl(id)) return;
          if (!isRelevantToVibe(id, [], lastGraph, anyEnvFailed())) return;
          bumpAllEnvs();
          return origWatchChange.call(this, id, change);
        });
      }

      async function probeVibeLoad(
        env: EnvVibeState,
        modId: string,
        modKey: string,
        rev: number,
        pluginCtx: unknown,
      ): Promise<string | undefined> {
        const customQuery = hasCustomVibeQuery(modId);
        if (!customQuery) {
          const existing = env.prefetchedLoad.get(modKey);
          if (existing && existing.rev === rev) {
            return typeof existing.result === "string" ? existing.result : existing.result?.code;
          }
        }
        const watchFiles: string[] = [];
        const baseCtx = pluginCtx && typeof pluginCtx === "object" ? pluginCtx : Object.prototype;
        const probeCtx = Object.assign(Object.create(baseCtx), {
          addWatchFile(file: string) {
            watchFiles.push(file);
          },
          error(err: unknown): never {
            throw err;
          },
        });
        const next = await origLoad!.call(probeCtx, modId);
        const nextCode = typeof next === "string" ? next : next?.code;
        if (!customQuery && typeof nextCode === "string" && rev === env.compileRev) {
          env.prefetchedLoad.set(modKey, { rev, result: next, watchFiles });
        }
        return nextCode;
      }

      async function filterUnchangedVibeOutputs<M extends AnyModuleNode>(
        env: EnvVibeState,
        file: string,
        contextModules: readonly M[],
        returned: M[] | void,
        sentVibeError: boolean,
        rev: number,
        pluginCtx: unknown,
      ): Promise<M[] | void> {
        if (returned === undefined) return undefined;
        if (returned.length === 0) {
          if (sentVibeError && rev === env.compileRev) env.lastVibeFailed = true;
          return returned;
        }
        if (rev === env.compileRev) env.lastVibeFailed = false;
        if (!origLoad) return returned;

        const editedCanonical = new Set(canonicalPaths(file));
        const editedIsVibe = isVibeFile(file);
        const kept: M[] = [];
        let changedVibeCount = 0;

        for (const mod of returned) {
          if (!mod.file || !isVibeFile(mod.file)) {
            kept.push(mod);
            continue;
          }
          const modId = mod.id ?? mod.file;
          const modKey = vibeCacheKey(modId);
          const isEdited = editedIsVibe && (editedCanonical.has(modKey) || editedCanonical.has(slash(path.resolve(mod.file))));
          const previous = isEdited ? undefined : env.compiledCode.get(modKey);
          if (!isEdited && previous === undefined) {
            kept.push(mod);
            changedVibeCount++;
            continue;
          }
          try {
            const nextCode = await probeVibeLoad(env, modId, modKey, rev, pluginCtx);
            if (!isEdited && typeof nextCode === "string" && nextCode === previous) {
              if (rev === env.compileRev) env.prefetchedLoad.delete(modKey);
              continue;
            }
            if (typeof nextCode === "string" && rev === env.compileRev) env.compiledCode.set(modKey, nextCode);
          } catch {
            if (rev === env.compileRev) env.lastVibeFailed = true;
          }
          kept.push(mod);
          changedVibeCount++;
        }

        if (!editedIsVibe && changedVibeCount === 0) {
          return contextModules.length > 0 ? undefined : kept;
        }
        return kept;
      }

      async function runGuardedHotUpdate<M extends AnyModuleNode>(
        envName: string,
        file: string,
        contextModules: readonly M[],
        graph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined,
        channel: { send?: (payload: unknown) => void } | undefined,
        pluginCtx: unknown,
        invokeOrig: () => Promise<M[] | void>,
      ): Promise<M[] | void> {
        if (isCompilerCacheFile(file) || isGeneratedVibeDecl(file)) return [];
        if (envName !== "client" && contextModules.length === 0) return [];
        if (graph) lastGraph = graph;
        const env = getEnvState(envName);
        if (!isRelevantToVibe(file, contextModules, graph ?? lastGraph, env.lastVibeFailed)) return undefined;
        const rev = ++env.compileRev;
        env.prefetchedLoad.clear();
        const { result, sentVibeError } = await runWithVibeErrorSpy(channel, invokeOrig, () => {
          if (rev === env.compileRev) env.lastVibeFailed = true;
        });
        return filterUnchangedVibeOutputs(env, file, contextModules, result, sentVibeError, rev, pluginCtx);
      }

      if (origHotUpdate) {
        replaceHook(mutable, "hotUpdate", async function wrappedHotUpdate(
          this: { environment?: { name?: string; moduleGraph: { idToModuleMap: Map<string, AnyModuleNode> }; hot?: { send?: (payload: unknown) => void } } },
          context: HotUpdateOptions,
        ) {
          const envName = this.environment?.name ?? "client";
          const channel = this.environment?.hot ?? (context.server.ws as unknown as { send?: (payload: unknown) => void });
          return runGuardedHotUpdate(envName, context.file, context.modules, this.environment?.moduleGraph, channel, this, () => origHotUpdate.call(this, context));
        });
      }

      if (origHandleHotUpdate) {
        replaceHook(mutable, "handleHotUpdate", async function wrappedHandleHotUpdate(this: unknown, context: HmrContext) {
          const channel = context.server.ws as unknown as { send?: (payload: unknown) => void };
          return runGuardedHotUpdate("client", context.file, context.modules, context.server.moduleGraph, channel, this, () => origHandleHotUpdate.call(this, context));
        });
      }
    },
  };
}

function discoverTokensFile(root: string, configured?: string): string | undefined {
  if (configured) {
    const resolved = path.resolve(root, configured);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      const nested = path.join(resolved, "tokens.json");
      return fs.existsSync(nested) ? nested : undefined;
    }
    return fs.existsSync(resolved) ? resolved : undefined;
  }
  let dir = path.resolve(root);
  for (let depth = 0; depth < 4; depth++) {
    for (const candidate of [
      path.join(dir, "tokens.json"),
      path.join(dir, "packages", "design-system", "tokens.json"),
    ]) {
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function readTextOrUndefined(file: string): string | undefined {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

async function writeFileAtomicIfChanged(file: string, text: string, shouldCommit: () => boolean, beforeRename?: () => void): Promise<void> {
  if (!shouldCommit()) return;
  const existing = await fsp.readFile(file, "utf8").catch(() => undefined);
  if (existing === text) return;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    await fsp.writeFile(tmp, text, "utf8");
    if (!shouldCommit()) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      return;
    }
    beforeRename?.();
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function designTokensClientSource(initialCss: string): string {
  return [
    `const INITIAL_TOKENS_CSS = ${JSON.stringify(initialCss)};`,
    `let pendingObserver = null;`,
    `function findTokenAnchor() {`,
    `  const styles = document.querySelectorAll("style[data-vite-dev-id]");`,
    `  for (const s of styles) {`,
    `    const id = s.getAttribute("data-vite-dev-id") || "";`,
    `    if (/(?:tokens|theme|main|styles)\\.css(?:$|\\?)/i.test(id)) return s;`,
    `  }`,
    `  return null;`,
    `}`,
    `function placeTokenStyle(el) {`,
    `  const anchor = findTokenAnchor();`,
    `  if (anchor) {`,
    `    if (anchor.nextSibling !== el) anchor.insertAdjacentElement("afterend", el);`,
    `    return true;`,
    `  }`,
    `  if (!el.isConnected) document.head.appendChild(el);`,
    `  return false;`,
    `}`,
    `function applyTokensCss(css) {`,
    `  if (pendingObserver) { pendingObserver.disconnect(); pendingObserver = null; }`,
    `  const existing = document.querySelector("style[data-vibestack-tokens]");`,
    `  if (!css) { existing?.remove(); return; }`,
    `  const el = existing ?? document.createElement("style");`,
    `  if (!existing) el.setAttribute("data-vibestack-tokens", "1");`,
    `  el.textContent = css;`,
    `  if (!placeTokenStyle(el) && typeof MutationObserver === "function") {`,
    `    pendingObserver = new MutationObserver(() => {`,
    `      if (placeTokenStyle(el) && pendingObserver) { pendingObserver.disconnect(); pendingObserver = null; }`,
    `    });`,
    `    pendingObserver.observe(document.head, { childList: true });`,
    `  }`,
    `}`,
    `if (INITIAL_TOKENS_CSS) applyTokensCss(INITIAL_TOKENS_CSS);`,
    `if (import.meta.hot) {`,
    `  import.meta.hot.on("vibestack:tokens", (data) => {`,
    `    if (data && typeof data.css === "string") applyTokensCss(data.css);`,
    `  });`,
    `  import.meta.hot.dispose(() => {`,
    `    if (pendingObserver) { pendingObserver.disconnect(); pendingObserver = null; }`,
    `  });`,
    `}`,
    "",
  ].join("\n");
}

function invalidateGeneratedCss(server: ViteDevServer, targetFiles: ReadonlySet<string>, broadcast = true): void {
  const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
  const now = Date.now();
  const toUpdate = new Set<AnyModuleNode>();
  const visitCssImporters = (mod: AnyModuleNode) => {
    if (toUpdate.has(mod)) return;
    toUpdate.add(mod);
    for (const importer of mod.importers) {
      if (importer.file && /\.css$/i.test(importer.file)) visitCssImporters(importer);
    }
  };
  for (const target of targetFiles) {
    const mods = graph.getModulesByFile(target);
    if (!mods) continue;
    for (const mod of mods) visitCssImporters(mod);
  }
  if (toUpdate.size === 0) {
    for (const mod of graph.idToModuleMap.values()) {
      if (mod.file && /\.css$/i.test(mod.file) && !slash(mod.file).includes("/node_modules/")) {
        visitCssImporters(mod);
      }
    }
  }
  for (const mod of toUpdate) {
    if (server.environments?.client?.moduleGraph) {
      server.environments.client.moduleGraph.invalidateModule(mod as EnvironmentModuleNode, undefined, now, true);
    } else {
      server.moduleGraph.invalidateModule(mod as ModuleNode, undefined, now, true);
    }
  }
  if (!broadcast) return;
  const updates = [...toUpdate]
    .filter((mod) => {
      if (!mod.url || !/\.css(?:\?|$)/i.test(mod.url) || mod.type === "asset") return false;
      for (const importer of mod.importers) {
        if (importer.file && /\.css$/i.test(importer.file)) return false;
      }
      return true;
    })
    .map((mod) => ({
      type: mod.type === "css" ? ("css-update" as const) : ("js-update" as const),
      path: mod.url,
      acceptedPath: mod.url,
      timestamp: now,
    }));
  if (updates.length > 0) {
    const channel = server.environments?.client?.hot ?? server.ws;
    channel.send({ type: "update", updates });
  }
}

function watchTokensPath(file: string, onTrigger: () => void): () => void {
  const dir = path.dirname(file);
  const baseName = path.basename(file);
  let dirWatcher: fs.FSWatcher | undefined;
  let fileWatcher: fs.FSWatcher | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const scheduleReattach = (attempt = 0) => {
    if (closed || attempt > 4) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!closed) attachFile(attempt + 1);
    }, 30 * (attempt + 1));
    retryTimer.unref?.();
  };

  const attachFile = (attempt = 0) => {
    if (closed) return;
    fileWatcher?.close();
    fileWatcher = undefined;
    if (!fs.existsSync(file)) {
      scheduleReattach(attempt);
      return;
    }
    try {
      fileWatcher = fs.watch(file, { persistent: false }, (eventType) => {
        if (closed) return;
        onTrigger();
        if (eventType === "rename") scheduleReattach(0);
      });
      fileWatcher.on("error", () => {
        fileWatcher?.close();
        fileWatcher = undefined;
        scheduleReattach(0);
      });
    } catch {
      fileWatcher = undefined;
      scheduleReattach(attempt);
    }
  };

  try {
    dirWatcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (closed) return;
      if (!filename || filename === baseName) {
        onTrigger();
        if (!fileWatcher) attachFile(0);
      }
    });
    dirWatcher.on("error", () => {
      dirWatcher?.close();
      dirWatcher = undefined;
    });
  } catch {
    dirWatcher = undefined;
  }

  attachFile(0);
  return () => {
    closed = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    dirWatcher?.close();
    dirWatcher = undefined;
    fileWatcher?.close();
    fileWatcher = undefined;
  };
}

/**
 * Watches `tokens.json` during `vite` dev and regenerates `generated/{tokens,theme}.css`
 * via two-tier HMR: value-only edits swap `<style data-vibestack-tokens>` in milliseconds
 * without rebuilding Tailwind, while structural edits trigger a targeted `js-update`/`css-update`.
 */
export function designTokens(options: DesignTokensOptions = {}): Plugin {
  let root = process.cwd();
  let base = "";
  let tokensFile: string | undefined;
  let tokensDir: string | undefined;
  let generatedTokensFile: string | undefined;
  let generatedThemeFile: string | undefined;
  let tokensCanonical = new Set<string>();
  let generatedTokensCanonical = new Set<string>();
  let generatedThemeCanonical = new Set<string>();
  let generatedCssCanonical = new Set<string>();
  let errorShown = false;
  let lastErrorStamp: string | undefined;
  let lastBuiltContent: string | undefined;
  let lastBuiltStamp: string | undefined;
  let lastThemeCss: string | undefined;
  let lastTokensCss: string | undefined;
  let fastPathCss = "";
  const generatedWrites = new Map<string, string>();
  let persistGen = 0;
  let persistQueue: Promise<void> = Promise.resolve();
  let enoentRetry: ReturnType<typeof setTimeout> | undefined;
  let detachWatcher: (() => void) | undefined;

  function resolveTokens(baseRoot: string): void {
    root = baseRoot;
    generatedWrites.clear();
    tokensFile = discoverTokensFile(root, options.tokens);
    if (!tokensFile) {
      tokensDir = undefined;
      generatedTokensFile = undefined;
      generatedThemeFile = undefined;
      tokensCanonical = new Set();
      generatedTokensCanonical = new Set();
      generatedThemeCanonical = new Set();
      generatedCssCanonical = new Set();
      return;
    }
    tokensDir = path.dirname(tokensFile);
    const generatedDir = path.join(tokensDir, "generated");
    generatedTokensFile = path.join(generatedDir, "tokens.css");
    generatedThemeFile = path.join(generatedDir, "theme.css");
    tokensCanonical = new Set(canonicalPaths(tokensFile));
    generatedTokensCanonical = new Set(canonicalPaths(generatedTokensFile));
    generatedThemeCanonical = new Set(canonicalPaths(generatedThemeFile));
    generatedCssCanonical = new Set([...generatedTokensCanonical, ...generatedThemeCanonical]);
    if (lastThemeCss === undefined) lastThemeCss = readTextOrUndefined(generatedThemeFile);
    if (lastTokensCss === undefined) lastTokensCss = readTextOrUndefined(generatedTokensFile);
  }

  function invalidateVirtualTokensModule(server: ViteDevServer): void {
    const envGraph = server.environments?.client?.moduleGraph;
    if (envGraph) {
      const mod = envGraph.getModuleById(RESOLVED_TOKENS_HMR);
      if (mod) envGraph.invalidateModule(mod, undefined, Date.now(), true);
      return;
    }
    const mod = server.moduleGraph.getModuleById(RESOLVED_TOKENS_HMR);
    if (mod) server.moduleGraph.invalidateModule(mod, undefined, Date.now(), true);
  }

  function persistFastPath(
    server: ViteDevServer,
    dir: string,
    tokensCssText: string,
    tokens: ReturnType<typeof parseTokens>,
    gen: number,
  ): void {
    const tokensOut = path.join(dir, "generated", "tokens.css");
    const designFile = path.join(dir, "design.md");
    const stillCurrent = () => gen === persistGen;
    persistQueue = persistQueue.then(async () => {
      if (!stillCurrent()) return;
      await writeFileAtomicIfChanged(tokensOut, tokensCssText, stillCurrent, () => generatedWrites.set(tokensOut, tokensCssText));
      if (!stillCurrent()) return;
      invalidateGeneratedCss(server, generatedTokensCanonical, false);
      const doc = await fsp.readFile(designFile, "utf8").catch(() => undefined);
      if (doc !== undefined && stillCurrent()) {
        await writeFileAtomicIfChanged(designFile, syncDoc(doc, tokens), stillCurrent);
      }
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (stillCurrent() && readTextOrUndefined(tokensOut) !== tokensCssText) generatedWrites.delete(tokensOut);
      server.config.logger.error(`[vibestack:design-tokens] failed to persist tokens: ${message}`);
    });
  }

  function rebuildTokens(server: ViteDevServer, allowTransientRetry = true): boolean {
    if (!tokensFile || !tokensDir) return false;
    let currentStamp: string | undefined;
    try {
      const stat = fs.statSync(tokensFile);
      const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      currentStamp = stamp;
      if (stamp === lastBuiltStamp) return false;
      const text = fs.readFileSync(tokensFile, "utf8");
      lastBuiltStamp = stamp;
      if (text === lastBuiltContent && !errorShown) return false;
      const tokens = parseTokens(JSON.parse(text));
      const nextTokensCss = tokensCss(tokens);
      const nextThemeCss = themeCss(tokens);
      const channel = server.environments?.client?.hot ?? server.ws;
      const gen = ++persistGen;
      lastErrorStamp = undefined;

      if (!errorShown && lastThemeCss !== undefined && nextThemeCss === lastThemeCss) {
        lastBuiltContent = text;
        if (nextTokensCss !== lastTokensCss) {
          lastTokensCss = nextTokensCss;
          fastPathCss = nextTokensCss;
          channel.send({ type: "custom", event: "vibestack:tokens", data: { css: nextTokensCss } });
          invalidateVirtualTokensModule(server);
        }
        persistFastPath(server, tokensDir, nextTokensCss, tokens, gen);
        return true;
      }

      errorShown = false;
      fastPathCss = "";
      const written = buildTokenProject(tokensDir, tokens);
      if (generatedTokensFile && written.includes(generatedTokensFile)) generatedWrites.set(generatedTokensFile, nextTokensCss);
      if (generatedThemeFile && written.includes(generatedThemeFile)) generatedWrites.set(generatedThemeFile, nextThemeCss);
      lastBuiltContent = text;
      lastThemeCss = nextThemeCss;
      lastTokensCss = nextTokensCss;
      invalidateVirtualTokensModule(server);
      channel.send({ type: "custom", event: "vibestack:tokens", data: { css: "" } });
      invalidateGeneratedCss(server, generatedCssCanonical);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" && allowTransientRetry) {
        if (enoentRetry) clearTimeout(enoentRetry);
        enoentRetry = setTimeout(() => {
          enoentRetry = undefined;
          if (tokensFile && fs.existsSync(tokensFile)) rebuildTokens(server, false);
        }, 40);
        enoentRetry.unref?.();
        return false;
      }
      errorShown = true;
      lastBuiltContent = undefined;
      lastBuiltStamp = undefined;
      if (currentStamp !== undefined && currentStamp === lastErrorStamp) return false;
      lastErrorStamp = currentStamp;
      const message = error instanceof Error ? error.message : String(error);
      server.config.logger.error(`[vibestack:design-tokens] ${message}`);
      const channel = server.environments?.client?.hot ?? server.ws;
      channel.send({
        type: "error",
        err: {
          message: `Design tokens error: ${message}`,
          stack: "",
          plugin: "vibestack:design-tokens",
          id: tokensFile,
        },
      });
      return false;
    }
  }

  return {
    name: "vibestack:design-tokens",
    apply: "serve",
    enforce: "pre",
    configResolved(config: ResolvedConfig) {
      base = normalizeBasePrefix(config.base || "/");
      resolveTokens(config.root);
    },
    configureServer(server: ViteDevServer) {
      detachWatcher?.();
      detachWatcher = undefined;
      resolveTokens(server.config.root);
      if (!tokensFile) return;
      server.watcher.add(tokensFile);
      const onChange = (file: string) => {
        if (canonicalPaths(file).some((p) => tokensCanonical.has(p))) rebuildTokens(server);
      };
      server.watcher.on("change", onChange);
      server.watcher.on("add", onChange);
      const stopDirect = watchTokensPath(tokensFile, () => rebuildTokens(server));
      detachWatcher = () => {
        if (enoentRetry) {
          clearTimeout(enoentRetry);
          enoentRetry = undefined;
        }
        stopDirect();
        server.watcher.off("change", onChange);
        server.watcher.off("add", onChange);
      };
      server.httpServer?.once("close", () => {
        detachWatcher?.();
        detachWatcher = undefined;
      });
    },
    closeWatcher() {
      detachWatcher?.();
      detachWatcher = undefined;
    },
    resolveId(id: string) {
      if (tokensFile && (id === VIRTUAL_TOKENS_HMR || id === `${base}${VIRTUAL_TOKENS_HMR}`)) {
        return RESOLVED_TOKENS_HMR;
      }
      return undefined;
    },
    load(id: string) {
      if (id !== RESOLVED_TOKENS_HMR) return undefined;
      return designTokensClientSource(fastPathCss);
    },
    transformIndexHtml() {
      if (!tokensFile) return undefined;
      return [
        {
          tag: "script",
          attrs: { type: "module", src: `${base}${VIRTUAL_TOKENS_HMR}` },
          injectTo: "head",
        },
      ];
    },
    hotUpdate(context: HotUpdateOptions) {
      if (!tokensFile) return undefined;
      const paths = canonicalPaths(context.file);
      if (paths.some((p) => tokensCanonical.has(p))) {
        if (this?.environment && this.environment.name !== "client") return undefined;
        rebuildTokens(context.server);
        return context.modules.length === 0 ? [] : undefined;
      }
      const file = paths.some((p) => generatedTokensCanonical.has(p)) ? generatedTokensFile
        : paths.some((p) => generatedThemeCanonical.has(p)) ? generatedThemeFile : undefined;
      if (!file) return undefined;
      const expected = generatedWrites.get(file);
      if (expected === undefined) return undefined;
      if (readTextOrUndefined(file) === expected) return [];
      generatedWrites.delete(file);
      return undefined;
    },
  };
}

function normalizeBasePrefix(rawBase: string): string {
  if (!rawBase || rawBase === "/" || rawBase.startsWith(".")) return "";
  return rawBase.replace(/\/$/, "");
}

function mobileHmrClientSource(epoch: string, safeAreaOverlay: boolean, wakeReconnect: boolean, basePrefix: string): string {
  const epochUrl = `${basePrefix}${HMR_EPOCH_PATH}`;
  const lines: string[] = [];

  if (safeAreaOverlay) {
    lines.push(
      `const OVERLAY_CSS = \`.backdrop { padding: max(env(safe-area-inset-top, 0px), var(--native-inset-top, 0px)) max(env(safe-area-inset-right, 0px), var(--native-inset-right, 0px)) max(env(safe-area-inset-bottom, 0px), var(--native-inset-bottom, 0px)) max(env(safe-area-inset-left, 0px), var(--native-inset-left, 0px)); box-sizing: border-box; } .window { width: auto; max-width: min(94vw, 800px); margin: 12px auto; padding: 16px; box-sizing: border-box; } .frame, .message-body, pre { overflow-wrap: anywhere; word-break: break-word; }\`;`,
      `function patchOverlay(node) {`,
      `  if (!node || node.tagName !== "VITE-ERROR-OVERLAY" || !node.shadowRoot) return;`,
      `  if (node.shadowRoot.querySelector("style[data-vibestack-safe-area]")) return;`,
      `  const style = document.createElement("style");`,
      `  style.setAttribute("data-vibestack-safe-area", "1");`,
      `  style.textContent = OVERLAY_CSS;`,
      `  node.shadowRoot.appendChild(style);`,
      `}`,
      `function patchAllOverlays() {`,
      `  for (const existing of document.querySelectorAll("vite-error-overlay")) patchOverlay(existing);`,
      `}`,
      `const observer = new MutationObserver((records) => {`,
      `  for (const record of records) {`,
      `    for (const added of record.addedNodes) {`,
      `      if (added instanceof Element && added.tagName === "VITE-ERROR-OVERLAY") patchOverlay(added);`,
      `    }`,
      `  }`,
      `});`,
      `const observeBody = () => {`,
      `  patchAllOverlays();`,
      `  if (document.body) observer.observe(document.body, { childList: true });`,
      `};`,
      `if (document.body) observeBody();`,
      `else document.addEventListener("DOMContentLoaded", observeBody, { once: true });`,
      `if (import.meta.hot) import.meta.hot.on("vite:error", () => queueMicrotask(patchAllOverlays));`,
    );
  }

  if (wakeReconnect) {
    lines.push(
      `const INITIAL_EPOCH = ${JSON.stringify(epoch)};`,
      `const EPOCH_URL = ${JSON.stringify(epochUrl)};`,
      `const wakeAbort = new AbortController();`,
      `let checking = false;`,
      `let wsDisconnected = false;`,
      `if (import.meta.hot) {`,
      `  import.meta.hot.on("vite:ws:disconnect", () => { wsDisconnected = true; });`,
      `  import.meta.hot.on("vite:ws:connect", () => { wsDisconnected = false; });`,
      `}`,
      `function sleep(ms) {`,
      `  return new Promise((resolve) => {`,
      `    if (wakeAbort.signal.aborted) { resolve(); return; }`,
      `    const onAbort = () => { clearTimeout(timer); resolve(); };`,
      `    const timer = setTimeout(() => { wakeAbort.signal.removeEventListener("abort", onAbort); resolve(); }, ms);`,
      `    wakeAbort.signal.addEventListener("abort", onAbort, { once: true });`,
      `  });`,
      `}`,
      `async function checkWakeEpoch() {`,
      `  if (checking || document.visibilityState === "hidden" || wakeAbort.signal.aborted) return;`,
      `  checking = true;`,
      `  try {`,
      `    for (const retryDelay of [0, 500, 1500]) {`,
      `      if (retryDelay > 0) await sleep(retryDelay);`,
      `      if (document.visibilityState === "hidden" || wakeAbort.signal.aborted) return;`,
      `      try {`,
      `        const reqAbort = new AbortController();`,
      `        const onWakeAbort = () => reqAbort.abort();`,
      `        wakeAbort.signal.addEventListener("abort", onWakeAbort, { once: true });`,
      `        const reqTimer = setTimeout(() => reqAbort.abort(), 2000);`,
      `        let res;`,
      `        try { res = await fetch(EPOCH_URL, { cache: "no-store", signal: reqAbort.signal }); }`,
      `        finally { clearTimeout(reqTimer); wakeAbort.signal.removeEventListener("abort", onWakeAbort); }`,
      `        if (!res.ok) continue;`,
      `        const data = await res.json();`,
      `        if (data && typeof data.epoch === "string" && data.epoch !== INITIAL_EPOCH) { location.reload(); return; }`,
      `        if (wsDisconnected) {`,
      `          await sleep(800);`,
      `          if (wsDisconnected && document.visibilityState === "visible" && !wakeAbort.signal.aborted) location.reload();`,
      `        }`,
      `        return;`,
      `      } catch {`,
      `      }`,
      `    }`,
      `  } finally {`,
      `    checking = false;`,
      `  }`,
      `}`,
      `const onVisibility = () => { if (document.visibilityState === "visible") void checkWakeEpoch(); };`,
      `const onPageShow = (event) => { if (event.persisted) void checkWakeEpoch(); };`,
      `const onOnline = () => { void checkWakeEpoch(); };`,
      `document.addEventListener("visibilitychange", onVisibility);`,
      `window.addEventListener("pageshow", onPageShow);`,
      `window.addEventListener("online", onOnline);`,
    );
  }

  if (safeAreaOverlay || wakeReconnect) {
    lines.push(
      `if (import.meta.hot) {`,
      `  import.meta.hot.dispose(() => {`,
      ...(safeAreaOverlay
        ? [
            `    observer.disconnect();`,
            `    document.removeEventListener("DOMContentLoaded", observeBody);`,
          ]
        : []),
      ...(wakeReconnect
        ? [
            `    wakeAbort.abort();`,
            `    document.removeEventListener("visibilitychange", onVisibility);`,
            `    window.removeEventListener("pageshow", onPageShow);`,
            `    window.removeEventListener("online", onOnline);`,
          ]
        : []),
      `  });`,
      `}`,
    );
  }

  return `${lines.join("\n")}\n`;
}

const UI_NESTED_DEPS = new Set(["clsx", "tailwind-merge", "class-variance-authority"]);

function packageNameOf(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function readDeclaredDeps(pkgJsonPath: string): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return { ...raw.dependencies, ...raw.devDependencies };
  } catch {
    return {};
  }
}

function findWorkspacePackageJson(root: string, name: string): string | undefined {
  let dir = path.resolve(root);
  for (;;) {
    const candidate = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    if (fs.existsSync(candidate)) {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function resolvableDeps(root: string, candidates: readonly string[]): string[] {
  const pkgJsonPath = path.join(root, "package.json");
  const req = createRequire(pkgJsonPath);
  const declared = readDeclaredDeps(pkgJsonPath);
  const hasPkgJson = Object.keys(declared).length > 0;
  const workspaceReqs: { name: string; req: NodeRequire; deps: Record<string, string> }[] = [];
  for (const [name, version] of Object.entries(declared)) {
    if (typeof version !== "string" || !version.startsWith("workspace:")) continue;
    const wsPkgPath = findWorkspacePackageJson(root, name);
    if (!wsPkgPath) continue;
    workspaceReqs.push({ name, req: createRequire(wsPkgPath), deps: readDeclaredDeps(wsPkgPath) });
  }
  const found: string[] = [];
  for (const dep of candidates) {
    const pkgName = packageNameOf(dep);
    if (!hasPkgJson || pkgName in declared) {
      try {
        req.resolve(dep);
        found.push(dep);
        continue;
      } catch {
        // Fall through to workspace check for nested UI deps.
      }
    }
    if (UI_NESTED_DEPS.has(pkgName)) {
      for (const ws of workspaceReqs) {
        if (!(pkgName in ws.deps)) continue;
        try {
          ws.req.resolve(dep);
          found.push(`${ws.name} > ${dep}`);
          break;
        } catch {
          continue;
        }
      }
    }
  }
  return found;
}

function existingWarmupFiles(root: string, candidates: readonly string[]): string[] {
  return candidates.filter((rel) => fs.existsSync(path.resolve(root, rel)));
}

/**
 * Adds mobile WebView and attached-device HMR resilience:
 * - Merges `.local` into `server.allowedHosts` and local/LAN/Capacitor origins into `server.cors`
 * - Patches `<vite-error-overlay>` Shadow DOM styles with safe-area insets
 * - Serves `/@vibestack-hmr-epoch` and checks liveness on phone wake/online without spurious reloads
 * - Pre-includes resolvable core deps in `optimizeDeps.include` and configures `server.warmup`
 */
export function mobileHmr(options: MobileHmrOptions = {}): Plugin {
  const safeAreaOverlay = options.safeAreaOverlay ?? true;
  const wakeReconnect = options.wakeReconnect ?? true;
  const extraHosts = options.allowedHosts ?? [".local"];
  const epoch = crypto.randomUUID();
  let base = "";

  return {
    name: "vibestack:mobile-hmr",
    apply: "serve",
    config(userConfig: UserConfig): UserConfig {
      const root = path.resolve(userConfig.root ?? process.cwd());
      const out: UserConfig = {};

      const server: NonNullable<UserConfig["server"]> = {};
      if (userConfig.server?.allowedHosts !== true) {
        const existing = Array.isArray(userConfig.server?.allowedHosts) ? userConfig.server.allowedHosts : [];
        const missing = extraHosts.filter((host) => !existing.includes(host));
        if (missing.length > 0) server.allowedHosts = missing;
      }
      if (userConfig.server?.cors === undefined) {
        server.cors = { origin: [LOCAL_AND_LAN_ORIGIN, CAPACITOR_ORIGIN] };
      }
      if (options.warmup !== false) {
        const warmupCandidates = options.warmup ?? existingWarmupFiles(root, DEFAULT_WARMUP_FILES);
        const existingWarmup = userConfig.server?.warmup?.clientFiles ?? [];
        const missingWarmup = warmupCandidates.filter((file) => !existingWarmup.includes(file));
        if (missingWarmup.length > 0) server.warmup = { clientFiles: missingWarmup };
      }
      if (Object.keys(server).length > 0) out.server = server;

      if (options.optimizeDeps !== false) {
        const depCandidates = options.optimizeDeps ?? resolvableDeps(root, CORE_OPTIMIZE_DEPS);
        const existingInclude = userConfig.optimizeDeps?.include ?? [];
        const missingInclude = depCandidates.filter((dep) => !existingInclude.includes(dep));
        if (missingInclude.length > 0) out.optimizeDeps = { include: missingInclude };
      }

      return out;
    },
    configResolved(config: ResolvedConfig) {
      base = normalizeBasePrefix(config.base || "/");
    },
    configureServer(server: ViteDevServer) {
      if (!wakeReconnect) return;
      const endpoint = `${base}${HMR_EPOCH_PATH}`;
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "/").split("?")[0];
        if (reqPath !== HMR_EPOCH_PATH && reqPath !== endpoint) {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("cache-control", "no-store");
        res.end(JSON.stringify({ epoch }));
      });
    },
    resolveId(id: string) {
      if (id === VIRTUAL_MOBILE_HMR || id === `${base}${VIRTUAL_MOBILE_HMR}`) {
        return RESOLVED_MOBILE_HMR;
      }
      return undefined;
    },
    load(id: string) {
      if (id !== RESOLVED_MOBILE_HMR) return undefined;
      return mobileHmrClientSource(epoch, safeAreaOverlay, wakeReconnect, base);
    },
    transformIndexHtml() {
      if (!safeAreaOverlay && !wakeReconnect) return undefined;
      return [
        {
          tag: "script",
          attrs: { type: "module", src: `${base}${VIRTUAL_MOBILE_HMR}` },
          injectTo: "head",
        },
      ];
    },
  };
}

function previewBuild(): Plugin {
  let root: string | undefined;
  let inputs: string | undefined;
  return {
    name: "vibestack:preview-build",
    apply: "build",
    configResolved(config) {
      if (config.mode === "production" && config.build.write && !config.build.ssr && !config.build.lib && !config.server.proxy
        && path.resolve(config.root, config.build.outDir) === path.join(config.root, "dist")) root = config.root;
    },
    async buildStart() {
      if (!root) return;
      try { inputs = (await import("./explore.ts")).pageInputs(root); }
      catch { inputs = undefined; }
    },
    async writeBundle(_, bundle) {
      if (!root || !inputs || !Object.hasOwn(bundle, "index.html")) return;
      try { (await import("./explore.ts")).recordPreviewBuild(root, inputs); }
      catch { inputs = undefined; }
    },
  };
}

/**
 * Composable Vibestack Vite dev preset combining `vibelangHmrGuard`, `designTokens`, and `mobileHmr`, with
 * `answerAppDir` so Studio and `pnpm cli device` find the server.
 */
export function vibestackVite(options: VibestackViteOptions = {}): Plugin[] {
  const plugins: Plugin[] = [answerAppDir(), previewBuild()];
  if (options.vibelangHmr !== false) plugins.push(vibelangHmrGuard(options.vibelangHmr));
  if (options.tokens !== false) plugins.push(designTokens(options.tokens));
  if (options.mobile !== false) plugins.push(mobileHmr(options.mobile));
  return plugins;
}
