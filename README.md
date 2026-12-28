# slots

Run several copies of a multi-repo Docker Compose project side by side, one per task.

Each copy, called a slot, gets:

- its own `git clone --local` of every repo, on its own branch (or an existing worktree you point it to),
- its own Compose project: containers, volumes, network, and host ports shifted by a fixed step.

Slot `login` can run `feature/login` on port 3100 while slot `cart` runs `fix/cart` on port 3200, with separate databases. Your original checkouts and compose file are never changed.

```console
$ slots up login --branch feature/login
$ slots up cart --branch fix/cart
$ slots ls
$ slots down login
```

Task names pick the lowest free slot number and save that name as an alias; numeric slots (`slots up 1`) still work for scripts.

## Requirements

- Node 24 or newer
- Git
- Docker with Compose v2

Tested on Windows 11 with Docker Desktop and on Ubuntu (CI). macOS is not tested yet. Run `slots doctor` to check your setup.

## Install

```sh
npm install -g @juanmespina/slots
```

Homebrew and Scoop manifests are attached to each GitHub Release — see [packaging/README.md](packaging/README.md). To build from source instead: `pnpm install && pnpm build && npm install -g .`.

## Quick start

1. From the folder that holds your compose file, write a `slots.yaml`:

   ```sh
   slots init
   ```

   `init` finds the compose file (`compose.yaml` or `docker-compose.yml`), the Git checkouts behind the build contexts and bind mounts, and the default branch of each, then writes a `slots.yaml` you can review. Values that look like secrets are left for you to fill in.

2. Start a slot:

   ```sh
   slots up login --branch feature/login
   ```

   `slots` picks the lowest free slot, saves `login` as its alias, and prints the clone folders and ports. Open a clone in your editor and work there like in any checkout.

3. Push the work and remove the slot:

   ```sh
   slots push login
   slots down login
   ```

   `down` refuses when a clone has uncommitted changes or unpushed commits. Use `--force` to skip that check.

Runnable examples: [`examples/single-repo`](examples/single-repo) (one repo, API + Postgres) and [`examples/demo`](examples/demo) (two repos).

## Commands

| Command                                                                                    | What it does                                                                                                  |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `slots init [--compose <file>] [--force]`                                                  | Inspect the compose setup and write a starting `slots.yaml`                                                   |
| `slots up <n \| task> [--branch <b>] [--worktree <repo>=<path>]... [--local] [service...]` | Create or update a slot, then start it; a task name picks the lowest free slot                                |
| `slots stop <n \| alias>`                                                                  | Stop the containers; keep data and clones                                                                     |
| `slots start <n \| alias>`                                                                 | Start the stopped containers again                                                                            |
| `slots down <n \| alias> [--force]`                                                        | Remove containers, volumes and clones                                                                         |
| `slots ls [--json]`                                                                        | List slots with state, branches, folders, ports and live RAM                                                  |
| `slots context [n \| alias] [--json]`                                                      | Show folders, service addresses, logs command and repo commands for a slot                                    |
| `slots logs [n \| alias] [service] [--tail <n>] [--follow]`                                | Print a slot's logs (one shot, `--tail 100` by default)                                                       |
| `slots exec [n \| alias] <service> -- <cmd...>`                                            | Run a command inside a service (auto `-T` without a terminal)                                                 |
| `slots push <n \| alias>`                                                                  | `git push -u origin <branch>` in every repo of the slot                                                       |
| `slots watch <n \| alias>`                                                                 | Run `docker compose watch` for the slot                                                                       |
| `slots snapshot [name]` / `slots snapshot ls` / `slots snapshot rm <name>`                 | Capture the main stack's databases and volumes, list and remove snapshots                                     |
| `slots reset <n \| alias> [--snapshot <name>] [--hooks] [service...]`                      | Restore a slot's databases from a snapshot                                                                    |
| `slots focus <n \| alias>`/`slots focus --off`                                             | Bind the slot's original ports on the host (fixed-port logins)                                                |
| `slots remote add/bootstrap/ls/rm/check`                                                   | Manage SSH remotes that run slots themselves (`~/.slots/remotes.json`); `bootstrap` also installs slots there |
| `slots reconnect [n \| alias] [--remote <name>]`                                           | Reopen dead ssh tunnels to remote slots                                                                       |
| `slots doctor [--json]`                                                                    | Check the prerequisites and RAM/disk headroom                                                                 |

All commands except `doctor` take `--config <file>` (default `./slots.yaml`; for `init` it is the file to write). Every slot argument also takes the alias `up <task>` recorded, and inside a slot clone or worktree the slot argument can be dropped entirely — the registry (`~/.slots/registry.json`) tells the command which slot the folder belongs to, even with a custom `slotsDir`.

