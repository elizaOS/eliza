import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import vibelang from "vibelang-vite";
import { vibestackVite } from "vibestack/vite";
import { defineConfig, normalizePath } from "vite";

export default defineConfig({
  server: { watch: { ignored: [`${normalizePath(import.meta.dirname)}/.cache/**`] } },
  plugins: [vibelang(), react(), tailwindcss(), ...vibestackVite()],
});
