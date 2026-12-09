import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSlotFromFolder, locateSlot, showContext, SlotsError } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";

let dockerPs = "";

// Only docker is faked; git and the file system are real.
vi.mock("../src/process.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/process.ts")>();
  return {
    ...original,
    capture: (command: string, args: string[], options?: object) =>
      command === "docker"
        ? args[0] === "version"
          ? Promise.resolve("27.0.0")
          : args[0] === "compose" && args[1] === "version"
            ? Promise.resolve("2.29.1")
            : Promise.resolve(dockerPs)
        : original.capture(command, args, options as never),
  };
});

let dir: string;
let slotsDir: string;

const root = (slot: number) => path.join(slotsDir, "unit", String(slot));

function writeConfig(extra = ""): string {
  const file = path.join(dir, "slots.yaml");
  writeFileSync(
    file,
    `name: unit
slotsDir: ${slotsDir.replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
    env:
      set: { TOKEN: "super-secret-value" }
${extra}`,
  );
  return file;
}

function writeSlot(slot: number, state: object, compose?: object): void {
  mkdirSync(root(slot), { recursive: true });
  writeFileSync(path.join(root(slot), "slot.json"), JSON.stringify(state));
  if (compose) writeFileSync(path.join(root(slot), "compose.json"), JSON.stringify(compose));
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "slots-context-")));
  slotsDir = path.join(dir, "slots");
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  dockerPs = "[]";
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("findSlotFromFolder", () => {
  it("finds the slot from inside a worktree, including subfolders", () => {
    const worktree = path.join(dir, "wt");
    mkdirSync(path.join(worktree, "src"), { recursive: true });
    writeSlot(2, { repos: { api: { worktree } }, config: "/x/slots.yaml" });
    expect(findSlotFromFolder(path.join(worktree, "src"), slotsDir)).toEqual({
      slot: 2,
      config: "/x/slots.yaml",
      root: root(2),
    });
  });

  it("finds the slot from inside a clone folder, with a slot.json that has no config", () => {
    writeSlot(1, { repos: { api: { branch: "b" } } });
    mkdirSync(path.join(root(1), "api", "src"), { recursive: true });
    expect(findSlotFromFolder(path.join(root(1), "api", "src"), slotsDir)).toMatchObject({
      slot: 1,
      config: undefined,
    });
  });

  it("does not match a sibling folder that only shares the path prefix", () => {
    const worktree = path.join(dir, "a", "b");
    mkdirSync(worktree, { recursive: true });
    mkdirSync(path.join(dir, "a", "bc"));
    writeSlot(1, { repos: { api: { worktree } } });
    expect(() => findSlotFromFolder(path.join(dir, "a", "bc"), slotsDir)).toThrow(
      "this folder is not part of a slot; pass a slot number",
    );
  });

  it("fails when there is no slots folder", () => {
    expect(() => findSlotFromFolder(dir, slotsDir)).toThrow(SlotsError);
  });

  it("only looks at the given project", () => {
    writeSlot(1, { repos: { api: { branch: "b" } } });
    expect(() => findSlotFromFolder(root(1), slotsDir, "other")).toThrow(/not part of a slot/);
  });

  it("refuses a folder that belongs to several slots", () => {
    const worktree = path.join(dir, "wt");
    mkdirSync(worktree);
    writeSlot(1, { repos: { api: { worktree } } });
    writeSlot(2, { repos: { api: { worktree } } });
    expect(() => findSlotFromFolder(worktree, slotsDir)).toThrow(/several slots/);
  });

  it("skips a slot whose slot.json is unreadable", () => {
    mkdirSync(root(1), { recursive: true });
    writeFileSync(path.join(root(1), "slot.json"), "{not json");
    expect(() => findSlotFromFolder(root(1), slotsDir)).toThrow(/not part of a slot/);
  });
});

