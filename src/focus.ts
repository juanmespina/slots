// `slots focus <slot>`: the slot's original (unshifted) published ports get bound on the
// host by a small node:net forwarder (focus-worker.ts) that pipes each connection to the
// slot's shifted ports, so fixed-port OAuth callbacks and bookmarks keep working without
// sudo, a proxy or /etc/hosts. `<slotsDir>/<name>/focus.json` records the worker pid and
// start-time token like watch.pid does, so a stale record never kills an unrelated pid.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { asObject, publishedPorts, type ComposeModel } from "./compose.ts";
import type { Config } from "./config.ts";
import { readSlotModel, serviceStates } from "./docker.ts";
import { SlotsError } from "./errors.ts";
import { isProcessAlive, processStartTime, withLockFile } from "./lock.ts";
import { assertSlot, paths, writePrivateFile, type CommandContext } from "./state.ts";

const READY_TIMEOUT_MS = 10_000;
const DEAD_TIMEOUT_MS = 3_000;
const DOCKER_PS_TIMEOUT_MS = 5_000;

interface FocusRecord {
  pid: number;
  /** Start-time token from processStartTime when the worker was spawned. */
  started: string | null;
  slot: number;
  /** Set when the focused slot lives on an SSH remote (focus.json stays local). */
  remote?: string;
  /** Required binds of the worker, so stopping can wait for the ports to free. */
  binds?: { host: string; port: number; ipv6Only?: boolean }[];
}

export interface Forward {
  service: string;
  protocol: string;
  hostIp: string | null;
  /** The port the main stack publishes, the one the worker binds. */
  base: number;
  /** The port slot N publishes, where connections are forwarded. */
  target: number;
  /** For a remote forward: the port on the remote host, for display only. */
  remotePort?: number;
}

// the slot and portStep a generated model was written with (x-slots extension field);
// recovering the base port needs the portStep that shifted it, not today's slots.yaml
export function recordedStep(model: ComposeModel, fallback: number): number {
  const meta = asObject(model["x-slots"]);
  return typeof meta?.portStep === "number" ? meta.portStep : fallback;
}

const focusFile = (config: Config): string => path.join(config.slotsDir, config.name, "focus.json");
const readyFile = (config: Config): string =>
  path.join(config.slotsDir, config.name, "focus.ready");

export async function readFocusRecord(file: string): Promise<FocusRecord | null> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as Partial<FocusRecord>;
    if (typeof data.pid !== "number" || typeof data.slot !== "number") return null;
    const binds = Array.isArray(data.binds)
      ? data.binds
          .filter(
            (bind): bind is { host: string; port: number; ipv6Only?: boolean } =>
              typeof bind === "object" &&
              bind !== null &&
              typeof bind.host === "string" &&
              typeof bind.port === "number",
          )
          // ipv6Only rides along: the release wait has to probe the same bind the
          // worker made, and a dual-stack probe misreads an IPv6-only port as held
          .map(({ host, port, ipv6Only }) => ({
            host,
            port,
            ...(ipv6Only === true ? { ipv6Only } : {}),
          }))
      : undefined;
    return {
      pid: data.pid,
      started: typeof data.started === "string" ? data.started : null,
      slot: data.slot,
      ...(typeof data.remote === "string" ? { remote: data.remote } : {}),
      ...(binds === undefined ? {} : { binds }),
    };
  } catch {
    return null;
  }
}

/**
 * The forwards a focus on `slot` needs, derived from the slot's generated model: the
 * worker binds `base` (what the main stack publishes) and dials `target` (the slot's
 * shifted port). Ephemeral (`published: 0`) and UDP entries have no canonical port to
 * claim and are left out.
 */
export function focusForwards(
  model: ComposeModel,
  slot: number,
  portStep: number,
  running?: ReadonlySet<string>,
): Forward[] {
  return publishedPorts(model).flatMap((entry) =>
    entry.protocol === "udp" || (running !== undefined && !running.has(entry.service))
      ? []
      : [
          {
            service: entry.service,
            protocol: entry.protocol,
            hostIp: entry.hostIp,
            base: entry.port - slot * portStep,
            target: entry.port,
          },
        ],
  );
}

