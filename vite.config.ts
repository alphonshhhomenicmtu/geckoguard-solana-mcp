import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  root: path.resolve(__dirname, "web"),
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@core": path.resolve(__dirname, "src"),
      buffer: "buffer",
    },
  },
  define: {
    global: "globalThis",
  },
  build: {
    outDir: path.resolve(__dirname, "web/dist"),
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
});
