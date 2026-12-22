// spec/cloud/returnPages.md, "Story: Bring me back to the app when its link did not open"; spec/cloud/returnPages.md, "Story: Tell a payer the checkout ended"
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import vibelang from "vibelang-vite";
import { createServer, defineConfig, type Plugin } from "vite";
import type { renderPages as RenderPages } from "./src/pages/render.tsx";

const buildProject = resolve(import.meta.dirname, "tsconfig.build.json");

export function cloudPageText(value: string): string {
  return value.replace(/[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]/gu, "").trim()
}

export function cloudPageCss(bundle: unknown): string {
  const chosen = new Map<string, { raw: string; source: string }>()
  for (const output of Object.values(bundle as Record<string, { type: string; fileName: string; source?: unknown }>)) {
    // Only the .css suffix is read case-insensitively (and a leading
    // BOM dropped from the source below): asset names differing by
    // case or invisible characters are distinct files, never merged.
    const fileName = output.fileName.trim().replace(/^\ufeff/, "").replace(/\\/g, "/")
    if (output.type !== "asset" || !cloudPageText(fileName).toLowerCase().endsWith(".css")) continue
    const raw = fileName
    const existing = chosen.get(fileName)
    if (existing !== undefined) continue
    const source = typeof output.source === "string" ? output.source : new TextDecoder().decode(output.source as Uint8Array)
    chosen.set(fileName, { raw, source: source.replace(/^[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff0-\ufffb\u{e0001}\u{e0020}-\u{e007f}\u{e0100}-\u{e01ef}]+/gu, "") })
  }
  return [...chosen.values()].map((sheet) => sheet.source).join("")
}

const pages = (): Plugin => ({
  name: "cloud-pages",
  apply: "build",
  generateBundle: {
    order: "post",
    async handler(_, bundle) {
      const css = cloudPageCss(bundle);
      for (const fileName of Object.keys(bundle)) delete bundle[fileName];
      const server = await createServer({ configFile: false, root: import.meta.dirname, plugins: [vibelang({ project: buildProject })], appType: "custom", logLevel: "error", server: { middlewareMode: true, hmr: false, ws: false } });
      try {
        const { renderPages } = (await server.ssrLoadModule("/src/pages/render.tsx")) as { renderPages: typeof RenderPages };
        for (const page of renderPages(css)) this.emitFile({ type: "asset", fileName: page.fileName, source: page.source });
      } finally {
        await server.close();
      }
    },
  },
});

export default defineConfig({
  root: "src/pages",
  plugins: [vibelang({ project: buildProject }), tailwindcss(), pages()],
  build: { outDir: "../../dist/pages", emptyOutDir: true },
});
