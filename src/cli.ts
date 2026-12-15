#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { aliasForBranch } from "./alias.ts";
import { isSlotNumber } from "./alias.ts";
import {
  down,
  exec,
  findSlotFromFolder,
  logs,
  ls,
  push,
  resolveTarget,
  showContext,
  start,
  stop,
  up,
  watch,
  type PortInfo,
  type SlotInfo,
  SlotsError,
} from "./commands.ts";
import { ConfigError, loadConfig, type Config } from "./config.ts";
import type { ErrorCode } from "./errors.ts";
import {
  focus,
  focusOff,
  focusRemote,
  focusedTarget,
  releaseFocus,
  type Forward,
} from "./focus.ts";
import { init } from "./init.ts";
import { collectDoctor, doctor } from "./preflight.ts";
import { divertStreamedOutput } from "./process.ts";
import {
  namedRemotes,
  remoteAdd,
  remoteJson,
  remotePorts,
  remoteRemove,
  remoteStream,
  resolveRemote,
  verifyRemote,
  type Remote,
} from "./remotes.ts";
import { lookupFolder } from "./registry.ts";
import { listSnapshots, removeSnapshot, reset, snapshot } from "./snapshot.ts";
import {
  listTunnels,
  matchTunnel,
  openTunnel,
  readTunnelRecord,
  reconnectTunnel,
  stopTunnel,
  tunnelAlive,
  tunnelFile,
  type TunnelStatus,
} from "./tunnel.ts";

// which options each command understands; anything else is rejected instead of ignored
const COMMAND_OPTIONS: Record<string, string[]> = {
  init: ["compose", "config", "force", "help"],
  up: ["config", "branch", "worktree", "force", "remote", "json", "help"],
  down: ["config", "force", "remote", "json", "help"],
  stop: ["config", "remote", "help"],
  start: ["config", "remote", "help"],
  watch: ["config", "help"],
  ls: ["config", "remote", "json", "help"],
  push: ["config", "help"],
  context: ["config", "remote", "json", "help"],
  focus: ["config", "off", "remote", "help"],
  logs: ["config", "tail", "follow", "remote", "help"],
  exec: ["config", "remote", "help"],
  snapshot: ["config", "json", "help"],
  reset: ["config", "snapshot", "hooks", "remote", "json", "help"],
  doctor: ["remote", "json", "help"],
  remote: ["config", "bin", "json", "help"],
  reconnect: ["config", "remote", "json", "help"],
};

