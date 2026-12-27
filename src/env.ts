import { lstatSync, statSync } from "node:fs";
import { link, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assertNoSymlinks } from "./safefs.ts";

const RENAME_RETRY_DELAYS = [50, 100, 200, 400, 800];

/**
 * Renames `from` to `to`, retrying transient Windows `EPERM` / `EBUSY` errors
 * (e.g. antivirus or NTFS indexing briefly holding a freshly created file).
 */
export async function renameWithRetry(
  from: string,
  to: string,
  renameFn: (a: string, b: string) => Promise<void> = rename,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const delay = RENAME_RETRY_DELAYS[attempt];
      if ((code !== "EPERM" && code !== "EBUSY") || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

export class EnvError extends Error {
  override name = "EnvError";
}

export interface TemplateContext {
  slot: number;
  portStep: number;
  /** Slot clone folder per repo name. */
  dirs: Record<string, string>;
}

const TEMPLATE = /\{(slot|port:(\d+)|dir:([a-z0-9][a-z0-9_-]*))\}/g;

/**
 * Replaces `{slot}`, `{port:N}` and `{dir:repo}`; any other braces stay as written.
 * `quoteDir` wraps folder values, so a path with spaces is safe inside a shell command.
 */
export function renderTemplate(
  text: string,
  context: TemplateContext,
  quoteDir: (dir: string) => string = (dir) => dir,
): string {
  return text.replace(TEMPLATE, (_match, token: string, port?: string, repo?: string) => {
    if (token === "slot") return String(context.slot);
    if (port) return String(Number(port) + context.slot * context.portStep);
    const dir = context.dirs[repo ?? ""];
    if (dir === undefined) throw new EnvError(`unknown repo '${repo}' in template {dir:${repo}}`);
    return quoteDir(dir);
  });
}

// lstat, so a dangling link counts as existing and is never replaced by a copy
const exists = (file: string) => {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
};

function insideRepo(repoDir: string, relative: string): string {
  const resolved = path.resolve(repoDir, relative);
  const back = path.relative(repoDir, resolved);
  if (back === "" || back === ".." || back.startsWith(`..${path.sep}`) || path.isAbsolute(back)) {
    throw new EnvError(`env file '${relative}' must be a file inside the repo`);
  }
  return resolved;
}

interface PathReach {
  /** Every parent folder grants search (x) to everyone. */
  others: boolean;
  /**
   * The gids a user must belong to (one per folder that hides others) for the file's
   * group bits to be reachable through the path; null when a folder denies traversal to
   * both other and its group, so no group member reaches at all.
   */
  groups: Set<number> | null;
}

// The permission classes that can reach `file` through its parent folders: a class
// without search (x) permission on a parent cannot open the file. Group search is not a
// single bit — each folder grants it to its own group, so group reach is a set of gids.
function pathReach(file: string): PathReach {
  let others = true;
  const groups = new Set<number>();
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    const { mode, gid } = statSync(dir);
    if (!(mode & 0o001)) {
      others = false;
      if (!(mode & 0o010)) return { others, groups: null };
      groups.add(gid);
    }
    if (path.dirname(dir) === dir) return { others, groups };
  }
}

/**
 * The permission bits (a subset of 0o077) a copy at `to` must not keep from the source
 * `mode`: those the destination path hands to users the source path did not let in.
 * Group bits apply to the file's own group, so each side's set of required gids includes
 * its file's gid. When the destination's required set is covered by the source's, every
 * group member who can reach the copy was already a group member at the source and the
 * copy keeps the group bits. Otherwise the copy's group class holds users who were mere
 * others on the source — and POSIX checks a group member against the group bits alone,
 * never falling back to the other bits — so the group bits may keep at most what the
 * source granted to others, or nothing when the source path hid the file from others.
 */
function deniedClasses(
  from: string,
  fromGid: number,
  to: string,
  toGid: number,
  mode: number,
): number {
  if (process.platform === "win32") return 0;
  const dest = pathReach(to);
  const source = pathReach(from);
  let denied = 0;
  if (dest.others && !source.others) denied |= 0o007;
  if (dest.groups !== null) {
    const granted = new Set(dest.groups).add(toGid);
    const covered =
      source.groups !== null && [fromGid, ...source.groups].every((gid) => granted.has(gid));
    if (!covered) denied |= mode & 0o070 & ~(source.others ? (mode & 0o007) << 3 : 0);
  }
  return denied;
}

/**
 * Copies gitignored files (such as `.env`) from the main checkout into the clone.
 * Files that already exist in the clone are kept, so edits made in the slot survive
 * and a repeated `up` after a failed first run fills in what is missing.
 * A copy keeps the file's mode, minus the group/other access that the source's folders
 * denied and the destination's folders would grant, so a secret is never more exposed.
 */
export async function copyEnvFiles(source: string, dest: string, files: string[]): Promise<void> {
  for (const file of files) {
    const from = insideRepo(source, file);
    const to = insideRepo(dest, file);
    assertNoSymlinks(dest, to);
    if (exists(to)) continue;
    await mkdir(path.dirname(to), { recursive: true });
    let content: Buffer;
    let sourceStat;
    try {
      content = await readFile(from);
      sourceStat = statSync(from);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new EnvError(`env file not found in main checkout: ${from}`);
      }
      throw error;
    }
    // Write and chmod go through one handle: a container that swaps the destination for a
    // link between a path-based write and chmod could redirect the chmod outside the
    // clone. The copy is published by link, which is atomic and never clobbers, so a
    // failed write leaves no truncated file behind for a later `up` to mistake for edits.
    const temporary = `${to}.slots-${process.pid}.tmp`;
    await rm(temporary, { force: true });
    try {
      const handle = await open(temporary, "wx", 0o600);
      let mode: number;
      try {
        await handle.writeFile(content);
        mode =
          sourceStat.mode &
          0o777 &
          ~deniedClasses(
            from,
            sourceStat.gid,
            to,
            (await handle.stat()).gid,
            sourceStat.mode & 0o777,
          );
        // the umask may have removed bits the source has
        await handle.chmod(mode);
      } finally {
        await handle.close();
      }
      try {
        // an existing destination wins, exactly like the check above
        await link(temporary, to);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          if (code !== "EPERM" && code !== "ENOSYS" && code !== "ENOTSUP") throw error;
          // a filesystem without hard links (exFAT, some network mounts): an exclusive
          // create keeps the no-clobber rule and the handle keeps chmod off the path; it
          // is not atomic like link, but nothing else offers no-clobber there
          const out = await open(to, "wx", mode).catch((openError: NodeJS.ErrnoException) => {
            if (openError.code === "EEXIST") return null;
            throw openError;
          });
          if (out !== null) {
            try {
              await out.writeFile(content);
              await out.chmod(mode);
            } finally {
              await out.close();
            }
          }
        }
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

// a port that follows a host-facing address; container-internal names (PORT=3000,
// postgres://u@db:5432/x) keep their port, so only these warn correctly
const HOST_PORT = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal):(\d+)/g;

// The subset of HOST_PORT that is a connect target rather than a listen address:
// `0.0.0.0` means "every interface", so `LISTEN_ADDR=0.0.0.0:3000` must keep its port
// (it is the container port, not the published one). Warnings still cover it.
const SHIFTABLE_HOST_PORT = /(?:localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal):(\d+)/g;

/**
 * The ports of `ports` that `value` puts behind a host-facing address (`localhost:3000`),
 * once each. Works on a single env value: env files use findPortReferences instead.
 */
export function valuePortReferences(value: string, ports: ReadonlySet<number>): number[] {
  const found = new Set<number>();
  for (const match of value.matchAll(HOST_PORT)) {
    const port = Number(match[1]);
    if (ports.has(port)) found.add(port);
  }
  return [...found];
}

/** Like valuePortReferences but only for addresses shiftValuePorts would move. */
export function shiftablePortReferences(value: string, ports: ReadonlySet<number>): number[] {
  const found = new Set<number>();
  for (const match of value.matchAll(SHIFTABLE_HOST_PORT)) {
    const port = Number(match[1]);
    if (ports.has(port)) found.add(port);
  }
  return [...found];
}

/**
 * Moves the host-facing port references of `value` that are in `ports` by `offset`
 * (`localhost:3000` -> `localhost:3200` for slot 2 at portStep 100). Wildcard listen
 * addresses (`0.0.0.0:3000`), other ports and container-internal addresses are kept.
 */
export function shiftValuePorts(value: string, ports: ReadonlySet<number>, offset: number): string {
  return value.replace(SHIFTABLE_HOST_PORT, (match, port: string) =>
    ports.has(Number(port))
      ? match.slice(0, match.length - port.length) + String(Number(port) + offset)
      : match,
  );
}

/**
 * The keys of KEY=value lines in `text` whose value holds one of `ports` behind a
 * host-facing address (`localhost:3000`, `0.0.0.0:5432`), once per key and port. Keys in
 * `skip` are ignored. Only key names and ports are returned, never values, so callers can
 * print them safely.
 * ponytail: line-based; multi-line quoted values and `export` prefixes other than `export ` are
 * not understood.
 */
export function findPortReferences(
  text: string,
  ports: ReadonlySet<number>,
  skip: ReadonlySet<string>,
): { key: string; port: number }[] {
  const found = new Map<string, { key: string; port: number }>();
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator < 1 || line.trimStart().startsWith("#")) continue;
    const key = line
      .slice(0, separator)
      .replace(/^\s*export\s+/, "")
      .trim();
    if (skip.has(key)) continue;
    for (const match of line.slice(separator + 1).matchAll(HOST_PORT)) {
      const port = Number(match[1]);
      if (ports.has(port)) found.set(`${key}:${port}`, { key, port });
    }
  }
  return [...found.values()];
}

