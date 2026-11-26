# slots

Run several isolated copies ("slots") of a multi-repo Docker Compose project at the same time. Each slot has:

- its own `git clone --local` of every repo, on its own branch,
- its own Compose project (own containers, volumes, network, shifted host ports),

You edit the code in each slot's clone folder like a normal checkout, with your own editor, tools and Git. `slots up` and `slots ls` print the folders.

## Threat model

`slots` isolates the **stacks** of different tasks from each other (containers, volumes, networks, ports). It is **not a sandbox**: the services of a slot run the code in the clone on your Docker, and you work in the clone with host Git. Do not run code you do not trust in a slot.

Because a service container can write into the clone it mounts, `slots` still refuses symlinks and junctions inside a clone before it reads, writes or mounts a path there (see "Links inside a clone").

Containers see the `.git` of a clone or worktree read-only (`slots` adds a read-only bind mount of it on top of every mount that contains the repo root), so Git inside a container can read but not commit, and a container cannot plant Git config or hooks that host Git would run.

Your original compose file is not changed. `slots` reads the resolved model from `docker compose config --format json`, rewrites it for the slot and writes a full compose file per slot.

## Requirements

Node 24, git and Docker with Compose v2+.

Verified platforms: Windows 11 with Docker Desktop. Linux: the unit and end-to-end tests run on Ubuntu in CI. macOS: not verified yet.

## Install

```sh
pnpm install
pnpm build
npm install -g .   # puts `slots` on your PATH
```

## Configuration: `slots.yaml`

```yaml
name: shop # Compose project prefix (lowercase)
compose: ./docker-compose.yml
maxSlots: 3
portStep: 100 # slot N publishes port + N * portStep (3800 -> 4000 in slot 2)
slotsDir: ~/.slots # where clones and generated files live; keep it outside synced folders
memory: 2g # hard memory cap for every container of the slot; overrides image/compose limits
repos:
  - name: api
    path: ./shop-api # main checkout; only read
    branchFrom: develop # start point when the slot branch does not exist
    env:
      copy: [.env] # gitignored files copied from the main checkout when missing in the clone
      set: # KEY=value lines written into <repo>/.env on every `up`
        CORS_ORIGIN: "http://localhost:{port:3000}"
    commands: # name -> command; only printed by `slots context`, never run
      test: pnpm test
      dev: pnpm dev
hooks:
  onUp: [] # shell commands on the host, run after `compose up` (see "Preparing a slot")
  onDown: [] # shell commands on the host, run before `compose down`
services:
  worker:
    wait: false # skip compose's health wait for this service (warned when unhealthy)
    memory: 4g # override the slot-wide cap for this service
volumes:
  copy: [] # named volumes to seed from the main stack, or true for all of them
  from: # project whose volumes are copied; default: the compose project name
```

For clones, `env.set` also updates matching keys in every `env.copy` file. Keys absent from those files are added only to `.env`; existing worktree files are not rewritten.

Templates in `env.set` and hooks: `{slot}`, `{port:3800}` (that port in this slot), `{dir:api}` (clone folder of repo `api`; quoted for the shell in hooks). Unknown keys in the file are an error.

**`slots.yaml` is trusted input.** Hooks are commands that run on your machine with your rights: through `cmd.exe` on Windows and `/bin/sh` on Linux and macOS. Only use a `slots.yaml` you wrote or reviewed.

A complete example is in [`examples/demo`](examples/demo).

### Preparing a slot (dependencies, migrations, test data)

`hooks.onUp` is the place for it: each command runs on the host, in order, after the containers are up and healthy (see below), with the slot folder as the working directory. A failing command fails `slots up`; the containers stay up. The hooks run on every `up`, so make them safe to repeat. There is no `{project}` template: the Compose project of slot N is `<name>-slot<N>`, so write it with `{slot}`.

```yaml
name: shop
hooks:
  onUp:
    - docker compose -p shop-slot{slot} exec -T api pnpm db:migrate
    - docker compose -p shop-slot{slot} exec -T api pnpm db:seed
    - pnpm --dir {dir:web} install
```

Use `exec -T` so the command does not need a terminal. `{dir:web}` is quoted for the shell.

### Waiting for services

After starting the containers, `slots up` and `slots start` run `docker compose up --wait` for the services that define a `healthcheck:` in the compose file, so `onUp` and the "Slot is up" message come after those services are healthy. A service that stays unhealthy on purpose can opt out with `services.<name>.wait: false` in `slots.yaml`; it is skipped by `--wait`, and `slots` reports its current `starting` or `unhealthy` status once, without waiting for a health result. The call names only those services, with `--no-deps --no-recreate --no-build`, so it starts and rebuilds nothing and does not run a dependency job a second time. Services without a healthcheck are not waited for: Compose's `--wait` on a service that exits on purpose (a one-shot job that ends with code 0) fails with `exited (0)`, and a compose file does not say which services are jobs. A healthcheck that exists only in the image (`HEALTHCHECK` in a Dockerfile) is not in the compose model and is not waited for; declare it in the compose file. There is no timeout setting: Compose stops waiting when a healthcheck reports `unhealthy`.

