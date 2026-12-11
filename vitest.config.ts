import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // generous limits: the Docker-backed tests cross 30s routinely on a loaded host
    testTimeout: 60_000,
    hookTimeout: 30_000,
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    // the Docker-backed tests flake on loaded hosts (slow daemon, reserved ports);
    // one retry absorbs a transient failure while a real bug still fails
    retry: 1,
  },
});
