import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// "^/s/" (regex) so the share-download proxy does not swallow "/src/*" in dev.
const proxy = {
  // ws: true so the embedded terminal WebSocket (/api/terminal/sessions/:id/ws)
  // is proxied to the server in dev/preview.
  "/api": { target: "http://localhost:3300", ws: true },
  "^/s/": "http://localhost:3300",
};

export default defineConfig({
  plugins: [react()],
  server: { port: 3301, proxy },
  preview: { port: 3301, proxy },
  build: { outDir: "dist", sourcemap: false },
});
