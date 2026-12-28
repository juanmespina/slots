---
name: slots
description: Work on a task inside an isolated `slots` copy of a Docker Compose project — locally or on a configured SSH remote. Use when the user asks to run, test, debug or verify code in a slot — each slot is its own git clone, containers, volumes and ports. Covers `slots up <task>`, `slots context`, `slots exec`, `slots logs`, `slots focus`, `slots reset`, `slots down`, `slots remote` and `slots reconnect`.
license: Apache-2.0
compatibility: Requires the `slots` CLI (Node >= 24), Git and Docker with Compose v2 on PATH.
---

# slots

`slots` gives every task an isolated copy of a multi-repo Docker Compose project: own
clones (or worktrees), own Compose project, own volumes, ports shifted by a fixed step.
You never touch the user's original checkouts or their `docker-compose.yml`.

## Workflow

1. **Claim the task.** From the folder that holds `slots.yaml`:

   ```sh
   slots up my-task --branch feat/my-change --json
   ```

   A task name picks the lowest free slot and records `my-task` as its alias — every
   later command accepts the alias instead of a number. `slots up` with no argument
   inside an existing slot folder re-uses that slot. `--worktree <repo>=<path>` mounts an
   existing checkout instead of cloning.

2. **Read the contract.** `slots up --json` and `slots context --json` print the exact
   repo folders, service states and `http://localhost:<port>` URLs as JSON on stdout.
   From inside any slot clone or worktree, plain `slots context` finds the slot by
   itself — no slot argument or `--config` needed.

3. **Run tests, migrations and tools** inside the slot's containers:

   ```sh
   slots exec my-task api -- pnpm test
   slots exec my-task api -- pnpm db:migrate
   ```

   `exec` adds `-T` automatically when stdin is not a terminal, so it is safe to call
   from scripts.

4. **Inspect failures** without hanging:

   ```sh
   slots logs my-task api            # defaults to --tail 100 and returns
   slots logs my-task --follow       # opt-in streaming
   ```

5. **Recover.** A broken database or seeded state is a slot-local problem: run
   `slots reset my-task` (or `slots down my-task --force` **only when the user asked for
   it** — it deletes clones with unpushed work). `slots stop`/`slots start` pause and
   resume the containers without touching data.

6. **Fixed-port logins (OAuth callbacks, bookmarks):** `slots focus my-task` binds the
   project's original ports and forwards them to the slot; `slots focus --off` releases
   them.

7. **Verify and report.** `slots ls --json` lists every slot — local and remote — with
   alias, focused flag, Compose project, per-service `state`/`health`, ports and live
   `memoryBytes`. `slots doctor --json` reports prerequisites plus RAM/disk headroom.
   When you finish, answer with a structured receipt: task alias, slot, status, URLs
   exercised, commands run (`exec`/`logs`), and what still does not work.

## Remote slots

When remotes are configured (`slots remote ls`), a slot may live on another machine.
`--remote <name>` runs `up`, `down`, `stop`, `start`, `context`, `logs`, `exec`,
`reset`, `focus`, `reconnect`, `ls` and `doctor` there; `slots up <task> --remote box`
also opens the managed `ssh -N -L` tunnel that brings the remote slot's ports to
`localhost`. Slot commands without `--remote` still find a remote slot through its
recorded tunnel when no local alias or slot matches, so `slots logs my-task` works
wherever the slot lives. After a laptop sleep or network drop, run `slots reconnect`
to reopen dead tunnels. To set a remote up, `slots remote bootstrap <name> <ssh-host>
<remote-path> [--tarball <file>] [--init]` installs slots on it over ssh (no sudo) and
saves it in `~/.slots/remotes.json`; `slots remote add` does the same when slots is
already installed there. A `remotes:` map in `slots.yaml` declares project remotes,
and `defaultRemote: <name>` makes `slots up` use that remote without `--remote`
(`--local` overrides it).

## Machine contract

- `--json` on `up`, `down`, `ls`, `context`, `doctor`, `remote`, `reconnect`: clean
  JSON on stdout, all diagnostics on stderr.
- Errors print `{"ok":false,"code":"...","message":"..."}` on stdout. Exit codes:
  0 ok, 1 general, 2 usage or config, 3 slot busy/locked, 4 a safety check refused
  (lost-work guard on `down`, busy ports, or the resource floor on `up`).
- Never run `slots down --force` without explicit user permission — it discards
  uncommitted and unpushed work, on the remote too. Prefer `slots reset`, `slots stop`,
  or asking the user.

## Rules

- Prefer the task alias over the slot number everywhere.
- Always bound `logs` calls (the default `--tail 100` already does).
- Treat `slots.yaml` hooks as trusted user commands; do not add hooks yourself.
- Leave the user's original checkouts and compose file untouched — slots never write to
  them, and neither should you.
