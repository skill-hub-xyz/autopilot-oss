// Bundles the control function into one file: dist/index.js, handler "index.handler".
// CommonJS on purpose: the zip holds that one file and no package.json.
// And the same function as a server, for an install without AWS: dist/server.js (src/server.ts),
// which apps/api/Dockerfile runs.
import { build } from "esbuild";

const common = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  legalComments: "none",
  logLevel: "info",
  define: { __BUILD__: JSON.stringify(process.env.GITHUB_SHA ?? process.env.AUTOPILOT_BUILD ?? "dev") },
};

await build({ ...common, entryPoints: ["src/index.ts"], outfile: "dist/index.js" });
await build({ ...common, entryPoints: ["src/serve.ts"], outfile: "dist/server.js" });
