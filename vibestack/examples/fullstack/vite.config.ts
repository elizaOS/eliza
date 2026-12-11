import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import vibelang from "vibelang-vite";
import { vibestackVite } from "../../vite.ts";
import { defineConfig } from "vite";
import { instances } from "./gen/server.ts";

const localApi = process.env.API_URL ?? "http://127.0.0.1:3000";
const declaredApi = Object.fromEntries(instances.Endpoint.map(({ path }) => [`^${RegExp.escape(path)}(?:\\?|$)`, localApi]));

export default defineConfig({
  root: "src/web",
  plugins: [vibelang(), react(), tailwindcss(), ...vibestackVite()],
  server: { proxy: { ...declaredApi, "/api": localApi } },
  build: { outDir: "../../dist/web", emptyOutDir: true },
});
