#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  down,
  locateSlot,
  ls,
  push,
  showContext,
  start,
  stop,
  up,
  watch,
  SlotsError,
} from "./commands.ts";
import { loadConfig } from "./config.ts";
import { focus, focusOff } from "./focus.ts";
import { init } from "./init.ts";
import { doctor } from "./preflight.ts";
import { snapshot, listSnapshots, removeSnapshot, reset } from "./snapshot.ts";

// which options each command understands; anything else is rejected instead of ignored
const COMMAND_OPTIONS: Record<string, string[]> = {
  init: ["compose", "config", "force", "help"],
  up: ["config", "branch", "worktree", "help"],
  down: ["config", "force", "help"],
  stop: ["config", "help"],
  start: ["config", "help"],
  watch: ["config", "help"],
  ls: ["config", "help"],
  push: ["config", "help"],
  context: ["config", "help"],
  focus: ["config", "off", "help"],
  doctor: ["help"],
  snapshot: ["config", "help"],
  reset: ["config", "snapshot", "hooks", "help"],
};

const USAGE = `Usage: slots <command> [slot] [options]

Commands:
  init [--compose <file>] [--config <file>] [--force]
                              inspect the compose file in this folder and write a
                              starting slots.yaml
  up <slot> [--branch <name>] [--worktree <repo>=<path>]... [service...]
                              create or update slot <slot>; repos named with
                              --worktree use that folder, the others are cloned
                              on --branch; with service names, only those
                              services and their depends_on start
  down <slot> [--force]       remove slot <slot> (refuses if work would be lost)
  stop <slot>                 stop the containers of slot <slot>; containers, volumes
                              and clones stay
  start <slot>                start the stopped containers of slot <slot> again; it
                              does not rebuild, re-clone or run the onUp hooks
                              (use 'up' for that)
  ls                          list slots
  push <slot>                 push the current branch of each repo of the slot to its
                              origin remote (clones and worktrees alike)
  context [slot]              print how to run and test a slot; without a slot,
                              the slot that contains the current folder
  watch <slot>                run 'docker compose watch' for the slot
  focus <slot>                bind the slot's original published ports on the host
                              (localhost:3000 -> the slot's 3100), so fixed-port
                              logins work; 'focus --off' releases them
  snapshot [name]             snapshot the running main database (default: default)
  snapshot ls                 list snapshots
  snapshot rm <name>          remove a snapshot
  reset <slot> [service...] [--snapshot <name>] [--hooks]
                              restore slot databases without rebuilding; hooks opt in
  doctor                      check that slots' prerequisites are installed

Options:
  --config <file>       slots.yaml to use (default: ./slots.yaml; for
                        'context' without a slot: the one saved by 'up';
                        for 'init': the file to write)
  --compose <file>      compose file to inspect (init; default: auto-detect
                        compose.yaml, compose.yml, docker-compose.yaml,
                        docker-compose.yml in the current folder)
  --branch <name>       branch to check out in every cloned repo (up)
  --worktree <repo>=<path>
                        use an existing worktree for <repo> (up, repeatable)
  --force               overwrite the file (init); skip the safety checks (down)
  --off                 release the focused slot's original ports (focus)
  -h, --help            show this help
`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: "string" },
      compose: { type: "string" },
      branch: { type: "string" },
      worktree: { type: "string", multiple: true },
      force: { type: "boolean", default: false },
      off: { type: "boolean", default: false },
      snapshot: { type: "string" },
      hooks: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const [command, slotArg, ...extra] = positionals;
  const services = command === "up" || command === "reset" ? extra : [];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  if (
    !["up", "reset"].includes(command) &&
    !(command === "snapshot" && slotArg === "rm" && extra.length === 1) &&
    extra.length > 0
  ) {
    throw new SlotsError(`unexpected argument '${extra[0]}'`);
  }
  if (command === "doctor") {
    if (slotArg !== undefined) throw new SlotsError(`unexpected argument '${slotArg}'`);
    if (
      ["config", "compose", "branch", "worktree", "snapshot"].some(
        (k) => values[k as never] !== undefined,
      ) ||
      values.force ||
      values.hooks
    ) {
      throw new SlotsError("'doctor' takes no options");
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
    "snapshot",
    "reset",
  ]);
  if (!commands.has(command)) {
    throw new SlotsError(`unknown command '${command}'\n\n${USAGE}`);
  }
  // a slot argument to a slot-less command would be silently ignored otherwise
  if (["ls", "doctor", "init"].includes(command) && slotArg !== undefined) {
    throw new SlotsError(`unexpected argument '${slotArg}'`);
  }
  for (const key of [
    "config",
    "compose",
    "branch",
    "worktree",
    "force",
    "off",
    "snapshot",
    "hooks",
  ] as const) {
    const used =
      key === "force" || key === "off" || key === "hooks" ? values[key] : values[key] !== undefined;
    if (used && !(COMMAND_OPTIONS[command] ?? []).includes(key)) {
      throw new SlotsError(`'${command}' does not take --${key}`);
    }
  }
  if (command === "init") {
    return init({ compose: values.compose, config: values.config, force: values.force });
  }
  // commands call ensurePrerequisites() after their own argument validation, so a bad
  // argument never pays the Docker probes and a stopped engine reports its real cause
  const slotNumber = (value: string) => {
    if (!/^[0-9]+$/.test(value)) throw new SlotsError(`'${value}' is not a slot number`);
    return Number(value);
  };
  const slot = () => {
    if (slotArg === undefined) throw new SlotsError(`'${command}' needs a slot number`);
    return slotNumber(slotArg);
  };

  if (command === "context") {
    const target = locateSlot({
      slot: slotArg === undefined ? null : slotNumber(slotArg),
      configFile: values.config,
      cwd: process.cwd(),
    });
    return showContext(target.config, target.slot);
  }

  const context = { config: loadConfig(values.config ?? "slots.yaml") };

  switch (command) {
    case "snapshot":
      if (slotArg === "ls") return listSnapshots(context);
      if (slotArg === "rm") {
        if (!extra[0]) throw new SlotsError("'snapshot rm' needs a snapshot name");
        return removeSnapshot(context, extra[0]);
      }
      return snapshot(context, slotArg);
    case "reset":
      return reset(context, slot(), { snapshot: values.snapshot, hooks: values.hooks, services });
    case "up":
      return up(context, slot(), { branch: values.branch, worktrees: values.worktree, services });
    case "down":
      return down(context, slot(), values.force);
    case "stop":
      return stop(context, slot());
    case "start":
      return start(context, slot());
    case "watch":
      return watch(context, slot());
    case "ls":
      return ls(context);
    case "push":
      return push(context, slot());
    case "focus": {
      if (slotArg !== undefined && values.off) {
        throw new SlotsError("'focus' takes a slot number or --off, not both");
      }
      if (slotArg === undefined && !values.off) {
        throw new SlotsError("'focus' needs a slot number or --off");
      }
      return values.off ? focusOff(context) : focus(context, slotNumber(slotArg as string));
    }
    default:
      throw new SlotsError(`unknown command '${command}'\n\n${USAGE}`);
  }
}

main().catch((error: unknown) => {
  console.error(`slots: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
