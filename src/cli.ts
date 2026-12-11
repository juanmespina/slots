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
import { ConfigError, loadConfig } from "./config.ts";
import type { ErrorCode } from "./errors.ts";
import { focus, focusOff } from "./focus.ts";
import { init } from "./init.ts";
import { collectDoctor, doctor } from "./preflight.ts";
import { divertStreamedOutput } from "./process.ts";
import { lookupFolder } from "./registry.ts";
import { listSnapshots, removeSnapshot, reset, snapshot } from "./snapshot.ts";

// which options each command understands; anything else is rejected instead of ignored
const COMMAND_OPTIONS: Record<string, string[]> = {
  init: ["compose", "config", "force", "help"],
  up: ["config", "branch", "worktree", "force", "json", "help"],
  down: ["config", "force", "json", "help"],
  stop: ["config", "help"],
  start: ["config", "help"],
  watch: ["config", "help"],
  ls: ["config", "json", "help"],
  push: ["config", "help"],
  context: ["config", "json", "help"],
  focus: ["config", "off", "help"],
  logs: ["config", "tail", "follow", "help"],
  exec: ["config", "help"],
  snapshot: ["config", "json", "help"],
  reset: ["config", "snapshot", "hooks", "json", "help"],
  doctor: ["json", "help"],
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
  ls [--json]                 list slots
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
                              '--hooks' runs the onUp hook if the slot stays down
  logs [slot|alias] [service] [--tail <n>] [--follow]
                              print a slot's logs; --tail defaults to 100 so a
                              plain call never hangs
  exec [slot|alias] <service> [--] <cmd...>
                              run a command inside a service of the slot; -T is
                              added when stdin is not a terminal
  focus <slot|alias>          bind the slot's original published ports on the host
                              (localhost:3000 -> the slot's 3100), so fixed-port
                              logins work; 'focus --off' releases them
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
  --tail <n>            lines per service (logs; default 100)
  --follow              keep printing new lines (logs; default is one shot)
  --snapshot <name>     snapshot to restore (reset; default 'default')
  --hooks               run onUp hooks when reset leaves the slot down
  --json                machine-readable result on stdout; diagnostics go to
                        stderr and errors print {"ok":false,"code","message"}
                        (up, down, ls, context, snapshot, reset, doctor)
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
    !["up", "reset", "logs", "exec"].includes(command) &&
    !(command === "snapshot" && slotArg === "rm" && extra.length === 1) &&
    extra.length > 0
  ) {
    throw new SlotsError(`unexpected argument '${extra[0]}'`, "usage");
  }
  if (command === "doctor") {
    if (slotArg !== undefined) throw new SlotsError(`unexpected argument '${slotArg}'`, "usage");
    if (
      ["config", "compose", "branch", "worktree", "tail", "snapshot"].some(
        (k) => values[k as never] !== undefined,
      ) ||
      values.force ||
      values.follow ||
      values.hooks
    ) {
      throw new SlotsError("'doctor' takes no options", "usage");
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

  if (command === "ls") {
    const config = await configFor(process.cwd(), values.config);
    const context = { config };
    if (jsonRequested) {
      const slots: SlotInfo[] = [];
      await ls(context, slots);
      emit({ ok: true, slots });
      return;
    }
    return ls(context);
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
