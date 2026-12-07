import { execFileSync } from "node:child_process";

/**
 * Whether the Docker engine answers and runs Linux containers. Unit tests that need real
 * containers skip on machines without one (CI's macOS job, CI's Windows job whose engine runs
 * Windows containers, a laptop with Docker Desktop stopped); e2e still requires it and fails
 * instead of skipping.
 */
export const dockerAvailable = (() => {
  try {
    const os = execFileSync("docker", ["info", "--format", "{{.OSType}}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15_000,
    });
    return os.trim() === "linux";
  } catch {
    return false;
  }
})();