`up`, `ls`, `down`, `stop`, `start`, `context`, `logs`, `exec`, `reset`, `focus`, `reconnect` and `doctor` also take `--remote <name>` to run against a configured SSH remote. A slot/alias command without `--remote` still finds a remote slot through its recorded tunnel when nothing local matches, so `slots logs my-task` works wherever the slot lives.

`--json` on `up`, `down`, `ls`, `context`, `snapshot`, `reset`, `remote`, `reconnect` and `doctor` prints clean JSON on stdout and diagnostics on stderr; failures print `{"ok":false,"code":"...","message":"..."}`. Exit codes: `0` ok, `1` general, `2` usage/config, `3` slot busy, `4` safety check refused.

## Remote slots

A remote is any machine `ssh user@host` reaches — a LAN box, a VM, a Tailscale node — that runs `slots` itself. Local `slots` drives remote `slots ... --json` over ssh and keeps one managed `ssh -N -L` tunnel per remote slot, forwarding its published ports to `localhost` (a busy local port remaps upward, never fails). No file sync, no `DOCKER_HOST=ssh://`: code, clones and volumes live on the remote.

```sh
slots remote bootstrap dev dev@192.168.1.20 ~/work/shop # installs remote slots, verifies, saves
slots up fix-login --branch feat/fix --remote dev   # slot runs on dev, ports tunneled to localhost
slots ls                                          # local and remote slots, tunnel state included
slots reconnect                                   # reopen dead tunnels after a sleep/drop
```

`remote bootstrap` prepares a machine that has ssh, Node 24+ and npm: it installs `@juanmespina/slots` there (or a `--tarball <file>` you built locally), falling back to a `~/.local` prefix so no sudo is needed, runs remote `slots init` with `--init` when the project has no `slots.yaml` yet, then verifies `slots doctor` and saves the remote. `remote add` does the same verify-and-save for a machine that already has slots installed.

Remotes are stored in `~/.slots/remotes.json`; a `remotes:` map in `slots.yaml` declares project remotes and wins on a name clash. On a LAN or Tailscale this is zero-config: if `ssh user@host` works, `remote bootstrap` or `remote add` handles the rest (first-seen host keys are accepted, changed ones refused). With `defaultRemote: dev` in `slots.yaml`, plain `slots up` targets `dev` without `--remote`, and `--local` opts back out.

## Configuration

Only `name` and `repos` are required. Run `slots init` to generate a starter file from your existing Compose setup.

### Minimal `slots.yaml`

```yaml
name: shop # Compose project prefix (lowercase)
repos:
  - name: api
    path: ./shop-api # main checkout; only read
```

### Keys by purpose

#### Core

