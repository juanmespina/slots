import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { asObject, type ComposeModel } from "./compose.ts";
import type { Config } from "./config.ts";
import { compose, mainComposeModel, readSlotModel, serviceStates } from "./docker.ts";
import { renderTemplate } from "./env.ts";
import { SlotsError } from "./errors.ts";
import { locked, withLockFile } from "./lock.ts";
import { capture, ProcessError, shell, shellQuote } from "./process.ts";
import { assertNoSymlinks } from "./safefs.ts";
import {
  assertSlot,
  paths,
  readState,
  templateContext,
  writePrivateFile,
  type CommandContext,
} from "./state.ts";

export function validateSnapshotName(name: string): string {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
    name.includes("..") ||
    /[. ]$/.test(name) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) {
    throw new SlotsError(
      `invalid snapshot name '${name}': use letters, digits, '.', '_' or '-', starting with a letter or digit; '..' and reserved filenames are not allowed`,
      "usage",
    );
  }
  return name;
}

const entrySchema = z.strictObject({
  service: z.string().min(1),
  engine: z.enum(["postgres", "volume"]),
  image: z.string(),
  format: z.enum(["custom", "tar"]),
  file: z.string().regex(/^\d+\.(dump|tar)$/),
  volume: z.string().optional(),
});
const metadataSchema = z
  .strictObject({
    version: z.literal(1),
    timestamp: z.iso.datetime(),
    project: z.string().min(1),
    entries: z.array(entrySchema.extend({ sha256: z.string().regex(/^[a-f0-9]{64}$/) })).min(1),
  })
  .superRefine((data, ctx) => {
    const files = new Set<string>();
    for (const entry of data.entries) {
      if (
        files.has(entry.file) ||
        (entry.engine === "postgres"
          ? entry.format !== "custom" || entry.volume !== undefined || !entry.file.endsWith(".dump")
          : entry.format !== "tar" || !entry.volume || !entry.file.endsWith(".tar"))
      ) {
        ctx.addIssue({ code: "custom", message: "inconsistent snapshot entry" });
      }
      files.add(entry.file);
    }
  });
export type SnapshotEntry = z.infer<typeof entrySchema>;
export type SnapshotMetadata = z.infer<typeof metadataSchema>;
export interface SnapshotInfo {
  name: string;
  timestamp: string;
  entries: number;
}

export function postgresServices(model: ComposeModel, settings?: Config["snapshots"]): string[] {
  if (settings?.source && !Object.hasOwn(model.services, settings.source)) {
    throw new SlotsError(
      `snapshot source service '${settings.source}' is not in the compose model`,
      "config",
    );
  }
  return Object.entries(model.services)
    .filter(([name, service]) => {
      const image =
        String(service["image"] ?? "")
          .split("/")
          .at(-1) ?? "";
      return name === settings?.source || /^postgres(?::|@|$)/i.test(image);
    })
    .map(([name]) => name);
}

export function buildSnapshotPlan(
  model: ComposeModel,
  settings?: Config["snapshots"],
): SnapshotEntry[] {
  const postgres = new Set(postgresServices(model, settings));
  const pgVolumes = new Set<string>();
  const entries: SnapshotEntry[] = [];
  const mounts = (service: Record<string, unknown>) =>
    (Array.isArray(service["volumes"]) ? service["volumes"] : [])
      .map(asObject)
      .filter(
        (v): v is Record<string, unknown> =>
          v !== null && v["type"] === "volume" && typeof v["source"] === "string",
      );
  for (const service of postgres) {
    const definition = model.services[service] as Record<string, unknown>;
    for (const volume of mounts(definition)) pgVolumes.add(String(volume["source"]));
    entries.push({
      service,
      engine: "postgres",
      image: String(definition["image"] ?? ""),
      format: "custom",
      file: `${entries.length}.dump`,
    });
  }
  const seen = new Set(pgVolumes);
  for (const [service, definition] of Object.entries(model.services)) {
    for (const mount of mounts(definition)) {
      const volume = String(mount["source"]);
      if (seen.has(volume)) continue;
      seen.add(volume);
      entries.push({
        service,
        engine: "volume",
        image: String(definition["image"] ?? ""),
        format: "tar",
        volume,
        file: `${entries.length}.tar`,
      });
    }
  }
  if (entries.length === 0)
    throw new SlotsError("no Postgres services or named volumes to snapshot");
  return entries;
}

