import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { contentSecurityPolicy } from "./csp.ts";

/**
 * Writes the policy into the built page, ahead of everything it governs. The dev server is
 * left alone: it works with inline scripts of its own.
 */
function policyInPage(apiBase: string, screenshots: string): Plugin {
  return {
    name: "autopilot-content-security-policy",
    apply: "build",
    transformIndexHtml: () => [
      {
        tag: "meta",
        attrs: {
          "http-equiv": "Content-Security-Policy",
          content: contentSecurityPolicy(apiBase, screenshots),
        },
        injectTo: "head-prepend",
      },
    ],
  };
}

/**
 * Puts a small script beside the built page that names the build: build.js. A page that is
 * left open loads it afresh now and then, and so learns that a newer build is served than the
 * one it runs (src/lib/build.ts). The policy lets a page load its own scripts, and call
 * nothing else on its own host.
 */
function buildMark(build: string): Plugin {
  return {
    name: "autopilot-build-mark",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "build.js", source: `export const build = ${JSON.stringify(build)};\n` });
    },
  };
}

export default defineConfig(({ mode }) => {
  // The same setting the app itself reads, from the same places.
  const env = loadEnv(mode, fileURLToPath(new URL(".", import.meta.url)), "VITE_");
  // The commit a deploy builds from, as the function is told it too (apps/api/build.mjs).
  const build = process.env.GITHUB_SHA ?? "dev";
  return {
    plugins: [react(), policyInPage(env.VITE_API_BASE ?? "", env.VITE_SCREENSHOTS_ORIGIN ?? ""), buildMark(build)],
    define: { __BUILD__: JSON.stringify(build) },
    // Vite would write a small picture into the script as a "data:" address. The policy lets
    // the page show pictures from its own files only, so every picture stays a file.
    build: { assetsInlineLimit: 0 },
  };
});
