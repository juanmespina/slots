// Remote orchestration: what `slots <cmd> --remote <name>` and the tunnel-record
// auto-routing run. Every call that reaches ssh or tunnel state goes through `deps`,
// so tests substitute fakes instead of mocking modules or touching a network.

import { existsSync } from "node:fs";
import path from "node:path";
import { isSlotNumber } from "./alias.ts";
import { resolveTarget, type PortInfo, type SlotInfo, SlotsError } from "./commands.ts";
import { ConfigError, type Config } from "./config.ts";
import { focusedTarget, focusRemote, releaseFocus, type Forward } from "./focus.ts";
import {
  namedRemotes,
  remoteJson,
  remotePorts,
  remoteStream,
  resolveRemote,
  type Remote,
} from "./remotes.ts";
import {
  listTunnels,
  matchTunnel,
  openTunnel,
  readTunnelRecord,
  reconnectTunnel,
  stopTunnel,
  tunnelAlive,
  tunnelFile,
  type TunnelPort,
  type TunnelRecord,
  type TunnelStatus,
} from "./tunnel.ts";

const emit = (payload: object): void => {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
};

export interface RemoteDeps {
  namedRemotes: typeof namedRemotes;
  remoteJson: typeof remoteJson;
  remoteStream: typeof remoteStream;
  remotePorts: typeof remotePorts;
  resolveRemote: typeof resolveRemote;
  listTunnels: typeof listTunnels;
  matchTunnel: typeof matchTunnel;
  openTunnel: typeof openTunnel;
  readTunnelRecord: typeof readTunnelRecord;
  reconnectTunnel: typeof reconnectTunnel;
  stopTunnel: typeof stopTunnel;
  tunnelAlive: typeof tunnelAlive;
  releaseFocus: typeof releaseFocus;
  focusRemote: typeof focusRemote;
  focusedTarget: typeof focusedTarget;
}

const realDeps: RemoteDeps = {
  namedRemotes,
  remoteJson,
  remoteStream,
  remotePorts,
  resolveRemote,
  listTunnels,
  matchTunnel,
  openTunnel,
  readTunnelRecord,
  reconnectTunnel,
  stopTunnel,
  tunnelAlive,
  releaseFocus,
  focusRemote,
  focusedTarget,
};

type Deps = Partial<RemoteDeps>;
const dep = (deps: Deps): RemoteDeps => ({ ...realDeps, ...deps });

export interface RemoteFlagValues {
  branch?: string | undefined;
  worktree?: string[] | undefined;
  tail?: string | undefined;
  follow: boolean;
  snapshot?: string | undefined;
  hooks: boolean;
  force: boolean;
}

export interface RemoteRunArgs {
  slotArg?: string | undefined;
  extra: string[];
  /** `up`/`reset` service filters (positionals after the slot). */
  services: string[];
  values: RemoteFlagValues;
  /** Raw `exec` tail (<slot|alias>? <service> <cmd...>), `--` already dropped. */
  execTail: string[];
  json: boolean;
}

