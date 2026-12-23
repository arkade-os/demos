import { defineConfig } from "vite";

// The app awaits the wallet at the top level of its module
export default defineConfig({ build: { target: "esnext" } });
