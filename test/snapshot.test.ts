import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
  statSync,
} from "node:fs";
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import type { ComposeModel } from "../src/compose.ts";
import {
  buildResetPlan,
  buildSnapshotPlan,
  listSnapshots,
  postgresServices,
  removeSnapshot,
  reset,
  seedFromSnapshot,
  snapshot,
  validateSnapshotName,
  type SnapshotMetadata,
} from "../src/snapshot.ts";

vi.mock("../src/docker.ts", async (original) => ({
  ...(await original<typeof import("../src/docker.ts")>()),
  mainComposeModel: vi.fn(),
  serviceStates: vi.fn(),
}));
import { mainComposeModel, serviceStates } from "../src/docker.ts";
vi.mock("../src/process.ts", async (original) => ({
  ...(await original<typeof import("../src/process.ts")>()),
  capture: vi.fn(),
}));
import { capture } from "../src/process.ts";
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

const model: ComposeModel = {
  name: "shop-main",
  services: {
    db: {
      image: "postgres:17-alpine",
      volumes: [{ type: "volume", source: "db", target: "/var/lib/postgresql/data" }],
    },
    uploads: {
      image: "busybox:1.37",
      volumes: [
        { type: "volume", source: "files", target: "/files" },
        { type: "bind", source: "/tmp", target: "/tmp" },
      ],
    },
    worker: {
      image: "busybox:1.37",
      volumes: [
        { type: "volume", source: "files", target: "/files" },
        { type: "volume", source: "db", target: "/db" },
      ],
    },
  },
  volumes: { db: { name: "shop-main_db" }, files: { name: "shop-main_files" } },
};
const temporary: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(mainComposeModel).mockReset();
  vi.mocked(serviceStates).mockReset();
  vi.mocked(capture).mockReset();
  vi.mocked(spawn).mockReset();
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(snapshots = "") {
  const dir = mkdtempSync(path.join(tmpdir(), "slots-snapshot-"));
  temporary.push(dir);
  writeFileSync(path.join(dir, "compose.yaml"), "services: {}\n");
  const file = path.join(dir, "slots.yaml");
  writeFileSync(
    file,
    `name: shop\nslotsDir: ./slots\nrepos:\n  - name: api\n    path: .\n${snapshots}`,
  );
  return { config: loadConfig(file), dir };
}
function metadata(): SnapshotMetadata {
  return {
    version: 1,
    timestamp: "2026-12-10T14:25:30.000Z",
    project: "shop-main",
    entries: buildSnapshotPlan(model).map((entry) => ({
      ...entry,
      sha256: createHash("sha256")
        .update(entry.engine === "postgres" ? "dump" : "archive")
        .digest("hex"),
    })),
  };
}
function stored() {
  const { config, dir } = fixture();
  const root = path.join(config.slotsDir, "shop");
  const snap = path.join(root, "snapshots", "default");
  mkdirSync(snap, { recursive: true });
  writeFileSync(path.join(snap, "snapshot.json"), JSON.stringify(metadata()));
  mkdirSync(path.join(root, "1"));
  writeFileSync(path.join(root, "1", "compose.json"), JSON.stringify(model));
  return { config, dir, snap, root };
}

describe("snapshot CLI arguments", () => {
  it.each<[string[], string]>([
    [["snapshot", "rm"], "needs a snapshot name"],
    [["snapshot", "ls", "extra"], "unexpected argument"],
    [["snapshot", "rm", "a", "b"], "unexpected argument"],
    [["snapshot", "../escape"], "invalid snapshot name"],
    [["snapshot", "--hooks"], "does not take --hooks"],
    [["reset"], "not part of a slot"],
    [["reset", "abc"], "unknown alias 'abc'"],
    [["reset", "0"], "between 1 and"],
    [["reset", "1", "--branch", "main"], "does not take --branch"],
  ])("rejects invalid arguments %j", async (args, message) => {
    const { config, dir } = fixture();
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      execFile(
        "node",
        [
          "--experimental-transform-types",
          "--disable-warning=ExperimentalWarning",
          path.resolve(import.meta.dirname, "../src/cli.ts"),
          ...args,
          "--config",
          config.file,
        ],
        { cwd: dir, encoding: "utf8" },
        (error, _stdout, stderr) =>
          resolve({
            code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
            stderr,
          }),
      );
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
  });
  it("reports reset errors in the machine-readable format", async () => {
    const { config, dir } = fixture();
    const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      execFile(
        "node",
        [
          "--experimental-transform-types",
          "--disable-warning=ExperimentalWarning",
          path.resolve(import.meta.dirname, "../src/cli.ts"),
          "reset",
          "missing-task",
          "--config",
          config.file,
          "--json",
        ],
        { cwd: dir, encoding: "utf8" },
        (error, stdout) =>
          resolve({
            code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
            stdout,
          }),
      );
    });
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({
      ok: false,
      code: "usage",
      message: "unknown alias 'missing-task'",
    });
  });
});

