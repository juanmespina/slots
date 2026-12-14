import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  containsPath,
  lookupFolder,
  registerFolders,
  registeredFolders,
  registryFile,
  unregisterSlot,
} from "../src/registry.ts";

// A temp HOME keeps ~/.slots/registry.json away from the real one.
let home: string;

const slotDir = (name: string) => path.join(home, "slots-outside", name);

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "slots-registry-")));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("registerFolders and lookupFolder", () => {
  const entry = { configFile: "/x/slots.yaml", project: "shop", slot: 2, alias: "fix" };

  it("finds the slot from a folder and its subfolders", async () => {
    const root = slotDir("2");
    mkdirSync(path.join(root, "api", "src"), { recursive: true });
    await registerFolders(entry, [root], home);

    expect(await lookupFolder(root, home)).toEqual(entry);
    expect(await lookupFolder(path.join(root, "api", "src"), home)).toEqual(entry);
  });

  it("finds a worktree folder outside the slot root", async () => {
    const root = slotDir("2");
    const worktree = path.join(home, "wt-api");
    mkdirSync(root, { recursive: true });
    mkdirSync(worktree, { recursive: true });
    await registerFolders(entry, [root, worktree], home);

    expect(await lookupFolder(worktree, home)).toEqual(entry);
  });

  it("returns null for a folder no slot recorded", async () => {
    mkdirSync(slotDir("2"), { recursive: true });
    await registerFolders(entry, [slotDir("2")], home);
    expect(await lookupFolder(home, home)).toBeNull();
  });

  it("writes valid JSON that prunes itself when the folder vanishes", async () => {
    const root = slotDir("2");
    mkdirSync(root, { recursive: true });
    await registerFolders(entry, [root], home);
    expect(JSON.parse(readFileSync(registryFile(home), "utf8"))).toMatchObject({
      [realpathSync.native(root)]: [entry],
    });

    rmSync(root, { recursive: true });
    expect(await lookupFolder(root, home)).toBeNull();
    expect((await registeredFolders(home)).size).toBe(0);
  });

  it("rejects a worktree shared by two slots until one of them is removed", async () => {
    const root1 = slotDir("1");
    const root2 = slotDir("2");
    const shared = path.join(home, "shared-api");
    mkdirSync(root1, { recursive: true });
    mkdirSync(root2, { recursive: true });
    mkdirSync(shared, { recursive: true });
    const first = { configFile: "/x/slots.yaml", project: "shop-slot1", slot: 1, alias: "task-a" };
    const second = { configFile: "/x/slots.yaml", project: "shop-slot2", slot: 2, alias: "task-b" };
    await registerFolders(first, [root1, shared], home);
    await registerFolders(second, [root2, shared], home);

    await expect(lookupFolder(shared, home)).rejects.toThrow(/several slots/);
    expect(await lookupFolder(root1, home)).toEqual(first);
    expect(await lookupFolder(root2, home)).toEqual(second);

    await unregisterSlot(second.project, second.slot, home);
    expect(await lookupFolder(shared, home)).toEqual(first);

    await registerFolders(second, [root2, shared], home);
    await unregisterSlot(first.project, first.slot, home);
    expect(await lookupFolder(shared, home)).toEqual(second);
  });

  it("still reads legacy single-entry registry files", async () => {
    const root = slotDir("2");
    mkdirSync(root, { recursive: true });
    mkdirSync(path.dirname(registryFile(home)), { recursive: true });
    writeFileSync(registryFile(home), JSON.stringify({ [realpathSync.native(root)]: entry }));
    expect(await lookupFolder(root, home)).toEqual(entry);
  });

  it("does not match a sibling that only shares the path prefix", async () => {
    const root = slotDir("ab");
    mkdirSync(root, { recursive: true });
    mkdirSync(slotDir("abc"), { recursive: true });
    await registerFolders(entry, [root], home);
    expect(await lookupFolder(slotDir("abc"), home)).toBeNull();
  });

  it("treats a corrupt registry file as empty instead of failing", async () => {
    mkdirSync(path.dirname(registryFile(home)), { recursive: true });
    writeFileSync(registryFile(home), "{not json");
    expect(await lookupFolder(home, home)).toBeNull();
  });
});