/** Runs a slot command against `remote`; shared by --remote and by remote auto-routing. */
export async function remoteDispatch(
  command: string,
  remote: Remote,
  config: Config,
  args: RemoteRunArgs,
  deps: Deps = {},
): Promise<void> {
  const d = dep(deps);
  const { slotArg, extra, services, values, execTail, json } = args;
  const positional = slotArg === undefined ? [] : [slotArg];
  switch (command) {
    case "up": {
      const result = (await d.remoteJson(remote, [
        "up",
        ...positional,
        ...(values.branch === undefined ? [] : ["--branch", values.branch]),
        ...(values.worktree ?? []).flatMap((worktree) => ["--worktree", worktree]),
        ...(values.force ? ["--force"] : []),
        ...services,
      ])) as unknown as {
        slot: number;
        alias?: string;
        project: string;
        repoDirs: Record<string, string>;
        ports: PortInfo[];
      };
      const ports: TunnelPort[] = (result.ports ?? [])
        .filter((port) => port.host !== undefined && (port.protocol ?? "tcp") === "tcp")
        .map((port) => ({
          service: port.service,
          remotePort: port.host as number,
          ...(port.base === undefined ? {} : { base: port.base }),
        }));
      for (const port of result.ports ?? []) {
        if (port.host === undefined) {
          console.warn(`${port.service}: Docker has not assigned a host port; it is not tunneled`);
        }
      }
      const tunnel =
        ports.length === 0
          ? null
          : await ensureTunnel(config, remote, result.slot, result.alias, ports, d);
      if (json) {
        emit({
          ok: true,
          remote: remote.name,
          ...result,
          ...(tunnel === null ? {} : { mappings: tunnel.record.mappings }),
        });
        return;
      }
      console.log(
        `Slot ${result.slot}${result.alias === undefined ? "" : ` (${result.alias})`} is up on '${remote.name}' (${remote.host}). Repos there:`,
      );
      for (const [name, dir] of Object.entries(result.repoDirs ?? {})) {
        console.log(`  ${name}: ${remote.host}:${dir}`);
      }
      for (const mapping of tunnel?.record.mappings ?? []) {
        const remapped = mapping.localPort !== mapping.remotePort;
        console.log(
          `  ${mapping.service}: http://localhost:${mapping.localPort} -> ${remote.name}:${mapping.remotePort}` +
            (remapped ? ` (local :${mapping.remotePort} was busy)` : ""),
        );
      }
      return;
    }
    case "down": {
      if (slotArg === undefined) {
        throw new SlotsError("'down --remote' needs a slot or alias", "usage");
      }
      const result = (await d.remoteJson(remote, [
        "down",
        slotArg,
        ...(values.force ? ["--force"] : []),
      ])) as unknown as { slot: number };
      // the argument may be an alias the tunnel record never saw; the slot number the
      // remote actually removed is the truth for local cleanup
      await d.releaseFocus(config, result.slot, remote.name);
      const stopped = await d.stopTunnel(config, remote.name, result.slot);
      if (stopped === "unverified") {
        console.warn(
          `the recorded tunnel process for '${remote.name}' slot ${result.slot} could not be verified; leaving it running`,
        );
      }
      if (json) emit({ ok: true, remote: remote.name, ...result });
      else console.log(`Slot ${result.slot} on '${remote.name}' removed.`);
      return;
    }
    case "stop":
    case "start":
      return d.remoteStream(remote, [command, ...positional]);
    case "context":
      return remoteContextCommand(remote, slotArg, args.json, deps);
    case "logs":
      return d.remoteStream(remote, [
        "logs",
        ...positional,
        ...extra.slice(0, 1),
        ...(values.tail === undefined ? [] : ["--tail", values.tail]),
        ...(values.follow ? ["--follow"] : []),
      ]);
    case "exec": {
      return d.remoteStream(remote, ["exec", ...remoteExecArgs(execTail)], {
        tty: process.stdin.isTTY === true,
      });
    }
    case "reset": {
      const result = await d.remoteJson(remote, [
        "reset",
        ...positional,
        ...(values.snapshot === undefined ? [] : ["--snapshot", values.snapshot]),
        ...(values.hooks ? ["--hooks"] : []),
        ...services,
      ]);
      if (json) emit({ ok: true, remote: remote.name, ...result });
      else console.log(`slot ${slotArg} on '${remote.name}' was reset`);
      return;
    }
    case "focus":
      return focusRemoteSlot(config, remote, slotArg, deps);
    default:
      throw new SlotsError(`'${command}' does not take --remote`, "usage");
  }
}

/**
 * The argument list the remote `exec` needs: the container command goes behind a
 * literal `--` so a flag like `--watch` or `--help` is not parsed as a slots option
 * on the remote (the local parser consumed the original `--`).
 */
export function remoteExecArgs(execTail: string[]): string[] {
  const [slotOrService, service, ...cmd] = execTail;
  if (service === undefined) return execTail;
  return [slotOrService as string, service, "--", ...cmd];
}

export async function remoteContextCommand(
  remote: Remote,
  slotArg: string | undefined,
  json: boolean,
  deps: Deps = {},
): Promise<void> {
  const d = dep(deps);
  const args = ["context", ...(slotArg === undefined ? [] : [slotArg])];
  if (json) {
    emit({ ok: true, remote: remote.name, ...(await d.remoteJson(remote, args)) });
    return;
  }
  return d.remoteStream(remote, args);
}

/**
 * The tunnel serving a remote slot: a live tunnel covering exactly the wanted remote
 * ports is reused, a stale or dead one is reconnected (previous local ports are tried
 * first so bookmarks survive), and a missing one is opened.
 */
export async function ensureTunnel(
  config: Config,
  remote: Remote,
  slot: number,
  alias: string | undefined,
  ports: TunnelPort[],
  deps: Deps = {},
): Promise<{ record: TunnelRecord; action: "reused" | "reopened" | "opened" }> {
  const d = dep(deps);
  const record = await d.readTunnelRecord(tunnelFile(config, remote.name, slot));
  if (record === null) {
    return {
      record: await d.openTunnel(config, {
        remote,
        slot,
        ...(alias === undefined ? {} : { alias }),
        ports,
      }),
      action: "opened",
    };
  }
  const wanted = new Set(ports.map((port) => port.remotePort));
  const covered =
    record.mappings.every((mapping) => wanted.has(mapping.remotePort)) &&
    record.mappings.length === wanted.size;
  if ((await d.tunnelAlive(record)) && covered) {
    return { record, action: "reused" };
  }
  return { record: await d.reconnectTunnel(config, remote, record, ports), action: "reopened" };
}

