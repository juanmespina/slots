import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkoutBranch,
  cloneRepo,
  readHeadBranch,
  isDirty,
  removeClone,
  unpushedCommits,
} from "../src/repos.ts";

// Git on a OneDrive folder under load is slow enough to pass the default 10 s hook and 30 s test limits.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const identity = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...identity },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commit(cwd: string, file: string, message: string): string {
  writeFileSync(path.join(cwd, file), message);
  git(cwd, "add", file);
  git(cwd, "commit", "-m", message);
  return git(cwd, "rev-parse", "HEAD");
}

let root: string;
let remote: string;
let main: string;
let slotDir: string;
let originDevelop: string;
let localOnly: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "slots-repos-"));
  remote = path.join(root, "remote.git");
  main = path.join(root, "main");
  slotDir = path.join(root, "slot");

  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "init", "-b", "main", main);
  commit(main, "a.txt", "initial");
  git(main, "checkout", "-b", "develop");
  originDevelop = commit(main, "b.txt", "on develop");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "origin", "main", "develop");
  localOnly = commit(main, "c.txt", "local-only commit on develop");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("cloneRepo", () => {
  it("points origin at the real remote, not at the main checkout", async () => {
    await cloneRepo(main, slotDir);
    expect(git(slotDir, "remote", "get-url", "origin")).toBe(
      git(main, "remote", "get-url", "origin"),
    );
  });

  it("mirrors the named remote-tracking refs of the main checkout and drops local branches", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    expect(git(slotDir, "rev-parse", "origin/develop")).toBe(originDevelop);
    expect(git(slotDir, "for-each-ref", "refs/heads")).toBe("");
    expect(await readHeadBranch(slotDir)).toBeNull();
  });

  // a real repo can hold files like 'AP:name.json' that NTFS cannot check out; the source
  // checkout has core.protectNTFS=false and marks them skip-worktree. A clone must copy
  // both or its checkout fails with 'invalid path'.
  it("keeps skip-worktree paths and core.protectNTFS of the source checkout", async () => {
    const blob = git(main, "hash-object", "-w", "--stdin");
    git(main, "config", "core.protectNTFS", "false");
    git(main, "update-index", "--add", "--cacheinfo", `100644,${blob},dir/AP:name.json`);
    git(main, "commit", "-m", "ntfs-illegal path");
    git(main, "update-index", "--skip-worktree", "--", "dir/AP:name.json");

    await cloneRepo(main, slotDir);

    expect(existsSync(path.join(slotDir, "a.txt"))).toBe(true);
    expect(existsSync(path.join(slotDir, "dir", "AP:name.json"))).toBe(false);
    expect(git(slotDir, "config", "--get", "core.protectNTFS")).toBe("false");
    expect(git(slotDir, "status", "--porcelain")).toBe("");
  });

  it("does not mirror remote branches it was not asked for", async () => {
    // remote branches that differ only by case cannot be materialized on Windows;
    // mirroring only what the slot needs avoids copying them
    git(main, "push", "origin", "develop:refs/heads/feature/extra");
    await cloneRepo(main, slotDir, ["develop"]);
    const mirrored = git(slotDir, "for-each-ref", "--format=%(refname)", "refs/remotes/origin");
    expect(mirrored).toContain("refs/remotes/origin/develop");
    expect(mirrored).not.toContain("feature/extra");
  });

  it("keeps the main checkout as origin when it has no remote of its own", async () => {
    git(main, "remote", "remove", "origin");
    await cloneRepo(main, slotDir);
    expect(git(slotDir, "remote", "get-url", "origin")).toBe(main);
    expect(git(slotDir, "rev-parse", "origin/develop")).toBe(localOnly);
  });
});

describe("host git in a clone a container could write to", () => {
  it("does not run hooks or an fsmonitor command planted in the clone", async () => {
    await cloneRepo(main, slotDir);
    const hookMarker = path.join(root, "hook-ran");
    const monitorMarker = path.join(root, "fsmonitor-ran");
    const hook = path.join(slotDir, ".git", "hooks", "post-checkout");
    writeFileSync(hook, `#!/bin/sh\necho x > "${hookMarker.replaceAll("\\", "/")}"\n`, {
      mode: 0o755,
    });
    git(
      slotDir,
      "config",
      "core.fsmonitor",
      `echo x > "${monitorMarker.replaceAll("\\", "/")}"; exit 1`,
    );

    await checkoutBranch(slotDir, main, "feature/x", "develop");

    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(monitorMarker)).toBe(false);
  });
});

