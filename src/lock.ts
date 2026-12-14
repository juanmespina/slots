import { readFileSync } from "node:fs";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { capture } from "./process.ts";
import { assertSlot, type CommandContext } from "./state.ts";

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The start-time field of a Linux `/proc/<pid>/stat` line, or null when it is missing or
 * malformed. comm (field 2) may contain spaces and parentheses, so the fields are counted
 * from the last ')': state is field 3 and starttime (field 22) sits at index 19.
 */
export function procStatStartTime(stat: string): string | null {
  const end = stat.lastIndexOf(")");
  if (end === -1) return null;
  const start = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/)[19];
  return start !== undefined && /^\d+$/.test(start) ? start : null;
}

/**
 * The token format versions without the Linux /proc read wrote: `ps -o lstart=` on POSIX,
 * PowerShell on Windows. `watch.pid` records those versions left inside the slot folder
 * must be verified against it — the /proc token never equals a `ps` timestamp for the
 * same process.
 */
export async function legacyProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const out =
      process.platform === "win32"
        ? await capture("powershell", [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
          ])
        : await capture("ps", ["-o", "lstart=", "-p", String(pid)], {
            env: { ...process.env, LC_ALL: "C" },
          });
    const token = out.trim();
    return token === "" ? null : token;
  } catch {
    return null;
  }
}

/**
 * An opaque start-time token for `pid`, or null when the process is gone or the time cannot be
 * read. A pid can be reused; the pid and this token together name one process.
 */
export async function processStartTime(pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    // BusyBox ps has no lstart/-p, but every Linux has /proc
    try {
      const token = procStatStartTime(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (token !== null) return token;
    } catch {
      // the process is gone, or /proc is not mounted: try ps below
    }
  }
  return legacyProcessStartTime(pid);
}

function lockOwner(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Runs `command` while holding `file` as a pid lock. The pid is written to a temp file
 * and linked into place atomically: the lock is never visible while still empty, so a
 * concurrent command cannot mistake a just-created lock for a stale one and take it
 * over mid-creation. A lock whose process is gone (or whose content is unreadable) is
 * replaced.
 * ponytail: two commands that find the same stale lock at the same moment can both take
 * it, and a pid reused by an unrelated process keeps a stale lock alive; the fix for
 * both is OS file locking, which Node does not have.
 */
let lockTempSeq = 0;

export async function withPidLockFile<T>(
  file: string,
  command: () => Promise<T>,
  busy: (owner: number) => string,
): Promise<T> {
  // a counter suffix keeps concurrent contenders inside one process off each other's
  // temp file: a holder's cleanup could otherwise unlink a contender's temp mid-link
  const temp = `${file}.${process.pid}.${lockTempSeq++}.tmp`;
  await mkdir(path.dirname(file), { recursive: true });
  for (;;) {
    try {
      // link() is atomic: the lock is never visible while still empty, so a concurrent
      // command cannot mistake a just-created file for a stale one
      await writeFile(temp, String(process.pid));
      try {
        await link(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = lockOwner(file);
      if (owner !== null && isProcessAlive(owner)) {
        throw new SlotsError(busy(owner), "busy");
      }
      // recursive so a stray directory at the lock path is retired as a stale lock too
      await rm(file, { recursive: true, force: true });
    }
  }
  try {
    return await command();
  } finally {
    // only the owner removes the lock: a displaced process must not delete someone else's
    if (lockOwner(file) === process.pid) await rm(file, { force: true });
  }
}

/**
 * Runs `command` while holding `<slotsDir>/<name>/<name>.lock`, which holds the pid of the
 * running command. The file lives next to the slot folder so `down` can delete the folder.
 */
export async function withLockFile<T>(
  config: Config,
  name: string,
  command: () => Promise<T>,
  what = `'${name}'`,
): Promise<T> {
  const file = path.join(config.slotsDir, config.name, `${name}.lock`);
  return withPidLockFile(
    file,
    command,
    (owner) => `${what} is busy: another slots command (pid ${owner}) is running on it`,
  );
}

export async function withSlotLock<T>(
  config: Config,
  slot: number,
  command: () => Promise<T>,
): Promise<T> {
  return withLockFile(config, String(slot), command, `slot ${slot}`);
}

// The slot number is checked here because the lock file name is built from it.
export function locked<Rest extends unknown[], Result = void>(
  command: (context: CommandContext, slot: number, ...rest: Rest) => Promise<Result>,
): (context: CommandContext, slot: number, ...rest: Rest) => Promise<Result> {
  return async (context, slot, ...rest) => {
    assertSlot(context.config, slot);
    return withSlotLock(context.config, slot, () => command(context, slot, ...rest));
  };
}