describe("snapshot names", () => {
  it.each(["default", "Before-migration_2.1", "0", "a-b_c.d"])("accepts %s", (name) =>
    expect(validateSnapshotName(name)).toBe(name),
  );
  it.each([
    "",
    ".hidden",
    "..",
    "a..b",
    "../outside",
    "a/b",
    "a\\b",
    "C:\\data",
    "x\n",
    "a b",
    "-option",
    "CON",
    "nul.dump",
    "a.",
  ])("rejects %j", (name) =>
    expect(() => validateSnapshotName(name)).toThrow("invalid snapshot name"),
  );
  it("rejects generated traversal and control characters", () => {
    for (let code = 0; code < 128; code++) {
      const name = `before${String.fromCharCode(code)}after`;
      if (!/[a-zA-Z0-9._-]/.test(String.fromCharCode(code)))
        expect(() => validateSnapshotName(name)).toThrow();
    }
  });
});
describe("planning", () => {
  it("detects official Postgres images including registries, but not unrelated names", () => {
    const services = Object.fromEntries(
      [
        "postgres:17",
        "docker.io/library/postgres@sha256:abc",
        "postgresql:17",
        "postgrest:12",
        "postgres-exporter:1.4",
        "ghcr.io/acme/postgres_exporter",
        "redis:7",
      ].map((image, index) => [`db${index}`, { image }]),
    );
    expect(postgresServices({ services })).toEqual(["db0", "db1"]);
  });
  it("recognizes an explicitly configured custom Postgres service", () => {
    expect(
      postgresServices(
        { services: { db: { image: "company/database:42" } } },
        { source: "db", engine: "postgres", seedOnUp: false },
      ),
    ).toEqual(["db"]);
  });
  it("rejects an unknown explicit source", () =>
    expect(() =>
      postgresServices(model, { source: "missing", engine: "postgres", seedOnUp: false }),
    ).toThrow("not in the compose model"));
  it("plans logical dumps before deduplicated generic volumes and never tars PGDATA", () => {
    expect(buildSnapshotPlan(model)).toEqual([
      {
        service: "db",
        engine: "postgres",
        image: "postgres:17-alpine",
        format: "custom",
        file: "0.dump",
      },
      {
        service: "uploads",
        engine: "volume",
        image: "busybox:1.37",
        format: "tar",
        volume: "files",
        file: "1.tar",
      },
    ]);
  });
  it("ignores anonymous volumes and bind mounts", () =>
    expect(() =>
      buildSnapshotPlan({
        services: {
          app: {
            volumes: [
              { type: "volume", target: "/cache" },
              { type: "bind", source: "/data" },
            ],
          },
        },
      }),
    ).toThrow("no Postgres"));
  it("selects only requested reset services", () =>
    expect(buildResetPlan(metadata(), model, ["db"])).toEqual([metadata().entries[0]]));
  it("includes tar entries so reset can warn instead of overwrite", () =>
    expect(buildResetPlan(metadata(), model)).toHaveLength(2));
  it("rejects unknown selected services", () =>
    expect(() => buildResetPlan(metadata(), model, ["missing"])).toThrow("unknown service"));
  it("rejects a service absent from the target slot", () =>
    expect(() => buildResetPlan(metadata(), { services: {} })).toThrow("not in this slot"));
  it("rejects mismatched Postgres images before resetting", () =>
    expect(() =>
      buildResetPlan(metadata(), { services: { ...model.services, db: { image: "postgres:18" } } }),
    ).toThrow("differs from the slot"));
  it("rejects a selection with no snapshot data", () =>
    expect(() => buildResetPlan(metadata(), { services: { app: {} } }, ["app"])).toThrow(
      "no data",
    ));
});
describe("configuration and storage", () => {
  it("loads strict snapshot settings", () =>
    expect(
      fixture("snapshots: {source: db, engine: postgres, seedOnUp: true}\n").config.snapshots,
    ).toEqual({ source: "db", engine: "postgres", seedOnUp: true }));
  it.each([
    "{source: db}",
    "{engine: postgres}",
    "{engine: mysql, source: db}",
    "{seedOnUp: yes}",
    "{typo: true}",
  ])("rejects invalid config %s", (settings) =>
    expect(() => fixture(`snapshots: ${settings}\n`)).toThrow(),
  );
  it("lists an empty snapshot store without Docker", async () => {
    const { config } = fixture();
    await listSnapshots({ config });
    expect(mainComposeModel).not.toHaveBeenCalled();
  });
  it("lists saved metadata", async () => {
    const { config } = stored();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(listSnapshots({ config })).resolves.toEqual([
      { name: "default", timestamp: "2026-12-10T14:25:30.000Z", entries: 2 },
    ]);
    expect(log).toHaveBeenCalledWith("default\t2026-12-10T14:25:30.000Z\t2 entries");
  });
  it("skips directories that are not valid snapshot names", async () => {
    const { config, snap } = stored();
    mkdirSync(path.join(path.dirname(snap), "bad name"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(listSnapshots({ config })).resolves.toHaveLength(1);
  });
  it("rejects malformed metadata", async () => {
    const { config, snap } = stored();
    writeFileSync(path.join(snap, "snapshot.json"), "{}");
    await expect(listSnapshots({ config })).rejects.toThrow("invalid");
  });
  it("rejects a metadata data-file traversal", async () => {
    const { config, snap } = stored();
    const data = metadata();
    data.entries[0]!.file = "../../secret";
    writeFileSync(path.join(snap, "snapshot.json"), JSON.stringify(data));
    await expect(reset({ config }, 1)).rejects.toThrow("invalid");
    expect(serviceStates).not.toHaveBeenCalled();
  });
  it("removes only the named snapshot", async () => {
    const { config, snap } = stored();
    vi.spyOn(console, "log").mockImplementation(() => {});
    await removeSnapshot({ config }, "default");
    expect(existsSync(snap)).toBe(false);
    expect(existsSync(path.dirname(snap))).toBe(true);
  });
  it("reports a missing snapshot", async () => {
    const { config } = fixture();
    await expect(removeSnapshot({ config }, "missing")).rejects.toThrow("not found");
  });
  it("refuses a snapshot junction", async () => {
    const { config, snap, dir } = stored();
    rmSync(snap, { recursive: true });
    symlinkSync(dir, snap, "junction");
    await expect(removeSnapshot({ config }, "default")).rejects.toThrow("symlink");
    expect(existsSync(config.file)).toBe(true);
  });
  it("preserves an existing snapshot without Docker", async () => {
    const { config, snap } = stored();
    const before = readFileSync(path.join(snap, "snapshot.json"), "utf8");
    await expect(snapshot({ config })).rejects.toThrow("already exists");
    expect(readFileSync(path.join(snap, "snapshot.json"), "utf8")).toBe(before);
    expect(mainComposeModel).not.toHaveBeenCalled();
  });
  it("cleans a failed dump staging directory without publishing it", async () => {
    const { config } = fixture("snapshots: {source: db, engine: postgres}\n");
    vi.mocked(mainComposeModel).mockResolvedValue(model);
    vi.mocked(serviceStates).mockResolvedValue(new Map());
    await expect(snapshot({ config })).rejects.toThrow("must be running");
    const root = path.join(config.slotsDir, "shop", "snapshots");
    expect(existsSync(path.join(root, "default"))).toBe(false);
    if (process.platform !== "win32") expect(statSync(root).mode & 0o777).toBe(0o700);
  });
  it("skips a detected Postgres service that is not running", async () => {
    const { config } = fixture();
    vi.mocked(mainComposeModel).mockResolvedValue(model);
    vi.mocked(serviceStates).mockResolvedValue(new Map());
    vi.mocked(capture).mockResolvedValue("");
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter() as unknown as ReturnType<typeof spawn>;
      Object.assign(child, { stderr: new EventEmitter() });
      process.nextTick(() => (child as unknown as EventEmitter).emit("close", 0));
      return child;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(snapshot({ config })).resolves.toMatchObject({ entries: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipping Postgres service 'db'"));
    const saved = JSON.parse(
      readFileSync(
        path.join(config.slotsDir, "shop", "snapshots", "default", "snapshot.json"),
        "utf8",
      ),
    ) as SnapshotMetadata;
    expect(saved.entries.map((entry) => entry.engine)).toEqual(["volume"]);
  });
  it("reports a Postgres readiness timeout before seeding", async () => {
    const { config } = fixture();
    config.waitTimeoutSeconds = 0;
    vi.mocked(capture).mockRejectedValue(new Error("not ready"));
    await expect(seedFromSnapshot({ config }, 1, ["db"])).rejects.toThrow("did not become ready");
    expect(serviceStates).not.toHaveBeenCalled();
  });
  it("checks readiness before restoring a fresh service", async () => {
    const { config } = stored();
    vi.mocked(capture).mockResolvedValue("accepting connections");
    vi.mocked(serviceStates).mockResolvedValue(new Map([["db", "running"]]));
    await expect(seedFromSnapshot({ config }, 1, ["db"])).rejects.toThrow("data missing");
    expect(capture).toHaveBeenCalledWith("docker", expect.arrayContaining(["exec", "-T", "db"]));
  });
  it("rejects reset before up", async () => {
    const { config } = fixture();
    await expect(reset({ config }, 1)).rejects.toThrow("not been brought up");
  });
  it("rejects missing data before any restore", async () => {
    const { config } = stored();
    vi.mocked(serviceStates).mockResolvedValue(new Map([["db", "running"]]));
    await expect(reset({ config }, 1)).rejects.toThrow("data missing");
  });
  it("rejects a stopped target before a restore", async () => {
    const { config, snap } = stored();
    writeFileSync(path.join(snap, "0.dump"), "dump");
    vi.mocked(serviceStates).mockResolvedValue(new Map());
    await expect(reset({ config }, 1)).rejects.toThrow("must be running");
  });
  it("rejects a corrupted dump before modifying the slot", async () => {
    const { config, snap } = stored();
    writeFileSync(path.join(snap, "0.dump"), "truncated dump");
    vi.mocked(serviceStates).mockResolvedValue(new Map([["db", "running"]]));
    await expect(reset({ config }, 1)).rejects.toThrow("checksum mismatch");
  });
  it("rejects duplicate metadata files", async () => {
    const { config, snap } = stored();
    const data = metadata();
    data.entries.push(data.entries[0]!);
    writeFileSync(path.join(snap, "snapshot.json"), JSON.stringify(data));
    await expect(listSnapshots({ config })).rejects.toThrow("inconsistent snapshot entry");
  });
  it("rejects inconsistent metadata formats", async () => {
    const { config, snap } = stored();
    const data = metadata();
    data.entries[0]!.format = "tar";
    writeFileSync(path.join(snap, "snapshot.json"), JSON.stringify(data));
    await expect(listSnapshots({ config })).rejects.toThrow("inconsistent snapshot entry");
  });
  it("warns and leaves generic data untouched", async () => {
    const { config, snap } = stored();
    writeFileSync(path.join(snap, "1.tar"), "archive");
    vi.mocked(serviceStates).mockResolvedValue(new Map());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(reset({ config }, 1, { services: ["uploads"] })).resolves.toEqual({
      slot: 1,
      snapshot: "default",
      restored: [],
      skipped: ["files"],
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skipping volume"));
    expect(readFileSync(path.join(snap, "1.tar"), "utf8")).toBe("archive");
  });
  it("records restored Postgres services as seeded in slot.json", async () => {
    const { config, snap, root } = stored();
    writeFileSync(path.join(snap, "0.dump"), "dump");
    const stateFile = path.join(root, "1", "slot.json");
    writeFileSync(
      stateFile,
      JSON.stringify({ repos: { api: { branch: "b" } }, seededServices: ["old"] }),
    );
    vi.mocked(serviceStates).mockResolvedValue(new Map([["db", "running"]]));
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter() as unknown as ReturnType<typeof spawn>;
      Object.assign(child, { stderr: new EventEmitter() });
      process.nextTick(() => (child as unknown as EventEmitter).emit("close", 0));
      return child;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(reset({ config }, 1, { services: ["db"] })).resolves.toMatchObject({
      restored: ["db"],
    });

    const state = JSON.parse(readFileSync(stateFile, "utf8")) as {
      seededServices?: string[];
      repos: Record<string, unknown>;
    };
    expect(state.seededServices).toEqual(["old", "db"]);
    expect(state.repos).toEqual({ api: { branch: "b" } });
  });
  it("writes a minimal seed record when slot.json is missing", async () => {
    // without it the next up would treat the restored service as unseeded and drop
    // and recreate a database that already holds post-restore work
    const { config, snap, root } = stored();
    writeFileSync(path.join(snap, "0.dump"), "dump");
    vi.mocked(serviceStates).mockResolvedValue(new Map([["db", "running"]]));
    vi.mocked(spawn).mockImplementation(() => {
      const child = new EventEmitter() as unknown as ReturnType<typeof spawn>;
      Object.assign(child, { stderr: new EventEmitter() });
      process.nextTick(() => (child as unknown as EventEmitter).emit("close", 0));
      return child;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(reset({ config }, 1, { services: ["db"] })).resolves.toMatchObject({
      restored: ["db"],
    });

    const state = JSON.parse(readFileSync(path.join(root, "1", "slot.json"), "utf8")) as {
      repos: Record<string, unknown>;
      seededServices?: string[];
    };
    expect(state.repos).toEqual({});
    expect(state.seededServices).toEqual(["db"]);
  });
});
