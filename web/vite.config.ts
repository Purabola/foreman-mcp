import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The Vite root is this folder (web/), wherever Vite is launched from.
const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root,
  plugins: [react()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  server: {
    // The dashboard server listens on 127.0.0.1:4319. /api is proxied so the
    // app only ever talks to its own origin (EventSource included).
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4319",
        changeOrigin: true,
        // SSE (/api/events) must stream: no compression, no buffering,
        // and no proxy-side timeout that would cut an idle event stream.
        configure(proxy) {
          proxy.on("proxyReq", (proxyReq) => {
            proxyReq.setHeader("accept-encoding", "identity");
            proxyReq.setHeader("cache-control", "no-cache");
            proxyReq.setTimeout(0);
          });
        },
      },
    },
  },
  test: {
    // App tests only. Server tests run with `node --test web/server`.
    include: ["app/**/*.test.{ts,tsx}"],
    environment: "jsdom",
    css: false,
  },
});
