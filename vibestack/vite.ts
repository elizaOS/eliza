import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { EnvironmentModuleNode, HmrContext, HotUpdateOptions, ModuleNode, Plugin, ResolvedConfig, UserConfig, ViteDevServer } from "vite";
import { buildTokenProject } from "./design/project.ts";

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
const HMR_EPOCH_PATH = "/@vibestack-hmr-epoch";

const CORE_OPTIMIZE_DEPS = ["react", "react-dom", "react-dom/client", "effect", "vibelang-runtime"] as const;
const DEFAULT_WARMUP_FILES = ["./src/main.tsx", "./src/App.tsx"] as const;
const LOCAL_AND_LAN_ORIGIN = /^https?:\/\/(?:(?:[^:/]+\.)?localhost|127\.0\.0\.1|\[::1\]|[^:/]+\.local|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3})(?::\d+)?$/;
const CAPACITOR_ORIGIN = /^(?:capacitor|ionic):\/\/localhost(?::\d+)?$/;

const VIBE_EXT = /\.vibex?(?:\.jsx)?$/;
const VIBE_MODULE_OUTPUT = /^(.+\.vibex?)\.[^./\\]+\.jsx?$/;
const WATCHED_SCRIPT = /\.(?:[cm]?[jt]sx?|json)$/;
const CONFIG_JSON = /(?:^|\/)(?:(?:ts|js|vibe\.)config(?:\.[^/]+)?|package)\.json$/;
const STATIC_IMPORT = /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/gm;
const RESOLVE_EXTS = ["", ".ts", ".tsx", ".mts", ".cts", ".vibe", ".vibex", ".js", ".jsx", ".mjs", ".cjs", ".json"] as const;
const INDEX_FILES = ["index.ts", "index.tsx", "index.vibe", "index.vibex", "index.js", "index.jsx"] as const;

const wrappedVibelangPlugins = new WeakSet<Plugin>();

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

function isVibeFile(filePath: string): boolean {
  const normalized = slash(filePath);
  return VIBE_EXT.test(normalized) || VIBE_MODULE_OUTPUT.test(normalized);
}

