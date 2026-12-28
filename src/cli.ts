#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { aliasForBranch } from "./alias.ts";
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
  type SlotInfo,
  SlotsError,
} from "./commands.ts";
import { ConfigError, loadConfig, remoteFallbackConfig, type Config } from "./config.ts";
import type { ErrorCode } from "./errors.ts";
import { focus, focusOff } from "./focus.ts";
import { init } from "./init.ts";
import { collectDoctor, doctor } from "./preflight.ts";
import { divertStreamedOutput } from "./process.ts";
import {
  printRemoteSlot,
  reconnectCommand,
  remoteContextCommand,
  remoteDispatch,
  remoteLs,
  remoteSlotInfos,
  tryRemoteRoute,
} from "./remote-commands.ts";
import {
  namedRemotes,
  remoteAdd,
  remoteBootstrap,
  remoteRemove,
  resolveRemote,
  verifyRemote,
  type Remote,
} from "./remotes.ts";
import { lookupFolder } from "./registry.ts";
import { listSnapshots, removeSnapshot, reset, snapshot } from "./snapshot.ts";

// which options each command understands; anything else is rejected instead of ignored
const COMMAND_OPTIONS: Record<string, string[]> = {
  init: ["compose", "config", "force", "help"],
  up: ["config", "branch", "worktree", "force", "remote", "local", "json", "help"],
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
  doctor: ["config", "remote", "json", "help"],
  remote: ["config", "bin", "tarball", "init", "json", "help"],
  reconnect: ["config", "remote", "json", "help"],
};