const USAGE = `Usage: slots <command> [slot|alias] [options]

Commands:
  init [--compose <file>] [--config <file>] [--force]
                              inspect the compose file in this folder and write a
                              starting slots.yaml
  up <slot|task> [--branch <name>] [--worktree <repo>=<path>]... [service...]
                              create or update a slot; a task name picks the lowest
                              free slot and records it as the slot's alias, so later
                              commands take it instead of a number; inside a slot
                              folder the slot is found by itself
  down <slot|alias> [--force] remove a slot (refuses if work would be lost)
  stop <slot|alias>           stop the containers of a slot; containers, volumes
                              and clones stay
  start <slot|alias>          start the stopped containers of a slot again; it
                              does not rebuild, re-clone or run the onUp hooks
                              (use 'up' for that)
  ls [--json]                 list slots, local and on every configured remote
  push <slot|alias>           push the current branch of each repo of the slot to its
                              origin remote (clones and worktrees alike)
  context [slot|alias] [--json]
                              print how to run and test a slot; without a slot,
                              the slot that contains the current folder
  watch <slot|alias>          run 'docker compose watch' for the slot
  snapshot [name] [--json]    capture schema data for every configured
                              snapshots.<name> service while it stays running;
                              'snapshot ls' and 'snapshot rm <name>' manage stored
                              snapshots
  reset <slot|alias> [--snapshot <name>] [--hooks] [service...] [--json]
                              restore a slot's captured databases and volumes;
                              '--hooks' re-runs the onUp hooks after restoring
  logs [slot|alias] [service] [--tail <n>] [--follow]
                              print a slot's logs; --tail defaults to 100 so a
                              plain call never hangs
  exec [slot|alias] <service> [--] <cmd...>
                              run a command inside a service of the slot; -T is
                              added when stdin is not a terminal
  focus <slot|alias>          bind the slot's original published ports on the host
                              (localhost:3000 -> the slot's 3100), so fixed-port
                              logins work; 'focus --off' releases them
  remote add <name> <ssh-host> <remote-path> [--bin <path>]
                              verify and save a remote machine that runs slots
  remote ls [--json]          list configured remotes
  remote rm <name>            drop a remote saved in ~/.slots/remotes.json
  remote check <name>         re-verify ssh and the remote slots install
  reconnect [slot|alias] [--remote <name>] [--json]
                              reopen dead ssh tunnels to remote slots
  doctor [--json]             check that slots' prerequisites are installed

Options:
  --config <file>       slots.yaml to use (default: ./slots.yaml; inside a slot
                        folder: the one recorded in the slots registry; for
                        'init': the file to write)
  --compose <file>      compose file to inspect (init; default: auto-detect
                        compose.yaml, compose.yml, docker-compose.yaml,
                        docker-compose.yml in the current folder)
  --branch <name>       branch to check out in every cloned repo (up); without a
                        task name it also names the slot
  --worktree <repo>=<path>
                        use an existing worktree for <repo> (up, repeatable)
  --remote <name>       run the command on the named remote (up, ls, down, stop,
                        start, context, logs, exec, reset, focus, reconnect,
                        doctor); slot/alias commands without --remote also find
                        remote slots whose tunnel is recorded
  --bin <path>          slots binary on the remote (remote add; default: probe
                        the remote PATH and the usual install folders)
  --tail <n>            lines per service (logs; default 100)
  --follow              keep printing new lines (logs; default is one shot)
  --snapshot <name>     snapshot to restore (reset; default 'default')
  --hooks               re-run the onUp hooks after a reset restores
  --json                machine-readable result on stdout; diagnostics go to
                        stderr and errors print {"ok":false,"code","message"}
                        (up, down, ls, context, snapshot, reset, doctor,
                        remote, reconnect)
  --force               overwrite the file (init); skip the safety checks (down);
                        skip the resource safety block (up)
  --off                 release the focused slot's original ports (focus)
  -h, --help            show this help

Exit codes: 0 ok, 1 general error, 2 usage or config error, 3 slot busy, 4 a
safety check refused.
`;

// --json takes effect before the command runs so its diagnostics land on stderr;
// read by the catch block to choose the structured error payload
let jsonRequested = false;

const emit = (payload: object): void => {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
};

const EXIT_CODES: Record<ErrorCode, number> = {
  general: 1,
  usage: 2,
  config: 2,
  busy: 3,
  safety: 4,
};

// options that consume the next token as their value
const VALUE_OPTIONS = new Set([
  "--config",
  "--compose",
  "--branch",
  "--worktree",
  "--tail",
  "--snapshot",
  "--remote",
  "--bin",
]);

// slot/alias commands that may route to a remote slot when nothing local matches
const ROUTABLE = new Set([
  "down",
  "stop",
  "start",
  "context",
  "logs",
  "exec",
  "focus",
  "reset",
  "reconnect",
]);