export function buildResetPlan(
  metadata: SnapshotMetadata,
  model: ComposeModel,
  services: string[] = [],
): SnapshotMetadata["entries"] {
  for (const service of services) {
    if (!Object.hasOwn(model.services, service))
      throw new SlotsError(`unknown service '${service}'`, "usage");
  }
  const entries = metadata.entries.filter(
    (entry) => services.length === 0 || services.includes(entry.service),
  );
  if (entries.length === 0)
    throw new SlotsError("snapshot has no data for the requested services", "usage");
  for (const entry of entries) {
    if (!Object.hasOwn(model.services, entry.service))
      throw new SlotsError(`snapshot service '${entry.service}' is not in this slot`, "safety");
    if (
      entry.engine === "postgres" &&
      String(model.services[entry.service]?.["image"] ?? "") !== entry.image
    ) {
      throw new SlotsError(
        `snapshot image for '${entry.service}' differs from the slot; use the same Postgres image`,
        "safety",
      );
    }
  }
  return entries;
}

function snapshotRoot(config: Config): string {
  return path.join(config.slotsDir, config.name, "snapshots");
}
function snapshotDir(config: Config, name: string): string {
  const root = snapshotRoot(config);
  const dir = path.join(root, validateSnapshotName(name));
  assertNoSymlinks(path.join(config.slotsDir, config.name), dir);
  return dir;
}

// Pass file descriptors directly: custom-format dumps must never pass through UTF-8 decoding.
async function dockerFile(
  args: string[],
  file: string,
  direction: "read" | "write",
  cwd: string,
): Promise<void> {
  const handle = await open(file, direction === "write" ? "wx" : "r", 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("docker", args, {
        cwd,
        stdio:
          direction === "write" ? ["ignore", handle.fd, "pipe"] : [handle.fd, "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-8192);
      });
      child.on("error", reject);
      child.on("close", (code) =>
        code === 0 ? resolve() : reject(new ProcessError("docker snapshot", code, stderr)),
      );
    });
    if (direction === "write") await handle.sync();
  } finally {
    await handle.close();
  }
}

const pgIdentity = 'export PGUSER="${POSTGRES_USER:-postgres}"; db="${POSTGRES_DB:-$PGUSER}";';
const dumpScript = `${pgIdentity} exec pg_dump -Fc --dbname="$db"`;
const restoreScript = `${pgIdentity}
case "$db" in template0|template1) echo 'cannot reset a template database' >&2; exit 1;; esac
psql --dbname=template1 -v ON_ERROR_STOP=1 -v db="$db" <<'SQL'
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'db' AND pid <> pg_backend_pid();
DROP DATABASE IF EXISTS :"db" WITH (FORCE);
CREATE DATABASE :"db" TEMPLATE template0;
SQL
exec pg_restore --dbname="$db" --clean --if-exists --exit-on-error --no-owner --no-privileges`;