describe("cloneRepo on an empty source repo", () => {
  it("clones a repo whose HEAD is unborn", async () => {
    const empty = path.join(root, "empty");
    git(root, "init", "-b", "main", empty);
    await cloneRepo(empty, slotDir);
    expect(existsSync(path.join(slotDir, ".git"))).toBe(true);
  });
});

describe("checkoutBranch", () => {
  it("creates a missing branch from origin/branchFrom", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    const result = await checkoutBranch(slotDir, main, "feature/x", "develop");

    expect(result).toBe("created");
    expect(await readHeadBranch(slotDir)).toBe("feature/x");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(originDevelop);
  });

  it("creates from the main checkout's branch when it has no remote of its own", async () => {
    git(main, "remote", "remove", "origin");
    await cloneRepo(main, slotDir);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(localOnly);
    expect(await unpushedCommits(slotDir)).toEqual([]);
  });

  it("falls back to the local branchFrom when origin does not have it", async () => {
    git(main, "branch", "local-only", "develop");
    await cloneRepo(main, slotDir);
    await checkoutBranch(slotDir, main, "feature/x", "local-only");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(localOnly);
  });

  it("reuses a branch that already exists locally and keeps its commits", async () => {
    await cloneRepo(main, slotDir);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    const work = commit(slotDir, "work.txt", "slot work");
    git(slotDir, "checkout", "--detach");

    const result = await checkoutBranch(slotDir, main, "feature/x", "develop");

    expect(result).toBe("reused");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(work);
  });

  it("reuses a branch that exists only on origin", async () => {
    git(main, "branch", "feature/remote", "develop");
    git(main, "push", "origin", "feature/remote");
    await cloneRepo(main, slotDir, ["feature/remote"]);

    const result = await checkoutBranch(slotDir, main, "feature/remote", "develop");

    expect(result).toBe("reused");
    expect(await readHeadBranch(slotDir)).toBe("feature/remote");
  });

  it("fetches the branch commit when an old clone does not have the object", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    git(main, "checkout", "-b", "feature/x");
    const head = commit(main, "d.txt", "new work after the clone");

    const result = await checkoutBranch(slotDir, main, "feature/x", "develop");

    expect(result).toBe("reused");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(head);
    expect(await readHeadBranch(slotDir)).toBe("feature/x");
  });

  it("leaves an existing __slots-fetch branch alone when fetching a missing commit", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    git(slotDir, "checkout", "-b", "__slots-fetch", "origin/develop");
    const work = commit(slotDir, "work.txt", "unpushed slot work");
    git(slotDir, "checkout", "--detach");
    git(main, "checkout", "-b", "feature/x");
    const head = commit(main, "d.txt", "new work after the clone");

    await checkoutBranch(slotDir, main, "feature/x", "develop");

    expect(git(slotDir, "rev-parse", "HEAD")).toBe(head);
    expect(git(slotDir, "rev-parse", "refs/heads/__slots-fetch")).toBe(work);
  });

  it("fails clearly when branchFrom does not exist", async () => {
    await cloneRepo(main, slotDir);
    await expect(checkoutBranch(slotDir, main, "feature/x", "nope")).rejects.toThrow(
      /branchFrom 'nope' not found/,
    );
  });
});

describe("isDirty", () => {
  it("is false for a clean clone and true for untracked or modified files", async () => {
    await cloneRepo(main, slotDir);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    expect(await isDirty(slotDir)).toBe(false);

    writeFileSync(path.join(slotDir, "new.txt"), "x");
    expect(await isDirty(slotDir)).toBe(true);

    rmSync(path.join(slotDir, "new.txt"));
    writeFileSync(path.join(slotDir, "a.txt"), "changed");
    expect(await isDirty(slotDir)).toBe(true);
  });
});

