import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Only our tests. Probe runs write fixture repos (with their own node:test files) under .factory-runs/.
    include: ["test/**/*.test.ts"],
    exclude: ["**/node_modules/**", ".factory-runs/**"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    // integration tests spawn real pi sessions + child processes; keep them serial and deterministic
    fileParallelism: false,
  },
});
