// Managed `ssh -N -L` tunnels to a remote slot: one background ssh process per
// (remote, slot) forwards each published remote port to a local 127.0.0.1 port,
// remapping upward when the remote port's number is taken locally. A record file
// (<slotsDir>/<name>/tunnels/<remote>-<slot>.json) stores pid + start-time token like
// focus.json/watch.pid do, so `down`, `stop` and `reconnect` kill only the verified
// tunnel process — a reused pid is never touched.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { isProcessAlive, processStartTime } from "./lock.ts";
import type { Remote } from "./remotes.ts";
import { writePrivateFile } from "./state.ts";

const READY_TIMEOUT_MS = 15_000;
const KILL_TIMEOUT_MS = 3_000;
// how far above a busy remote port the local bind is searched
const MAX_PORT_SCAN = 2000;

export interface TunnelMapping {
  service: string;
  /** The unshifted port on the remote project, when the remote slots reported it. */
  base?: number | undefined;
  /** The port the remote slot publishes on the remote host. */
  remotePort: number;
  /** The local 127.0.0.1 port the tunnel binds for it. */
  localPort: number;
}

export interface TunnelRecord {
  pid: number;
  /** Start-time token from processStartTime when the tunnel was spawned. */
  started: string | null;
  remote: string;
  host: string;
  slot: number;
  alias?: string | undefined;
  mappings: TunnelMapping[];
}

export const tunnelsDir = (config: Config): string =>
  path.join(config.slotsDir, config.name, "tunnels");
export const tunnelFile = (config: Config, remote: string, slot: number): string =>
  path.join(tunnelsDir(config), `${remote}-${slot}.json`);

export async function readTunnelRecord(file: string): Promise<TunnelRecord | null> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as Partial<TunnelRecord>;
    if (
      typeof data.pid !== "number" ||
      typeof data.remote !== "string" ||
      typeof data.host !== "string" ||
      typeof data.slot !== "number" ||
      !Array.isArray(data.mappings)
    ) {
      return null;
    }
    return {
      pid: data.pid,
      started: typeof data.started === "string" ? data.started : null,
      remote: data.remote,
      host: data.host,
      slot: data.slot,
      ...(typeof data.alias === "string" ? { alias: data.alias } : {}),
      mappings: data.mappings.flatMap((mapping) => {
        const m = mapping as Partial<TunnelMapping> | null;
        if (
          typeof m?.service !== "string" ||
          typeof m.remotePort !== "number" ||
          typeof m.localPort !== "number"
        ) {
          return [];
        }
        return [
          {
            service: m.service,
            remotePort: m.remotePort,
            localPort: m.localPort,
            ...(typeof m.base === "number" ? { base: m.base } : {}),
          },
        ];
      }),
    };
  } catch {
    return null;
  }
}

/** True only when the recorded pid is alive AND its start time matches (pid reuse-safe). */
export async function tunnelAlive(record: TunnelRecord): Promise<boolean> {
  if (!Number.isInteger(record.pid) || record.pid <= 0 || !isProcessAlive(record.pid)) {
    return false;
  }
  const started = await processStartTime(record.pid);
  return started !== null && record.started !== null && started === record.started;
}

export interface TunnelStatus {
  file: string;
  record: TunnelRecord;
  connected: boolean;
}

/** Every recorded tunnel of the project, with verified liveness. */
export async function listTunnels(config: Config): Promise<TunnelStatus[]> {
  const dir = tunnelsDir(config);
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const statuses: TunnelStatus[] = [];
  for (const file of files.filter((file) => file.endsWith(".json")).sort()) {
    const full = path.join(dir, file);
    const record = await readTunnelRecord(full);
    if (record === null) continue;
    statuses.push({ file: full, record, connected: await tunnelAlive(record) });
  }
  return statuses;
}

/** Tunnels whose remote slot matches `arg` — by alias or by slot number. */
export function matchTunnel(statuses: TunnelStatus[], arg: string): TunnelStatus[] {
  return statuses.filter(
    (status) => status.record.alias === arg || String(status.record.slot) === arg,
  );
}

// null when 127.0.0.1:port can be bound right now, the OS error otherwise
function bindError(port: number): Promise<string | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error) =>
      resolve((error as NodeJS.ErrnoException).code ?? String(error)),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(null)));
  });
}

/**
 * A free local port for a remote port: `preferred` (a reconnect keeps its bookmarks),
 * then the remote port's own number, then a scan upward. `taken` holds ports already
 * assigned to other mappings of the same tunnel.
 */
