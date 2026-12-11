import { describe, expect, it, vi } from "vitest";
import { ProcessError } from "../src/process.ts";

const behavior = vi.fn<(command: string, args: string[]) => Promise<string>>();

vi.mock("../src/process.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/process.ts")>();
  return {
    ...original,
    capture: (command: string, args: string[], _options?: object) => behavior(command, args),
  };
});

const {
  checkPrerequisites,
  doctor,
  effectiveMemoryLimitBytes,
  ensurePrerequisites,
  evaluateResources,
  formatBytes,
  parseDockerSize,
  parseMemoryBytes,
  DISK_FLOOR_BYTES,
  DISK_WARN_BYTES,
} = await import("../src/preflight.ts");

const okDocker = async (command: string, args: string[]) => {
  if (command === "git") return "git version 2.47.0\n";
  if (args[0] === "version") return "29.8.2\n";
  return "2.39.2\n";
};

const failing =
  (message: string, code: number | null = 1) =>
  async () => {
    throw new ProcessError("docker", code, message);
  };

describe("checkPrerequisites", () => {
  it("reports ok when docker and compose respond", async () => {
    behavior.mockImplementation(okDocker);
    const checks = await checkPrerequisites();
    expect(checks.every((c) => c.ok)).toBe(true);
    expect(checks.map((c) => c.detail)).toEqual([
      expect.stringContaining("node"),
      "docker 29.8.2",
      "docker compose 2.39.2",
      "git version 2.47.0",
    ]);
  });

  it("reports a stopped daemon separately from a missing binary", async () => {
    behavior.mockImplementation(failing("connection refused"));
    let checks = await checkPrerequisites();
    expect(checks.at(1)?.ok).toBe(false);
    expect(checks.at(1)?.detail).toContain("daemon");

    behavior.mockImplementation(failing("spawn docker ENOENT", null));
    checks = await checkPrerequisites();
    expect(checks.at(1)?.detail).toContain("not on PATH");

    // a killed probe is also code null, but it means the engine hung, not that docker is missing
    behavior.mockImplementation(async () => {
      throw new ProcessError("docker", null, "timed out", true);
    });
    checks = await checkPrerequisites();
    expect(checks.at(1)?.detail).toContain("daemon");
  });

  it("reports an engine HTTP failure without blaming PATH", async () => {
    behavior.mockImplementation(async (_command, args) => {
      if (args[0] !== "version") return "2.39.2\n";
      throw new ProcessError("docker", 1, "request returned 500 Internal Server Error");
    });
    const checks = await checkPrerequisites();
    expect(checks.at(1)?.ok).toBe(false);
    expect(checks.at(1)?.detail).toContain("daemon");
    expect(checks.at(1)?.detail).not.toContain("PATH");
    expect(checks.at(2)?.ok).toBe(true);
  });

  it("rejects compose v1 output", async () => {
    behavior.mockImplementation(async (command, args) =>
      args[0] === "version" ? "29.8.2\n" : "1.29.2\n",
    );
    const checks = await checkPrerequisites();
    expect(checks.at(2)?.ok).toBe(false);
    expect(checks.at(2)?.detail).toContain("v2 or later");
  });

  it("accepts a v-prefixed compose version", async () => {
    behavior.mockImplementation(async (command, args) =>
      command === "git" ? "git version 2.47.0\n" : args[0] === "version" ? "29.8.2\n" : "v2.39.2\n",
    );
    const checks = await checkPrerequisites();
    expect(checks.at(2)?.ok).toBe(true);
    expect(checks.at(2)?.detail).toContain("2.39.2");
  });

  it("reports a missing git binary separately", async () => {
    behavior.mockImplementation(async (command, args) => {
      if (command === "git") throw new ProcessError("git", null, "spawn git ENOENT");
      return okDocker(command, args);
    });
    const checks = await checkPrerequisites();
    expect(checks.at(3)?.ok).toBe(false);
    expect(checks.at(3)?.detail).toContain("git");
    expect(checks.at(1)?.ok).toBe(true);
  });

  it("reports a missing compose plugin", async () => {
    behavior.mockImplementation(async (command, args) => {
      if (args[0] === "version") return "29.8.2\n";
      throw new ProcessError("docker compose", 1, "unknown command");
    });
    const checks = await checkPrerequisites();
    expect(checks.at(2)?.ok).toBe(false);
    expect(checks.at(2)?.detail).toContain("not found");
  });
});

describe("ensurePrerequisites", () => {
  it("passes silently when everything is installed", async () => {
    behavior.mockImplementation(okDocker);
    await expect(ensurePrerequisites()).resolves.toBeUndefined();
  });

  it("throws one message listing every failure", async () => {
    behavior.mockImplementation(failing("connection refused"));
    await expect(ensurePrerequisites()).rejects.toThrow(/daemon.*compose.*not found/is);
  });
});