describe("unregisterSlot", () => {
  it("drops only the entries of that project and slot", async () => {
    const two = slotDir("2");
    const three = slotDir("3");
    mkdirSync(two, { recursive: true });
    mkdirSync(three, { recursive: true });
    await registerFolders({ configFile: "/x", project: "shop", slot: 2 }, [two], home);
    await registerFolders({ configFile: "/x", project: "shop", slot: 3 }, [three], home);

    await unregisterSlot("shop", 2, home);

    expect(await lookupFolder(two, home)).toBeNull();
    expect(await lookupFolder(three, home)).toMatchObject({ slot: 3 });
  });
});

describe("the registry lock", () => {
  const lockFile = () => path.join(home, ".slots", "registry.lock");
  const entry = { configFile: "/x/slots.yaml", project: "shop", slot: 2 };

  it("serializes concurrent writers without corrupting the registry", async () => {
    // each contender registers a different folder; losers report "busy", winners land
    // in a registry file that stays valid JSON either way
    const dirs = ["a", "b", "c"].map((name) => {
      const dir = slotDir(name);
      mkdirSync(dir, { recursive: true });
      return dir;
    });
    const results = await Promise.allSettled(
      dirs.map((dir) => registerFolders(entry, [dir], home)),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject({ code: "busy" });
        expect(String(result.reason)).toContain("the slots registry is busy");
      }
    }
    const registry = await registeredFolders(home);
    for (const dir of dirs) {
      if (registry.has(realpathSync.native(dir))) {
        expect(registry.get(realpathSync.native(dir))).toEqual([entry]);
      }
    }
    expect(existsSync(lockFile())).toBe(false);
  });

  it("takes over a lock whose recorded owner no longer exists", async () => {
    const dead = Number(
      execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim(),
    );
    mkdirSync(path.dirname(lockFile()), { recursive: true });
    writeFileSync(lockFile(), String(dead));
    const dir = slotDir("2");
    mkdirSync(dir, { recursive: true });

    await registerFolders(entry, [dir], home);

    expect(await lookupFolder(dir, home)).toMatchObject({ project: "shop" });
    expect(existsSync(lockFile())).toBe(false);
  });

  it("fails busy while a live process holds the lock, and never removes that lock", async () => {
    // a real foreign process: its pid must not equal this test's pid
    mkdirSync(path.dirname(lockFile()), { recursive: true });
    const child = spawn(
      process.execPath,
      [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(lockFile())}, String(process.pid)); setInterval(() => {}, 30000)`,
      ],
      { stdio: "ignore" },
    );
    try {
      for (const deadline = Date.now() + 5_000; !existsSync(lockFile());) {
        if (Date.now() >= deadline) throw new Error("child did not take the lock");
        await sleep(20);
      }
      const dir = slotDir("2");
      mkdirSync(dir, { recursive: true });

      await expect(registerFolders(entry, [dir], home)).rejects.toThrow(
        `the slots registry is busy: another slots command (pid ${child.pid}) is updating it`,
      );
      // a non-owner leaves the active lock file untouched
      expect(readFileSync(lockFile(), "utf8")).toBe(String(child.pid));
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("retires a leftover lock directory from before the file lock", async () => {
    mkdirSync(lockFile(), { recursive: true });
    writeFileSync(path.join(lockFile(), "pid"), "not a pid");
    const dir = slotDir("2");
    mkdirSync(dir, { recursive: true });

    await registerFolders(entry, [dir], home);

    expect(await lookupFolder(dir, home)).toMatchObject({ project: "shop" });
    // the directory was retired and the file lock released
    expect(existsSync(lockFile())).toBe(false);
  });

  it("honors a leftover lock directory whose recorded owner still runs", async () => {
    mkdirSync(lockFile(), { recursive: true });
    writeFileSync(path.join(lockFile(), "pid"), String(process.pid));

    await expect(registerFolders(entry, [slotDir("2")], home)).rejects.toThrow(/busy/);
    expect(statSync(lockFile()).isDirectory()).toBe(true);
  });
});

describe("containsPath", () => {
  it("compares whole segments and resolves what exists", () => {
    const parent = slotDir("a");
    mkdirSync(parent, { recursive: true });
    expect(containsPath(parent, parent)).toBe(true);
    expect(containsPath(parent, path.join(parent, "x"))).toBe(true);
    expect(containsPath(parent, slotDir("ab"))).toBe(false);
    expect(containsPath(parent, home)).toBe(false);
  });
});
