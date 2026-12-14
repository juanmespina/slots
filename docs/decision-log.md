# Decision log

## Threat model: mistakes, not malice

`slots` is for developer convenience and for protecting the host from the mistakes of an agent working in a slot. It is not a security boundary against an agent that tries to escape on purpose, so hardening stops at the mistake level. Known open paths: a manual `docker start` or `docker restart` of a slot service, `sync+restart` watch actions, agent-edited Dockerfiles built by the host Docker, and an open network. For hostile code, use a real VM.

## Slot compose is generated from the resolved model, not an override file

`docker compose config --format json` returns absolute paths and structured ports. Compose concatenates `ports` when files are merged, so an override file would keep the original published port and collide. `toSlotCompose` writes a complete file instead, and stays a pure function that is tested against a real model.

## Slot copies are `git clone --local`, not worktrees

A worktree's `.git` file holds a host path, which breaks git inside a Linux container. A local clone has its own `.git`, hardlinks objects on the same disk, and cannot touch the main checkout's refs.

- When the main checkout has an `origin`, the clone gets the same URL and the main checkout's `origin/*` refs, and the local branches it came with are dropped. Only slot work counts as unpushed.
- When it has no `origin`, the clone keeps the main checkout as `origin`.
- Branches are created with `--no-track` so a plain `git push` never targets `branchFrom` by accident.

## "Unpushed" means not reachable from any remote-tracking ref

`git log --branches --not --remotes` also covers a new branch without upstream. `down` refuses on that or on `git status --porcelain` output unless `--force`.

## `env.copy` runs once, `env.set` on every `up`

`.env` files are copied only into a fresh clone so edits made inside the slot survive a second `up`. `set` is deterministic, so it is applied every time and a changed config takes effect. `set` writes to `<repo>/.env`.

## 2026-12-08: Devin Review follow-ups on env writes, ports and watch.pid

- An `env.copy` write goes to an exclusive temp file in the destination folder and is published by `link`, which is atomic and never clobbers: a failed copy (a full disk, a killed `up`) leaves no truncated file that a retry would keep. On filesystems without hard links (exFAT, some network mounts — a worktree can sit on a different filesystem than the slot folder) it falls back to an exclusive `wx` create, which is not atomic but keeps the no-clobber and handle-only rules. Both `env.copy` and `env.set` apply the mode through the open file handle, not a `chmod` on the path.
- The mode clamp compares folder groups, not just bits: group reach through a path is the set of gids whose members can traverse it (a folder without other-x lets in only its own group), plus the file's own gid. When the destination's set is not covered by the source's, the copy's group class holds users who were mere others on the source — and POSIX checks a group member against the group bits alone, never the other bits — so the copy's group bits are capped at the source's other bits (nothing when the source path hid the file from others) rather than stripped entirely.
- `published: "0"` asks Docker for a free host port, and `up`, `ls` and `context` print the port Docker assigned (from `compose ps` `Publishers`) instead of `localhost:0`; a port with no running binding is reported as not assigned.
- `slots watch` records its pid in `<slot>.watch.pid` next to the slot folder, not inside it, so `down` deleting the folder cannot drop the record of a watcher it could not stop. `down` also checks the old `<slot>/watch.pid` inside the folder, verified with the `ps`/PowerShell token format that version wrote, so a watcher left running across an upgrade is still stopped. A live process whose start time cannot be verified keeps the record and is only warned about. On Linux the start-time token comes from `/proc/<pid>/stat` (field 22), which works under BusyBox `ps`; `ps` stays the fallback there and the only source on macOS.

## The ssh config is edited between marker lines, under a lock

Other hosts are never rewritten. The original file is copied to `config.bak` once. Two `slots up` for different slots edit the same file, so the edit takes a `mkdir`-based lock (works on every platform).

## Secrets

The generated `compose.json` contains interpolated environment values, so it is written with mode 0600 inside `slotsDir`. The Claude token is forwarded by name (`CLAUDE_CODE_OAUTH_TOKEN: null` in the model). Inside the container it is written to `/etc/environment` because sshd sessions do not inherit the container environment.

## Workspace container

- uid 1000 for `dev` matches the usual Linux host user.
- `safe.directory '*'` is set system-wide, otherwise git refuses bind-mounted repos owned by another uid.
- `claude` is symlinked into `/usr/local/bin` because `ssh host command` runs a non-login shell without `~/.local/bin`.
- The public key arrives as an environment variable and is written to `authorized_keys` by the entrypoint, which avoids a file bind mount.