describe("doctor", () => {
  it("prints one line per check and returns overall status", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    behavior.mockImplementation(okDocker);
    await expect(doctor()).resolves.toBe(true);
    // the four check lines, plus optional memory/disk info lines when the probes answer
    expect(log.mock.calls.slice(0, 4).map(([line]) => String(line))).toEqual([
      expect.stringContaining("ok"),
      expect.stringContaining("ok"),
      expect.stringContaining("ok"),
      expect.stringContaining("ok"),
    ]);

    behavior.mockImplementation(failing("connection refused"));
    await expect(doctor()).resolves.toBe(false);
    expect(log.mock.calls.some(([line]) => String(line).startsWith("FAIL"))).toBe(true);
    log.mockRestore();
  });
});

describe("parseMemoryBytes", () => {
  it("reads docker-style sizes as binary bytes", () => {
    expect(parseMemoryBytes("512m")).toBe(512 * 1024 ** 2);
    expect(parseMemoryBytes("2g")).toBe(2 * 1024 ** 3);
    expect(parseMemoryBytes("1024")).toBe(1024);
    expect(parseMemoryBytes("1.5G")).toBe(Math.round(1.5 * 1024 ** 3));
  });

  it("returns null for input the config schema would have rejected anyway", () => {
    expect(parseMemoryBytes("lots")).toBeNull();
  });
});

describe("parseDockerSize", () => {
  it("reads the value half of a docker stats MemUsage", () => {
    expect(parseDockerSize("12.5MiB")).toBe(Math.round(12.5 * 1024 ** 2));
    expect(parseDockerSize("1.9GiB")).toBe(Math.round(1.9 * 1024 ** 3));
    expect(parseDockerSize("800kB")).toBe(800_000);
    expect(parseDockerSize("0B")).toBe(0);
    expect(parseDockerSize("n/a")).toBeNull();
  });
});

describe("formatBytes", () => {
  it("picks a readable unit", () => {
    expect(formatBytes(2 * 1024 ** 3)).toBe("2.0 GiB");
    expect(formatBytes(512 * 1024 ** 2)).toBe("512.0 MiB");
    expect(formatBytes(100)).toBe("100 B");
  });
});

describe("evaluateResources", () => {
  const plenty = {
    daemonMemBytes: 16 * 1024 ** 3,
    liveUsedBytes: 4 * 1024 ** 3,
    freeDiskBytes: 100 * 1024 ** 3,
  };

  it("is quiet when everything fits", () => {
    expect(evaluateResources(plenty)).toEqual({ blockers: [], warnings: [] });
  });

  it("blocks only below the disk floor", () => {
    expect(evaluateResources({ ...plenty, freeDiskBytes: DISK_FLOOR_BYTES - 1 }).blockers).toEqual([
      expect.stringContaining("floor"),
    ]);
    expect(evaluateResources({ ...plenty, freeDiskBytes: DISK_WARN_BYTES - 1 }).blockers).toEqual(
      [],
    );
    expect(evaluateResources({ ...plenty, freeDiskBytes: DISK_WARN_BYTES - 1 }).warnings).toEqual([
      expect.stringContaining("free disk is low"),
    ]);
  });

  it("blocks a declared memory limit larger than the daemon's RAM", () => {
    const verdict = evaluateResources({ ...plenty, declaredLimitBytes: 20 * 1024 ** 3 });
    expect(verdict.blockers).toEqual([expect.stringContaining("exceeds the daemon's RAM")]);
    expect(evaluateResources({ ...plenty, declaredLimitBytes: 8 * 1024 ** 3 }).blockers).toEqual(
      [],
    );
  });

  it("warns when the free daemon RAM is tight", () => {
    const verdict = evaluateResources({ ...plenty, liveUsedBytes: 15 * 1024 ** 3 });
    expect(verdict.warnings).toEqual([expect.stringContaining("headroom is tight")]);
    expect(verdict.blockers).toEqual([]);
  });

  it("skips checks whose probe did not answer", () => {
    expect(evaluateResources({})).toEqual({ blockers: [], warnings: [] });
  });
});

describe("effectiveMemoryLimitBytes", () => {
  it("ignores limits on disabled or unselected services", () => {
    const cfg = {
      memory: undefined,
      services: { gpu: { memory: "16g" }, api: { memory: "512m" } },
    };
    expect(effectiveMemoryLimitBytes(cfg, ["api"])).toBe(512 * 1024 ** 2);
    expect(effectiveMemoryLimitBytes(cfg, ["web"])).toBeUndefined();
  });

  it("lets per-service overrides replace an oversized default when every active service overrides it", () => {
    const cfg = {
      memory: "16g",
      services: { api: { memory: "512m" }, db: { memory: "1g" } },
    };
    expect(effectiveMemoryLimitBytes(cfg, ["api", "db"])).toBe(1024 ** 3);
    // an active service with no override still inherits the default
    expect(effectiveMemoryLimitBytes(cfg, ["api", "worker"])).toBe(16 * 1024 ** 3);
  });
});
