import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 60_000,
    retry: 1,
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
  },
});