/**
 * `slots focus` on a remote slot: make sure its tunnel is alive and covers the slot's
 * current ports, then bind each canonical base port locally onto the tunnel.
 */
export async function focusRemoteSlot(
  config: Config,
  remote: Remote,
  slotArg: string | undefined,
  deps: Deps = {},
): Promise<void> {
  const d = dep(deps);
  if (slotArg === undefined) {
    throw new SlotsError("'focus' needs a slot or alias", "usage");
  }
  const { context, ports } = await d.remotePorts(remote, slotArg);
  if (ports.length > 0 && ports.every((port) => port.base === undefined)) {
    throw new SlotsError(
      `remote '${remote.name}' does not report canonical ports — update slots on ${remote.host}`,
    );
  }
  const { record, action } = await ensureTunnel(
    config,
    remote,
    context.slot,
    context.alias,
    ports,
    deps,
  );
  if (action === "opened") {
    console.log(`opened the tunnel to '${remote.name}' slot ${context.slot}`);
  } else if (action === "reopened") {
    console.log(`the tunnel to '${remote.name}' slot ${context.slot} is down; reconnected`);
  }
  const localPorts = new Map(record.mappings.map((m) => [m.remotePort, m.localPort]));
  const forwards: Forward[] = ports.flatMap((port) => {
    const localPort = localPorts.get(port.remotePort);
    if (port.base === undefined || localPort === undefined) return [];
    return [
      {
        service: port.service,
        protocol: "tcp",
        hostIp: null,
        base: port.base,
        remotePort: port.remotePort,
        target: localPort,
      },
    ];
  });
  await d.focusRemote({ config }, remote.name, context.slot, forwards);
}

/**
 * `slots reconnect [slot|alias] [--remote name]`: reopen dead tunnels. With no
 * argument every recorded tunnel is checked; a live tunnel is left alone.
 */
export async function reconnectCommand(
  config: Config,
  slotArg: string | undefined,
  remoteName: string | undefined,
  json: boolean,
  deps: Deps = {},
): Promise<void> {
  const d = dep(deps);
  let statuses = await d.listTunnels(config);
  if (remoteName !== undefined) {
    await d.resolveRemote(remoteName, config); // an unknown name is a usage error, not "no tunnels"
    statuses = statuses.filter((status) => status.record.remote === remoteName);
  }
  if (slotArg !== undefined) statuses = d.matchTunnel(statuses, slotArg);
  if (statuses.length === 0) {
    if (slotArg !== undefined || remoteName !== undefined) {
      throw new SlotsError("no remote slot tunnel matches", "usage");
    }
    if (json) emit({ ok: true, tunnels: [] });
    else console.log("no remote slot tunnels recorded");
    return;
  }
  const results: Record<string, unknown>[] = [];
  let failed = false;
  for (const status of statuses) {
    const { record } = status;
    try {
      const remote = await d.resolveRemote(record.remote, config);
      if (status.connected) {
        console.log(`tunnel to '${record.remote}' slot ${record.slot} is already connected`);
        results.push({ remote: record.remote, slot: record.slot, connected: true });
        continue;
      }
      const { ports } = await d.remotePorts(remote, String(record.slot));
      const fresh = await d.reconnectTunnel(config, remote, record, ports);
      console.log(`reconnected '${record.remote}' slot ${record.slot}:`);
      for (const mapping of fresh.mappings) {
        console.log(
          `  ${mapping.service}: http://localhost:${mapping.localPort} -> ${remote.name}:${mapping.remotePort}`,
        );
      }
      results.push({
        remote: record.remote,
        slot: record.slot,
        connected: true,
        mappings: fresh.mappings,
      });
    } catch (error) {
      failed = true;
      const message = (error as Error).message;
      console.warn(`could not reconnect '${record.remote}' slot ${record.slot}: ${message}`);
      results.push({ remote: record.remote, slot: record.slot, connected: false, error: message });
    }
  }
  if (json) emit({ ok: !failed, tunnels: results });
  if (failed) process.exitCode = 1;
}

