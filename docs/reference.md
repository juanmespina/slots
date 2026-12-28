# Reference

Detailed behavior of `slots`. Start with the [README](../README.md).

## Security notes

`slots` isolates the **stacks** of different tasks from each other (containers, volumes, networks, ports). It is **not a sandbox**: the services of a slot run the code in the clone on your Docker, and you work in the clone with host Git. Do not run code you do not trust in a slot.

Because a service container can write into the clone it mounts, `slots` still refuses symlinks and junctions inside a clone before it reads, writes or mounts a path there (see "Links inside a clone").

Containers see the `.git` of a clone or worktree read-only (`slots` adds a read-only bind mount of it on top of every mount that contains the repo root), so Git inside a container can read but not commit, and a container cannot plant Git config or hooks that host Git would run.

Your original compose file is not changed. `slots` reads the resolved model from `docker compose config --format json`, rewrites it for the slot and writes a full compose file per slot.

## Env files and templates

For clones, `env.set` also updates matching keys in every `env.copy` file. Keys absent from those files are added only to `.env`; existing worktree files are not rewritten.

Templates in `env.set` and hooks: `{slot}`, `{port:3800}` (that port in this slot), `{dir:api}` (clone folder of repo `api`; quoted for the shell in hooks). Unknown keys in the file are an error.

**`slots.yaml` is trusted input.** Hooks are commands that run on your machine with your rights: through `cmd.exe` on Windows and `/bin/sh` on Linux and macOS. Only use a `slots.yaml` you wrote or reviewed.

## Preparing a slot (dependencies, migrations, test data)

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

## Waiting for services

After starting the containers, `slots up` and `slots start` run `docker compose up --wait` for the services that define a `healthcheck:` in the compose file, so `onUp` and the "Slot is up" message come after those services are healthy. A service that stays unhealthy on purpose can opt out with `services.<name>.wait: false` in `slots.yaml`; it is skipped by `--wait`, and `slots` reports its current `starting` or `unhealthy` status once, without waiting for a health result. The call names only those services, with `--no-deps --no-recreate --no-build`, so it starts and rebuilds nothing and does not run a dependency job a second time. Services without a healthcheck are not waited for: Compose's `--wait` on a service that exits on purpose (a one-shot job that ends with code 0) fails with `exited (0)`, and a compose file does not say which services are jobs. A healthcheck that exists only in the image (`HEALTHCHECK` in a Dockerfile) is not in the compose model and is not waited for; declare it in the compose file. `waitTimeout` in `slots.yaml` (default `120s`, written as `120s`/`5m`/`1h`) caps the wait: a service that stays `starting` that long fails `up`/`start` instead of hanging.

## Ports in env files

For each `env.copy` file, `up` prints a warning for every `KEY=value` whose value puts a published port behind a host-facing address (`localhost:3000`, `127.0.0.1:5432`, `0.0.0.0:8080`, `[::1]:3000`, `host.docker.internal:6379`), because the slot publishes it on another port: `[api] .env: API_URL contains port 3000, which slot 2 publishes as 3200; use {port:3000} in env.set`. A port on a container-internal name or a bare value (`PORT=3000`, `postgres://u@db:5432/x`) keeps its meaning inside the slot and does not warn. Keys already in `env.set` are skipped. The warning shows the key and the port, never the value.