describe("locateSlot", () => {
  it("loads the config saved by up when no --config is given", () => {
    const file = writeConfig();
    const worktree = path.join(dir, "wt");
    mkdirSync(worktree);
    writeSlot(3, { repos: { api: { worktree } }, config: file });
    const found = locateSlot({
      slot: null,
      configFile: undefined,
      cwd: worktree,
      defaultSlotsDir: slotsDir,
    });
    expect(found.slot).toBe(3);
    expect(found.config.file).toBe(file);
  });

  it("asks for --config when slot.json has no saved config", () => {
    writeSlot(1, { repos: { api: { branch: "b" } } });
    expect(() =>
      locateSlot({ slot: null, configFile: undefined, cwd: root(1), defaultSlotsDir: slotsDir }),
    ).toThrow(/pass --config/);
  });

  it("uses the slotsDir and project of an explicit --config", () => {
    const file = writeConfig();
    writeSlot(2, { repos: { api: { branch: "b" } } });
    const found = locateSlot({ slot: null, configFile: file, cwd: root(2), defaultSlotsDir: dir });
    expect(found.slot).toBe(2);
  });

  it("uses the given slot number and --config as is", () => {
    const found = locateSlot({ slot: 2, configFile: writeConfig(), cwd: dir });
    expect(found.slot).toBe(2);
  });
});

describe("showContext", () => {
  const compose = {
    services: {
      web: { ports: [{ published: "8180", target: 80 }] },
      db: { ports: [{ target: 5432 }] },
      job: {},
    },
  };

  function printed(): string[] {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    return lines;
  }

  it("says the slot was never brought up when compose.json is missing", async () => {
    const lines = printed();
    await showContext(loadConfig(writeConfig()), 1);
    expect(lines.join("\n")).toContain("never brought up. Run: slots up 1");
  });

  it("prints repos, service status and addresses, logs and commands without env values", async () => {
    const config = loadConfig(writeConfig("    commands:\n      test: pnpm test\n"));
    writeSlot(1, { repos: { api: { branch: "b" } } }, compose);
    dockerPs = '{"Service":"web","State":"running"}\n{"Service":"db","State":"exited"}\n';
    const lines = printed();

    await showContext(config, 1);

    const out = lines.join("\n");
    expect(out).toContain("slot 1 (unit)");
    expect(out).toContain(`api: clone ${path.join(root(1), "api")} (missing)`);
    expect(out).toContain("web: running");
    expect(out).toContain("host localhost:8180, other containers web:80");
    expect(out).toContain("db: exited");
    expect(out).toContain("host not published, other containers db:5432");
    expect(out).toContain("job: not created");
    expect(out).toContain("logs: docker compose -p unit-slot1 logs -f <service>");
    expect(out).toContain(`api (run in ${path.join(root(1), "api")}):`);
    expect(out).toContain("test: pnpm test");
    expect(out).not.toContain("super-secret-value");
  });

  it("reads the array form of docker compose ps", async () => {
    writeSlot(1, { repos: { api: { branch: "b" } } }, compose);
    dockerPs = '[{"Service":"web","State":"running"}]';
    const lines = printed();
    await showContext(loadConfig(writeConfig()), 1);
    expect(lines.join("\n")).toContain("web: running");
  });

  it("shows the host port Docker assigned to an ephemeral published port", async () => {
    writeSlot(
      1,
      { repos: { api: { branch: "b" } } },
      {
        services: { web: { ports: [{ published: "0", target: 80 }] } },
      },
    );
    dockerPs =
      '{"Service":"web","State":"running","Publishers":[{"URL":"0.0.0.0","TargetPort":80,"PublishedPort":49153,"Protocol":"tcp"}]}';
    const lines = printed();

    await showContext(loadConfig(writeConfig()), 1);

    expect(lines.join("\n")).toContain("host localhost:49153, other containers web:80");
    expect(lines.join("\n")).not.toContain("localhost:0");
  });

  it("reports an ephemeral port with no running binding as not assigned", async () => {
    writeSlot(
      1,
      { repos: { api: { branch: "b" } } },
      {
        services: { web: { ports: [{ published: "0", target: 80 }] } },
      },
    );
    dockerPs = '{"Service":"web","State":"exited"}';
    const lines = printed();

    await showContext(loadConfig(writeConfig()), 1);

    expect(lines.join("\n")).toContain("host not assigned yet, other containers web:80");
  });

  it("rejects a slot outside 1..maxSlots", async () => {
    await expect(showContext(loadConfig(writeConfig()), 9)).rejects.toThrow(/between 1 and 3/);
  });
});