function vibeCacheKey(idOrFile: string): string {
  const cleaned = cleanId(idOrFile);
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

function isGeneratedVibeDecl(filePath: string): boolean {
  const normalized = slash(filePath);
  for (const ext of [".vibe", ".vibex"]) {
    const suffix = `.d${ext}.ts`;
    if (normalized.endsWith(suffix) && fs.existsSync(filePath.slice(0, -suffix.length) + ext)) return true;
    if (
      normalized.endsWith(".d.ts")
      && !/\.d\.[^./\\]+\.ts$/.test(normalized)
      && fs.existsSync(filePath.slice(0, -".d.ts".length) + ext)
      && isNativeVibeDecl(filePath, `./${path.basename(filePath.slice(0, -".d.ts".length))}${ext}`)
    ) {
      return true;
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

interface DepCacheEntry {
  mtimeMs: number;
  deps: string[];
}

function createVibeDepTracker() {
  const cache = new Map<string, DepCacheEntry>();

  function directDeps(filePath: string): string[] {
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch {
      cache.delete(filePath);
      return [];
    }
    const hit = cache.get(filePath);
    if (hit && hit.mtimeMs === mtimeMs) return hit.deps;
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch {
      return [];
    }
    const deps: string[] = [];
    STATIC_IMPORT.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = STATIC_IMPORT.exec(text)) !== null) {
      const spec = match[1] ?? match[2];
      if (!spec || !spec.startsWith(".")) continue;
      const resolved = resolveRelativeImport(filePath, spec);
      if (resolved) deps.push(resolved);
    }
    cache.set(filePath, { mtimeMs, deps });
    return deps;
  }

  function isTransitiveDep(vibeFiles: Iterable<string>, targetPaths: ReadonlySet<string>): boolean {
    const visited = new Set<string>();
    const queue: string[] = [];
    for (const file of vibeFiles) queue.push(file);
    while (queue.length > 0) {
      const current = queue.pop()!;
      for (const dep of directDeps(current)) {
        const paths = canonicalPaths(dep);
        for (const p of paths) {
          if (targetPaths.has(p)) return true;
        }
        const key = paths[0]!;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(dep);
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

/**
 * Guards `vibelang-vite`'s `hotUpdate`, `handleHotUpdate`, and `watchChange` hooks so edits to
 * `.tsx`/`.ts`/`.json` files that are not imported by any `.vibe` module (or whose `.vibe` compiled
 * JavaScript output did not change) fall through to Vite's normal React Fast Refresh.
 */
export function vibelangHmrGuard(options: VibelangHmrGuardOptions = {}): Plugin {
  const enabled = options.enabled ?? true;
  const depTracker = createVibeDepTracker();
  const compiledCode = new Map<string, string>();
  let lastGraph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined;
  let lastVibeFailed = false;

  function isRelevantToVibe(
    file: string,
    modules: readonly AnyModuleNode[],
    graph: { idToModuleMap: Map<string, AnyModuleNode> } | undefined,
  ): boolean {
    if (lastVibeFailed) return true;
    const normalized = slash(file);
    if (isVibeFile(normalized) || CONFIG_JSON.test(normalized)) return true;
    if (!WATCHED_SCRIPT.test(normalized)) return false;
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
      const origLoad = extractHook<
        (this: unknown, id: string) => Promise<{ code?: string; map?: unknown } | string | null | undefined>
      >(vibePlugin.load as never);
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
        replaceHook(mutable, "load", async function wrappedLoad(this: unknown, id: string) {
          const cleaned = cleanId(id);
          try {
            const result = await origLoad.call(this, id);
            if (isVibeFile(cleaned)) {
              const code = typeof result === "string" ? result : result?.code;
              if (typeof code === "string") {
                compiledCode.set(vibeCacheKey(cleaned), code);
                lastVibeFailed = false;
              }
            }
            return result;
          } catch (error) {
            if (isVibeFile(cleaned)) lastVibeFailed = true;
            throw error;
          }
        });
      }

      if (origWatchChange) {
        replaceHook(mutable, "watchChange", function wrappedWatchChange(this: unknown, id: string, change: { event: string }) {
          if (isCompilerCacheFile(id) || isGeneratedVibeDecl(id)) return;
          if (!isRelevantToVibe(id, [], lastGraph)) return;
          return origWatchChange.call(this, id, change);
        });
      }

      const channelListeners = new WeakMap<object, Set<(payload: unknown) => void>>();

      async function runWithVibeErrorSpy<T>(
        channel: { send?: (payload: unknown) => void } | undefined,
        work: () => Promise<T>,
      ): Promise<{ result: T; sentVibeError: boolean }> {
        let sentVibeError = false;
        let listeners: Set<(payload: unknown) => void> | undefined;
        let onSend: ((payload: unknown) => void) | undefined;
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
          lastVibeFailed = true;
          throw error;
        } finally {
          if (listeners && onSend) listeners.delete(onSend);
        }
      }

      async function filterUnchangedVibeOutputs<M extends AnyModuleNode>(
        file: string,
        contextModules: readonly M[],
        returned: M[] | void,
        sentVibeError: boolean,
      ): Promise<M[] | void> {
        if (returned === undefined) return undefined;
        if (returned.length === 0) {
          if (sentVibeError) lastVibeFailed = true;
          return returned;
        }
        lastVibeFailed = false;
        if (!origLoad) return returned;

        const editedCanonical = new Set(canonicalPaths(file));
        const editedIsVibe = isVibeFile(file);
        const probeCtx = {
          addWatchFile() {},
          error(err: unknown): never {
            throw err;
          },
        };

        const kept: M[] = [];
        let changedVibeCount = 0;

        for (const mod of returned) {
          if (!mod.file || !isVibeFile(mod.file)) {
            kept.push(mod);
            continue;
          }
          const modKey = vibeCacheKey(mod.id ?? mod.file);
          if (editedIsVibe && (editedCanonical.has(modKey) || editedCanonical.has(slash(path.resolve(mod.file))))) {
            try {
              const next = await origLoad.call(probeCtx, mod.id ?? mod.file);
              const nextCode = typeof next === "string" ? next : next?.code;
              if (typeof nextCode === "string") compiledCode.set(modKey, nextCode);
            } catch {
              lastVibeFailed = true;
            }
            kept.push(mod);
            changedVibeCount++;
            continue;
          }
          const previous = compiledCode.get(modKey);
          if (previous === undefined) {
            kept.push(mod);
            changedVibeCount++;
            continue;
          }
          try {
            const next = await origLoad.call(probeCtx, mod.id ?? mod.file);
            const nextCode = typeof next === "string" ? next : next?.code;
            if (typeof nextCode === "string" && nextCode === previous) {
              continue;
            }
            if (typeof nextCode === "string") compiledCode.set(modKey, nextCode);
          } catch {
            lastVibeFailed = true;
          }
          kept.push(mod);
          changedVibeCount++;
        }

        if (!editedIsVibe && changedVibeCount === 0) {
          return contextModules.length > 0 ? undefined : kept;
        }
        return kept;
      }

      if (origHotUpdate) {
        replaceHook(mutable, "hotUpdate", async function wrappedHotUpdate(
          this: { environment?: { moduleGraph: { idToModuleMap: Map<string, AnyModuleNode> }; hot?: { send?: (payload: unknown) => void } } },
          context: HotUpdateOptions,
        ) {
          if (isCompilerCacheFile(context.file) || isGeneratedVibeDecl(context.file)) return [];
          const graph = this.environment?.moduleGraph ?? lastGraph;
          if (graph) lastGraph = graph;
          if (!isRelevantToVibe(context.file, context.modules, graph)) return undefined;
          const channel = this.environment?.hot ?? (context.server.ws as unknown as { send?: (payload: unknown) => void });
          const { result, sentVibeError } = await runWithVibeErrorSpy(channel, () => origHotUpdate.call(this, context));
          return filterUnchangedVibeOutputs(context.file, context.modules, result, sentVibeError);
        });
      }

      if (origHandleHotUpdate) {
        replaceHook(mutable, "handleHotUpdate", async function wrappedHandleHotUpdate(this: unknown, context: HmrContext) {
          if (isCompilerCacheFile(context.file) || isGeneratedVibeDecl(context.file)) return [];
          const graph = context.server.moduleGraph;
          lastGraph = graph;
          if (!isRelevantToVibe(context.file, context.modules, graph)) return undefined;
          const channel = context.server.ws as unknown as { send?: (payload: unknown) => void };
          const { result, sentVibeError } = await runWithVibeErrorSpy(channel, () => origHandleHotUpdate.call(this, context));
          return filterUnchangedVibeOutputs(context.file, context.modules, result, sentVibeError);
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

/**
 * Watches `tokens.json` during `vite` dev and atomically regenerates `generated/{tokens,theme}.css`
 * via `buildTokenProject`, pushing CSS-only HMR updates without manual rebuilds.
 */
export function designTokens(options: DesignTokensOptions = {}): Plugin {
  let root = process.cwd();
  let tokensFile: string | undefined;
  let tokensCanonical = new Set<string>();
  let lastBuiltContent: string | undefined;

  function resolveTokens(baseRoot: string): void {
    root = baseRoot;
    tokensFile = discoverTokensFile(root, options.tokens);
    tokensCanonical = tokensFile ? new Set(canonicalPaths(tokensFile)) : new Set();
  }

  function matchesTokens(file: string): boolean {
    if (!tokensFile) return false;
    return canonicalPaths(file).some((p) => tokensCanonical.has(p));
  }

  function invalidateGeneratedCss(server: ViteDevServer): void {
    if (!tokensFile) return;
    const generatedDir = path.join(path.dirname(tokensFile), "generated");
    const cssTargets = new Set([
      ...canonicalPaths(path.join(generatedDir, "tokens.css")),
      ...canonicalPaths(path.join(generatedDir, "theme.css")),
    ]);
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
    for (const mod of graph.idToModuleMap.values()) {
      if (!mod.file) continue;
      const modPaths = canonicalPaths(mod.file);
      const isGenerated = modPaths.some((p) => cssTargets.has(p));
      const isProjectCss = /\.css$/i.test(mod.file) && !slash(mod.file).includes("/node_modules/");
      if (isGenerated || isProjectCss) {
        visitCssImporters(mod);
      }
    }
    for (const mod of toUpdate) {
      if (server.environments?.client?.moduleGraph) {
        server.environments.client.moduleGraph.invalidateModule(mod as EnvironmentModuleNode, undefined, now, true);
      } else {
        server.moduleGraph.invalidateModule(mod as ModuleNode, undefined, now, true);
      }
    }
    const updates = [...toUpdate]
      .filter((mod) => mod.url && /\.css(?:\?|$)/i.test(mod.url))
      .map((mod) => ({
        type: "css-update" as const,
        path: mod.url,
        acceptedPath: mod.url,
        timestamp: now,
      }));
    if (updates.length > 0) {
      const channel = server.environments?.client?.hot ?? server.ws;
      channel.send({ type: "update", updates });
    }
  }

  function rebuildTokens(server: ViteDevServer): boolean {
    if (!tokensFile) return false;
    try {
      const text = fs.readFileSync(tokensFile, "utf8");
      if (text === lastBuiltContent) return false;
      buildTokenProject(path.dirname(tokensFile));
      lastBuiltContent = text;
      invalidateGeneratedCss(server);
      return true;
    } catch (error) {
      lastBuiltContent = undefined;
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
    configResolved(config: ResolvedConfig) {
      resolveTokens(config.root);
    },
    configureServer(server: ViteDevServer) {
      resolveTokens(server.config.root);
      if (!tokensFile) return;
      server.watcher.add(tokensFile);
      const onChange = (file: string) => {
        if (matchesTokens(file)) rebuildTokens(server);
      };
      server.watcher.on("change", onChange);
      server.watcher.on("add", onChange);
      server.httpServer?.once("close", () => {
        server.watcher.off("change", onChange);
        server.watcher.off("add", onChange);
      });
    },
    hotUpdate(context: HotUpdateOptions) {
      if (!matchesTokens(context.file)) return undefined;
      rebuildTokens(context.server);
      return context.modules.length === 0 ? [] : undefined;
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
      `for (const existing of document.querySelectorAll("vite-error-overlay")) patchOverlay(existing);`,
      `const observer = new MutationObserver((records) => {`,
      `  for (const record of records) {`,
      `    for (const added of record.addedNodes) {`,
      `      if (added instanceof Element) {`,
      `        if (added.tagName === "VITE-ERROR-OVERLAY") patchOverlay(added);`,
      `        else for (const nested of added.querySelectorAll("vite-error-overlay")) patchOverlay(nested);`,
      `      }`,
      `    }`,
      `  }`,
      `});`,
      `if (document.documentElement) observer.observe(document.documentElement, { childList: true, subtree: true });`,
    );
  }

  if (wakeReconnect) {
    lines.push(
      `const INITIAL_EPOCH = ${JSON.stringify(epoch)};`,
      `const EPOCH_URL = ${JSON.stringify(epochUrl)};`,
      `let checking = false;`,
      `async function checkWakeEpoch() {`,
      `  if (checking || document.visibilityState === "hidden") return;`,
      `  checking = true;`,
      `  try {`,
      `    const res = await fetch(EPOCH_URL, { cache: "no-store", signal: AbortSignal.timeout(2000) });`,
      `    if (!res.ok) return;`,
      `    const data = await res.json();`,
      `    if (data && typeof data.epoch === "string" && data.epoch !== INITIAL_EPOCH) location.reload();`,
      `  } catch {`,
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
      ...(safeAreaOverlay ? [`    observer.disconnect();`] : []),
      ...(wakeReconnect
        ? [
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

function resolvableDeps(root: string, candidates: readonly string[]): string[] {
  const req = createRequire(path.join(root, "package.json"));
  const found: string[] = [];
  for (const dep of candidates) {
    try {
      req.resolve(dep);
      found.push(dep);
    } catch {
      continue;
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

/**
 * Composable Vibestack Vite dev preset combining `vibelangHmrGuard`, `designTokens`, and `mobileHmr`.
 */
export function vibestackVite(options: VibestackViteOptions = {}): Plugin[] {
  const plugins: Plugin[] = [];
  if (options.vibelangHmr !== false) plugins.push(vibelangHmrGuard(options.vibelangHmr));
  if (options.tokens !== false) plugins.push(designTokens(options.tokens));
  if (options.mobile !== false) plugins.push(mobileHmr(options.mobile));
  return plugins;
}
