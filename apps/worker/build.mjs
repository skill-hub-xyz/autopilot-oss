// Bundles the worker's runner into one file, dist/worker.js, and the agent's browser command
// into another, dist/autopilot-browser.cjs. The image copies both and runs them with node.
// CommonJS on purpose: they sit in the image with no package.json.
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  legalComments: "none",
  logLevel: "info",
};

await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/worker.js" });

// The browser command loads Playwright from the image (see the Dockerfile): the library and
// its Chromium are one pinned version there, and are not bundled.
await build({
  ...common,
  entryPoints: ["src/browser/cli.ts"],
  outfile: "dist/autopilot-browser.cjs",
  external: ["playwright"],
  banner: { js: "#!/usr/bin/env node" },
});