export async function freeLocalPort(
  preferred: number | undefined,
  remotePort: number,
  taken: Set<number>,
): Promise<number> {
  for (const port of [preferred, remotePort]) {
    if (port === undefined || port < 1 || port > 65535 || taken.has(port)) continue;
    if ((await bindError(port)) === null) {
      taken.add(port);
      return port;
    }
  }
  const top = Math.min(65535, remotePort + MAX_PORT_SCAN);
  for (let port = remotePort + 1; port <= top; port++) {
    if (taken.has(port)) continue;
    if ((await bindError(port)) === null) {
      taken.add(port);
      return port;
    }
  }
  throw new SlotsError(
    `no free local port for remote port ${remotePort} (scanned ${remotePort}..${top})`,
  );
}

/** The argv of the managed tunnel process (exported for tests). */
export function sshTunnelArgs(
  host: string,
  mappings: { remotePort: number; localPort: number }[],
): string[] {
  return [
    "-N",
    "-o",
    "BatchMode=yes",
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "StrictHostKeyChecking=accept-new",
    ...mappings.flatMap((mapping) => [
      "-L",
      `127.0.0.1:${mapping.localPort}:127.0.0.1:${mapping.remotePort}`,
    ]),
    "--",
    host,
  ];
}

export type SpawnTunnel = (args: string[]) => ChildProcess;

const defaultSpawn: SpawnTunnel = (args) => {
  const child = spawn("ssh", args, {
    detached: true,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  child.unref();
  return child;
};

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1");
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(750, () => done(false));
  });
}

function spawnSlotsError(error: NodeJS.ErrnoException, remoteName: string): SlotsError {
  if (error.code === "ENOENT") {
    return new SlotsError("ssh is not on PATH — install an OpenSSH client");
  }
  return new SlotsError(`could not start an ssh tunnel to '${remoteName}': ${error.message}`);
}

// Resolves once every forwarded local port accepts a connection; an early ssh exit is
// reported with its stderr (auth failure, bad host, refused forward).
async function waitTunnelReady(
  child: ChildProcess,
  localPorts: number[],
  stderr: { text: string },
  remoteName: string,
  getSpawnError: () => NodeJS.ErrnoException | null,
): Promise<void> {
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });
  for (const deadline = Date.now() + READY_TIMEOUT_MS; Date.now() < deadline;) {
    const spawnError = getSpawnError();
    if (spawnError !== null) throw spawnSlotsError(spawnError, remoteName);
    if (exited) {
      throw new SlotsError(
        `the ssh tunnel exited during setup: ${stderr.text.trim() || "ssh printed no error"}`,
      );
    }
    if ((await Promise.all(localPorts.map(canConnect))).every(Boolean)) return;
    await sleep(60);
  }
  throw new SlotsError(
    `the ssh tunnel did not forward within ${READY_TIMEOUT_MS / 1000}s` +
      (stderr.text.trim() ? `: ${stderr.text.trim()}` : ""),
  );
}

export interface TunnelPort {
  service: string;
  base?: number | undefined;
  remotePort: number;
}

/**
 * Opens a tunnel for `ports`, remapping busy local ports, waits for the forwards to
 * accept connections and records pid + start time. On failure nothing is recorded and
 * no ssh process is left behind.
 */
