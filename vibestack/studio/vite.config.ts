// The page (src/page/), built into dist/page/ for ./src/server.vibe to serve. Its styles are Tailwind on the
// repository's design tokens (@repo/design-system, through ../design/), and the components it shares with every interface (@repo/ui).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import vibelang from "vibelang-vite";
import { defineConfig, type Plugin } from "vite";
import { themeCss, tokensCss } from "../design/generate.ts";
import { parseTokens } from "../design/tokens.ts";
import { vibelangHmrGuard } from "../vite.ts";
import { recordPageFiles } from "./pack-page.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const packagesDir = path.resolve(here, "..");
const tokensPath = fileURLToPath(import.meta.resolve("@repo/design-system/tokens.json"));
const THEME = path.join(here, "src/page/theme.css");
const VIRTUAL_TOKENS_HMR = "/@studio-tokens-hmr";
const RESOLVED_TOKENS_HMR = "\0studio-tokens-hmr";

function readTokenParts(): { theme: string; tokens: string } {
  const parsed = parseTokens(JSON.parse(fs.readFileSync(tokensPath, "utf8")));
  const theme = `${themeCss(parsed).replace('@import "./tokens.css";', '@import "@repo/ui/styles.css";\n@source ".";')}`;
  return { theme, tokens: tokensCss(parsed) };
}

function tokensHmrClientSource(initialCss: string): string {
  return [
    `const INITIAL_CSS = ${JSON.stringify(initialCss)};`,
    `function applyStudioTokens(css) {`,
    `  const existing = document.querySelector("style[data-vibestack-tokens]");`,
    `  if (!css) { existing?.remove(); return; }`,
    `  const el = existing ?? document.createElement("style");`,
    `  if (!existing) el.setAttribute("data-vibestack-tokens", "1");`,
    `  el.textContent = css;`,
    `  document.head.appendChild(el);`,
    `}`,
    `if (INITIAL_CSS) applyStudioTokens(INITIAL_CSS);`,
    `if (import.meta.hot) {`,
    `  import.meta.hot.on("studio:tokens", (data) => {`,
    `    if (data && typeof data.css === "string") applyStudioTokens(data.css);`,
    `  });`,
    `}`,
    "",
  ].join("\n");
}

function watchTokenFile(file: string, onChange: () => void): () => void {
  const dir = path.dirname(file);
  const baseName = path.basename(file);
  let dirWatch: fs.FSWatcher | undefined;
  let fileWatch: fs.FSWatcher | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let active = true;
  const scheduleOpen = (attempt: number, delay: number) => {
    if (retry) clearTimeout(retry);
    retry = setTimeout(() => { retry = undefined; openFile(attempt); }, delay);
    retry.unref?.();
  };
  const openFile = (attempt = 0) => {
    fileWatch?.close();
    fileWatch = undefined;
    if (!active || attempt > 4) return;
    if (!fs.existsSync(file)) {
      scheduleOpen(attempt + 1, 35 * (attempt + 1));
      return;
    }
    try {
      fileWatch = fs.watch(file, { persistent: false }, (ev) => {
        if (!active) return;
        onChange();
        if (ev === "rename") scheduleOpen(0, 35);
      });
      fileWatch.on("error", () => { fileWatch?.close(); fileWatch = undefined; });
    } catch {
      fileWatch = undefined;
    }
  };
  try {
    dirWatch = fs.watch(dir, { persistent: false }, (_ev, name) => {
      if (!active) return;
      if (!name || name === baseName) {
        onChange();
        if (!fileWatch) openFile(0);
      }
    });
    dirWatch.on("error", () => { dirWatch?.close(); dirWatch = undefined; });
  } catch {
    dirWatch = undefined;
  }
  openFile(0);
  return () => {
    active = false;
    if (retry) clearTimeout(retry);
    dirWatch?.close();
    fileWatch?.close();
  };
}