function specForwards(forwards: Forward[]): {
  binds: { host: string; port: number; optional?: boolean; ipv6Only?: boolean }[];
  targetHost: string;
  targetPort: number;
}[] {
  return forwards.map(({ hostIp, base, target }) => ({
    // a compose port without host_ip binds both loopbacks like Docker does; the ::1 half
    // is optional so an IPv6-less host only loses v6 access instead of the whole focus.
    // A `::` publish is IPv6-only: without ipv6Only the listener goes dual-stack and
    // lets IPv4 peers through where Docker's bind does not.
    binds:
      hostIp === null
        ? [
            { host: "127.0.0.1", port: base },
            { host: "::1", port: base, optional: true },
          ]
        : [{ host: hostIp, port: base, ...(hostIp === "::" ? { ipv6Only: true } : {}) }],
    // the slot's container publishes on the same address family; a wildcard bind means
    // "any", so the shifted port is reached through that family's loopback
    targetHost:
      hostIp === null || hostIp === "0.0.0.0" ? "127.0.0.1" : hostIp === "::" ? "::1" : hostIp,
    targetPort: target,
  }));
}

// null when the port can be bound right now, the OS error otherwise. The probe
// must match the worker's bind: a `::` forward binds IPv6-only, so a dual-stack
// probe would report "in use" for an IPv4 holder the worker does not conflict with
async function bindError(host: string, port: number, ipv6Only = false): Promise<string | null> {
  const server = createServer();
  const error = await new Promise<Error | null>((resolve) => {
    server.once("error", resolve);
    server.listen({ port, host, ipv6Only }, () => resolve(null));
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return error === null ? null : ((error as NodeJS.ErrnoException).code ?? String(error));
}

async function waitForExit(pid: number): Promise<boolean> {
  for (const deadline = Date.now() + DEAD_TIMEOUT_MS; Date.now() < deadline;) {
    if (!isProcessAlive(pid)) return true;
    await sleep(30);
  }
  return !isProcessAlive(pid);
}

// A dead process can keep its socket bound for a moment (Windows frees it lazily), so
// callers that just killed the worker poll until the recorded binds are actually usable.
async function waitForFreePorts(
  binds: { host: string; port: number; ipv6Only?: boolean }[],
): Promise<void> {
  for (const deadline = Date.now() + DEAD_TIMEOUT_MS; Date.now() < deadline;) {
    const held = await Promise.all(
      binds.map(
        async ({ host, port, ipv6Only }) => (await bindError(host, port, ipv6Only)) !== null,
      ),
    );
    if (!held.some(Boolean)) return;
    await sleep(40);
  }
}

/**
 * Stops a recorded focus worker. Follows the watch.pid rules: a live pid is only killed
 * when its start-time token matches the record (a reused pid is left alone and only the
 * record is dropped); a pid whose start time cannot be read at all is left running and
 * reported `unverified` so the caller can warn instead of killing blind.
 */
async function stopFocus(config: Config): Promise<"stopped" | "none" | "unverified"> {
  const file = focusFile(config);
  const record = await readFocusRecord(file);
  if (record === null) {
    await rm(readyFile(config), { force: true });
    return "none";
  }
  const { pid } = record;
  const alive = pid > 0 && pid !== process.pid && isProcessAlive(pid);
  if (!alive) {
    await rm(file, { force: true });
    await rm(readyFile(config), { force: true });
    return "none";
  }
  const started = await processStartTime(pid);
  if (started === null || record.started === null) return "unverified";
  if (started === record.started) {
    process.kill(pid, "SIGTERM");
    if (!(await waitForExit(pid))) process.kill(pid, "SIGKILL");
    // the pid is dead before its listeners may be; a caller that binds next cannot wait
    if (record.binds) await waitForFreePorts(record.binds);
  }
  // either way the file stops describing a running worker: a verified one is dead now,
  // a mismatched one was never ours to kill
  await rm(file, { force: true });
  await rm(readyFile(config), { force: true });
  return "stopped";
}

async function waitReady(file: string, pid: number): Promise<{ ok: true } | { error: string }> {
  for (const deadline = Date.now() + READY_TIMEOUT_MS; Date.now() < deadline;) {
    if (existsSync(file)) {
      try {
        const data = JSON.parse(await readFile(file, "utf8")) as { ok?: boolean; error?: string };
        if (data.ok) return { ok: true };
        return { error: data.error ?? "the focus forwarder failed without a reason" };
      } catch {
        // partially written file: keep waiting
      }
    }
    if (!isProcessAlive(pid)) return { error: "the focus forwarder exited without reporting" };
    await sleep(25);
  }
  return { error: `the focus forwarder did not come up in ${READY_TIMEOUT_MS / 1000}s` };
}

async function spawnWorker(config: Config, forwards: Forward[]): Promise<number> {
  const ready = readyFile(config);
  await rm(ready, { force: true });
  const wanted = specForwards(forwards);
  // the port of a worker that just died may take a moment to free; retry briefly so a
  // focus switch is not flaky, then report whoever still holds the port
  const held: string[] = [];
  for (const deadline = Date.now() + 2_000; ;) {
    held.length = 0;
    for (const forward of wanted) {
      for (const bind of forward.binds) {
        const error = await bindError(bind.host, bind.port, bind.ipv6Only);
        if (error !== null && !bind.optional) held.push(`${bind.host}:${bind.port} (${error})`);
      }
    }
    if (held.length === 0 || Date.now() >= deadline) break;
    await sleep(80);
  }
  if (held.length > 0) {
    throw new SlotsError(
      `cannot focus: the original published port(s) are already in use:\n  ${held.join("\n  ")}\n` +
        "stop the program holding them (the main stack? `docker compose up` of the repo itself) first",
    );
  }
  const worker = fileURLToPath(
    new URL(`./focus-worker${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url),
  );
  const child = spawn(process.execPath, [worker, JSON.stringify({ ready, forwards: wanted })], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  const pid = child.pid;
  if (pid === undefined) throw new SlotsError("could not start the focus forwarder");
  const outcome = await waitReady(ready, pid);
  if ("error" in outcome) {
    if (isProcessAlive(pid)) process.kill(pid, "SIGKILL");
    await rm(ready, { force: true });
    throw new SlotsError(`could not start the focus forwarder: ${outcome.error}`);
  }
  await rm(ready, { force: true });
  return pid;
}

async function focusUnlocked({ config }: CommandContext, slot: number): Promise<void> {
  assertSlot(config, slot);
  const slotPaths = paths(config, slot, null);
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (model === null) {
    throw new SlotsError(`slot ${slot} is not brought up: run \`slots up ${slot}\` first`);
  }
  // only services with a running container get a forward: binding a stopped service's
  // base port would fail the whole focus for ports that have nothing to reach anyway.
  // An empty ps (project never created, or the query failed) keeps every declared
  // forward — the binds then just have no listener behind them.
  const states = await serviceStates(slotPaths.project, { timeout: DOCKER_PS_TIMEOUT_MS }).catch(
    () => new Map<string, string>(),
  );
  const running =
    states.size > 0
      ? new Set([...states].filter(([, s]) => s === "running").map(([n]) => n))
      : undefined;
  // a slot brought up before x-slots was recorded has no build-time portStep to
  // read back; say so instead of silently trusting today's slots.yaml
  if (typeof asObject(model["x-slots"])?.portStep !== "number") {
    console.warn(
      `slot ${slot}'s compose file has no recorded x-slots; ` +
        `using the current portStep (${config.portStep}) — focus targets are wrong if it changed since the up`,
    );
  }
  const forwards = focusForwards(model, slot, recordedStep(model, config.portStep), running);
  if (forwards.length === 0) {
    throw new SlotsError(`slot ${slot} has no running service with a published port to focus`);
  }
  const skipped = publishedPorts(model).filter(
    (entry) => entry.protocol === "udp" || (running !== undefined && !running.has(entry.service)),
  );
  for (const entry of skipped) {
    console.warn(
      entry.protocol === "udp"
        ? `service '${entry.service}': udp port ${entry.port} is not forwarded (focus is TCP only)`
        : `service '${entry.service}' is not running; its port ${entry.port} is not focused`,
    );
  }
  await startFocus(config, slot, undefined, forwards);
}

/**
 * Shared tail of focus/focusRemote: replace any running worker, record it, print the
 * forwards. `remote` marks the record so a remote focus never counts as a local slot's.
 */
async function startFocus(
  config: Config,
  slot: number,
  remote: string | undefined,
  forwards: Forward[],
): Promise<void> {
  await mkdir(path.dirname(focusFile(config)), { recursive: true });
  const previous = await stopFocus(config);
  if (previous === "unverified") {
    const record = await readFocusRecord(focusFile(config));
    console.warn(
      `a process recorded as 'slots focus' (pid ${record?.pid}) is running but its start ` +
        "time cannot be verified; leaving it running",
    );
  }
  const pid = await spawnWorker(config, forwards);
  // the OS start-time probe can lag a just-spawned process; give it a moment before
  // recording `null`, which would make the worker unverifiable forever after
  let started = await processStartTime(pid);
  for (let attempt = 0; started === null && attempt < 4; attempt++) {
    await sleep(50);
    started = await processStartTime(pid);
  }
  if (started === null) {
    console.warn(
      `could not read the focus worker's start time (pid ${pid}); ` +
        "'slots focus --off' will not be able to verify and stop it",
    );
  }
  await writePrivateFile(
    focusFile(config),
    JSON.stringify({
      pid,
      started,
      slot,
      ...(remote === undefined ? {} : { remote }),
      // stopFocus waits on these: a killed worker releases its binds a beat after it dies
      binds: specForwards(forwards).flatMap((forward) =>
        forward.binds.filter((bind) => !bind.optional),
      ),
    } satisfies FocusRecord) + "\n",
  );

  console.log(`slot ${slot}${remote === undefined ? "" : ` on '${remote}'`} is focused:`);
  for (const { service, base, target, remotePort } of forwards) {
    const dest = remote === undefined ? String(target) : `${remote}:${remotePort ?? target}`;
    console.log(`  ${service}: http://localhost:${base} -> ${dest}`);
  }
}

/**
 * `slots focus <slot>`: forward the slot's original published ports to its shifted ones.
 * The `focus` lock serializes focus/focusOff/releaseFocus across slots: all of them swap
 * the same base ports and `focus.json`.
 */
export async function focus(context: CommandContext, slot: number): Promise<void> {
  await withLockFile(context.config, "focus", () => focusUnlocked(context, slot));
}

async function focusOffUnlocked({ config }: CommandContext): Promise<void> {
  const record = await readFocusRecord(focusFile(config));
  const stopped = await stopFocus(config);
  if (stopped === "unverified") {
    console.warn(
      `a process recorded as 'slots focus' (pid ${record?.pid}) is running but its start ` +
        `time cannot be verified; stop it yourself or delete ${focusFile(config)}`,
    );
    return;
  }
  if (record === null) {
    console.log("no slot is focused");
  } else {
    console.log(
      `released focus on slot ${record.slot}${record.remote === undefined ? "" : ` on '${record.remote}'`}`,
    );
  }
}

/** `slots focus --off`: release the focused slot's original ports. */
export async function focusOff(context: CommandContext): Promise<void> {
  await withLockFile(context.config, "focus", () => focusOffUnlocked(context));
}

/**
 * `slots focus <slot|alias> --remote <name>`: the forwards' `base` ports are bound
 * locally and `target` is the tunnel's 127.0.0.1 port for each remote published port.
 * No assertSlot: the remote's maxSlots decides what a legal slot number is.
 */
export async function focusRemote(
  context: CommandContext,
  remote: string,
  slot: number,
  forwards: Forward[],
): Promise<void> {
  if (forwards.length === 0) {
    throw new SlotsError(`slot ${slot} on '${remote}' has no canonical port to focus`);
  }
  await withLockFile(context.config, "focus", () =>
    startFocus(context.config, slot, remote, forwards),
  );
}

async function releaseFocusUnlocked(
  config: Config,
  slot: number,
  remote: string | undefined,
): Promise<void> {
  const record = await readFocusRecord(focusFile(config));
  if (record?.slot !== slot || record.remote !== remote) return;
  const stopped = await stopFocus(config);
  if (stopped === "unverified") {
    console.warn(
      `a process recorded as 'slots focus' (pid ${record.pid}) is running but its start ` +
        "time cannot be verified; leaving it running",
    );
  } else if (stopped === "stopped") {
    console.log(`released focus on slot ${slot}${remote === undefined ? "" : ` on '${remote}'`}`);
  }
}

/** `slots down` calls this so removing the focused slot also releases its ports. */
export async function releaseFocus(config: Config, slot: number, remote?: string): Promise<void> {
  await withLockFile(config, "focus", () => releaseFocusUnlocked(config, slot, remote));
}

/** The verified focus record's target; for `slots ls`/`context` and remote `down`. */
export async function focusedTarget(
  config: Config,
): Promise<{ slot: number; remote?: string } | null> {
  const record = await readFocusRecord(focusFile(config));
  if (record === null || !isProcessAlive(record.pid)) return null;
  const started = await processStartTime(record.pid);
  if (started === null || started !== record.started) return null;
  return { slot: record.slot, ...(record.remote === undefined ? {} : { remote: record.remote }) };
}

/** The slot whose focus worker is verifiably running, for `slots ls`; null otherwise. */
export async function focusedSlot(config: Config): Promise<number | null> {
  const target = await focusedTarget(config);
  return target !== null && target.remote === undefined ? target.slot : null;
}
