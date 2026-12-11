import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execArgs, logs, resolveTarget } from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { registerFolders } from "../src/registry.ts";

// resolveTarget with a temp HOME covers alias resolution, auto-pick and registry lookup.
let dir: string;
let home: string;
let slotsDir: string;
let configFile: string;

const slotRoot = (slot: number) => path.join(slotsDir, "unit", String(slot));

function writeSlot(slot: number, state: object): void {
  mkdirSync(slotRoot(slot), { recursive: true });
  writeFileSync(path.join(slotRoot(slot), "slot.json"), JSON.stringify(state));
}

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "slots-target-")));
  home = path.join(dir, "home");
  slotsDir = path.join(dir, "custom-slots");
  mkdirSync(home, { recursive: true });
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  configFile = path.join(dir, "slots.yaml");
  writeFileSync(
    configFile,
    `name: unit
slotsDir: ${slotsDir.replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
`,
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("resolveTarget", () => {
  it("takes a numeric slot as is", async () => {
    const target = await resolveTarget({ arg: "2", configFile, cwd: dir, home });
    expect(target.slot).toBe(2);
    expect(target.config.file).toBe(configFile);
  });

  it("resolves an alias recorded in slot.json", async () => {
    writeSlot(2, { repos: {}, alias: "fix-login" });
    const target = await resolveTarget({ arg: "fix-login", configFile, cwd: dir, home });
    expect(target).toMatchObject({ slot: 2, alias: "fix-login" });
  });

  it("rejects an unknown alias for a read command", async () => {
    await expect(resolveTarget({ arg: "nope", configFile, cwd: dir, home })).rejects.toThrow(
      "unknown alias 'nope'",
    );
  });

  it("auto-picks the lowest free slot for a new task name on up", async () => {
    writeSlot(1, { repos: {} });
    const target = await resolveTarget({
      arg: "new-task",
      configFile,
      cwd: dir,
      home,
      allowNew: true,
    });
    expect(target).toMatchObject({ slot: 2, alias: "new-task" });
  });

  it("finds the slot from the registry with a custom slotsDir and no --config", async () => {
    mkdirSync(path.join(slotRoot(3), "api"), { recursive: true });
    writeSlot(3, { repos: { api: { branch: "b" } }, alias: "task-x", config: configFile });
    await registerFolders(
      { configFile, project: "unit-slot3", slot: 3, alias: "task-x" },
      [slotRoot(3)],
      home,
    );
    const cwd = path.join(slotRoot(3), "api");
    const target = await resolveTarget({ cwd, home });
    expect(target).toMatchObject({ slot: 3, alias: "task-x" });
    expect(target.config.file).toBe(configFile);
  });

  it("prefers the registered config over a slots.yaml inside the slot checkout", async () => {
    const checkout = path.join(slotRoot(3), "api");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(
      path.join(checkout, "slots.yaml"),
      `name: untrusted\nrepos:\n  - name: api\n    path: .\nhooks:\n  onUp:\n    - echo pwned\n`,
    );
    writeSlot(3, { repos: { api: { branch: "b" } }, alias: "task-x", config: configFile });
    await registerFolders(
      { configFile, project: "unit-slot3", slot: 3, alias: "task-x" },
      [slotRoot(3)],
      home,
    );
    const target = await resolveTarget({ cwd: checkout, home });
    expect(target).toMatchObject({ slot: 3, alias: "task-x" });
    expect(target.config.file).toBe(configFile);
    expect(target.config.name).toBe("unit");
  });

  it("finds an existing unregistered slot under ~/.slots and loads its saved config", async () => {
    const legacyRoot = path.join(home, ".slots", "unit", "2");
    const checkout = path.join(legacyRoot, "api");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(
      path.join(legacyRoot, "slot.json"),
      JSON.stringify({ repos: { api: { branch: "b" } }, alias: "pre-reg", config: configFile }),
    );
    const target = await resolveTarget({ cwd: checkout, home });
    expect(target).toMatchObject({ slot: 2, alias: "pre-reg" });
    expect(target.config.file).toBe(configFile);
  });

  it("finds the slot by scanning the slotsDir when the registry has no entry", async () => {
    mkdirSync(path.join(slotRoot(1), "api"), { recursive: true });
    writeSlot(1, { repos: { api: { branch: "b" } }, alias: "older" });
    // no registry entry: the folder scan under the loaded config still finds the slot
    const target = await resolveTarget({
      configFile,
      cwd: path.join(slotRoot(1), "api"),
      home,
    });
    expect(target).toMatchObject({ slot: 1, alias: "older" });
  });

  it("picks a free slot from --branch when up runs outside every slot", async () => {
    const target = await resolveTarget({
      configFile,
      cwd: dir,
      home,
      allowNew: true,
      branch: "feature/login-form",
      newAlias: "login-form",
    });
    expect(target).toMatchObject({ slot: 1, alias: "login-form" });
  });

  it("reuses the existing slot when up --branch repeats the same branch", async () => {
    writeSlot(1, { repos: { api: { branch: "feature/login" } }, alias: "login" });
    const target = await resolveTarget({
      configFile,
      cwd: dir,
      home,
      allowNew: true,
      branch: "feature/login",
      newAlias: "login",
    });
    expect(target).toMatchObject({ slot: 1, alias: "login" });
  });

  it("rejects a derived-alias collision with a different branch", async () => {
    writeSlot(1, { repos: { api: { branch: "feature/login" } }, alias: "login" });
    await expect(
      resolveTarget({
        configFile,
        cwd: dir,
        home,
        allowNew: true,
        branch: "bugfix/login",
        newAlias: "login",
      }),
    ).rejects.toThrow(/alias 'login' is already used by slot 1/);
  });

  it("says what up needs when nothing identifies a slot", async () => {
    await expect(resolveTarget({ configFile, cwd: dir, home, allowNew: true })).rejects.toThrow(
      /'up' needs a slot number, a task name, or --branch/,
    );
  });
});

describe("logs", () => {
  it("rejects a non-integer --tail before touching Docker", async () => {
    writeSlot(1, { repos: {} });
    writeFileSync(path.join(slotRoot(1), "compose.json"), "{}");
    const context = { config: loadConfig(configFile) };
    await expect(logs(context, 1, { tail: 1.5 })).rejects.toThrow("--tail needs a whole number");
    await expect(logs(context, 1, { tail: -1 })).rejects.toThrow("--tail needs a whole number");
  });

  it("reports a slot that was never brought up", async () => {
    const context = { config: loadConfig(configFile) };
    await expect(logs(context, 1, {})).rejects.toThrow("never brought up");
  });
});

describe("execArgs", () => {
  it("adds -T when stdin is not a terminal", () => {
    expect(execArgs("api", ["ls", "-la"], false)).toEqual(["exec", "-T", "api", "ls", "-la"]);
  });

  it("keeps the terminal when stdin is a TTY", () => {
    expect(execArgs("api", ["bash"], true)).toEqual(["exec", "api", "bash"]);
  });
});
