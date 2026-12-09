import { defineConfig } from "vite";

// The app awaits the wallet at the top level of its module. The fixed port keeps this page's
// browser storage apart from the mutinynet page, which runs on Vite's default port.
export default defineConfig({ build: { target: "esnext" }, server: { port: 5180, strictPort: true } });
