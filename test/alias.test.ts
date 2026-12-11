import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  aliasForBranch,
  aliasesInUse,
  assertAlias,
  isSlotNumber,
  lowestFreeSlot,
  slotForAlias,
} from "../src/alias.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { SlotsError } from "../src/errors.ts";

let dir: string;
let slotsDir: string;

function config(maxSlots?: number): Config {
  const file = path.join(dir, "slots.yaml");
  writeFileSync(
    file,
    `name: unit
slotsDir: ${slotsDir.replaceAll("\\", "/")}
${maxSlots === undefined ? "" : `maxSlots: ${maxSlots}\n`}repos:
  - name: api
    path: ./api
`,
  );
  return loadConfig(file);
}

const slotRoot = (slot: number) => path.join(slotsDir, "unit", String(slot));

function writeSlot(slot: number, state: object): void {
  mkdirSync(slotRoot(slot), { recursive: true });
  writeFileSync(path.join(slotRoot(slot), "slot.json"), JSON.stringify(state));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-alias-"));
  slotsDir = path.join(dir, "slots");
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("assertAlias", () => {
  it.each(["fix-login", "TASK_2", "a.b", "a"] as const)("accepts '%s'", (alias) => {
    expect(assertAlias(alias)).toBe(alias);
  });

  it.each(["1", "0123"] as const)("rejects the all-digit '%s' as a slot number", (alias) => {
    expect(() => assertAlias(alias)).toThrow(SlotsError);
    expect(() => assertAlias(alias)).toThrow("slot number, not an alias");
  });

  it.each(["", "has space", "-lead", "a/b", "a:b", "x".repeat(65)] as const)(
    "rejects the malformed '%s'",
    (alias) => {
      expect(() => assertAlias(alias)).toThrow(/not a valid alias/);
    },
  );

  it("marks the error as a usage error", () => {
    try {
      assertAlias("1");
      expect.unreachable();
    } catch (error) {
      expect((error as SlotsError).code).toBe("usage");
    }
  });
});

describe("aliasForBranch", () => {
  it("takes the leaf of a feature branch", () => {
    expect(aliasForBranch("feature/login-form")).toBe("login-form");
    expect(aliasForBranch("main")).toBe("main");
  });

  it("folds characters the alias pattern rejects", () => {
    expect(aliasForBranch("fix login now")).toBe("fix-login-now");
  });

  it("rejects a branch that leaves no usable name", () => {
    expect(() => aliasForBranch("!!!")).toThrow(SlotsError);
  });
});

describe("isSlotNumber", () => {
  it("sees only all-digit arguments as numbers", () => {
    expect(isSlotNumber("12")).toBe(true);
    expect(isSlotNumber("12a")).toBe(false);
    expect(isSlotNumber("")).toBe(false);
  });
});

describe("lowestFreeSlot", () => {
  it("returns 1 when no slot exists", () => {
    expect(lowestFreeSlot(config())).toBe(1);
  });

  it("returns the lowest number without a slot folder", () => {
    writeSlot(1, { repos: {} });
    writeSlot(2, { repos: {} });
    writeSlot(4, { repos: {} });
    expect(lowestFreeSlot(config(5))).toBe(3);
  });

  it("fails when every slot is taken", () => {
    writeSlot(1, { repos: {} });
    writeSlot(2, { repos: {} });
    expect(() => lowestFreeSlot(config(2))).toThrow(/all 2 slots are taken/);
  });
});

describe("alias lookup", () => {
  it("maps aliases recorded in slot.json to their slot", () => {
    writeSlot(1, { repos: { api: { branch: "b" } }, alias: "fix-login" });
    writeSlot(2, { repos: { api: { branch: "c" } } });
    expect(aliasesInUse(config())).toEqual(new Map([["fix-login", [1]]]));
    expect(slotForAlias(config(), "fix-login")).toBe(1);
    expect(slotForAlias(config(), "other")).toBeUndefined();
  });

  it("refuses to guess when several slots share an alias", () => {
    writeSlot(1, { repos: {}, alias: "dup" });
    writeSlot(2, { repos: {}, alias: "dup" });
    expect(aliasesInUse(config())).toEqual(new Map([["dup", [1, 2]]]));
    expect(() => slotForAlias(config(), "dup")).toThrow(/multiple slots \(1, 2\)/);
  });

  it("skips a slot whose slot.json is unreadable", () => {
    mkdirSync(slotRoot(1), { recursive: true });
    writeFileSync(path.join(slotRoot(1), "slot.json"), "{broken");
    writeSlot(2, { repos: {}, alias: "ok" });
    expect(slotForAlias(config(), "ok")).toBe(2);
  });
});
