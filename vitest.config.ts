import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/*/test/**/*.test.{ts,tsx}", "packages/*/test/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
    testTimeout: 20_000,
    // The tests bring their own settings for the web app. The deploy job runs them with the
    // function's real address set for the build that follows, and that address is not theirs.
    env: { VITE_API_BASE: "", VITE_SAMPLE_DATA: "" },
  },
});
