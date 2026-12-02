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
const tokensPath = fileURLToPath(import.meta.resolve("@repo/design-system/tokens.json"));
const THEME = path.join(here, "src/page/theme.css");

function buildThemeCss(): string {
  const tokens = parseTokens(JSON.parse(fs.readFileSync(tokensPath, "utf8")));
  return `${themeCss(tokens).replace('@import "./tokens.css";', '@import "@repo/ui/styles.css";')}\n${tokensCss(tokens)}\n`;
}

/** `virtual:studio-theme.css`: the design system's Tailwind theme and tokens, and the shared components' classes (@repo/ui/styles.css). */
const theme = (): Plugin => ({
  name: "studio-theme",
  enforce: "pre",
  resolveId: (id) => (id === "virtual:studio-theme.css" ? THEME : undefined),
  load(id) {
    if (id !== THEME) return undefined;
    this.addWatchFile(tokensPath);
    return buildThemeCss();
  },
  configureServer(server) {
    const canonical = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
    const resolvedTokens = canonical(tokensPath);
    server.watcher.add(resolvedTokens);
    const onTokens = (file: string) => {
      if (canonical(file) !== resolvedTokens) return;
      const graph = server.environments?.client?.moduleGraph ?? server.moduleGraph;
      const mod = graph.getModuleById(THEME);
      if (mod) graph.invalidateModule(mod);
      const hot = server.environments?.client?.hot ?? server.ws;
      hot.send({ type: "full-reload", path: "*" });
    };
    server.watcher.on("change", onTokens);
    server.watcher.on("add", onTokens);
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

export default defineConfig({
  root: path.join(here, "src/page"),
  base: "./",
  plugins: [theme(), vibelang(), react(), tailwindcss(), vibelangHmrGuard(), pageFiles()],
  server: { proxy: { "/api": "http://127.0.0.1:4321" } },
  build: { outDir: path.join(here, "dist/page"), emptyOutDir: true },
  logLevel: "warn",
});
