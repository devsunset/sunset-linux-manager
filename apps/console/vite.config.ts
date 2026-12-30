import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// "^/s/" (regex) so the share-download proxy does not swallow "/src/*" in dev.
const proxy = {
  "/api": "http://localhost:3300",
  "^/s/": "http://localhost:3300",
};

export default defineConfig({
  plugins: [react()],
  server: { port: 3301, proxy },
  preview: { port: 3301, proxy },
  build: { outDir: "dist", sourcemap: false },
});