const USAGE = `Usage: slots <command> [slot|alias] [options]

Commands:
  init [--compose <file>] [--config <file>] [--force]
                              inspect the compose file in this folder and write a
                              starting slots.yaml
  up <slot|task> [--branch <name>] [--worktree <repo>=<path>]... [--local] [service...]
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
  remote bootstrap <name> <ssh-host> <remote-path> [--tarball <file>] [--init]
                              install slots on a remote machine over ssh (no
                              sudo), optionally run 'slots init' there, verify
                              it with 'slots doctor' and save it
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
                        doctor); 'up' without --remote or --local uses the
                        config's defaultRemote, and slot/alias commands without
                        --remote also find remote slots whose tunnel is recorded
  --local               run 'up' locally even when slots.yaml sets defaultRemote
  --bin <path>          slots binary on the remote (remote add; default: probe
                        the remote PATH and the usual install folders)
  --tarball <file>      install this local .tgz on the remote instead of the
                        npm package (remote bootstrap)
  --init                run 'slots init' on the remote when the project folder
                        has no slots.yaml (remote bootstrap)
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
  "--tarball",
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
      local: { type: "boolean", default: false },
      bin: { type: "string" },
      tarball: { type: "string" },
      init: { type: "boolean", default: false },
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
    "doctor",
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
    "local",
    "bin",
    "tarball",
    "init",
  ] as const) {
    const used =
      key === "force" ||
      key === "off" ||
      key === "json" ||
      key === "follow" ||
      key === "hooks" ||
      key === "local" ||
      key === "init"
        ? values[key]
        : values[key] !== undefined;
    if (used && !(COMMAND_OPTIONS[command] ?? []).includes(key)) {
      throw new SlotsError(`'${command}' does not take --${key}`, "usage");
    }
  }
  if (values.local === true && values.remote !== undefined) {
    throw new SlotsError("'up' takes --local or --remote, not both", "usage");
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

  if (command === "doctor") {
    if (values.remote === undefined && values.config !== undefined) {
      throw new SlotsError("'doctor' takes --config only with --remote", "usage");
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

  if (command === "remote") {
    return remoteCommands(slotArg, extra, {
      config: values.config,
      bin: values.bin,
      tarball: values.tarball,
      init: values.init,
    });
  }

  if (command === "reconnect") {
    const config = await configForRemote(process.cwd(), values.config);
    return reconnectCommand(config, slotArg, values.remote, jsonRequested);
  }

  if (command === "ls") {
    if (values.remote !== undefined) {
      const config = await configForRemote(process.cwd(), values.config);
      return remoteLs(await resolveRemote(values.remote, config), config, jsonRequested);
    }
    const config = await configFor(process.cwd(), values.config);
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
    const config = await configForRemote(process.cwd(), values.config);
    const remote = await resolveRemote(values.remote, config);
    return remoteDispatch(command, remote, config, {
      slotArg,
      extra,
      services,
      values,
      execTail,
      json: jsonRequested,
    });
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
  const routeEnv = {
    cwd: process.cwd(),
    configFile: values.config,
    configFor: () => configForRemote(process.cwd(), values.config),
  };

  if (command === "up") {
    // slots.yaml may name a default remote for `up`; --local opts out, --remote was
    // already dispatched above, and plain `up` inside a local slot updates that slot
    const config = await configFor(process.cwd(), values.config);
    let localTarget: Awaited<ReturnType<typeof resolveTarget>> | undefined;
    if (values.local !== true && config.defaultRemote !== undefined) {
      if (slotArg === undefined) {
        try {
          localTarget = await resolveTarget({
            arg: undefined,
            configFile: values.config,
            cwd: process.cwd(),
          });
        } catch (error) {
          if (
            !(error instanceof SlotsError) ||
            !error.message.startsWith("this folder is not part of a slot")
          ) {
            throw error;
          }
        }
      }
      if (localTarget === undefined) {
        const remote = await resolveRemote(config.defaultRemote, config);
        return remoteDispatch("up", remote, config, {
          slotArg,
          extra,
          services,
          values,
          execTail,
          json: jsonRequested,
        });
      }
    }
    const target =
      localTarget ??
      (await resolveTarget({
        arg: slotArg,
        configFile: values.config,
        cwd: process.cwd(),
        allowNew: true,
        branch: values.branch,
        newAlias: values.branch === undefined ? undefined : aliasForBranch(values.branch),
      }));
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
      const remote = await tryRemoteRoute(routeEnv, slotArg);
      if (remote !== null) return remoteContextCommand(remote, slotArg, jsonRequested);
    }
    const target = await targetOf(slotArg);
    const info = await showContext(target.config, target.slot);
    if (jsonRequested) emit({ ok: true, ...info });
    return;
  }

  if (command === "logs") {
    if (slotArg !== undefined) {
      const remote = await tryRemoteRoute(routeEnv, slotArg);
      if (remote !== null) {
        return remoteDispatch("logs", remote, await configForRemote(process.cwd(), values.config), {
          slotArg,
          extra,
          services,
          values,
          execTail,
          json: jsonRequested,
        });
      }
    }
    // inside a slot folder the first positional may be the service, not the slot
    let service = extra[0];
    let target;
    try {
      target = await targetOf(slotArg);
    } catch (error) {
      if (!(error instanceof SlotsError) || !error.message.startsWith("unknown alias")) {
        throw error;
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
    if (slotOrService !== undefined) {
      const remote = await tryRemoteRoute(routeEnv, slotOrService);
      if (remote !== null) {
        return remoteDispatch("exec", remote, await configForRemote(process.cwd(), values.config), {
          slotArg: slotOrService,
          extra,
          services,
          values,
          execTail,
          json: jsonRequested,
        });
      }
    }
    let target;
    try {
      target = await targetOf(slotOrService);
    } catch (error) {
      if (!(error instanceof SlotsError) || !error.message.startsWith("unknown alias")) {
        throw error;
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
    return focusOff({ config: await configForRemote(process.cwd(), values.config) });
  }

  // A slot/alias argument that resolves to a remote tunnel routes the command there.
  let remoteTarget: Remote | null = null;
  if (slotArg !== undefined && ROUTABLE.has(command)) {
    remoteTarget = await tryRemoteRoute(routeEnv, slotArg);
  }
  if (remoteTarget !== null) {
    return remoteDispatch(
      command,
      remoteTarget,
      await configForRemote(process.cwd(), values.config),
      {
        slotArg,
        extra,
        services,
        values,
        execTail,
        json: jsonRequested,
      },
    );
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

// A --remote call may run from a folder with no slots.yaml at all: "not found"
// falls back to the shared remote namespace when no --config was passed, while an
// explicit missing --config or a present-but-broken file still reports its own error.
async function configForRemote(cwd: string, configFile: string | undefined): Promise<Config> {
  try {
    return await configFor(cwd, configFile);
  } catch (error) {
    if (
      configFile === undefined &&
      error instanceof ConfigError &&
      error.message.startsWith("config file not found")
    ) {
      return remoteFallbackConfig();
    }
    throw error;
  }
}

/** `slots remote <add|bootstrap|ls|rm|check>` — manage ~/.slots/remotes.json remotes. */
async function remoteCommands(
  sub: string | undefined,
  args: string[],
  flags: {
    config: string | undefined;
    bin: string | undefined;
    tarball: string | undefined;
    init: boolean;
  },
): Promise<void> {
  if (sub !== "bootstrap" && (flags.tarball !== undefined || flags.init === true)) {
    throw new SlotsError("only 'remote bootstrap' takes --tarball and --init", "usage");
  }
  const { config: configFile, bin } = flags;
  switch (sub) {
    case "add": {
      if (configFile !== undefined) {
        throw new SlotsError("'remote add' does not take --config", "usage");
      }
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
      if (bin !== undefined) throw new SlotsError("'remote ls' does not take --bin", "usage");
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
      if (bin !== undefined) throw new SlotsError("'remote rm' does not take --bin", "usage");
      if (args.length !== 1) throw new SlotsError("'remote rm' needs a remote name", "usage");
      const name = args[0] as string;
      await remoteRemove(name, await optionalConfig(configFile));
      if (jsonRequested) emit({ ok: true, removed: name });
      else console.log(`remote '${name}' removed`);
      return;
    }
    case "check": {
      if (bin !== undefined) throw new SlotsError("'remote check' does not take --bin", "usage");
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
    case "bootstrap": {
      if (bin !== undefined) {
        throw new SlotsError("'remote bootstrap' does not take --bin", "usage");
      }
      if (configFile !== undefined) {
        throw new SlotsError("'remote bootstrap' does not take --config", "usage");
      }
      const [name, host, remotePath] = args;
      if (args.length !== 3) {
        throw new SlotsError("'remote bootstrap' needs <name> <ssh-host> <remote-path>", "usage");
      }
      const added = await remoteBootstrap(
        name as string,
        { host: host as string, path: remotePath as string },
        { tarball: flags.tarball, init: flags.init },
      );
      if (jsonRequested) {
        emit({ ok: true, remote: added });
      } else {
        console.log(
          `remote '${added.name}' saved: ssh ${added.host}, project ${added.path} ` +
            `(slots ${added.installed ? "installed " : ""}at ${added.bin})`,
        );
      }
      return;
    }
    default:
      throw new SlotsError(`'remote' needs a subcommand: add, bootstrap, ls, rm or check`, "usage");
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