/** `virtual:studio-theme.css`: the design system's Tailwind theme and tokens, and the shared components' classes (@repo/ui/styles.css). */
const theme = (): Plugin => {
  let lastTheme: string | undefined;
  let lastTokens: string | undefined;
  let fastPathCss = "";
  let detach: (() => void) | undefined;

  return {
    name: "studio-theme",
    enforce: "pre",
    resolveId(id) {
      if (id === "virtual:studio-theme.css") return THEME;
      if (id === VIRTUAL_TOKENS_HMR) return RESOLVED_TOKENS_HMR;
      return undefined;
    },
    load(id) {
      if (id === RESOLVED_TOKENS_HMR) return tokensHmrClientSource(fastPathCss);
      if (id !== THEME) return undefined;
      this.addWatchFile(tokensPath);
      const parts = readTokenParts();
      lastTheme = parts.theme;
      lastTokens = parts.tokens;
      return `${parts.theme}\n${parts.tokens}\n`;
    },
    transformIndexHtml: {
      order: "pre",
      handler(_html, ctx) {
        if (!ctx.server) return undefined;
        return [{ tag: "script", attrs: { type: "module", src: VIRTUAL_TOKENS_HMR }, injectTo: "head" }];
      },
    },
    configureServer(server) {
      detach?.();
      detach = undefined;
      const canonical = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
      const resolvedTokens = canonical(tokensPath);
      server.watcher.add(resolvedTokens);
      const onTokens = (file: string) => {
        if (canonical(file) !== resolvedTokens) return;
        let parts: { theme: string; tokens: string };
        try {
          parts = readTokenParts();
        } catch {
          return;
        }
        const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
        const hot = server.environments?.client?.hot ?? server.ws;
        if (lastTheme !== undefined && parts.theme === lastTheme) {
          if (parts.tokens === lastTokens) return;
          lastTokens = parts.tokens;
          fastPathCss = parts.tokens;
          const virtualMod = graph.getModuleById(RESOLVED_TOKENS_HMR);
          if (virtualMod) graph.invalidateModule(virtualMod as never);
          hot.send({ type: "custom", event: "studio:tokens", data: { css: parts.tokens } });
          return;
        }
        lastTheme = parts.theme;
        lastTokens = parts.tokens;
        fastPathCss = "";
        const virtualMod = graph.getModuleById(RESOLVED_TOKENS_HMR);
        if (virtualMod) graph.invalidateModule(virtualMod as never);
        hot.send({ type: "custom", event: "studio:tokens", data: { css: "" } });
        const mod = graph.getModuleById(THEME);
        if (mod) {
          const now = Date.now();
          graph.invalidateModule(mod as never, undefined, now, true);
          if (mod.url) {
            hot.send({
              type: "update",
              updates: [{ type: mod.type === "css" ? "css-update" : "js-update", path: mod.url, acceptedPath: mod.url, timestamp: now }],
            });
            return;
          }
        }
        hot.send({ type: "full-reload", path: "*" });
      };
      server.watcher.on("change", onTokens);
      server.watcher.on("add", onTokens);
      const stopDirect = watchTokenFile(resolvedTokens, () => onTokens(resolvedTokens));
      detach = () => {
        stopDirect();
        server.watcher.off("change", onTokens);
        server.watcher.off("add", onTokens);
      };
      server.httpServer?.once("close", () => {
        detach?.();
        detach = undefined;
      });
    },
    closeWatcher() {
      detach?.();
      detach = undefined;
    },
  };
};

/** Reuses the VibeLang JS already compiled by `scripts/build.mjs`, skipping a duplicate compiler run during `pnpm build`. */
const precompiledVibe = (outDir: string): Plugin => ({
  name: "studio-precompiled-vibe",
  enforce: "pre",
  resolveId(source, importer) {
    if (!importer || !source.endsWith(".vibe")) return undefined;
    const abs = path.resolve(path.dirname(importer), source);
    const rel = path.relative(packagesDir, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    const compiled = path.join(outDir, rel.replace(/\.vibe$/, ".js"));
    return fs.existsSync(compiled) ? compiled : undefined;
  },
});

const pageFiles = (): Plugin => ({
  name: "studio-page-files",
  apply: "build",
  writeBundle: {
    order: "post",
    handler({ dir }, bundle) {
      if (!dir) return;
      const { build, publicDir } = this.environment.config;
      recordPageFiles(dir, Object.keys(bundle), build.copyPublicDir ? publicDir : "");
    },
  },
});

const vibeOutDir = process.env.STUDIO_VIBE_OUT;
const usePrecompiled = Boolean(vibeOutDir && fs.existsSync(path.join(vibeOutDir, "studio", "gen", "components.effect.js")));

export default defineConfig({
  root: path.join(here, "src/page"),
  base: "./",
  plugins: [
    theme(),
    ...(usePrecompiled ? [precompiledVibe(vibeOutDir!)] : [vibelang(), vibelangHmrGuard()]),
    react(),
    tailwindcss(),
    pageFiles(),
  ],
  server: { proxy: { "/api": "http://127.0.0.1:4321" } },
  build: { outDir: path.join(here, "dist/page"), emptyOutDir: true },
  logLevel: "warn",
});
