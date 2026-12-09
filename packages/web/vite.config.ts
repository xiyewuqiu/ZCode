import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { pdfJsCMapsPlugin } from "../ui/vite/pdfJsCMapsPlugin.js";
import { thirdPartyNoticesVitePlugin } from "../../scripts/third-party-notices.mjs";
import { createBrowserRuntimeBoundaryPlugin } from "../../scripts/browser-runtime-boundary.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const { version, zcodeCompatibility } = JSON.parse(
  readFileSync(resolve(REPO_ROOT, "package.json"), "utf-8"),
) as { version: string; zcodeCompatibility?: { minCompatibleVersion?: string } };
const minCompatibleVersion = zcodeCompatibility?.minCompatibleVersion ?? version;

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, REPO_ROOT, ""), ...process.env };

  return {
    plugins: [
      createBrowserRuntimeBoundaryPlugin(),
      pdfJsCMapsPlugin(),
      react(),
      tailwindcss(),
      thirdPartyNoticesVitePlugin(),
    ],
    resolve: {
      alias: [
        { find: "@", replacement: resolve(__dirname, "../ui/src") },
        {
          find: "d3-path",
          replacement: resolve(__dirname, "../../node_modules/d3-path/src/index.js"),
        },
        { find: /^pdfjs-dist$/, replacement: "pdfjs-dist/legacy/build/pdf.mjs" },
        {
          find: /^pdfjs-dist\/build\/pdf\.worker\.min\.mjs(?=$|\?)/,
          replacement: "pdfjs-dist/legacy/build/pdf.worker.min.mjs",
        },
      ],
    },
    server: {
      port: 5173,
      proxy: {
        "/ws": { target: "ws://localhost:3030", ws: true },
        "/api": { target: "http://localhost:3030" },
      },
    },
    optimizeDeps: {
      include: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
      exclude: ["pdfjs-dist"],
    },
    worker: {
      rollupOptions: {
        treeshake: false,
      },
    },
    define: {
      __ZCODE_VERSION__: JSON.stringify(version),
      __ZCODE_MIN_COMPATIBLE_VERSION__: JSON.stringify(minCompatibleVersion),
      __ZCODE_COMMIT__: JSON.stringify(env.ZCODE_COMMIT || "unknown"),
    },
    build: {
      sourcemap: mode === "production" ? "hidden" : true,
    },
  };
});