### Ports in env files

For each `env.copy` file, `up` prints a warning for every `KEY=value` whose value puts a published port behind a host-facing address (`localhost:3000`, `127.0.0.1:5432`, `0.0.0.0:8080`, `host.docker.internal:6379`), because the slot publishes it on another port: `[api] .env: API_URL contains port 3000, which slot 2 publishes as 3200; use {port:3000} in env.set`. A port on a container-internal name or a bare value (`PORT=3000`, `postgres://u@db:5432/x`) keeps its meaning inside the slot and does not warn. Keys already in `env.set` are skipped. The warning shows the key and the port, never the value.

### What `up` refuses

`up` stops, before changing anything, and lists every problem, when the compose file has:

- an `external` network or volume (every slot would share it),
- `network_mode: host`, `pid: host` or `ipc: host` (ports cannot be shifted, state is shared).

It prints a warning, and goes on, for a bind mount of a host path outside every repo folder (for example `/var/data:/data`): all slots share that folder. Named volumes are per slot and fine. A pinned `name:` on a volume or network needs no check: it is dropped (see below).

## Commands

| Command                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `slots up <n> [--branch <b>] [--worktree <repo>=<path>]... [service...]` | Clones missing repos, copies and sets env files, writes the slot compose file, checks out `<b>` (created from `branchFrom` if missing), starts the slot, or only the named services and their `depends_on` (their ports are the only ones checked and printed). Repos named with `--worktree` use that folder instead (see below)                                                                                                                  |
| `slots watch <n>`                                                        | `docker compose watch` for the slot                                                                                                                                                                                                                                                                                                                                                                                                                |
| `slots ls`                                                               | Slots found on disk with state, branches, clone folders and published ports (`missing` when a clone folder is gone)                                                                                                                                                                                                                                                                                                                                |
| `slots context [n]`                                                      | Prints how to use a slot: repo folders and branches, each service with its status, host address (`localhost:<port>`) and container address (`<service>:<port>`), the logs command, and the `commands` of each repo with the folder to run them in. Without `n`, the slot is the one whose worktree or clone folder contains the current folder (looked up in `~/.slots`; with `--config`, in that config's `slotsDir`). Prints no `env.set` values |
| `slots push <n>`                                                         | `git push -u origin <branch>` in every repo of the slot, clone or worktree; a repo on a detached HEAD is skipped with a warning. Pure host git — no Docker needed                                                                                                                                                                                                                                                                                  |
| `slots down <n> [--force]`                                               | Refuses if a clone has uncommitted changes or commits that no remote branch contains. Then runs `onDown`, `compose down -v` and deletes the slot folder                                                                                                                                                                                                                                                                                            |

| `slots stop <n>` | `docker compose stop` for the slot. Containers, volumes, clones and worktrees stay |
| `slots start <n>` | `docker compose start` for the slot's existing containers. It does not rebuild, re-clone or run `onUp`; use `slots up` for that. It checks that the host ports of the stopped services are free first, and tells you to run `slots up` when the slot has no containers |

`slots down` prints what it is about to remove before it runs the hooks: the Docker volumes of the project, the clone folders, and the worktrees it keeps. There is no prompt, so it stays scriptable.

Other option: `--config <file>` (default `./slots.yaml`). `slot.json` in the slot folder records, per repo, the worktree path or the clone branch, and the path of the `slots.yaml` that `up` used; everything else comes from `docker compose ls` and the slot folders.

## Slot lifecycle

- `up` creates or updates a slot, `stop` and `start` pause and resume its containers, `down` removes it.
- `up`, `down`, `stop` and `start` take a lock file, `<slotsDir>/<name>/<n>.lock`, that holds the process id of the running command. A second command on the same slot fails with `slot <n> is busy`. A lock left by a process that no longer exists is replaced. `ls`, `context` and `watch` take no lock (`watch` runs until you stop it). `watch` records its process id in `<slot>/watch.pid`; `down` kills that process tree first, because a `compose watch` left behind keeps the slot folder locked on Windows.
- If `up` fails midway (for example a clone fails), `slots ls` shows the slot as `not brought up` while it has no compose file. Fix the cause and run `slots up` again: finished clones are reused. `slots down` removes the slot, including leftover `*.partial` clone folders.

## Working in a slot

The clone is a normal Git checkout. Open its folder (printed by `slots up` and `slots ls`) in your editor, commit there, and publish with `slots push <n>` (or `git push` there yourself). Its `origin` is the same remote as the main checkout's `origin` (or the main checkout itself when that has no `origin`). Git runs on the host, so credentials and hooks work as in any other checkout.

`down` counts a commit as unpushed when it is on a local branch and no remote-tracking ref contains it. A `git push` from the clone updates its remote-tracking ref, so `down` then accepts the commit.

## Telling a coding agent how to use a slot

slots never writes into a worktree, so it cannot add instructions there. Add this one stable line to the `AGENTS.md` or `CLAUDE.md` of each repo:

```
Run `slots context` to see how to run and test this checkout.
```

Run from a worktree or clone folder of a slot, `slots context` finds the slot and the `slots.yaml` that `up` used (saved as `config` in `slot.json`). Slots made by an older version have no saved `config`; pass `--config <file>` or a slot number.

## Worktree mode

```
slots up 1 --worktree api=../api-task --worktree web=../web-task
slots up 2 --branch feature/x --worktree api=../api-task   # web is cloned on feature/x
```

A repo named with `--worktree` uses that existing folder directly: services build from and bind-mount it, so uncommitted and new files run immediately. The path must be the top folder of a Git checkout or worktree. `--branch` is needed only when at least one repo is cloned. Repeat `up` with the same `--worktree` values to rebuild. Switching a repo from clone to worktree removes just that repo's clone folder (after the same dirty/unpushed checks `down` uses); the other repos of the slot are untouched. The other direction, or another worktree, needs `slots down <n>` first.

- **What slots writes into a worktree:** only the files of `env.copy` that are missing there, copied from the main checkout and never overwritten. `env.set` writes no file there. A mounted file missing in the worktree stops `up` before Compose can create it as an empty folder.
- **Env values:** the rendered `env.set` values go into the Compose `environment` of every service that builds from or bind-mounts a path inside that worktree. An app that reads `.env` itself (not through the container environment) does not see them; `up` warns once per such repo.
- **Git inside containers does not work:** a worktree's `.git` file holds a host path. Git runs on the host.
- **`slots down <n>`** never deletes a worktree, and does not check it for uncommitted or unpushed work. It refuses if a worktree is inside the slot folder. Cloned repos keep the checks and `--force`.
- **`slots ls`** shows `worktree <path> (<branch>)` for these repos. `{dir:repo}` in hooks is the worktree path, and `slots watch` checks links in worktrees like in clones.

## Links inside a clone

A service container can create symlinks or junctions in a clone it mounts, and Docker on the host follows them. So:

- Before `slots` reads or writes a file in a clone (`env.copy`, `env.set`, the HEAD file) it checks every part of the path and refuses a link. `.env` is replaced by renaming a new file over it, which never writes through a link. A race between the check and the write is still possible while a container runs; the check guards against planted links, it is not a lock.
- Before `compose up` and `slots watch`, it checks every path of the slot model that lies inside a clone (bind sources, `env_file`, watch paths, build contexts and dockerfiles, secrets, configs) and refuses a link there.

## How a slot compose file is built

`toSlotCompose` in `src/compose.ts` is a pure function over the resolved model:

1. removes `container_name`,
2. adds `slot * portStep` to every published port,
3. maps every path inside a repo (build context, bind sources, `develop.watch`, `env_file`, secrets, configs) to the slot clone; a URL build context is left alone,
4. makes `build.dockerfile` absolute (kept as is when it lives outside every repo),
5. drops pinned `name:` from volumes and networks so the project prefix applies (`external` ones are refused before this by `up`, see above),
6. sets `restart: "no"` on every service,
7. fails when host ports collide across slots 0..maxSlots (taking `host_ip` into account) or pass 65535.

## Limits of v1

- **Services run what is in the clone.** `compose up --build` and `watch` build and run the Dockerfiles and code of the clone on your Docker.
- Compose features that are not rewritten: fixed `ipam` subnets and `ipv4_address` can collide between slots; a bare `github.com/org/repo` build context is not recognised as a URL.
- Every slot service gets `restart: "no"`, so a crashed service stays down until `slots up`, which re-runs the link check. `slots watch` runs the same check before it starts.
- Slots created before this version keep their old restart policy until `slots up` runs again.
- The link check protects new mounts. A link swapped in after a service container started can be visible to that container on Docker Desktop, which resolves bind paths when it reads them. Services run what is in the clone anyway, as the limit above says.

- `volumes.copy` copies the contents of the main stack's named volumes into the slot's own volumes on `slots up`, so a database or upload store starts with the same data instead of an empty volume. A slot volume that already holds data is kept and a warning is printed. The copy is a plain file copy: seed while the source stack is stopped, or expect the database's crash recovery to run on first start. External volumes (`external: true`) are still refused, and databases outside the compose file stay shared unless `onUp`/`onDown` create and drop a copy.
- The slot lock is a pid file, not an operating system lock: a process id reused by an unrelated program keeps a stale lock alive (delete the `.lock` file), and two commands that find the same stale lock at the same moment can both take it.
- On Windows the generated `compose.json` cannot be restricted with a file mode; the permissions of your user profile apply.

## Development

```sh
pnpm lint && pnpm format:check && pnpm typecheck
pnpm test        # unit tests
pnpm test:e2e    # needs Docker running and network access (pulls nginx and postgres)
```

CI runs the unit tests and the e2e test on Ubuntu.

### Testing matrix

| Case                                                                                                                                                                                        | How tested                                                      | Data                                                        | Result      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------- | ----------- |
| Valid YAML gets defaults; invalid YAML, unknown keys (such as the removed `workspace`) or a missing repo path name the field                                                                | `test/config.test.ts`                                           | temp folders, broken YAML                                   | pass        |
| `container_name` removed; ports offset; collisions (also by `host_ip`); names stripped; external volume error; paths mapped; URL contexts untouched                                         | `test/compose.test.ts`                                          | sample compose model (Windows paths)                        | pass        |
| `.env` copied only when missing, `set` applied with `{port:N}`, hook folders quoted                                                                                                         | `test/env.test.ts`, `test/process.test.ts`                      | temp folders                                                | pass        |
| Branch reuse (local, origin, main-only), creation from `branchFrom`, objects not hardlinked, `.partial` cleanup, autocrlf copied, unpushed commits                                          | `test/repos.test.ts`                                            | real temporary git repos with a bare remote                 | pass        |
| `up` and `down` error paths: slot out of range, bad branch, failing `onDown` hook, dirty or unpushed clone; `ls` shows `missing`                                                            | `test/commands.test.ts`                                         | temp config, real git                                       | pass        |
| Occupied host ports make `up` fail before anything is built                                                                                                                                 | `test/commands.test.ts`                                         | real tcp and udp sockets                                    | pass        |
| `up 1` and `up 2` at the same time, distinct containers, own ports and data; re-running `up`                                                                                                | `test/e2e.test.ts`                                              | `examples/demo`, real Docker                                | pass        |
| `down` refuses with uncommitted changes or unpushed commits, accepts commits pushed with plain git, `--force` removes, slot 2 stays up, volumes gone                                        | `test/e2e.test.ts`                                              | demo                                                        | pass        |
| A linked folder or linked `.env` in a clone makes `up` fail and the outside file stays unchanged                                                                                            | `test/env.test.ts`, `test/safefs.test.ts`, `test/e2e.test.ts`   | real junctions and symlinks (file links skipped on Windows) | pass        |
| Every slot service has `restart: "no"`; `watch` refuses to start when a bind path or a `develop.watch` path in a clone is a link, when the slot has no compose file, or when it is corrupt  | `test/compose.test.ts`, `test/commands.test.ts`                 | unit fixture, real junction                                 | pass        |
| `down` refuses a non-empty folder without `.git`; `ls` shows `unknown` for a broken HEAD                                                                                                    | `test/commands.test.ts`                                         | temp folders                                                | pass        |
| `stop` keeps containers and volumes, `start` brings the same data back, `down` lists the volume; `start` refuses when a port is taken                                                       | `test/e2e.test.ts`                                              | demo, real Docker                                           | pass        |
| A failed `up` leaves a slot that `ls` shows as `not brought up`, a second `up` succeeds, `down` removes it with a `.partial` folder                                                         | `test/commands.test.ts`, `test/e2e.test.ts`                     | broken clone source, real Docker                            | pass        |
| Warning for env file values that hold a port the slot moves (whole numbers only, `env.set` keys skipped, no values printed); `up` waits for healthy services                                | `test/env.test.ts`, `test/commands.test.ts`, `test/e2e.test.ts` | unit table, demo with a healthcheck, real Docker            | pass        |
| `up` refuses external networks and volumes and host network, pid and ipc; warns for bind mounts outside the repos; lists every problem                                                      | `test/compose.test.ts`, `test/commands.test.ts`                 | unit table, real `docker compose config`                    | pass        |
| Slot lock: busy while a live process holds it, stale lock replaced, released after an error; `down` lists what it deletes and keeps; worktree named `..x` inside the slot folder is refused | `test/commands.test.ts`                                         | temp folders                                                | pass        |
| Real multi-repo project with an agent running tests in a slot                                                                                                                               | not run (separate step)                                         |                                                             | not covered |
| Browser login in a slot with a login provider that only allows one fixed port                                                                                                               |                                                                 |                                                             | not covered |
| macOS host                                                                                                                                                                                  |                                                                 |                                                             | not covered |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Reporting issues

Open an issue on GitHub and fill in the template. Remove secrets from `slots.yaml` and from any output you paste.

## License

Apache License 2.0. See [LICENSE](LICENSE).