async function checksum(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function snapshot(context: CommandContext, name = "default"): Promise<SnapshotInfo> {
  validateSnapshotName(name);
  const { config } = context;
  return withLockFile(config, "snapshots", async () => {
    const target = snapshotDir(config, name);
    if (existsSync(target))
      throw new SlotsError(
        `snapshot '${name}' already exists; remove it first with 'slots snapshot rm ${name}'`,
        "safety",
      );
    const model = await mainComposeModel(config);
    if (!model.name) throw new SlotsError("compose did not resolve the main project name");
    const entries = buildSnapshotPlan(model, config.snapshots);
    const states = await serviceStates(model.name);
    await mkdir(snapshotRoot(config), { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(path.join(snapshotRoot(config), ".partial-"));
    try {
      const captured: SnapshotEntry[] = [];
      for (const entry of entries) {
        const file = path.join(temporary, entry.file);
        if (entry.engine === "postgres") {
          if (states.get(entry.service) !== "running") {
            if (entry.service === config.snapshots?.source)
              throw new SlotsError(`main Postgres service '${entry.service}' must be running`);
            console.warn(
              `warning: skipping Postgres service '${entry.service}': it is not running`,
            );
            continue;
          }
          const [, args] = compose(
            model.name,
            config.composeFiles,
            ["exec", "-T", entry.service, "sh", "-ec", dumpScript],
            config,
          );
          await dockerFile(args, file, "write", path.dirname(config.composeFiles[0] as string));
        } else {
          const users = Object.entries(model.services)
            .filter(([, service]) =>
              JSON.stringify(service["volumes"] ?? []).includes(`"${entry.volume}"`),
            )
            .map(([service]) => service);
          if (users.some((service) => states.get(service) === "running"))
            console.warn(
              `warning: volume '${entry.volume}' has running source containers; tar is not a consistent database backup`,
            );
          const volume = String(
            asObject(model.volumes?.[entry.volume as string])?.["name"] ??
              `${model.name}_${entry.volume}`,
          );
          await capture("docker", ["volume", "inspect", volume]);
          await dockerFile(
            [
              "run",
              "--rm",
              "--network",
              "none",
              "-v",
              `${volume}:/data:ro`,
              "busybox:1.37",
              "tar",
              "-C",
              "/data",
              "-cf",
              "-",
              ".",
            ],
            file,
            "write",
            temporary,
          );
        }
        captured.push(entry);
      }
      if (captured.length === 0) throw new SlotsError("no snapshot data was captured");
      const metadata: SnapshotMetadata = {
        version: 1,
        timestamp: new Date().toISOString(),
        project: model.name,
        entries: await Promise.all(
          captured.map(async (entry) => ({
            ...entry,
            sha256: await checksum(path.join(temporary, entry.file)),
          })),
        ),
      };
      const handle = await open(path.join(temporary, "snapshot.json"), "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(metadata, null, 2) + "\n");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporary, target);
      console.log(`Snapshot '${name}' saved (${captured.length} entries)`);
      return { name, timestamp: metadata.timestamp, entries: captured.length };
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

export async function listSnapshots({ config }: CommandContext): Promise<SnapshotInfo[]> {
  assertNoSymlinks(path.join(config.slotsDir, config.name), snapshotRoot(config));
  const snapshots: SnapshotInfo[] = [];
  if (!existsSync(snapshotRoot(config))) return snapshots;
  for (const entry of (await readdir(snapshotRoot(config), { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    try {
      validateSnapshotName(entry.name);
    } catch {
      continue;
    }
    const metadata = await readSnapshot(config, entry.name);
    snapshots.push({
      name: entry.name,
      timestamp: metadata.timestamp,
      entries: metadata.entries.length,
    });
    console.log(`${entry.name}\t${metadata.timestamp}\t${metadata.entries.length} entries`);
  }
  return snapshots;
}
export async function removeSnapshot({ config }: CommandContext, name: string): Promise<void> {
  validateSnapshotName(name);
  await withLockFile(config, "snapshots", async () => {
    const dir = snapshotDir(config, name);
    if (!existsSync(dir)) throw new SlotsError(`snapshot '${name}' not found`, "usage");
    await rm(dir, { recursive: true });
    console.log(`Snapshot '${name}' removed`);
  });
}
async function readSnapshot(config: Config, name: string): Promise<SnapshotMetadata> {
  const dir = snapshotDir(config, name);
  const file = path.join(dir, "snapshot.json");
  assertNoSymlinks(snapshotRoot(config), file);
  try {
    return metadataSchema.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    throw new SlotsError(
      `snapshot '${name}' is missing or invalid: ${(error as Error).message}`,
      "safety",
    );
  }
}

export interface ResetOptions {
  snapshot?: string | undefined;
  hooks?: boolean | undefined;
  services?: string[] | undefined;
}
export interface ResetResult {
  slot: number;
  snapshot: string;
  restored: string[];
  skipped: string[];
}
export async function seedFromSnapshot(
  context: CommandContext,
  slot: number,
  services: string[],
): Promise<void> {
  const { config } = context;
  const slotPaths = paths(config, slot, null);
  for (const service of services) {
    const deadline = Date.now() + config.waitTimeoutSeconds * 1000;
    for (;;) {
      const ready = await capture(
        ...compose(
          slotPaths.project,
          [slotPaths.composeFile],
          [
            "exec",
            "-T",
            service,
            "sh",
            "-ec",
            // Official Postgres images start a temporary Unix-socket-only server during initdb
            // before restarting on TCP, so probe 127.0.0.1 to wait for the real server.
            `${pgIdentity} pg_isready -h 127.0.0.1 --username="$PGUSER" --dbname="$db" --timeout=1`,
          ],
          config,
        ),
      ).then(
        () => true,
        () => false,
      );
      if (ready) break;
      if (Date.now() >= deadline)
        throw new SlotsError(
          `Postgres service '${service}' did not become ready for snapshot seeding`,
        );
      await sleep(100);
    }
  }
  await resetUnlocked(context, slot, { services });
}

export const reset = locked(resetUnlocked);
async function resetUnlocked(
  { config }: CommandContext,
  slot: number,
  options: ResetOptions = {},
): Promise<ResetResult> {
  assertSlot(config, slot);
  const name = validateSnapshotName(options.snapshot ?? "default");
  const slotPaths = paths(config, slot, readState(paths(config, slot, null).root, slot));
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (!model) throw new SlotsError(`slot ${slot} has not been brought up`);
  const restored: string[] = [];
  const skipped: string[] = [];
  try {
    await withLockFile(config, "snapshots", async () => {
      const metadata = await readSnapshot(config, name);
      const entries = buildResetPlan(metadata, model, options.services);
      const states = await serviceStates(slotPaths.project);
      for (const entry of entries) {
        const file = path.join(snapshotDir(config, name), entry.file);
        assertNoSymlinks(snapshotRoot(config), file);
        if (!existsSync(file))
          throw new SlotsError(`snapshot data missing: ${entry.file}`, "safety");
        if (entry.engine === "postgres" && states.get(entry.service) !== "running")
          throw new SlotsError(`slot Postgres service '${entry.service}' must be running`);
        if ((await checksum(file)) !== entry.sha256)
          throw new SlotsError(
            `snapshot data checksum mismatch: ${entry.file}; slot was not changed`,
            "safety",
          );
      }
      for (const entry of entries) {
        if (entry.engine !== "postgres") {
          skipped.push(String(entry.volume));
          console.warn(
            `warning: skipping volume '${entry.volume}': tar restore is not supported; mounted live volumes are never overwritten`,
          );
          continue;
        }
        const [, args] = compose(
          slotPaths.project,
          [slotPaths.composeFile],
          ["exec", "-T", entry.service, "sh", "-ec", restoreScript],
          config,
        );
        await dockerFile(
          args,
          path.join(snapshotDir(config, name), entry.file),
          "read",
          slotPaths.root,
        );
        restored.push(entry.service);
        console.log(`Reset '${entry.service}' from snapshot '${name}'`);
      }
    });
  } finally {
    // a service reset to the snapshot counts as seeded for seedOnUp, so a later `up`
    // leaves it alone instead of undoing the restore; in a finally so a restore that
    // fails on a later service still records the ones that completed — reseeding them
    // would drop what was written between the failed up and the retry. Written before
    // --hooks so a failing hook cannot unmark a restore that already happened, and a
    // missing slot.json gets a minimal record for the same reason.
    if (restored.length > 0) {
      const state = readState(slotPaths.root, slot);
      await writePrivateFile(
        slotPaths.stateFile,
        JSON.stringify(
          {
            repos: state?.repos ?? {},
            ...state,
            seededServices: [...new Set([...(state?.seededServices ?? []), ...restored])],
          },
          null,
          2,
        ) + "\n",
      );
    }
  }
  if (options.hooks) {
    for (const hook of config.hooks.onUp)
      await shell(
        renderTemplate(hook, templateContext(config, slot, slotPaths.repoDirs), shellQuote),
        { cwd: slotPaths.root },
      );
  }
  return { slot, snapshot: name, restored, skipped };
}