async function main(): Promise<void> {
  let argv = process.argv.slice(2);
  // `exec <slot|alias>? <service> <cmd...>`: the command keeps its own flags, so its tail
  // is cut out of argv before parseArgs runs and handed to the exec branch directly.
  // Long options (--config, --help) still belong to slots wherever they sit before `--`;
  // short flags (-c, -la) and everything after `--` belong to the container command.
  // Only `exec` as the command word triggers this, not a value that happens to say "exec".
  let execTail: string[] = [];
  {
    let i = 0;
    let token: string | undefined;
    while ((token = argv[i]) !== undefined && token.startsWith("-")) {
      i += VALUE_OPTIONS.has(token) ? 2 : 1;
    }
    if (argv[i] === "exec") {
      const tail = argv.slice(i + 1);
      const sep = tail.indexOf("--");
      const head = sep === -1 ? tail : tail.slice(0, sep);
      const kept: string[] = [];
      const raw: string[] = [];
      for (let k = 0; k < head.length; k++) {
        const t = head[k] as string;
        if (VALUE_OPTIONS.has(t)) {
          kept.push(t);
          if (k + 1 < head.length) kept.push(head[++k] as string);
        } else if (t === "-h" || t.startsWith("--")) {
          kept.push(t);
        } else {
          raw.push(t);
        }
      }
      execTail = sep === -1 ? raw : [...raw, ...tail.slice(sep + 1)];
      argv = [...argv.slice(0, i + 1), ...kept];
    }
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string" },
      compose: { type: "string" },
      branch: { type: "string" },
      worktree: { type: "string", multiple: true },
      tail: { type: "string" },
      follow: { type: "boolean", default: false },
      snapshot: { type: "string" },
      hooks: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      off: { type: "boolean", default: false },
      remote: { type: "string" },
      bin: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  jsonRequested = values.json;

  const [command, slotArg, ...extra] = positionals;
  const services = command === "up" || command === "reset" ? extra : [];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  if (
    !["up", "reset", "logs", "exec", "remote"].includes(command) &&
    !(command === "snapshot" && slotArg === "rm" && extra.length === 1) &&
    extra.length > 0
  ) {
    throw new SlotsError(`unexpected argument '${extra[0]}'`, "usage");
  }
  if (command === "doctor") {
    if (slotArg !== undefined) throw new SlotsError(`unexpected argument '${slotArg}'`, "usage");
    if (
      ["config", "compose", "branch", "worktree", "tail", "snapshot", "bin"].some(
        (k) => values[k as never] !== undefined,
      ) ||
      values.force ||
      values.follow ||
      values.hooks
    ) {
      throw new SlotsError("'doctor' takes only --remote and --json", "usage");
    }
    if (values.remote !== undefined) {
      const config = await optionalConfig(values.config);
      const remote = await resolveRemote(values.remote, config);
      const { checks } = await verifyRemote(remote);
      if (jsonRequested) {
        emit({ ok: checks.every((check) => check.ok), remote: remote.name, checks });
      } else {
        console.log(`remote '${remote.name}' (${remote.host}):`);
        for (const check of checks) console.log(`${check.ok ? "ok" : "FAIL"}  ${check.detail}`);
      }
      if (!checks.every((check) => check.ok)) process.exitCode = 1;
      return;
    }
    if (jsonRequested) {
      const report = await collectDoctor();
      emit({ ok: report.checks.every((status) => status.ok), ...report });
      if (!report.checks.every((status) => status.ok)) process.exitCode = 1;
      return;
    }
    if (!(await doctor())) process.exitCode = 1;
    return;
  }
  const commands = new Set([
    "init",
    "up",
    "down",
    "stop",
    "start",
    "watch",
    "ls",
    "push",
    "context",
    "focus",
    "logs",
    "exec",
    "snapshot",
    "reset",
    "remote",
    "reconnect",
  ]);
  if (!commands.has(command)) {
    throw new SlotsError(`unknown command '${command}'\n\n${USAGE}`, "usage");
  }
  // a slot argument to a slot-less command would be silently ignored otherwise
  if (["ls", "doctor", "init"].includes(command) && slotArg !== undefined) {
    throw new SlotsError(`unexpected argument '${slotArg}'`, "usage");
  }
  for (const key of [
    "config",
    "compose",
    "branch",
    "worktree",
    "force",
    "off",
    "json",
    "tail",
    "follow",
    "snapshot",
    "hooks",
    "remote",
    "bin",
  ] as const) {
    const used =
      key === "force" || key === "off" || key === "json" || key === "follow" || key === "hooks"
        ? values[key]
        : values[key] !== undefined;
    if (used && !(COMMAND_OPTIONS[command] ?? []).includes(key)) {
      throw new SlotsError(`'${command}' does not take --${key}`, "usage");
    }
  }
  if (command === "init") {
    return init({ compose: values.compose, config: values.config, force: values.force });
  }

  // with --json every human line goes to stderr so stdout carries the payload only
  if (jsonRequested) {
    divertStreamedOutput();
    console.log = (...args: unknown[]) => console.error(...args);
    console.warn = (...args: unknown[]) => console.error(...args);
  }

  if (command === "remote") {
    return remoteCommands(slotArg, extra, values.config, values.bin);
  }

  if (command === "reconnect") {
    return reconnectCommand(slotArg, values.remote, values.config);
  }

  if (command === "ls") {
    const config = await configFor(process.cwd(), values.config);
    if (values.remote !== undefined) {
      return remoteLs(await resolveRemote(values.remote, config), config);
    }
    const context = { config };
    const slots: SlotInfo[] = [];
    await ls(context, slots);
    const remoteSlots = await remoteSlotInfos(config);
    for (const info of remoteSlots) printRemoteSlot(info);
    if (jsonRequested) emit({ ok: true, slots: [...slots, ...remoteSlots] });
    return;
  }

  // an explicit --remote bypasses every local slot lookup
  if (values.remote !== undefined) {
    const config = await configFor(process.cwd(), values.config);
    const remote = await resolveRemote(values.remote, config);
    return remoteDispatch(command, remote, config, { slotArg, extra, services, values, execTail });
  }

  if (command === "snapshot") {
    const context = { config: await configFor(process.cwd(), values.config) };
    if (slotArg === "ls") {
      const snapshots = await listSnapshots(context);
      if (jsonRequested) emit({ ok: true, snapshots });
      return;
    }
    if (slotArg === "rm") {
      if (extra.length !== 1) throw new SlotsError("'snapshot rm' needs a snapshot name", "usage");
      await removeSnapshot(context, extra[0] as string);
      if (jsonRequested) emit({ ok: true, removed: extra[0] });
      return;
    }
    const saved = await snapshot(context, slotArg);
    if (jsonRequested) emit({ ok: true, ...saved });
    return;
  }

  // commands call ensurePrerequisites() after their own argument validation, so a bad
  // argument never pays the Docker probes and a stopped engine reports its real cause.
  // Every slot command takes <slot|alias>; without one the slot comes from the folder.
  const targetOf = (arg: string | undefined) =>
    resolveTarget({ arg, configFile: values.config, cwd: process.cwd() });

  // Local resolution first: an alias that resolves locally always wins. A remote slot
  // is found only through its recorded tunnel — an unknown local alias, or a slot
  // number that exists in no local slot folder, routes when exactly one remote matches.
  const remoteRoute = async (arg: string, config?: Config): Promise<Remote | null> => {
    const use = config ?? (await configFor(process.cwd(), values.config));
    const matches = matchTunnel(await listTunnels(use), arg).filter(
      (status, index, all) =>
        all.findIndex((other) => other.record.remote === status.record.remote) === index,
    );
    if (matches.length === 0) return null;
    const names = [...new Set(matches.map((status) => status.record.remote))];
    if (names.length > 1) {
      throw new SlotsError(
        `'${arg}' matches remote slots on ${names.join(", ")}; pass --remote <name>`,
        "usage",
      );
    }
    return resolveRemote(names[0] as string, use);
  };

  if (command === "up") {
    const target = await resolveTarget({
      arg: slotArg,
      configFile: values.config,
      cwd: process.cwd(),
      allowNew: true,
      branch: values.branch,
      newAlias: values.branch === undefined ? undefined : aliasForBranch(values.branch),
    });
    const result = await up({ config: target.config }, target.slot, {
      branch: values.branch,
      worktrees: values.worktree,
      services,
      alias: target.alias,
      force: values.force,
    });
    if (jsonRequested) emit({ ok: true, ...result });
    return;
  }

  if (command === "context") {
    if (slotArg !== undefined) {
      const remote = await tryRemoteRoute(command, slotArg);
      if (remote !== null) return remoteContextCommand(remote, slotArg);
    }
    const target = await targetOf(slotArg);
    const info = await showContext(target.config, target.slot);
    if (jsonRequested) emit({ ok: true, ...info });
    return;
  }

  if (command === "logs") {
    // inside a slot folder the first positional may be the service, not the slot
    let service = extra[0];
    let target;
    try {
      target = await targetOf(slotArg);
    } catch (error) {
      if (!(error instanceof SlotsError) || !error.message.startsWith("unknown alias")) {
        throw error;
      }
      const remote = await tryRemoteRoute(command, slotArg as string);
      if (remote !== null) {
        return remoteStream(remote, [
          "logs",
          slotArg as string,
          ...(service === undefined ? [] : [service]),
          ...(values.tail === undefined ? [] : ["--tail", values.tail]),
          ...(values.follow ? ["--follow"] : []),
        ]);
      }
      target = await targetOf(undefined);
      service = slotArg;
    }
    if (extra.length > 1) throw new SlotsError(`unexpected argument '${extra[1]}'`, "usage");
    const tail = values.tail === undefined ? undefined : Number(values.tail);
    return logs({ config: target.config }, target.slot, {
      service,
      tail,
      follow: values.follow,
    });
  }

  if (command === "exec") {
    // execTail is <slot|alias>? <service> <cmd...> exactly as typed; -- before the
    // command is optional and dropped
    let [slotOrService, service, ...cmd] = execTail;
    let target;
    try {
      target = await targetOf(slotOrService);
    } catch (error) {
      if (!(error instanceof SlotsError) || !error.message.startsWith("unknown alias")) {
        throw error;
      }
      if (slotOrService !== undefined) {
        const remote = await tryRemoteRoute(command, slotOrService);
        if (remote !== null) {
          return remoteStream(remote, ["exec", ...execTail], {
            tty: process.stdin.isTTY === true,
          });
        }
      }
      target = await targetOf(undefined);
      service = slotOrService;
      cmd = execTail.slice(1);
    }
    if (cmd[0] === "--") cmd = cmd.slice(1);
    if (service === undefined || cmd.length === 0) {
      throw new SlotsError("'exec' needs a service and a command", "usage");
    }
    return exec({ config: target.config }, target.slot, service, cmd);
  }

  // --off releases whatever is focused; it never needs a slot of its own
  if (command === "focus" && values.off) {
    if (slotArg !== undefined) {
      throw new SlotsError("'focus' takes a slot or --off, not both", "usage");
    }
    return focusOff({ config: await configFor(process.cwd(), values.config) });
  }

  // A slot/alias argument that resolves to a remote tunnel routes the command there.
  let remoteTarget: Remote | null = null;
  if (slotArg !== undefined && ROUTABLE.has(command)) {
    remoteTarget = await tryRemoteRoute(command, slotArg);
  }
  if (remoteTarget !== null) {
    return remoteDispatch(command, remoteTarget, await configFor(process.cwd(), values.config), {
      slotArg,
      extra,
      services,
      values,
      execTail,
    });
  }

  const target = await targetOf(slotArg);
  const context = { config: target.config };

  switch (command) {
    case "down": {
      const result = await down(context, target.slot, values.force);
      if (jsonRequested) emit({ ok: true, ...result });
      return;
    }
    case "stop":
      return stop(context, target.slot);
    case "start":
      return start(context, target.slot);
    case "watch":
      return watch(context, target.slot);
    case "push":
      return push(context, target.slot);
    case "focus":
      return focus(context, target.slot);
    case "reset": {
      const result = await reset(context, target.slot, {
        snapshot: values.snapshot,
        services,
        hooks: values.hooks || undefined,
      });
      if (jsonRequested) emit({ ok: true, alias: target.alias, ...result });
      return;
    }
    default:
      throw new SlotsError(`unknown command '${command}'\n\n${USAGE}`, "usage");
  }

  // Route a slot/alias argument to a remote when nothing local answers it: an alias
  // that fails resolveTarget, or a slot number with no local slot folder. Local
  // resolution is tried inside, so ordering with the local commands is unchanged.
  async function tryRemoteRoute(command: string, arg: string): Promise<Remote | null> {
    try {
      const target = await targetOf(arg);
      // a slot number always "resolves"; route only when no local slot folder exists
      if (
        !isSlotNumber(arg) ||
        existsSync(path.join(target.config.slotsDir, target.config.name, arg))
      ) {
        return null;
      }
      return await remoteRoute(arg, target.config);
    } catch (error) {
      if (!(error instanceof SlotsError) || !error.message.startsWith("unknown alias")) {
        throw error;
      }
      return await remoteRoute(arg);
    }
  }
}

// The local config for command output when none can be loaded (a remote-only call from
// a folder without slots.yaml must not fail on it); undefined means "no yaml remotes".
async function optionalConfig(configFile: string | undefined): Promise<Config | undefined> {
  try {
    return await configFor(process.cwd(), configFile);
  } catch {
    return undefined;
  }
}

// Where a command without --config finds its slots.yaml: the slot's recorded config when
// cwd is inside a slot folder (registry, then ~/.slots scan), else ./slots.yaml.
async function configFor(cwd: string, configFile: string | undefined) {
  if (configFile !== undefined) return loadConfig(configFile);
  const registered = await lookupFolder(cwd);
  if (registered) return loadConfig(registered.configFile);
  try {
    const found = findSlotFromFolder(cwd, path.join(homedir(), ".slots"));
    if (found.config !== undefined) return loadConfig(found.config);
  } catch (error) {
    if (
      !(error instanceof SlotsError) ||
      !error.message.startsWith("this folder is not part of a slot")
    ) {
      throw error;
    }
  }
  if (existsSync(path.join(cwd, "slots.yaml"))) {
    return loadConfig(path.join(cwd, "slots.yaml"));
  }
  return loadConfig("slots.yaml");
}

/** `slots remote <add|ls|rm|check>` — manage the named remotes in ~/.slots/remotes.json. */
async function remoteCommands(
  sub: string | undefined,
  args: string[],
  configFile: string | undefined,
  bin: string | undefined,
): Promise<void> {
  switch (sub) {
    case "add": {
      const [name, host, remotePath] = args;
      if (args.length !== 3) {
        throw new SlotsError("'remote add' needs <name> <ssh-host> <remote-path>", "usage");
      }
      const added = await remoteAdd(name as string, {
        host: host as string,
        path: remotePath as string,
        ...(bin === undefined ? {} : { bin }),
      });
      if (jsonRequested) {
        emit({ ok: true, remote: added });
      } else {
        console.log(
          `remote '${added.name}' saved: ssh ${added.host}, project ${added.path} (slots at ${added.bin})`,
        );
      }
      return;
    }
    case "ls": {
      if (args.length !== 0) throw new SlotsError(`unexpected argument '${args[0]}'`, "usage");
      const remotes = await namedRemotes(await optionalConfig(configFile));
      if (jsonRequested) {
        emit({ ok: true, remotes: Object.fromEntries(remotes) });
        return;
      }
      if (remotes.size === 0) {
        console.log("No remotes configured. Add one with 'slots remote add'.");
        return;
      }
      for (const remote of remotes.values()) {
        console.log(
          `${remote.name}  ssh ${remote.host}  ${remote.path}` +
            `${remote.bin === undefined ? "" : `  (slots at ${remote.bin})`}  [${remote.source}]`,
        );
      }
      return;
    }
    case "rm": {
      if (args.length !== 1) throw new SlotsError("'remote rm' needs a remote name", "usage");
      const name = args[0] as string;
      await remoteRemove(name, await optionalConfig(configFile));
      if (jsonRequested) emit({ ok: true, removed: name });
      else console.log(`remote '${name}' removed`);
      return;
    }
    case "check": {
      if (args.length !== 1) throw new SlotsError("'remote check' needs a remote name", "usage");
      const name = args[0] as string;
      const remote = await resolveRemote(name, await optionalConfig(configFile));
      const checked = await verifyRemote(remote);
      if (jsonRequested) {
        emit({
          ok: checked.checks.every((check) => check.ok),
          remote: name,
          bin: checked.bin,
          checks: checked.checks,
        });
        if (!checked.checks.every((check) => check.ok)) process.exitCode = 1;
        return;
      }
      console.log(`remote '${name}' (${remote.host}:${remote.path}), slots at ${checked.bin}:`);
      for (const check of checked.checks) {
        console.log(`${check.ok ? "ok" : "FAIL"}  ${check.detail}`);
      }
      if (!checked.checks.every((check) => check.ok)) process.exitCode = 1;
      return;
    }
    default:
      throw new SlotsError(`'remote' needs a subcommand: add, ls, rm or check`, "usage");
  }
}

interface RemoteArgs {
  slotArg?: string | undefined;
  extra: string[];
  services: string[];
  values: {
    branch?: string | undefined;
    worktree?: string[] | undefined;
    tail?: string | undefined;
    follow: boolean;
    snapshot?: string | undefined;
    hooks: boolean;
    force: boolean;
  };
  execTail: string[];
}

/** Runs a slot command against `remote`; shared by --remote and by remote auto-routing. */
async function remoteDispatch(
  command: string,
  remote: Remote,
  config: Config,
  args: RemoteArgs,
): Promise<void> {
  const { slotArg, extra, services, values, execTail } = args;
  const positional = slotArg === undefined ? [] : [slotArg];
  switch (command) {
    case "up": {
      const result = (await remoteJson(remote, [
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
      const ports = (result.ports ?? []).filter((port) => port.host !== undefined);
      for (const port of result.ports ?? []) {
        if (port.host === undefined) {
          console.warn(`${port.service}: Docker has not assigned a host port; it is not tunneled`);
        }
      }
      const record =
        ports.length === 0
          ? null
          : await openTunnel(config, {
              remote,
              slot: result.slot,
              ...(result.alias === undefined ? {} : { alias: result.alias }),
              ports: ports.map((port) => ({
                service: port.service,
                remotePort: port.host as number,
                ...(port.base === undefined ? {} : { base: port.base }),
              })),
            });
      if (jsonRequested) {
        emit({
          ok: true,
          remote: remote.name,
          ...result,
          ...(record === null ? {} : { mappings: record.mappings }),
        });
        return;
      }
      console.log(
        `Slot ${result.slot}${result.alias === undefined ? "" : ` (${result.alias})`} is up on '${remote.name}' (${remote.host}). Repos there:`,
      );
      for (const [name, dir] of Object.entries(result.repoDirs ?? {})) {
        console.log(`  ${name}: ${remote.host}:${dir}`);
      }
      for (const mapping of record?.mappings ?? []) {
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
      const tunnel = matchTunnel(await listTunnels(config), slotArg).find(
        (status) => status.record.remote === remote.name,
      );
      const result = (await remoteJson(remote, [
        "down",
        slotArg,
        ...(values.force ? ["--force"] : []),
      ])) as unknown as { slot: number };
      // the slot is gone remotely: drop the tunnel and any focus pointing through it
      if (tunnel !== undefined) {
        await releaseFocus(config, tunnel.record.slot, remote.name);
        const stopped = await stopTunnel(config, remote.name, tunnel.record.slot);
        if (stopped === "unverified") {
          console.warn(
            `the recorded tunnel process (pid ${tunnel.record.pid}) could not be verified; leaving it running`,
          );
        }
      }
      if (jsonRequested) emit({ ok: true, remote: remote.name, ...result });
      else console.log(`Slot ${result.slot} on '${remote.name}' removed.`);
      return;
    }
    case "stop":
    case "start":
      return remoteStream(remote, [command, ...positional]);
    case "context":
      return remoteContextCommand(remote, slotArg);
    case "logs":
      return remoteStream(remote, [
        "logs",
        ...positional,
        ...extra.slice(0, 1),
        ...(values.tail === undefined ? [] : ["--tail", values.tail]),
        ...(values.follow ? ["--follow"] : []),
      ]);
    case "exec":
      return remoteStream(remote, ["exec", ...execTail], {
        tty: process.stdin.isTTY === true,
      });
    case "reset": {
      const result = await remoteJson(remote, [
        "reset",
        ...positional,
        ...(values.snapshot === undefined ? [] : ["--snapshot", values.snapshot]),
        ...(values.hooks ? ["--hooks"] : []),
        ...services,
      ]);
      if (jsonRequested) emit({ ok: true, remote: remote.name, ...result });
      else console.log(`slot ${slotArg} on '${remote.name}' was reset`);
      return;
    }
    case "focus":
      return focusRemoteSlot(config, remote, slotArg);
    default:
      throw new SlotsError(`'${command}' does not take --remote`, "usage");
  }
}

async function remoteContextCommand(remote: Remote, slotArg: string | undefined): Promise<void> {
  const args = ["context", ...(slotArg === undefined ? [] : [slotArg])];
  if (jsonRequested) {
    emit({ ok: true, remote: remote.name, ...(await remoteJson(remote, args)) });
    return;
  }
  return remoteStream(remote, args);
}

/**
 * `slots focus` on a remote slot: make sure its tunnel is alive (reopening it when the
 * record is dead or missing), then bind each canonical base port locally.
 */
async function focusRemoteSlot(
  config: Config,
  remote: Remote,
  slotArg: string | undefined,
): Promise<void> {
  if (slotArg === undefined) {
    throw new SlotsError("'focus' needs a slot or alias", "usage");
  }
  const { context, ports } = await remotePorts(remote, slotArg);
  if (ports.length > 0 && ports.every((port) => port.base === undefined)) {
    throw new SlotsError(
      `remote '${remote.name}' does not report canonical ports — update slots on ${remote.host}`,
    );
  }
  const file = tunnelFile(config, remote.name, context.slot);
  let record = await readTunnelRecord(file);
  if (record !== null && !(await tunnelAlive(record))) {
    console.log(`the tunnel to '${remote.name}' slot ${context.slot} is down; reconnecting`);
    record = await reconnectTunnel(config, remote, record, ports);
  } else if (record === null) {
    record = await openTunnel(config, {
      remote,
      slot: context.slot,
      ...(context.alias === undefined ? {} : { alias: context.alias }),
      ports,
    });
    console.log(`opened the tunnel to '${remote.name}' slot ${context.slot}`);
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
  await focusRemote({ config }, remote.name, context.slot, forwards);
}

/**
 * `slots reconnect [slot|alias] [--remote name]`: reopen dead tunnels. With no
 * argument every recorded tunnel is checked; a live tunnel is left alone.
 */
async function reconnectCommand(
  slotArg: string | undefined,
  remoteName: string | undefined,
  configFile: string | undefined,
): Promise<void> {
  const config = await configFor(process.cwd(), configFile);
  let statuses = await listTunnels(config);
  if (remoteName !== undefined) {
    await resolveRemote(remoteName, config); // an unknown name is a usage error, not "no tunnels"
    statuses = statuses.filter((status) => status.record.remote === remoteName);
  }
  if (slotArg !== undefined) statuses = matchTunnel(statuses, slotArg);
  if (statuses.length === 0) {
    if (slotArg !== undefined || remoteName !== undefined) {
      throw new SlotsError("no remote slot tunnel matches", "usage");
    }
    if (jsonRequested) emit({ ok: true, tunnels: [] });
    else console.log("no remote slot tunnels recorded");
    return;
  }
  const results: Record<string, unknown>[] = [];
  let failed = false;
  for (const status of statuses) {
    const { record } = status;
    try {
      const remote = await resolveRemote(record.remote, config);
      if (status.connected) {
        console.log(`tunnel to '${record.remote}' slot ${record.slot} is already connected`);
        results.push({ remote: record.remote, slot: record.slot, connected: true });
        continue;
      }
      const { ports } = await remotePorts(remote, String(record.slot));
      const fresh = await reconnectTunnel(config, remote, record, ports);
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
  if (jsonRequested) emit({ ok: !failed, tunnels: results });
  if (failed) process.exitCode = 1;
}

/** Slots of one remote with host + tunnel annotation, for `ls` and `ls --remote`. */
async function remoteSlotsOf(
  remote: Remote,
  tunnels: TunnelStatus[],
  focused: { slot: number; remote?: string } | null,
): Promise<SlotInfo[]> {
  const payload = await remoteJson(remote, ["ls"], { timeout: 20_000 });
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
async function remoteSlotInfos(config: Config): Promise<SlotInfo[]> {
  const remotes = await namedRemotes(config);
  if (remotes.size === 0) return [];
  const tunnels = await listTunnels(config);
  const focused = await focusedTarget(config);
  const groups = await Promise.all(
    [...remotes.values()].map(async (remote) => {
      try {
        return await remoteSlotsOf(remote, tunnels, focused);
      } catch (error) {
        console.warn(`remote '${remote.name}' is unreachable: ${(error as Error).message}`);
        return [];
      }
    }),
  );
  return groups.flat();
}

async function remoteLs(remote: Remote, config: Config): Promise<void> {
  const tunnels = await listTunnels(config);
  const focused = await focusedTarget(config);
  const slots = await remoteSlotsOf(remote, tunnels, focused);
  for (const info of slots) printRemoteSlot(info);
  if (jsonRequested) emit({ ok: true, remote: remote.name, slots });
}

function printRemoteSlot(info: SlotInfo): void {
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

main().catch((error: unknown) => {
  const code: ErrorCode =
    error instanceof ConfigError ? "config" : error instanceof SlotsError ? error.code : "general";
  const message = error instanceof Error ? error.message : String(error);
  if (jsonRequested) {
    emit({ ok: false, code, message });
  } else {
    console.error(`slots: ${message}`);
  }
  process.exitCode = EXIT_CODES[code];
});
