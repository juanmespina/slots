// ~/.slots/registry.json: a global index of every slot folder slots made, mapping each
// slot root and worktree path to the project, slot and slots.yaml that created it. It is
// what lets commands run from inside a clone or worktree with no slot argument and no
// --config, even when the project uses a custom slotsDir. slot.json stays the source of
// truth; the registry is rebuilt by `up`, pruned by `down` and self-heals entries whose
// folder vanished.
//
// Writes go through a mkdir lock (`registry.lock/`) like the ssh config edit did, and the
// file is replaced atomically with tmp+rename so a crash never leaves a torn file.

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { SlotsError } from "./errors.ts";
import { isProcessAlive } from "./lock.ts";

const entrySchema = z.strictObject({
  configFile: z.string().min(1),
  project: z.string().min(1),
  slot: z.number().int().positive(),
  alias: z.string().min(1).optional(),
});
const registrySchema = z.record(z.string(), entrySchema);

export type RegistryEntry = z.infer<typeof entrySchema>;
export type Registry = Map<string, RegistryEntry>;

export const registryFile = (home: string = homedir()): string =>
  path.join(home, ".slots", "registry.json");
const lockDir = (home: string) => path.join(home, ".slots", "registry.lock");
const LOCK_ATTEMPTS = 200;

/** A path key that survives links and Windows short names, like isInside does. */
const canonical = (dir: string): string =>
  existsSync(dir) ? realpathSync.native(dir) : path.resolve(dir);

/** `parent` contains `child` (or is it), comparing whole path segments. */
export function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(canonical(parent), canonical(child));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function lockOwner(home: string): number | null {
  try {
    const pid = Number(readFileSync(path.join(lockDir(home), "pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function withRegistryLock<T>(home: string, command: () => Promise<T>): Promise<T> {
  const dir = lockDir(home);
  await mkdir(path.dirname(dir), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(dir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = lockOwner(home);
      if (owner !== null && isProcessAlive(owner)) {
        throw new SlotsError(
          `the slots registry is busy: another slots command (pid ${owner}) is updating it`,
          "busy",
        );
      }
      await rm(dir, { recursive: true, force: true });
      if (attempt >= LOCK_ATTEMPTS) throw new SlotsError("the slots registry stayed locked");
    }
  }
  try {
    writeFileSync(path.join(dir, "pid"), String(process.pid));
    return await command();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// A corrupt registry loses folder detection, nothing else: treat it as empty and let the
// next `up` write a clean file rather than fail commands that do not need it.
async function readRegistry(home: string): Promise<Registry> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(registryFile(home), "utf8"));
  } catch {
    return new Map();
  }
  const parsed = registrySchema.safeParse(raw);
  return parsed.success ? new Map(Object.entries(parsed.data)) : new Map();
}

async function writeRegistry(home: string, registry: Registry): Promise<void> {
  const file = registryFile(home);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(Object.fromEntries(registry), null, 2) + "\n");
  await rename(temp, file);
}

/** Records `dirs` as entry points into `entry`'s slot (called by `up`). */
export async function registerFolders(
  entry: Omit<RegistryEntry, "alias"> & { alias?: string | undefined },
  dirs: string[],
  home: string = homedir(),
): Promise<void> {
  await withRegistryLock(home, async () => {
    const registry = await readRegistry(home);
    for (const dir of dirs) registry.set(canonical(dir), entry);
    await writeRegistry(home, registry);
  });
}

/** Drops every entry pointing at `project` slot `slot` (called by `down` and `reset`). */
export async function unregisterSlot(
  project: string,
  slot: number,
  home: string = homedir(),
): Promise<void> {
  await withRegistryLock(home, async () => {
    const registry = await readRegistry(home);
    for (const [dir, entry] of registry) {
      if (entry.project === project && entry.slot === slot) registry.delete(dir);
    }
    await writeRegistry(home, registry);
  });
}

// Entries whose folder vanished are dead weight; pruning them keeps the index honest
// without needing every removal path to know about the registry.
async function pruneGone(registry: Registry, home: string): Promise<void> {
  const gone = [...registry.keys()].filter((dir) => !existsSync(dir));
  if (gone.length === 0) return;
  await withRegistryLock(home, async () => {
    const fresh = await readRegistry(home);
    for (const dir of gone) fresh.delete(dir);
    await writeRegistry(home, fresh);
  }).catch(() => {});
}

/**
 * The registry entry of the slot that contains `cwd`, or null. Entries whose folder is
 * gone are pruned. Several live matches mean the folders overlap, which slots itself
 * refuses to create, so it is reported rather than guessed.
 */
export async function lookupFolder(
  cwd: string,
  home: string = homedir(),
): Promise<RegistryEntry | null> {
  const registry = await readRegistry(home);
  await pruneGone(registry, home);
  const matches = [...registry]
    .filter(([dir]) => existsSync(dir) && containsPath(dir, cwd))
    .map(([, entry]) => entry);
  const [first, ...others] = matches;
  if (others.length > 0) {
    throw new SlotsError(
      "this folder is part of several slots; pass a slot number or alias",
      "usage",
    );
  }
  return first ?? null;
}

// listed for tests: every recorded folder
export async function registeredFolders(home: string = homedir()): Promise<Registry> {
  return readRegistry(home);
}
