import { execFileSync } from "node:child_process";

/**
 * Whether the Docker engine answers. Unit tests that need real containers skip on machines
 * without Docker (CI's macOS/Windows jobs, a laptop with Docker Desktop stopped); e2e still
 * requires it and fails instead of skipping.
 */
export const dockerAvailable = (() => {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
})();