`service.environment` in the compose file (mapping and `KEY=value` list forms) gets the same check: `service 'web': environment APP_URL contains port 3000, which slot 2 publishes as 3200`. Keys that an `env.set` (worktree mode) or `services.<name>.env` value replaces are judged on the value that actually reaches the container, so the replacement value itself is scanned. A `services.<name>` key that names no declared service is an error; a name that exists only under a `profiles` that is not enabled just warns, since it applies when that profile is used. `services.<name>.env` values go through the same templates as `env.set`, so `APP_URL: "http://localhost:{port:3000}"` is the usual fix; `rewriteComposePorts: true` in `slots.yaml` instead rewrites matching host-facing port references in the generated compose file — the declared compose file on disk is never touched, and each rewritten key is printed. A partial `up` scopes the rewrite to the services it publishes (the ones it starts plus the ones already running): a reference to a service this `up` leaves down keeps its port, since that address still reaches the main stack's copy. When a later partial `up` starts that service, an already-running service whose rewritten environment now points at the slot is recreated (`up -d --no-deps --no-build`), since a container's environment is fixed at creation. Two kinds of reference are kept as written and reported instead: a wildcard listen address (`0.0.0.0:3000` is the container's own port, not a URL to the published one), and any key set by `env.set`/`services.<name>.env`, where the explicit value wins — use `{port:N}` there to track the slot.

## What `up` refuses

`up` stops, before changing anything, and lists every problem, when the compose file has:

- an `external` network or volume (every slot would share it),
- `network_mode: host`, `pid: host` or `ipc: host` (ports cannot be shifted, state is shared).

It prints a warning, and goes on, for a bind mount of a host path outside every repo folder (for example `/var/data:/data`): all slots share that folder. Named volumes are per slot and fine. A pinned `name:` on a volume or network needs no check: it is dropped (see below).

## Command details

- `slots init [--compose <file>] [--config <file>] [--force]`: inspects the resolved compose model (`docker compose config --format json`, so missing `.env` variables surface as the error Docker reports) and writes a commented `slots.yaml`. Without `--compose`, it looks for `compose.yaml`, `compose.yml`, `docker-compose.yaml`, `docker-compose.yml` in the current folder. Repos are found via `git rev-parse --show-toplevel` from every `build.context` and bind mount source, with a fallback to the current folder's checkout for image-only stacks. `branchFrom` is the real default branch (`origin/HEAD`, then a local `main`/`master`/`develop`, then the checked-out branch, then `main`). Untracked `.env` and `env_file` paths inside a repo become `env.copy` (`env_file` paths come from a second `config --no-env-resolution` run — the resolved model inlines them — and the `.env` next to the compose file is discovered too, even when it lives in a subfolder). `KEY=` values that put a published port behind a host-facing address become `{port:N}` entries in `env.set` — unless the value holds credentials (`user:pass@`, a `?token=`-style query), the file is Git-tracked (a rewrite would dirty every slot and block `down`), the key reaches the container inlined via `env_file` or `${VAR}` before `up` can rewrite it, or files disagree on the key; those are commented in the file instead. On Docker Compose older than 2.35 (`--no-env-resolution` unsupported) service env files are not discovered and `init` warns instead of failing. `portStep` is raised from 100 to 1000 or 10000 when the smaller steps collide. It warns for everything `up` would refuse or share (external volumes and networks, `host` modes, binds outside the repos, `profiles:`-gated services) and refuses to overwrite an existing file without `--force`.
- `slots up <n> ... [service...]`: with service names, only those services and their `depends_on` start, and only their ports are checked and printed.
- `slots context [n]`: without `n`, the slot is the one whose worktree or clone folder contains the current folder (looked up in `~/.slots`; with `--config`, in that config's `slotsDir`). It never prints `env.set` values.
- `slots push <n>`: a repo whose folder is missing, is not a git clone, or sits on a detached HEAD is skipped with a warning; the other repos are pushed, then the command fails listing every skipped repo — an exit status of 0 always means every repo was pushed. A `git push` that itself fails stops the command at once with git's error. Pure host Git, no Docker needed.
- `slots stop <n>`: containers, volumes, clones and worktrees stay.
- `slots start <n>`: does not rebuild, re-clone or run `onUp`; use `slots up` for that. It checks that the host ports of the stopped services are free first, and tells you to run `slots up` when the slot has no containers.
- `slots focus <n>`: a small background `node:net` TCP forwarder binds the slot's **original** published ports (what the main stack would use, e.g. `localhost:3000`) and pipes every connection to the slot's shifted ports (`localhost:3100`). Raw TCP carries HTTP, TLS and WebSockets untouched, so a fixed-port OAuth callback or a bookmarked `localhost:3000` lands on the focused slot with no sudo, no proxy container and no `/etc/hosts`. `slots focus <m>` switches to another slot (the old forwarder is stopped and its ports released first); `slots focus --off` releases them. `slots ls` marks the focused slot, and `slots down <n>` releases the focus when that slot had it. Only services that are actually running get forwards — a partial `up` leaves the unstarted ones' canonical ports to whatever holds them. A port bound on `::` listens IPv6-only so it cannot shadow IPv4 traffic of the same port. A canonical port held by another program (the main stack itself, most often) fails with the port and the OS error. `published: 0` (ephemeral) and UDP ports have no canonical port to claim and are skipped. The worker pid, start time and binds live in `<slotsDir>/<name>/focus.json` with the same rules as `watch.pid`: a reused pid is never killed, and an unverifiable live process is left running.

`slots down` prints what it is about to remove before it runs the hooks: the Docker volumes of the project, the clone folders, and the worktrees it keeps. There is no prompt, so it stays scriptable.

Other option: `--config <file>` (default `./slots.yaml`). `slot.json` in the slot folder records, per repo, the worktree path or the clone branch, and the path of the `slots.yaml` that `up` used; everything else comes from `docker compose ls` and the slot folders.

## Snapshots and reset

`slots snapshot [name] [--json]` saves the main stack's data while Postgres stays running. The default name is `default`. `slots snapshot ls` lists saved snapshots; `slots snapshot rm <name>` removes one. `--json` returns the saved snapshot for capture and `snapshots` for `ls`. Existing names are never overwritten: remove the old snapshot explicitly first. Names start with a letter or digit and contain only letters, digits, `.`, `_` and `-`; `..`, trailing dots and Windows reserved filenames are refused. `ls` and `rm` are command words, not snapshot names.

The source project is the name resolved by `docker compose config` from the configured compose files, profiles and env files, not the slot project or `volumes.from`. Services whose image basename is `postgres` (including tags, digests and registry prefixes; names like `postgres-exporter` are not matched) are detected automatically. A detected Postgres service that is not running is skipped with a warning — for example one listed by `config` under a profile that is not enabled — while a configured `source` that is not running fails the capture. A custom Postgres image can opt in:

```yaml
snapshots:
  source: db
  engine: postgres
  seedOnUp: true
```

`source` names a Compose service; `source` and `engine` must be supplied together. Only `postgres` is supported as an explicit engine. Other detected Postgres services are included too. `seedOnUp` defaults to false and does not require `source` for an official Postgres image.

Each Postgres service is dumped with `docker compose exec -T ... pg_dump -Fc`. The custom format is compressed and consistent during concurrent writes. It contains the single database selected by the container's `POSTGRES_DB`, or `POSTGRES_USER`, or `postgres`; it does not capture roles, tablespaces or other databases. Local socket access as `POSTGRES_USER` must be allowed. Snapshot directories live at `<slotsDir>/<name>/snapshots/<snapshot>/`, with mode 0700 and files 0600 on POSIX; Windows uses inherited folder permissions. Binary dumps and `snapshot.json` (timestamp, source project, service, engine, image and format) are written into a private staging directory, then published by rename only after all entries succeed. An interrupted capture is not listed as a snapshot.

`slots reset <slot|alias> [--snapshot <name>] [--hooks] [service...] [--json]` restores only the chosen slot, without rebuilding containers or changing clones or worktrees. It defaults to `default` and all snapshot services. `--json` returns `slot`, `alias` (when present), `snapshot`, `restored` and `skipped`. The target Postgres service must be running with the same image. Reset terminates active database connections, drops and recreates the target database through a connection to `template1`, then runs `pg_restore --clean --if-exists --exit-on-error --no-owner --no-privileges`. This also removes tables created after the snapshot. The database user needs permission to create/drop databases and terminate connections, and the image must run Postgres 13 or newer (`DROP DATABASE ... WITH (FORCE)`). `template0` and `template1` are not supported target databases. Pause application writes during reset; clients must reconnect after their connections are terminated. A failed restore can leave the slot database empty or partial; fix the cause and repeat reset. Ownership and grants are not restored. Small databases reset in under five seconds in the Docker test; large dumps take longer.

`hooks.onUp` runs after reset only with `--hooks`. Reset takes the normal slot lock; capture, removal and restore also share a project snapshot lock so a dump cannot disappear during restore.

Other named volumes are archived with a read-only `busybox:1.37` tar container (the image is pulled on first capture if absent), excluding every volume mounted by a Postgres service. Capture warns when any source container using the volume is running: tar is not a consistent live database backup. **Tar restore is not supported:** reset warns and skips these entries without overwriting live mounted data. Bind mounts and anonymous volumes are not captured.

With `snapshots.seedOnUp: true`, `up` restores `default` into every Postgres service it brings up that has not been seeded yet, after the service accepts TCP connections on `127.0.0.1` (waiting past the official image's temporary `initdb` Unix-socket server) and before `onUp`. It skips the legacy `volumes.copy` path entirely. `slot.json` records the seeded services (`seededServices`) only after the restore succeeds, so a repeat `up` leaves them alone — and a seed that failed after its container was created is retried by the next `up` (the restore drops and recreates the database, so retrying is safe). `slots reset <n>` counts as seeding too: a service you reset is not reseeded by a later `up`. Create the default snapshot first. Generic tar entries are not seeded. Without this setting, `volumes.copy` keeps its existing behavior. Turning `seedOnUp` on for slots created before it reseeds their Postgres services on the next `up` — the restore drops and recreates the database — because nothing recorded their first seed.

## Slot lifecycle

- `up` creates or updates a slot, `stop` and `start` pause and resume its containers, `down` removes it.
- `up`, `down`, `stop` and `start` take a lock file, `<slotsDir>/<name>/<n>.lock`, that holds the process id of the running command. A second command on the same slot fails with `slot <n> is busy`. A lock left by a process that no longer exists is replaced. `ls`, `context` and `watch` take no lock (`watch` runs until you stop it). `watch` records its process id and start time in `<slotsDir>/<name>/<n>.watch.pid`, next to the slot folder so the record survives `down` deleting the folder; `down` kills that process tree first, because a `compose watch` left behind keeps the slot folder locked on Windows. Records written by older versions inside the slot folder (`<slot>/watch.pid`) are checked too. A process whose start time does not match (the OS reused the id after `watch` was killed) is left alone, and a live process that cannot be verified keeps its record instead of being orphaned.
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

A repo named with `--worktree` uses that existing folder directly: services build from and bind-mount it, so uncommitted and new files run immediately. The path must be the top folder of a Git checkout or worktree. `--branch` is needed only when at least one repo is cloned. Repeat `up` with the same `--worktree` values to rebuild. Switching a repo from clone to worktree removes just that repo's clone folder (after the same checks `down` uses: uncommitted or unpushed work, a non-empty folder without `.git`, unreadable Git data); the other repos of the slot are untouched. It refuses a worktree that is that clone or was made from it with `git worktree add`, since deleting the clone would delete its Git data. The other direction, or another worktree, needs `slots down <n>` first.

- **What slots writes into a worktree:** only the files of `env.copy` that are missing there, copied from the main checkout and never overwritten. `env.set` writes no file there. A mounted file missing in the worktree stops `up` before Compose can create it as an empty folder.
- **Env values:** the rendered `env.set` values go into the Compose `environment` of every service that builds from or bind-mounts a path inside that worktree. An app that reads `.env` itself (not through the container environment) does not see them; `up` warns once per such repo.
- **Git inside containers does not work:** a worktree's `.git` file holds a host path. Git runs on the host.
- **`slots down <n>`** never deletes a worktree, and does not check it for uncommitted or unpushed work. It refuses if a worktree is inside the slot folder. Cloned repos keep the checks and `--force`.
- **`slots ls`** shows `worktree <path> (<branch>)` for these repos. `{dir:repo}` in hooks is the worktree path, and `slots watch` checks links in worktrees like in clones.

## Links inside a clone

A service container can create symlinks or junctions in a clone it mounts, and Docker on the host follows them. So:

- Before `slots` reads or writes a file in a clone (`env.copy`, `env.set`, the HEAD file) it checks every part of the path and refuses a link. `.env` is replaced by renaming a new file over it, which never writes through a link. The new file keeps the old file's mode (a container user may need to read it); a file `env.set` creates is mode 0600. An `env.copy` copy keeps the source's mode, minus group/other access that the source's parent folders deny and the destination's would grant. A race between the check and the write is still possible while a container runs; the check guards against planted links, it is not a lock.
- Before `compose up` and `slots watch`, it checks every path of the slot model that lies inside a clone (bind sources, `env_file`, watch paths, build contexts and dockerfiles, secrets, configs) and refuses a link there.

## How a slot compose file is built

`toSlotCompose` in `src/compose.ts` is a pure function over the resolved model:

1. removes `container_name`,
2. adds `slot * portStep` to every published port,
3. merges `env.set` (worktree mode) and `services.<name>.env` values into `service.environment` — a literal `$` is escaped to `$$` the way `docker compose config` itself escapes, so a bcrypt hash or a shell pattern survives Compose reloading the generated file — then, only with `rewriteComposePorts`, shifts host-facing port references of published ports by the slot offset (scoped to the services the `up` publishes),
4. maps every path inside a repo (build context, bind sources, `develop.watch`, `env_file`, secrets, configs) to the slot clone; a URL build context is left alone,
5. makes `build.dockerfile` absolute (kept as is when it lives outside every repo),
6. drops pinned `name:` from volumes and networks so the project prefix applies (`external` ones are refused before this by `up`, see above),
7. sets `restart: "no"` on every service,
8. fails when host ports collide across slots 0..maxSlots (taking `host_ip` into account) or pass 65535.

The resolved model comes from `docker compose config --format json`. `compose:` in `slots.yaml` takes one file or an ordered list passed as repeated `-f` (later files override earlier ones, so profile services and overrides merge exactly like a manual `docker compose -f a -f b`); without `compose:`, `slots` resolves the files exactly like `docker compose` without `-f`: the first of `compose.yaml`, `compose.yml`, `docker-compose.yml`, `docker-compose.yaml` found in the config folder is the base, and the first of `compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml`, `docker-compose.override.yaml` is merged on top. `profiles` and `envFile` are top-level Compose options, so they go to every compose call as `--profile` / `--env-file`. The generated slot model keeps the declared `profiles`, so a slot `up` without the flag would refuse the profile-gated services — the flag is on every call, not just the first. It also records `x-slots: {slot, portStep}` — what the model was generated with — so `slots focus` uses the port step the slot was built with even if `slots.yaml` changed since.

## Limits of v1

- **Services run what is in the clone.** `compose up --build` and `watch` build and run the Dockerfiles and code of the clone on your Docker.
- Compose features that are not rewritten: fixed `ipam` subnets and `ipv4_address` can collide between slots; a bare `github.com/org/repo` build context is not recognised as a URL.
- Every slot service gets `restart: "no"`, so a crashed service stays down until `slots up`, which re-runs the link check. `slots watch` runs the same check before it starts.
- Slots created before this version keep their old restart policy until `slots up` runs again.
- The link check protects new mounts. A link swapped in after a service container started can be visible to that container on Docker Desktop, which resolves bind paths when it reads them. Services run what is in the clone anyway, as the limit above says.

- `volumes.copy` copies the contents of the main stack's named volumes into the slot's own volumes on `slots up`, so a database or upload store starts with the same data instead of an empty volume. A slot volume that already holds data is kept and a warning is printed. The copy is a plain file copy: seed while the source stack is stopped, or expect the database's crash recovery to run on first start. External volumes (`external: true`) are still refused, and databases outside the compose file stay shared unless `onUp`/`onDown` create and drop a copy.
- The slot lock is a pid file, not an operating system lock: a process id reused by an unrelated program keeps a stale lock alive (delete the `.lock` file), and two commands that find the same stale lock at the same moment can both take it.
- On Windows the generated `compose.json` cannot be restricted with a file mode; the permissions of your user profile apply.

## Task aliases and folder detection

Every command that takes a slot number also takes a task alias: `slots up fix-login` picks the lowest free slot under `maxSlots` and records `fix-login` in that slot's `slot.json` (`alias`). `slots up --branch feat/x` without a name derives the alias from the branch leaf (`feat/x` → `x`). An all-digit argument is always a slot number; alias characters are letters, digits, `.`, `_` and `-` (64 max). An unknown alias is a usage error; on `up` it creates a new slot.

`up` also writes each slot root and worktree path into `~/.slots/registry.json` (`{configFile, project, slot, alias}` per folder). With no slot argument, `context`, `logs`, `exec`, `stop`, `start`, `push`, `down`, `focus`, `reset` and `up` find the slot the current folder belongs to — through the registry first (which is why a custom `slotsDir` works), then by scanning `slotsDir` for slots the registry predates. `down` removes the entries; entries whose folder vanished are pruned on the next lookup. The registry is a cache over `slot.json`, updated under a `registry.lock` pid file — the same link-atomic lock the slots use — and replaced atomically.

## `slots logs` and `slots exec`

`slots logs [slot|alias] [service] [--tail <n>] [--follow]` runs `compose logs` on the slot's project. `--tail` defaults to 100 and `--follow` is opt-in, so a plain call always returns — agents cannot hang on it.

`slots exec [slot|alias] <service> -- <cmd...>` runs `compose exec`. When stdin is not a terminal (a pipe, an agent) it passes `-T` automatically; with a terminal the session is fully interactive. From inside a slot folder, `slots exec api -- ls` treats the first positional as the service when no alias matches it.

## Machine contract (`--json`)

`up`, `down`, `ls`, `context`, `snapshot`, `reset`, `remote`, `reconnect` and `doctor` take `--json`: the result object prints as the only stdout output and every diagnostic line goes to stderr. Failures print `{"ok":false,"code":"<code>","message":"<message>"}` on stdout. Exit codes: `0` ok, `1` general error, `2` usage or config error (bad arguments, unknown alias or remote, missing `slots.yaml`), `3` the slot, snapshot store or registry is locked by a live process, `4` a safety check refused (uncommitted/unpushed work on `down`, busy host ports or the resource floor on `up`, or a corrupt/incompatible snapshot on `reset`). A remote command whose remote answered `{"ok":false,"code":...}` keeps that code — a remote safety refusal still exits 4.

`ls --json` and `context --json` include the slot's `alias`, the `focused` flag, the Compose `project` name, the `composeFile` path, per-service `state` and `health`, resolved host ports, and (`ls`) live `memoryBytes` summed from `docker stats`. Remote entries in `ls` add `host` (the remote name), `tunnel` (`connected`/`disconnected`) and `localPort` per forwarded port.

## Resource visibility

`slots up` checks host resources before cloning: free disk on `slotsDir` (`fs.statfs`), the daemon's RAM (`docker info`), and the declared `memory`/`services.<name>.memory` limits. Only a hard impossibility blocks — free disk under `DISK_FLOOR_BYTES` (2 GiB) or a declared limit larger than the daemon's RAM — as a safety error that `--force` overrides. Low disk (under `DISK_WARN_BYTES`, 10 GiB) or RAM headroom under `MEM_HEADROOM_FRACTION` (20% free) warns but proceeds. `slots ls` shows live container RAM per slot (`docker stats --no-stream`), and `slots doctor` reports daemon memory headroom and free disk.

## Remote slots over SSH

A remote is a machine — a LAN box, a VM, a Tailscale node — that runs `slots` itself. Local `slots` drives it over the system `ssh`: `slots <cmd> --json` calls on the remote (its structured `SlotsError` codes propagate, so a remote safety refusal still exits 4) and streamed commands (`logs`, `exec`, `stop`, `start`, `context`) attach stdio directly, plus one managed `ssh -N -L` tunnel per remote slot that brings its published ports to `127.0.0.1`. No Docker socket is exposed and no files are synced: clones, volumes and the `slots.yaml` live on the remote, and everything remote behaves exactly like a local slot.

`slots remote add <name> <ssh-host> <remote-path> [--bin <path>]` verifies the ssh connection (`BatchMode`, ten-second connect timeout, never a prompt; first-seen host keys are accepted, changed ones still refused), checks the path is a directory, finds the remote `slots` binary — a non-login ssh `PATH` often misses `~/.local` installs, so the profile and the usual install folders are probed, or `--bin` skips the probe — runs remote `slots doctor --json`, then saves `{host, path, bin}` under `~/.slots/remotes.json` (written atomically, mode 0600). `remote ls`, `remote rm <name>` and `remote check <name>` list, drop and re-verify entries. A `remotes:` map in `slots.yaml` declares the same entries per project and shadows the file on a name clash; a yaml entry is refused by `remote rm` because it must be edited where it is declared.

`slots remote bootstrap <name> <ssh-host> <remote-path> [--tarball <file>] [--init]` prepares a machine that has ssh, Node 24+ and npm but maybe no `slots` yet: it checks reachability, the remote directory and the remote `node -v`/`npm` first, then reuses an already-installed `slots`, installs `@juanmespina/slots` with `npm install -g`, or installs a local `.tgz` uploaded to a unique `/tmp/slots-bootstrap-*` file with `scp`. A permission failure (`EACCES`/`EPERM`) retries with `npm install -g --prefix "$HOME/.local"`, so no sudo is ever needed, and the uploaded temp file is removed even when the install fails. With `--init`, `slots init` runs in the remote project folder when it has no `slots.yaml`. It finishes with the same verify-and-save as `remote add` (remote `slots doctor --json` must pass, `{host, path, bin}` lands in `~/.slots/remotes.json`). Because remote `slots --json` answers travel on stdout even on failure, the install and init steps append their own exit-status marker — stdout alone is never trusted as success.

With `defaultRemote: <name>` in `slots.yaml`, `slots up` routes to that remote exactly as if `--remote` were passed — including the managed tunnel — while `--remote` still wins explicitly and `--local` runs locally. `--local` combined with `--remote` is a usage error. The name is resolved at command time, so it may point at an entry that exists only in `~/.slots/remotes.json`.

`--remote <name>` is accepted by `up`, `ls`, `down`, `stop`, `start`, `context`, `logs`, `exec`, `reset`, `focus`, `reconnect` and `doctor`. `slots up <task> --remote box` creates the slot on the remote and then opens the tunnel: every published remote port is forwarded to `127.0.0.1` on its own number, and a number that is busy locally remaps to the next free port (`ExitOnForwardFailure=yes` keeps a tunnel that could not bind from surviving half-open). The tunnel runs detached with ssh keepalives (`ServerAliveInterval=15`, `ServerAliveCountMax=3`), waits until each local port accepts a TCP connection — an ssh that exits during setup surfaces its own stderr — and records verified pid + start time + mappings in `<slotsDir>/<name>/tunnels/<remote>-<slot>.json`, the same pattern as `focus.json`/`watch.pid`: a reused pid is never killed, an unverifiable live process is left running. `slots reconnect [slot|alias] [--remote <name>] [--json]` reopens dead tunnels after a laptop sleep or a network drop; every mapping first tries its previous local port so bookmarks and focused ports survive. With no argument it checks every recorded tunnel and leaves live ones alone.

Slot/alias commands route to a remote slot when nothing local answers them: `slots logs login` with `login` being no local alias finds the tunnel record for it and streams the remote slot's logs, and `slots down 2` with no local slot folder `2` removes the remote slot (releasing its focus and its tunnel) when exactly one remote tunnel matches. An argument that matches tunnels on more than one remote is refused with a hint to pass `--remote`. Local resolution always wins — a tunnel only claims what the local project does not have.

`slots ls` lists local and remote slots together; remote lines carry `host` and `tunnel` state, and connected tunnels show each port's local `http://localhost:` forward. A remote that does not answer warns and is skipped instead of failing the listing. `slots focus <alias>` on a remote slot opens or reconnects its tunnel, then binds the canonical base ports locally onto the tunnel's local ports — `localhost:3000` reaches the remote slot just like a local one, `focus --off` releases it, and `down` on that remote slot releases both focus and tunnel.

On a LAN or Tailscale the setup is zero-config: if `ssh user@host` works in a terminal, `slots remote add` needs nothing else — it accepts the host key on first connect.

Remote commands do not need a local `slots.yaml`: run from a folder without one they fall back to `~/.slots/remote/` for tunnel and focus records, so `slots up task --remote box` works from anywhere. A `slots.yaml` that exists but is broken still reports its own error instead of falling back.

The remote's ssh login shell must be POSIX: probes and remote calls use `sh` syntax (`[ -d … ]`, `command -v`, `cd … && …`). On a Windows remote that means setting OpenSSH's `DefaultShell` to Git Bash (`HKLM\SOFTWARE\OpenSSH`, `DefaultShell` = `C:\Program Files\Git\bin\bash.exe`, `DefaultShellCommandOption` = `-c`), and an administrator's public key belongs in `C:\ProgramData\ssh\administrators_authorized_keys`, not `~/.ssh/authorized_keys`. Two more Windows quirks are handled internally: every remote call goes through `cd -- <path> &&` so sshd's simple-command retokenizing cannot strip the quotes around a `slots` path with spaces, and `up` on a Windows ssh session pre-pulls images with `docker pull`, which the engine handles — Docker Desktop's compose credential helper cannot run without an interactive logon ("a specified logon session does not exist").
