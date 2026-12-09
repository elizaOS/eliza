import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import vibelang from "vibelang-vite";
import { vibestackVite } from "vibestack/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [vibelang(), react(), tailwindcss(), ...vibestackVite()] });