describe("unpushedCommits", () => {
  it("is empty for a new branch without commits, even if main has unpushed work", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    expect(await unpushedCommits(slotDir)).toEqual([]);
  });

  it("lists commits of a branch that has no upstream", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    commit(slotDir, "work.txt", "slot work");
    const unpushed = await unpushedCommits(slotDir);
    expect(unpushed).toHaveLength(1);
    expect(unpushed[0]).toContain("slot work");
  });

  it("is empty again after pushing", async () => {
    await cloneRepo(main, slotDir);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    commit(slotDir, "work.txt", "slot work");
    git(slotDir, "push", "origin", "feature/x");
    expect(await unpushedCommits(slotDir)).toEqual([]);
  });

  it("counts a commit made on a detached HEAD", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    git(slotDir, "checkout", "--detach", "HEAD");
    commit(slotDir, "work.txt", "detached work");
    expect(await unpushedCommits(slotDir)).toHaveLength(1);
  });
});

describe("removeClone", () => {
  it("deletes a clone including read-only git objects", async () => {
    await cloneRepo(main, slotDir);
    await removeClone(slotDir);
    expect(existsSync(slotDir)).toBe(false);
  });

  it("does nothing when the folder does not exist", async () => {
    await expect(removeClone(path.join(root, "missing"))).resolves.toBeUndefined();
  });
});

describe("clone isolation and branch reuse", () => {
  it("copies objects instead of hardlinking them to the main checkout", async () => {
    await cloneRepo(main, slotDir);
    const objects = path.join(slotDir, ".git", "objects");
    const files = readdirSync(objects, { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(statSync(path.join(file.parentPath, file.name)).nlink).toBe(1);
    }
  });

  it("copies the effective core.autocrlf so containers see the same line endings", async () => {
    git(main, "config", "core.autocrlf", "true");
    await cloneRepo(main, slotDir);
    expect(git(slotDir, "config", "--local", "--get", "core.autocrlf")).toBe("true");
  });

  it("leaves no partial folder behind", async () => {
    await cloneRepo(main, slotDir);
    expect(existsSync(`${slotDir}.partial`)).toBe(false);
  });

  it("starts from scratch when an earlier clone attempt left a partial folder", async () => {
    mkdirSync(`${slotDir}.partial`);
    writeFileSync(path.join(`${slotDir}.partial`, "junk"), "x");
    await cloneRepo(main, slotDir);
    expect(existsSync(path.join(slotDir, "junk"))).toBe(false);
    expect(existsSync(path.join(slotDir, ".git"))).toBe(true);
  });

  it("reuses a branch that only exists locally in the main checkout", async () => {
    git(main, "checkout", "-b", "feature/local");
    const work = commit(main, "l.txt", "local branch work");
    git(main, "checkout", "develop");
    await cloneRepo(main, slotDir);

    const result = await checkoutBranch(slotDir, main, "feature/local", "develop");

    expect(result).toBe("reused");
    expect(git(slotDir, "rev-parse", "HEAD")).toBe(work);
  });

  it("counts only commits that no remote-tracking ref contains", async () => {
    await cloneRepo(main, slotDir, ["develop"]);
    await checkoutBranch(slotDir, main, "feature/x", "develop");
    commit(slotDir, "work.txt", "slot work");
    expect(await unpushedCommits(slotDir)).toHaveLength(1);

    git(slotDir, "update-ref", "refs/remotes/origin/feature/x", "refs/heads/feature/x");
    expect(await unpushedCommits(slotDir)).toEqual([]);

    commit(slotDir, "more.txt", "more slot work");
    expect(await unpushedCommits(slotDir)).toHaveLength(1);
  });
});

describe("readHeadBranch", () => {
  it("returns the branch HEAD points at and null when detached", async () => {
    await cloneRepo(main, slotDir);
    expect(await readHeadBranch(slotDir)).toBeNull();
    await checkoutBranch(slotDir, main, "feature/a/b", "develop");
    expect(await readHeadBranch(slotDir)).toBe("feature/a/b");
  });
});