## Path handling

`docker compose config` prints host paths. The path flavor (Windows or POSIX) is detected from the model's paths, not from the OS running `slots`, so a Windows model is handled the same on a Linux CI runner. Prefix matching is segment-aware (`api` does not match `api2`) and case-insensitive for Windows paths.

## Dependencies

Runtime: `yaml` (Node has no YAML parser) and `zod` (validates user input at the boundary). Arguments are parsed with `node:util` `parseArgs`.

## Host git never runs on a clone after it is created

The workspace container writes to the clone, so it can set `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, filters, or add `.git/hooks/*`. Host git would execute them as the host user. Options:

| Option                                                     | Cost                      | Risk                                                                                      |
| ---------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------- |
| Sanitize the clone's config before each host git call      | small                     | Misses new ways to run code (hooks, filters, includes)                                    |
| Run every later git call in a throwaway container (chosen) | one `docker run` per call | The container runs the planted code, with no network, no capabilities and only that clone |

Rules that follow:

- The first `git clone` (and the setup of `origin`, refs, `core.autocrlf`) runs on the host in a `<dest>.partial` folder that is renamed when complete. No container has touched it at that point, and a failed clone never leaves a half-configured folder.
- `up` builds the workspace image before the first checkout because that image provides the git.
- `ls` reads `.git/HEAD` from Node. No git process is started with a clone as its working directory.
- Branch names are checked with `git check-ref-format --branch` outside any repo, and names that start with `-` are rejected.
- `core.autocrlf` is copied from the main checkout's effective config. The files are written with Windows line-ending rules, and without it the Linux git in the container reports every file as modified.
- Objects are copied (`--no-hardlinks`), so the container cannot overwrite object files shared with the main checkout.

## `slots push` goes through a bundle and never forces

The only data that leaves a clone for the host is a bundle file made by `git bundle create <branch> --not --remotes --glob=refs/slots/pushed/*` in a read-only throwaway container. The host runs `git fetch <bundle> refs/heads/<b>:refs/heads/<b>` in the main checkout (trusted). Git refuses non-fast-forward updates and a checked-out branch; the error gets a hint. The user then pushes from the main checkout with their own credentials.

After a successful fetch, `refs/slots/pushed/<branch>` is written in the clone (also in a container). `unpushedCommits` excludes it, so `down` accepts work that was handed to the main checkout. New commits after the push count as unpushed again.

## Workspace hardening

`cap_drop: ALL` and these capabilities only: `CHOWN`, `DAC_OVERRIDE`, `FOWNER` (the entrypoint writes `authorized_keys` into a folder owned by `dev` and sets modes), `SETUID`, `SETGID` (sshd drops privileges), `SYS_CHROOT` (privilege separation). Found by removing one at a time and checking an ssh login; without `DAC_OVERRIDE` or `FOWNER` the entrypoint fails, `KILL` and `AUDIT_WRITE` were not needed. Also `no-new-privileges` and `pids_limit: 512`.

The network is not restricted. The workspace can reach the slot network and `host.docker.internal`. An egress firewall is v2.

## Pinned versions

The base image is pinned by digest and Claude Code by version (`bash -s <version>` is documented by the official install page). Both are updated by hand, together.

## `/etc/environment` holds the token with mode 600

The file exists in the base image with mode 644, and `umask` does not change an existing file, so the entrypoint runs `chmod 600` first. sshd reads it as root through `pam_env`. The e2e test checks that `dev` cannot read it and that the session still has the variable.

## Host uid and gid

The workspace user takes the host's uid and gid through build args (default 1000, kept on Windows and for uid 0). Otherwise a Linux host user with uid 1001 (a GitHub runner, for example) cannot write the clones from the container and the throwaway git fails. The sandbox runs the image's `dev` user, which already has that uid.

## Files written by `slots`

`compose.json` and the ssh config are written to a temporary file and renamed. `compose.json` is created with mode 0600; Windows ignores the mode, so there the profile folder permissions apply. `~/.ssh` is created with 0700 and the config with 0600. A begin marker without an end marker (a damaged file) is replaced up to the next blank line instead of being duplicated.

## Hooks run host commands

`slots.yaml` is trusted input: hooks run through `cmd.exe` on Windows and `/bin/sh` elsewhere (the `shell: true` default of Node). Substituted folders are quoted for that shell.

## Host file operations refuse links inside a clone

The workspace can create symlinks (and junctions on Windows) anywhere in a clone. `env.copy`, `env.set` and the `.git/HEAD` read would follow them to files outside the slot. `assertNoSymlinks` lstat-checks every part of the path below the clone root before any host read or write. Writes do not depend on the check alone: both `env.copy` and `env.set` write to a temp file opened with `wx` and `chmod` through the open handle (a path-based `chmod` could hit a file swapped in between write and chmod); the copy is then published by hard link and `.env` by rename, so a planted link at the target is never followed. What remains is a race between the check and the open of an intermediate folder while a container runs. Closing it would need `openat`-style calls that Node does not offer. Test: a linked folder or a linked `.env` makes `up` fail and the outside file stays unchanged (the file-link case is skipped on Windows, where creating file links needs a privilege; a junction covers the folder case there, and Linux CI covers both).

## Links in paths that Docker mounts

Bind sources, `env_file`, `develop.watch`, build contexts and dockerfiles that point into a clone are followed by the host Docker, so a link planted by the workspace would mount a host folder into a service. After `toSlotCompose`, `clonePaths` lists those paths and `up` runs `assertNoSymlinks` on each before writing `compose.json` and before `compose up`. The window between this check and Docker's mount remains (same race as for the file operations).

Every service of a slot compose file has `restart: "no"`, so a crashed service is restarted only by `slots up`, which re-runs the link check. `slots watch` runs `clonePaths` and `assertNoSymlinks` on the written `compose.json` before it starts compose watch. Slots created before this version keep their old restart policy until `slots up` runs again. Tests: `test/compose.test.ts` (restart on every service) and `test/commands.test.ts` (`watch` with a linked bind path).

## `push` trusts `slot.json`, not the clone's HEAD

The clone's HEAD is writable by the workspace: pointing it at `develop` would make `push` update main's `develop`. `up` writes the branch it was given to `slot.json` in the slot folder (not mounted into any container), and `push` re-validates it with `git check-ref-format` and uses the full `refs/heads/<b>` in the bundle and the fetch. The fetch runs with `transfer.fsckObjects=true`. The pushed marker is set to the commit that main now holds, not to the slot branch tip, so a commit made during the push is not marked as pushed.

## Sandboxed git limits and mount quoting

Throwaway git containers get `--memory 512m` (swap off) and a 120 s timeout. A timed-out call removes its container by name, because killing the docker client does not stop it. `--mount` is parsed as CSV, so source and target are quoted; a comma or quote in a path stays inside its field.

## `down` refuses a folder it cannot judge

A repo folder that exists, is not empty and has no `.git` could hold work, so `down` refuses it unless `--force`.

## Workspace image: ids and installer

A host gid that the image already uses (macOS gid 20 is `dialout`) is shared with `groupadd -o`. A user that already holds the host uid is removed first, since a lookup by uid would otherwise return that user (`-o` on `useradd` was tried and broke the home folder lookup for uid 33). The Claude Code binary is downloaded directly from the release bucket (`<version>/<platform>/claude`, the layout the docs and `install.sh` use), not installed through `install.sh`. `gpgv` verifies `manifest.json.sig` against a keyring that contains only the downloaded release key, and `--status-fd` must report a `VALIDSIG` whose primary key is the pinned fingerprint `31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE` (from the install docs). The binary's SHA256 must match the signed manifest, and the file is placed in `~/.local/share/claude/versions/<version>` with a `~/.local/bin/claude` link, the layout the docs describe for the native installer. A wrong fingerprint, a signature of another version and a wrong checksum each stop the build (checked by hand).

## Root host: push output folder

When the host user is root, the temp folder for the bundle is chowned to the image's default `dev` uid with mode 0700, not opened to everyone.

## `workspace.memLimit`

Optional, off by default (`mem_limit` on the workspace service). A default would have to fit every project's tools, so the user chooses.

## Port collisions consider `host_ip`

Two bindings of the same port collide when their addresses overlap: a binding without `host_ip`, on `0.0.0.0` or on `::` overlaps every address. The same port on two different specific addresses is allowed.

## 2026-11-05: Agent parts removed, clone mode uses host Git

Agents are out of scope for slots. The workspace container (sshd, tmux, Claude Code, token forwarding), the per-slot ssh host block, `slots ssh`, `slots push` with its bundle and pushed marker, the sandboxed git containers and the `workspace` config section are removed. Existing agents work on the host: the developer or the agent edits the slot clone like any checkout and pushes from it, because the clone's `origin` already points to the real remote. Host Git now runs in the clone, so the entries above about sandboxed git, `push`, `slot.json`, the workspace image and its hardening describe code that no longer exists. What stays: the symlink and junction checks (`src/safefs.ts`, `assertCloneLinksSafe`), because service containers can still write into the clones they mount and Docker follows links on the host. `down` still refuses dirty or unpushed clones; unpushed now means commits on local branches that no remote-tracking ref contains.

## 2026-11-05: Worktree mode

`slots up <n> --worktree <repo>=<path>` (repeatable) makes services mount an existing worktree directly, so uncommitted and new files run without a copy; repos not named are cloned on `--branch` as before. `slot.json` records per repo `{ "worktree": <path> }` or `{ "branch": <name> }`; `up` refuses a changed mode or worktree path and points to `slots down`. A slot folder without `slot.json` counts as clone mode, and an unreadable one makes `up`, `down` and `watch` refuse.

slots never writes into a worktree. `env.copy` and `env.set` file writes are skipped, and the `env.set` values go to the Compose `environment` of the services that build from or bind-mount that repo (`addRepoEnvironment` in `src/compose.ts`). The cost is that an app reading `.env` itself does not see them, so `up` warns once per repo; the alternative of writing `.env` into the developer's folder was rejected. `down` never deletes a worktree, skips the dirty and unpushed checks for it, and refuses when a worktree lies inside the slot folder. The worktree path must be the top folder of a checkout, verified with host `git rev-parse --show-toplevel`, because a subfolder would mount the wrong code.

## 2026-11-05: Start part of a stack

`slots up <n> ... [service...]` passes the names to `docker compose up -d --build <services>`; Compose starts their `depends_on` itself. There is no `slots.yaml` setting, so one slot can run the full stack and another only the service being worked on. An unknown name fails before any clone or write, listing the services of the main compose model. The free-port check and the printed URLs cover only the named services plus their `depends_on` closure, read from the resolved model (`depends_on` is an object keyed by service name). Services left out of an earlier `up` stay as they are; `up` with other names does not stop them.

## Slot-wide memory cap

`memory: 2g` at the top of `slots.yaml` caps every container of a slot; `services.<name>.memory` overrides it per service. The value lands in the generated compose as `deploy.resources.limits.memory`, which `docker compose up` enforces on plain `up` without swarm mode, and it merges into an existing `deploy` block so `limits.cpus` and reservations are kept. The cap sits in slots.yaml, not the project's compose file, because a limit that fits a laptop slot should not ship in the shared file: the source compose stays untouched and each slot config chooses its own number.

## 2026-12-09: `slots init` generates slots.yaml; the npm package is scoped

`slots init` inspects the resolved model (`docker compose config --format json`), discovers the Git checkouts behind build contexts and bind mounts, and writes a commented `slots.yaml`. The compose file itself is never edited — same rule as `up`: the user's files stay untouched. `branchFrom` is detected from Git (`origin/HEAD`, then a local `main`/`master`/`develop`, then the checked-out branch), not assumed to be `develop`. Values that reference a published host port become `{port:N}` templates in `env.set`; values that may hold credentials (a `user:pass@` shape) are only suggested in comments, never written into the file. Untracked env files become `env.copy`; tracked ones ship inside the clone and are skipped. `portStep` is raised (100 -> 1000 -> 10000) when the smaller steps would collide, so the generated file passes `loadConfig` and `slots up 1` works without edits.

The discovery code is split so the logic is testable without Docker: `init()` resolves the model and delegates to `initRun`/`planInit`, which take the model as an argument and are unit-tested against real temporary Git repos.

The package is published as `@juanmespina/slots` because `slots` is taken on npm; `pnpm pack` therefore produces `juanmespina-slots-<version>.tgz` and the release workflow renames it to `slots-<version>.tgz` before attaching it, so the tarball keeps the name the Homebrew and Scoop manifests and `SHA256SUMS` expect.

## 2026-12-09: Compose compatibility (multi-file, profiles, env-file, waitTimeout) and `slots focus`

`compose:` accepts a string or a string list passed as repeated `-f`. When omitted, the files resolve exactly like `docker compose` without `-f` (verified against `docker compose config`): the first of `compose.yaml`, `compose.yml`, `docker-compose.yml`, `docker-compose.yaml` in the config folder is the base, and the first of `compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml`, `docker-compose.override.yaml` is merged on top — one override of either family, not a pair matched to the base. An explicit list disables auto-detection exactly like `-f` does. `profiles` and `envFile` are top-level Compose options and go to every compose call as `--profile`/`--env-file`: the generated slot model keeps each service's `profiles`, so any call that resolves the model would otherwise refuse the profile-gated services. `waitTimeout` is a duration string (`120s`, `5m`, `1h`; `0` is rejected because it would disable the cap) rendered to whole seconds for `compose up --wait --wait-timeout`, an integer flag since Compose v2 — a stuck healthcheck now fails `up`/`start` instead of hanging forever.

`service.environment` gets the same shifted-port detection as copied env files, on the resolved model so both the mapping and the `KEY=value` list form are checked after Compose merged them. Keys replaced by `env.set` (worktree mode) or `services.<name>.env` are judged on the replacing value, never the shadowed one. `services.<name>.env` values render the same `{slot}`/`{port:N}`/`{dir:repo}` templates as `env.set` and merge in the environment's own form. `rewriteComposePorts` is opt-in because it edits declared values in the generated compose (the file on disk is never touched): on, each rewritten key is printed; off, every found reference warns with service, key and port — never the value, which may be a secret. Two kinds of reference warn but are never rewritten: a wildcard address like `0.0.0.0:3000` is a listen address whose port is the container's own, not a host-facing URL to the published port (moving it strands the app); and a value set by `env.set`/`services.<name>.env` is authoritative — the override mechanism exists to pin exactly such values (for example the base port a `slots focus` forwarder answers on), so `{port:N}` in the override is how the value tracks the slot.

`slots focus <n>` binds the slot's original published ports with a detached `node:net` forwarder (`src/focus-worker.ts`) that pipes raw TCP to the shifted ports, so HTTP, TLS and WebSockets pass without knowing what they carry and no sudo, proxy container or `/etc/hosts` edit is needed. The worker is its own file because it must be erasable-syntax-only: tests spawn it as `node src/focus-worker.ts` (type stripping) while dist spawns `node dist/focus-worker.js`. It takes one JSON spec (binds plus targets, computed by the parent) on argv and writes a ready file when bound; the parent polls the file so bind errors reach the user instead of a silent dead worker. A canonical port already held (the main stack, typically) fails before spawn with the port and OS error; a compose `host_ip` is honored, a port without one binds both loopbacks with `::1` optional for IPv6-less hosts, and UDP and `published: 0` are skipped — neither has a canonical TCP port to claim.

State is `focus.json` next to the slot folders — pid, `processStartTime` token and the required binds — following the `watch.pid` rules: only a live pid whose start time matches is killed, a reused pid is left alone, and an unverifiable one keeps its record. The recorded binds matter because a process is dead before its sockets are free (Windows frees them lazily), so `stopFocus` waits for the ports to be bindable before returning — `focus <m>` switching, `focus --off` and `down` all get a released port, and a switch needs only the old worker's death plus the new spawn. A full `focus <m>` CLI switch measures ~1.1 s on Windows (node startup of the CLI plus the worker), not the sub-200 ms the roadmap asks for: a single resident forwarder that reloads a spec over a control channel could hit it, at the cost of an IPC protocol and shared state across switches. The spawn-per-focus design keeps no state across switches. `down <n>` releases the focus when that slot had it, `ls` marks the focused slot.

## 2026-12-14: Registry lock and seed bookkeeping share the slot-lock pattern

- The registry was locked by a `registry.lock/` directory created before its `pid` file: a contender reading the empty owner could call the lock stale and remove it mid-acquisition, and a displaced owner's `finally` could remove the live lock. Writes now go through `withPidLockFile` (a pid temp file published by an atomic `link`, owner-checked release), the same primitive `withLockFile` uses for slot locks. A leftover lock directory holds no pid the file lock can honor, so the retry loop retires it as a stale lock — no migration shim, the mkdir lock never shipped.
- `slot.json` records `seededServices` once a snapshot restore commits, so `up` seeds every Postgres service in scope that lacks the record instead of only containers it just created: a failed first seed leaves the container but not the record, which is what makes the retry happen. `reset` counts as seeding, and it writes a minimal `{repos: {}, seededServices}` record even when `slot.json` is missing, because the next `up` would otherwise reseed and drop data written since the restore.
- `slots push` still skips a repo that cannot be pushed but then fails listing each skipped repo with its reason (missing folder, not a git clone, detached HEAD), so exit 0 keeps meaning every repo was pushed — agents check the status, not the warnings.
