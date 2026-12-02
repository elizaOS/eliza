import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import vibelang from "vibelang-vite";
import { vibestackVite } from "../../vite.ts";
import { defineConfig } from "vite";

export default defineConfig({
  root: "src/web",
  plugins: [vibelang(), react(), tailwindcss(), ...vibestackVite()],
  server: { proxy: { "/api": "http://127.0.0.1:3000" } },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
