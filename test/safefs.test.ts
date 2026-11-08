import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertNoSymlinks, UnsafePathError } from "../src/safefs.ts";

let root: string;
let clone: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "slots-safefs-"));
  clone = path.join(root, "clone");
  mkdirSync(clone);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const linkDir = (target: string, link: string) =>
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

describe("assertNoSymlinks", () => {
  it("accepts regular files, regular folders and paths that do not exist yet", () => {
    mkdirSync(path.join(clone, "a"));
    writeFileSync(path.join(clone, "a", "f.txt"), "x");
    expect(() => assertNoSymlinks(clone, path.join(clone, "a", "f.txt"))).not.toThrow();
    expect(() => assertNoSymlinks(clone, path.join(clone, "a", "new", "deep.txt"))).not.toThrow();
  });

  it("rejects a linked folder anywhere in the path", () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    mkdirSync(path.join(clone, "a"));
    linkDir(outside, path.join(clone, "a", "b"));

    expect(() => assertNoSymlinks(clone, path.join(clone, "a", "b", "f.txt"))).toThrow(/symlink/);
    expect(() => assertNoSymlinks(clone, path.join(clone, "a", "b"))).toThrow(UnsafePathError);
  });

  it.skipIf(process.platform === "win32")("rejects a linked final file", () => {
    const target = path.join(root, "outside.txt");
    writeFileSync(target, "x");
    symlinkSync(target, path.join(clone, "f.txt"), "file");
    expect(() => assertNoSymlinks(clone, path.join(clone, "f.txt"))).toThrow(/symlink/);
  });

  it("rejects a dangling link", () => {
    linkDir(path.join(root, "does-not-exist"), path.join(clone, "gone"));
    expect(() => assertNoSymlinks(clone, path.join(clone, "gone", "f.txt"))).toThrow(/symlink/);
  });

  it("rejects targets outside the root", () => {
    expect(() => assertNoSymlinks(clone, path.join(root, "other"))).toThrow(UnsafePathError);
    expect(() => assertNoSymlinks(clone, clone)).toThrow(UnsafePathError);
  });
});
