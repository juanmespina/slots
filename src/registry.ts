// ~/.slots/registry.json: a global index of every slot folder slots made, mapping each
// slot root and worktree path to the project, slot and slots.yaml that created it. It is
// what lets commands run from inside a clone or worktree with no slot argument and no
// --config, even when the project uses a custom slotsDir. slot.json stays the source of
// truth; the registry is rebuilt by `up`, pruned by `down` and self-heals entries whose
// folder vanished.
//
// Writes go through a pid lock (`registry.lock`) — the same writeFile+link pattern the
// slot locks use — and the file is replaced atomically with tmp+rename so a crash never
// leaves a torn file.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { SlotsError } from "./errors.ts";
import { isProcessAlive, withPidLockFile } from "./lock.ts";

const entrySchema = z.strictObject({
  configFile: z.string().min(1),
  project: z.string().min(1),
  slot: z.number().int().positive(),
  alias: z.string().min(1).optional(),
});
// Each canonical folder maps to every slot that uses it (two slots can share a worktree).
// A bare object is still accepted on read so registries written before this change upgrade.
const registrySchema = z.record(z.string(), z.union([entrySchema, z.array(entrySchema).min(1)]));

export type RegistryEntry = z.infer<typeof entrySchema>;
export type Registry = Map<string, RegistryEntry[]>;

const sameSlot = (a: RegistryEntry, b: { project: string; slot: number }): boolean =>
  a.project === b.project && a.slot === b.slot;

export const registryFile = (home: string = homedir()): string =>
  path.join(home, ".slots", "registry.json");
const lockFile = (home: string) => path.join(home, ".slots", "registry.lock");

/** A path key that survives links and Windows short names, like isInside does. */
const canonical = (dir: string): string =>
  existsSync(dir) ? realpathSync.native(dir) : path.resolve(dir);

/** `parent` contains `child` (or is it), comparing whole path segments. */
export function containsPath(parent: string, child: string): boolean {
  const relative = path.relative(canonical(parent), canonical(child));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// `registry.lock` was a directory holding a `pid` file before it became a file lock. The
// pid of a leftover directory is read from the file inside it.
function legacyDirOwner(dir: string): number | null {
  try {
    const pid = Number(readFileSync(path.join(dir, "pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

async function withRegistryLock<T>(home: string, command: () => Promise<T>): Promise<T> {
  const file = lockFile(home);
  // a leftover lock directory from before the file lock is honored while its recorded
  // owner runs, then retired so the file lock can take its place
  const legacy = await stat(file).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (legacy) {
    const owner = legacyDirOwner(file);
    if (owner !== null && isProcessAlive(owner)) {
      throw new SlotsError(
        `the slots registry is busy: another slots command (pid ${owner}) is updating it`,
        "busy",
      );
    }
    await rm(file, { recursive: true, force: true });
  }
  return withPidLockFile(
    file,
    (owner) => `the slots registry is busy: another slots command (pid ${owner}) is updating it`,
    command,
  );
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
  if (!parsed.success) return new Map();
  return new Map(
    Object.entries(parsed.data).map(([dir, value]) => [
      dir,
      Array.isArray(value) ? value : [value],
    ]),
  );
}

async function writeRegistry(home: string, registry: Registry): Promise<void> {
  const file = registryFile(home);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(Object.fromEntries(registry), null, 2) + "\n");
  await rename(temp, file);
}

function dropSlot(registry: Registry, target: { project: string; slot: number }): void {
  for (const [dir, entries] of registry) {
    const kept = entries.filter((entry) => !sameSlot(entry, target));
    if (kept.length === 0) registry.delete(dir);
    else registry.set(dir, kept);
  }
}

/** Records `dirs` as entry points into `entry`'s slot (called by `up`). */
export async function registerFolders(
  entry: Omit<RegistryEntry, "alias"> & { alias?: string | undefined },
  dirs: string[],
  home: string = homedir(),
): Promise<void> {
  const normalized: RegistryEntry = {
    configFile: entry.configFile,
    project: entry.project,
    slot: entry.slot,
    ...(entry.alias === undefined ? {} : { alias: entry.alias }),
  };
  await withRegistryLock(home, async () => {
    const registry = await readRegistry(home);
    dropSlot(registry, normalized);
    for (const dir of dirs) {
      const key = canonical(dir);
      const existing = registry.get(key) ?? [];
      if (!existing.some((other) => sameSlot(other, normalized))) {
        registry.set(key, [...existing, normalized]);
      }
    }
    await writeRegistry(home, registry);
  });
}

/** Drops every entry pointing at `project` slot `slot` (called by `down`). */
export async function unregisterSlot(
  project: string,
  slot: number,
  home: string = homedir(),
): Promise<void> {
  await withRegistryLock(home, async () => {
    const registry = await readRegistry(home);
    dropSlot(registry, { project, slot });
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
 * gone are pruned. Several live matches (for example two slots sharing a worktree) are
 * reported as ambiguous rather than guessed.
 */
export async function lookupFolder(
  cwd: string,
  home: string = homedir(),
): Promise<RegistryEntry | null> {
  const registry = await readRegistry(home);
  await pruneGone(registry, home);
  const matches: RegistryEntry[] = [];
  for (const [dir, entries] of registry) {
    if (!existsSync(dir) || !containsPath(dir, cwd)) continue;
    for (const entry of entries) {
      if (!matches.some((other) => sameSlot(other, entry))) matches.push(entry);
    }
  }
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