/** Sets KEY=value lines in `<repo>/.env`, replacing existing keys and creating the file if needed. */
export async function setEnvValues(
  repoDir: string,
  values: Record<string, string>,
  context: TemplateContext,
  copiedFiles: string[] = [],
): Promise<void> {
  if (Object.keys(values).length === 0) return;
  // ./.env and .env are the same file; .env itself is always handled by the call below
  const others = new Set(
    copiedFiles.map((name) => path.normalize(name)).filter((name) => name !== ".env"),
  );
  for (const relative of others) {
    const target = insideRepo(repoDir, relative);
    assertNoSymlinks(repoDir, target);
    const text = await readFile(target, "utf8");
    const present = Object.fromEntries(
      Object.entries(values).filter(([key]) =>
        text.split(/\r?\n/).some((line) => keyLine(key).test(line)),
      ),
    );
    await setEnvFile(repoDir, target, present, context);
  }
  await setEnvFile(repoDir, path.join(repoDir, ".env"), values, context);
}

// matches 'KEY=' and 'export KEY=' at the start of a line
const keyLine = (key: string) =>
  new RegExp(`^(export[ \\t]+)?${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=`);

async function setEnvFile(
  repoDir: string,
  file: string,
  values: Record<string, string>,
  context: TemplateContext,
): Promise<void> {
  const entries = Object.entries(values);
  if (entries.length === 0) return;

  assertNoSymlinks(repoDir, file);
  let text = "";
  // a rewrite keeps the access the file already grants (a container user may read it);
  // a new file is private, as .env files hold secrets
  let mode = 0o600;
  try {
    text = await readFile(file, "utf8");
    mode = statSync(file).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.replace(/(\r?\n)$/, "").split(/\r?\n/);
  for (const [key, template] of entries) {
    const line = `${key}=${renderTemplate(template, context)}`;
    const index = lines.findIndex((existing) => keyLine(key).test(existing));
    if (index === -1) {
      lines.push(line);
      continue;
    }
    lines[index] = line;
    // a repeated key would keep its later value and win over ours, so drop the rest
    for (let i = lines.length - 1; i > index; i--) {
      if (lines[i] !== undefined && keyLine(key).test(lines[i] as string)) lines.splice(i, 1);
    }
  }
  // The write and the chmod go through one open handle ("wx" refuses an existing temp
  // name): a container swapping `file` or the temp path for a link cannot redirect the
  // chmod to a file outside the clone. rename then replaces a link planted at `file`
  // instead of following it.
  const temporary = `${file}.slots-${process.pid}.tmp`;
  await rm(temporary, { force: true });
  try {
    const handle = await open(temporary, "wx", mode);
    try {
      await handle.writeFile(lines.join(eol) + eol);
      // the umask may have removed bits the old file had
      await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await renameWithRetry(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