export async function openTunnel(
  config: Config,
  options: {
    remote: Remote;
    slot: number;
    alias?: string | undefined;
    ports: TunnelPort[];
    /** remotePort -> local port to try first (a reconnect keeps its bookmarks). */
    keepLocal?: ReadonlyMap<number, number> | undefined;
    spawnTunnel?: SpawnTunnel;
  },
): Promise<TunnelRecord> {
  const { remote } = options;
  const taken = new Set<number>();
  const mappings: TunnelMapping[] = [];
  for (const port of options.ports) {
    const localPort = await freeLocalPort(
      options.keepLocal?.get(port.remotePort),
      port.remotePort,
      taken,
    );
    mappings.push({
      service: port.service,
      remotePort: port.remotePort,
      localPort,
      ...(port.base === undefined ? {} : { base: port.base }),
    });
  }
  if (mappings.length === 0) {
    throw new SlotsError(`slot ${options.slot} on '${remote.name}' publishes no ports to tunnel`);
  }

  const args = sshTunnelArgs(remote.host, mappings);
  const stderr = { text: "" };
  const child = (options.spawnTunnel ?? defaultSpawn)(args);
  let spawnError: NodeJS.ErrnoException | null = null;
  let onSpawnError: ((error: NodeJS.ErrnoException) => void) | null = null;
  child.once("error", (error: NodeJS.ErrnoException) => {
    spawnError = error;
    onSpawnError?.(error);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr.text = (stderr.text + chunk.toString("utf8")).slice(-4000);
  });
  const pid = child.pid;
  if (pid === undefined) {
    const error =
      spawnError ??
      (await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 200);
        onSpawnError = (err) => {
          clearTimeout(timer);
          resolve(err);
        };
      }));
    if (error !== null) throw spawnSlotsError(error, remote.name);
    throw new SlotsError(`could not start an ssh tunnel to '${remote.name}'`);
  }
  try {
    await waitTunnelReady(
      child,
      mappings.map((mapping) => mapping.localPort),
      stderr,
      remote.name,
      () => spawnError,
    );
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
  // the stderr pipe would otherwise keep this process's event loop alive with the tunnel
  (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();

  // the OS start-time probe can lag a just-spawned process; retry before recording null
  let started = await processStartTime(pid);
  for (let attempt = 0; started === null && attempt < 4; attempt++) {
    await sleep(50);
    started = await processStartTime(pid);
  }
  if (started === null) {
    console.warn(
      `could not read the ssh tunnel's start time (pid ${pid}); ` +
        "cleanup commands will not be able to verify and stop it",
    );
  }
  const record: TunnelRecord = {
    pid,
    started,
    remote: remote.name,
    host: remote.host,
    slot: options.slot,
    ...(options.alias === undefined ? {} : { alias: options.alias }),
    mappings,
  };
  await mkdir(tunnelsDir(config), { recursive: true });
  await writePrivateFile(
    tunnelFile(config, remote.name, options.slot),
    JSON.stringify(record, null, 2) + "\n",
  );
  return record;
}

// A killed tunnel can keep its local sockets bound for a moment (Windows frees them
// lazily), so stopTunnel polls until every forwarded local port is bindable again.
async function waitForFreePorts(ports: number[]): Promise<void> {
  if (ports.length === 0) return;
  for (const deadline = Date.now() + KILL_TIMEOUT_MS; Date.now() < deadline;) {
    const held = await Promise.all(ports.map(async (port) => (await bindError(port)) !== null));
    if (!held.some(Boolean)) return;
    await sleep(40);
  }
}

/**
 * Kills the tunnel recorded for `remote`/`slot`. Same rules as watch.pid/focus.json:
 * only a pid that is alive AND has the recorded start time is killed; a live pid that
 * cannot be verified is left running and reported `unverified`.
 */
export async function stopTunnel(
  config: Config,
  remote: string,
  slot: number,
): Promise<"stopped" | "none" | "unverified"> {
  const file = tunnelFile(config, remote, slot);
  const record = await readTunnelRecord(file);
  if (record === null) return "none";
  const alive = record.pid > 0 && record.pid !== process.pid && isProcessAlive(record.pid);
  if (!alive) {
    await rm(file, { force: true });
    return "none";
  }
  const started = await processStartTime(record.pid);
  if (started === null || record.started === null) return "unverified";
  if (started === record.started) {
    try {
      process.kill(record.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return "unverified";
      // already gone
    }
    for (const deadline = Date.now() + KILL_TIMEOUT_MS; Date.now() < deadline;) {
      if (!isProcessAlive(record.pid)) break;
      await sleep(40);
    }
    if (isProcessAlive(record.pid)) {
      try {
        process.kill(record.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") return "unverified";
        // already gone
      }
      for (const deadline = Date.now() + KILL_TIMEOUT_MS; Date.now() < deadline;) {
        if (!isProcessAlive(record.pid)) break;
        await sleep(40);
      }
    }
    if (isProcessAlive(record.pid)) return "unverified";
    await waitForFreePorts(record.mappings.map((mapping) => mapping.localPort));
  }
  await rm(file, { force: true });
  return "stopped";
}

/**
 * Re-opens the tunnel of `record` with fresh remote ports. The old process is stopped
 * (verified) first, and each mapping tries its previous local port so bookmarks and
 * focused ports survive a reconnect.
 */
export async function reconnectTunnel(
  config: Config,
  remote: Remote,
  record: TunnelRecord,
  ports: TunnelPort[],
  spawnTunnel?: SpawnTunnel,
): Promise<TunnelRecord> {
  const stopped = await stopTunnel(config, remote.name, record.slot);
  if (stopped === "unverified") {
    console.warn(
      `the process recorded for the tunnel to '${remote.name}' slot ${record.slot} (pid ${record.pid}) ` +
        "cannot be verified; leaving it running and opening a new tunnel",
    );
  }
  const keepLocal = new Map(record.mappings.map((m) => [m.remotePort, m.localPort]));
  return openTunnel(config, {
    remote,
    slot: record.slot,
    alias: record.alias,
    ports,
    keepLocal,
    ...(spawnTunnel === undefined ? {} : { spawnTunnel }),
  });
}
