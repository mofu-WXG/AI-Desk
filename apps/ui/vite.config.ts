import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api/v1/stream": {
        target: "ws://127.0.0.1:4170",
        ws: true,
      },
      "/api": {
        target: "http://127.0.0.1:4170",
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