/** Slots of one remote with host + tunnel annotation, for `ls` and `ls --remote`. */
async function remoteSlotsOf(
  remote: Remote,
  tunnels: TunnelStatus[],
  focused: { slot: number; remote?: string } | null,
  deps: Deps,
): Promise<SlotInfo[]> {
  const d = dep(deps);
  const payload = await d.remoteJson(remote, ["ls"], { timeout: 20_000 });
  const slots = (payload.slots ?? []) as SlotInfo[];
  for (const slot of slots) {
    slot.host = remote.name;
    const status = tunnels.find(
      (tunnel) => tunnel.record.remote === remote.name && tunnel.record.slot === slot.slot,
    );
    if (status !== undefined) {
      slot.tunnel = status.connected ? "connected" : "disconnected";
      if (status.connected) {
        const localPorts = new Map(status.record.mappings.map((m) => [m.remotePort, m.localPort]));
        for (const port of slot.ports) {
          const localPort = port.host === undefined ? undefined : localPorts.get(port.host);
          if (localPort !== undefined) port.localPort = localPort;
        }
      }
    }
    if (focused?.remote === remote.name && focused.slot === slot.slot) slot.focused = true;
  }
  return slots;
}

/** Every configured remote's slots; an unreachable remote warns and contributes none. */
export async function remoteSlotInfos(config: Config, deps: Deps = {}): Promise<SlotInfo[]> {
  const d = dep(deps);
  const remotes = await d.namedRemotes(config);
  if (remotes.size === 0) return [];
  const tunnels = await d.listTunnels(config);
  const focused = await d.focusedTarget(config);
  const groups = await Promise.all(
    [...remotes.values()].map(async (remote) => {
      try {
        return await remoteSlotsOf(remote, tunnels, focused, deps);
      } catch (error) {
        console.warn(`remote '${remote.name}' is unreachable: ${(error as Error).message}`);
        return [];
      }
    }),
  );
  return groups.flat();
}

export async function remoteLs(remote: Remote, config: Config, json: boolean, deps: Deps = {}) {
  const d = dep(deps);
  const tunnels = await d.listTunnels(config);
  const focused = await d.focusedTarget(config);
  const slots = await remoteSlotsOf(remote, tunnels, focused, deps);
  for (const info of slots) printRemoteSlot(info);
  if (json) emit({ ok: true, remote: remote.name, slots });
}

export function printRemoteSlot(info: SlotInfo): void {
  console.log(
    `slot ${info.slot}${info.alias === undefined ? "" : ` (${info.alias})`} on '${info.host}'` +
      `  ${info.status}` +
      `${info.tunnel === undefined ? "" : `  tunnel ${info.tunnel}`}` +
      `${info.focused ? "  (focused)" : ""}`,
  );
  for (const port of info.ports) {
    const remoteSide = port.host === undefined ? "not assigned" : `${info.host}:${port.host}`;
    console.log(
      `  ${port.service}: ` +
        (port.localPort === undefined
          ? `${remoteSide} (not forwarded locally)`
          : `http://localhost:${port.localPort} -> ${remoteSide}`),
    );
  }
}

/**
 * The unique remote whose tunnel records match `arg` (by alias or slot number); null
 * when none match, a usage error when more than one remote does.
 */
export async function remoteRoute(
  config: Config,
  arg: string,
  deps: Deps = {},
): Promise<Remote | null> {
  const d = dep(deps);
  const matches = d.matchTunnel(await d.listTunnels(config), arg);
  const names = [...new Set(matches.map((status) => status.record.remote))];
  if (names.length === 0) return null;
  if (names.length > 1) {
    throw new SlotsError(
      `'${arg}' matches remote slots on ${names.join(", ")}; pass --remote <name>`,
      "usage",
    );
  }
  return d.resolveRemote(names[0] as string, config);
}

/**
 * Route a slot/alias argument to a remote when nothing local answers it: an alias that
 * fails resolveTarget, or a slot number with no local slot folder. Local resolution is
 * tried first, so a local alias always wins over a same-named remote tunnel.
 */
export async function tryRemoteRoute(
  env: {
    cwd: string;
    configFile: string | undefined;
    /** Loads the project config when the argument resolves nowhere locally. */
    configFor: () => Promise<Config>;
  },
  arg: string,
  deps: Deps = {},
): Promise<Remote | null> {
  try {
    const target = await resolveTarget({
      arg,
      configFile: env.configFile,
      cwd: env.cwd,
    });
    // a slot number always "resolves"; route only when no local slot folder exists
    if (
      !isSlotNumber(arg) ||
      existsSync(path.join(target.config.slotsDir, target.config.name, arg))
    ) {
      return null;
    }
    return await remoteRoute(target.config, arg, deps);
  } catch (error) {
    // nothing local answered: an unknown alias, or no slots.yaml at all (a
    // remote-only caller without an explicit --config) — the remote tunnels get the last word
    const unresolved =
      (error instanceof SlotsError && error.message.startsWith("unknown alias")) ||
      (env.configFile === undefined &&
        error instanceof ConfigError &&
        error.message.startsWith("config file not found"));
    if (!unresolved) throw error;
    return await remoteRoute(await env.configFor(), arg, deps);
  }
}
