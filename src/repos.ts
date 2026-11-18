import { rename, rm } from "node:fs/promises";
import { capture } from "./process.ts";

// A container can write to the clone's .git, so hooks and fsmonitor set there must not run on the
// host. Git for Windows maps /dev/null to NUL, so one value works everywhere.
const hostGit = (cwd: string, ...args: string[]) =>
  capture("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
  });

export async function hostGitOrNull(cwd: string, ...args: string[]): Promise<string | null> {
  try {
    return (await hostGit(cwd, ...args)).trim();
  } catch {
    return null;
  }
}

async function refExists(dir: string, ref: string): Promise<boolean> {
  try {
    await hostGit(dir, "rev-parse", "--verify", "--quiet", ref);
    return true;
  } catch {
    return false;
  }
}

/**
 * Clones the main checkout into a new folder. Objects are copied, not hardlinked, so a
 * container cannot overwrite object files shared with the main checkout. When the main
 * checkout has an `origin`, the clone gets the same URL and `origin/*` refs (its view
 * of the real remote); otherwise `origin` stays the main checkout itself. Local
 * branches of the main checkout are not kept (HEAD is left detached), so only slot work
 * counts as unpushed. Only the remote branches in `mirror` are copied: copying all of
 * `origin/*` fails on Windows when two names differ only by case, and can take a while
 * on a big repository. The clone is built next to `dest` and renamed, so a failure
 * never leaves a half-configured clone behind.
 */
export async function cloneRepo(
  source: string,
  dest: string,
  mirror: string[] = [],
): Promise<void> {
  const partial = `${dest}.partial`;
  await removeClone(partial);
  // --no-checkout: checkouts that keep NTFS-illegal names (':' in paths) mark them
  // skip-worktree; the flags and the protectNTFS setting are copied before checking out
  await capture("git", ["clone", "--local", "--no-hardlinks", "--no-checkout", source, partial]);

  const skipped = (await hostGitOrNull(source, "ls-files", "-v", "-z")) ?? "";
  const skipPaths = skipped
    .split("\0")
    .filter((entry) => entry.startsWith("S "))
    .map((entry) => entry.slice(2))
    .filter(Boolean);
  const protect = await hostGitOrNull(source, "config", "--get", "core.protectNTFS");
  if (protect !== null || skipPaths.length > 0) {
    await hostGit(partial, "config", "core.protectNTFS", protect ?? "false");
  }
  // --no-checkout left the index empty; read-tree fills it without touching the worktree,
  // so the skip-worktree marks can go in before the checkout writes any file
  await hostGit(partial, "read-tree", "HEAD");
  if (skipPaths.length > 0) {
    await hostGit(partial, "update-index", "--skip-worktree", "--", ...skipPaths);
  }
  await hostGit(partial, "checkout", "-f", "HEAD");

  const initial = await hostGitOrNull(partial, "symbolic-ref", "--short", "--quiet", "HEAD");
  if (initial) {
    await hostGit(partial, "checkout", "--detach");
    await hostGit(partial, "branch", "-D", initial);
  }

  // the clone's files were written with the main checkout's line-ending rules; the clone must
  // apply the same rules or git sees every file as modified
  const autocrlf = await hostGitOrNull(source, "config", "--get", "core.autocrlf");
  if (autocrlf) await hostGit(partial, "config", "core.autocrlf", autocrlf);

  const originUrl = await hostGitOrNull(source, "remote", "get-url", "origin");
  if (originUrl) {
    const stale = (
      await hostGit(partial, "for-each-ref", "--format=%(refname)", "refs/remotes/origin")
    )
      .split("\n")
      .filter(Boolean);
    for (const ref of stale) await hostGit(partial, "update-ref", "-d", ref);
    await hostGit(partial, "remote", "set-url", "origin", originUrl);
    for (const branch of new Set(mirror)) {
      const ref = `refs/remotes/origin/${branch}`;
      try {
        await hostGit(partial, "fetch", "--no-tags", source, `+${ref}:${ref}`);
      } catch (error) {
        if (!(error instanceof Error) || !/couldn't find remote ref/.test(error.message)) {
          throw error;
        }
        // the main checkout has no such remote-tracking ref: the branch is created later
      }
    }
  }
  await rename(partial, dest);
}

/**
 * Checks out `branch`, reusing it when it exists in the clone, on origin or as a local
 * branch of the main checkout, and creating it from `branchFrom` otherwise.
 */
export async function checkoutBranch(
  dir: string,
  source: string,
  branch: string,
  branchFrom: string,
): Promise<"reused" | "created"> {
  if (await refExists(dir, `refs/heads/${branch}`)) {
    await hostGit(dir, "checkout", branch);
    return "reused";
  }
  if (await refExists(dir, `refs/remotes/origin/${branch}`)) {
    await hostGit(dir, "checkout", "-b", branch, `origin/${branch}`);
    return "reused";
  }
  const localInMain = await mainBranchHead(source, branch);
  if (localInMain) {
    await hostGit(dir, "checkout", "-b", branch, "--no-track", localInMain);
    return "reused";
  }
  const startPoint = await resolveStartPoint(dir, source, branchFrom);
  await hostGit(dir, "checkout", "-b", branch, "--no-track", startPoint);
  return "created";
}

const mainBranchHead = (source: string, branch: string) =>
  hostGitOrNull(source, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);

async function resolveStartPoint(dir: string, source: string, branchFrom: string): Promise<string> {
  if (await refExists(dir, `refs/remotes/origin/${branchFrom}`)) return `origin/${branchFrom}`;
  const sourceHead = await mainBranchHead(source, branchFrom);
  if (sourceHead) return sourceHead;
  throw new Error(
    `branchFrom '${branchFrom}' not found in ${source} (checked origin and local branches)`,
  );
}

/**
 * Branch name of the clone's HEAD, or null when detached. Asks git rather than reading
 * `.git/HEAD`: ref backends like reftable do not keep HEAD as a `ref:` text file.
 */
export function readHeadBranch(cloneDir: string): Promise<string | null> {
  return hostGitOrNull(cloneDir, "symbolic-ref", "--short", "--quiet", "HEAD");
}

export async function isDirty(dir: string): Promise<boolean> {
  return (await hostGit(dir, "status", "--porcelain")).trim() !== "";
}

/** Commits on any local branch that no remote-tracking ref contains. */
export async function unpushedCommits(dir: string): Promise<string[]> {
  const out = await hostGit(dir, "log", "--branches", "--not", "--remotes", "--oneline");
  return out.split("\n").filter(Boolean);
}

export async function removeClone(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