| Key                  | Default       | What it controls                                                                                                                             |
| -------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | _(required)_  | Lowercase Compose project prefix (`<name>-slot<N>`)                                                                                          |
| `repos`              | _(required)_  | List of `{ name, path, branchFrom, env, commands }` entries (at least one)                                                                   |
| `repos[].path`       | _(required)_  | Main checkout path; read-only source for clones and `env.copy`                                                                               |
| `repos[].branchFrom` | `develop`     | Start branch when the slot branch does not exist (`slots init` detects the repo's default branch)                                            |
| `repos[].env.copy`   | `[]`          | Gitignored files copied from the main checkout when missing                                                                                  |
| `repos[].env.set`    | `{}`          | `KEY: value` lines written into `<repo>/.env` (or Compose `environment` in worktree mode)                                                    |
| `repos[].commands`   | `{}`          | Helpful commands shown by `slots context` (never executed)                                                                                   |
| `compose`            | auto-detected | One file or ordered `-f` list; defaults to first base (`compose.yaml`/`.yml`, `docker-compose.yml`/`.yaml`) + first `*.override.yml`/`.yaml` |
| `portStep`           | `100`         | Slot `N` publishes `port + N * portStep` (`3800` -> `4000` in slot 2)                                                                        |
| `maxSlots`           | `3`           | Maximum concurrent slots (`1`–`99`)                                                                                                          |
| `slotsDir`           | `~/.slots`    | Where clones and generated Compose files live; keep it outside synced folders                                                                |

#### Compose and runtime

| Key                     | Default  | What it controls                                                                                             |
| ----------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `profiles`              | `[]`     | Compose profiles passed as `--profile` on every Compose call                                                 |
| `envFile`               | `[]`     | One file or a list passed as `--env-file` to Compose                                                         |
| `waitTimeout`           | `120s`   | Max wait for healthy services on `up` / `start` (units: `s`, `m`, `h`)                                       |
| `memory`                | _(none)_ | Memory cap applied to every container in the slot (for example `2g`, `512m`)                                 |
| `rewriteComposePorts`   | `false`  | Rewrite host-facing ports in Compose `service.environment` (never wildcard binds or explicit `env.set` keys) |
| `services.<name>`       | `{}`     | Per-service overrides: `wait: false` (skip health wait), `memory`, and `env` (`KEY: value` templates)        |
| `hooks.onUp` / `onDown` | `[]`     | Host shell commands run after healthy `up` / before `compose down`                                           |

#### Data seeding

| Key                  | Default  | What it controls                                                                                             |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `snapshots.seedOnUp` | `false`  | Restore the `default` snapshot into each unseeded Postgres service on `up` (skips `volumes.copy`)            |
| `snapshots.source`   | _(none)_ | Service name to treat as Postgres when its image is not `postgres:*` (requires `snapshots.engine: postgres`) |
| `snapshots.engine`   | _(none)_ | Explicit snapshot engine (`postgres` only; paired with `snapshots.source`)                                   |
| `volumes.copy`       | `[]`     | Legacy seeding: named volumes to copy from the main stack, or `true` for all                                 |
| `volumes.from`       | _(auto)_ | Project name to copy volumes from (defaults to the Compose project name)                                     |

#### Remote SSH

| Key             | Default  | What it controls                                                                                                        |
| --------------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `remotes`       | `{}`     | Named `{ host, path, bin? }` SSH remotes; shadows `~/.slots/remotes.json` on a name clash                               |
| `defaultRemote` | _(none)_ | Remote name that `slots up` targets unless `--remote` or `--local` is passed (may live only in `~/.slots/remotes.json`) |

### Common recipes

**1. Rewrite `.env` URLs for shifted ports**

```yaml
name: shop
repos:
  - name: api
    path: ./shop-api
    branchFrom: main
    env:
      copy: [.env]
      set:
        CORS_ORIGIN: "http://localhost:{port:3000}"
```

**2. Seed Postgres from a snapshot and run migrations**

Official `postgres:*` images are auto-detected — no `source` or `engine` needed:

```yaml
name: shop
repos:
  - name: api
    path: ./shop-api
snapshots:
  seedOnUp: true
hooks:
  onUp:
    - docker compose -p shop-slot{slot} exec -T api pnpm db:migrate
```

**3. Offload `slots up` to a remote machine over SSH**

```yaml
name: shop
repos:
  - name: api
    path: ./shop-api
remotes:
  dev: { host: dev@192.168.1.20, path: ~/work/shop }
defaultRemote: dev # plain `slots up` runs on dev; pass --local to stay local
```

Templates in `env.set`, `services.<name>.env`, and hooks:

| Template      | Value                                                     |
| ------------- | --------------------------------------------------------- |
| `{slot}`      | Slot number                                               |
| `{port:3000}` | Port 3000 as published in this slot                       |
| `{dir:api}`   | Folder of repo `api` in this slot (shell-quoted in hooks) |

Unknown keys are an error.

## Using a slot with a coding agent

`slots` ships an official [Agent Skills](https://agentskills.io) skill:

```sh
npx skills add juanmespina/slots
```

Claude Code, Codex, Cursor, OpenCode and Antigravity pick it up and follow the workflow:
`slots up <task> --json` to claim a slot (the task name becomes its alias),
`slots context --json` for exact URLs, `slots exec` for tests and migrations,
`slots logs --tail 100` for output that never hangs, and `slots ls --json` for a
verification receipt — with `down --force` off-limits unless you say so. See
[docs/agents.md](docs/agents.md) for per-tool recipes, including Herdr worktrees.

Without the skill, add this line to the `AGENTS.md` or `CLAUDE.md` of each repo:

```
Run `slots context` to see how to run and test this checkout.
```

Run inside a slot folder, `slots context` finds the slot by itself.

## Safety

- `slots` keeps the stacks of different tasks apart. It is not a sandbox: services run the code in the clone on your Docker. Do not run code you do not trust.
- `slots.yaml` is trusted input. Hooks run on your machine with your user rights.
- `up` refuses compose files that slots cannot isolate: `external` networks or volumes, and `network_mode`, `pid` or `ipc` set to `host`.
- Containers see each repo's `.git` read-only, and `slots` refuses symlinks and junctions inside a clone.

## More documentation

- [Agents](docs/agents.md): the skill, the agent loop, per-tool recipes
- [Reference](docs/reference.md): worktree mode, hooks, health waits, env file warnings, locks, how the slot compose file is built, known limits
- [Testing matrix](docs/testing.md): what the tests cover
- [Decision log](docs/decision-log.md)

## Development

```sh
pnpm lint && pnpm format:check && pnpm typecheck
pnpm test        # unit tests
pnpm test:e2e    # needs Docker and network access
```

See [CONTRIBUTING.md](CONTRIBUTING.md). When you report an issue, remove secrets from `slots.yaml` and from any output you paste.

## License

[Apache 2.0](LICENSE)
