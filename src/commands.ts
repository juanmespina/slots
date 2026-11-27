import { createSocket } from "node:dgram";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { link, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  asObject,
  buildReadAllowances,
  clonePaths,
  findSharedResources,
  publishedPorts,
  toSlotCompose,
  type ComposeModel,
  type SlotRepo,
} from "./compose.ts";
import { loadConfig, type Config } from "./config.ts";
import {
  copyEnvFiles,
  findPortReferences,
  renderTemplate,
  setEnvValues,
  type TemplateContext,
} from "./env.ts";
import { ensurePrerequisites } from "./preflight.ts";
import { capture, shell, shellQuote, stream } from "./process.ts";
import {
  checkoutBranch,
  cloneRepo,
  hostGitOrNull,
  isDirty,
  readHeadBranch,
  removeClone,
  unpushedCommits,
} from "./repos.ts";
import { assertNoSymlinks } from "./safefs.ts";

export class SlotsError extends Error {
  override name = "SlotsError";
}

export interface CommandContext {
  config: Config;
}

// What `up` recorded for each repo: a worktree path, or the branch of a clone slots owns.
const repoStateSchema = z.union([
  z.strictObject({ worktree: z.string().min(1) }),
  z.strictObject({ branch: z.string() }),
]);
// `config` is the slots.yaml `up` used; slots made before it was recorded have none.
const stateSchema = z.strictObject({
  repos: z.record(z.string(), repoStateSchema),
  config: z.string().min(1).optional(),
});
type SlotState = z.infer<typeof stateSchema>;

function readState(root: string, slot: number): SlotState | null {
  const file = path.join(root, "slot.json");
  if (!existsSync(file)) return null;
  try {
    return stateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new SlotsError(
      `slot ${slot}: ${file} is unreadable, so slots cannot tell which folders are worktrees. Fix or delete it`,
    );
  }
}

function worktreeOf(state: SlotState | null, repo: string): string | undefined {
  const entry = state?.repos[repo];
  return entry && "worktree" in entry ? entry.worktree : undefined;
}

function paths(config: Config, slot: number, state: SlotState | null) {
  const root = path.join(config.slotsDir, config.name, String(slot));
  const project = `${config.name}-slot${slot}`;
  return {
    root,
    composeFile: path.join(root, "compose.json"),
    stateFile: path.join(root, "slot.json"),
    project,
    repoDirs: Object.fromEntries(
      config.repos.map((repo) => [
        repo.name,
        worktreeOf(state, repo.name) ?? path.join(root, repo.name),
      ]),
    ),
  };
}

const BAKE_ENTITLEMENTS_OFF = { ...process.env, BUILDX_BAKE_ENTITLEMENTS_FS: "0" };

const templateContext = (
  config: Config,
  slot: number,
  repoDirs: Record<string, string>,
): TemplateContext => ({ slot, portStep: config.portStep, dirs: repoDirs });

function assertSlot(config: Config, slot: number): void {
  if (!Number.isInteger(slot) || slot < 1 || slot > config.maxSlots) {
    throw new SlotsError(`slot must be a whole number between 1 and ${config.maxSlots}`);
  }
}

async function assertBranchName(branch: string): Promise<void> {
  const valid =
    !branch.startsWith("-") &&
    (await capture("git", ["check-ref-format", "--branch", branch], { cwd: tmpdir() }).then(
      () => true,
      () => false,
    ));
  if (!valid) throw new SlotsError(`'${branch}' is not a valid branch name`);
}

function compose(project: string, composeFile: string, args: string[]): [string, string[]] {
  return ["docker", ["compose", "-p", project, "-f", composeFile, ...args]];
}

async function mainComposeModel(config: Config): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    ["compose", "-f", config.composeFile, "config", "--format", "json"],
    { cwd: path.dirname(config.composeFile) },
  );
  return JSON.parse(out) as ComposeModel;
}

// The model holds interpolated environment values, so the file must stay private to the
// user. It is renamed into place so a crash never leaves a half-written file. Windows
// ignores the mode; there the folder permissions of the user profile apply.
async function writePrivateFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, file);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockOwner(file: string): number | null {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Runs `command` while holding `<slotsDir>/<name>/<slot>.lock`, which holds the pid of the
 * running command. The file lives next to the slot folder so `down` can delete the folder.
 * A lock whose process is gone (or whose content is unreadable) is replaced.
 * ponytail: two commands that find the same stale lock at the same moment can both take it,
 * and a pid reused by an unrelated process keeps a stale lock alive; the fix for both is OS
 * file locking, which Node does not have.
 */
async function withSlotLock<T>(
  config: Config,
  slot: number,
  command: () => Promise<T>,
): Promise<T> {
  const base = path.join(config.slotsDir, config.name);
  const file = path.join(base, `${slot}.lock`);
  const temp = `${file}.${process.pid}.tmp`;
  await mkdir(base, { recursive: true });
  for (;;) {
    try {
      // link() is atomic: the lock is never visible while still empty, so a concurrent
      // command cannot mistake a just-created file for a stale one
      await writeFile(temp, String(process.pid));
      try {
        await link(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = lockOwner(file);
      if (owner !== null && isProcessAlive(owner)) {
        throw new SlotsError(
          `slot ${slot} is busy: another slots command (pid ${owner}) is running on it`,
        );
      }
      await rm(file, { force: true });
    }
  }
  try {
    return await command();
  } finally {
    // only the owner removes the lock: a displaced process must not delete someone else's
    if (lockOwner(file) === process.pid) await rm(file, { force: true });
  }
}

// The slot number is checked here because the lock file name is built from it.
function locked<Rest extends unknown[]>(
  command: (context: CommandContext, slot: number, ...rest: Rest) => Promise<void>,
): (context: CommandContext, slot: number, ...rest: Rest) => Promise<void> {
  return async (context, slot, ...rest) => {
    assertSlot(context.config, slot);
    await withSlotLock(context.config, slot, () => command(context, slot, ...rest));
  };
}

export interface UpOptions {
  branch?: string | undefined;
  /** Each entry is `<repo>=<path>`. */
  worktrees?: string[] | undefined;
  /** Services to start; empty or missing means all. Compose adds their `depends_on`. */
  services?: string[] | undefined;
}

async function resolveWorktree(repo: string, raw: string): Promise<string> {
  const resolved = path.resolve(raw);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new SlotsError(`--worktree ${repo}: folder not found: ${resolved}`);
  }
  const real = realpathSync.native(resolved);
  const top = await capture("git", ["-C", real, "rev-parse", "--show-toplevel"]).then(
    (out) => realpathSync.native(out.trim()),
    () => null,
  );
  // a subfolder of a checkout would mount the wrong code
  if (top !== real) {
    throw new SlotsError(
      `--worktree ${repo}: ${resolved} is not the top folder of a Git checkout or worktree`,
    );
  }
  return real;
}

async function parseWorktrees(config: Config, specs: string[]): Promise<Map<string, string>> {
  const worktrees = new Map<string, string>();
  for (const spec of specs) {
    const separator = spec.indexOf("=");
    if (separator < 1 || separator === spec.length - 1) {
      throw new SlotsError(`--worktree '${spec}' must look like <repo>=<path>`);
    }
    const name = spec.slice(0, separator);
    if (!config.repos.some((repo) => repo.name === name)) {
      const known = config.repos.map((repo) => repo.name).join(", ");
      throw new SlotsError(`--worktree: unknown repo '${name}' (repos in slots.yaml: ${known})`);
    }
    if (worktrees.has(name)) {
      throw new SlotsError(`--worktree: repo '${name}' is given more than once`);
    }
    worktrees.set(name, await resolveWorktree(name, spec.slice(separator + 1)));
  }
  return worktrees;
}

// A slot folder from before slot.json has no state but holds clones.
// Returns the repos that switch from clone to worktree: their clone folder is deleted by
// the caller after the dirty/unpushed checks, the other repos stay untouched.
function cloneToWorktreeSwitches(
  slot: number,
  root: string,
  stored: SlotState | null,
  wanted: SlotState,
): string[] {
  const switching: string[] = [];
  for (const [name, now] of Object.entries(wanted.repos)) {
    const legacyClone = !stored && existsSync(path.join(root, name, ".git"));
    const before = stored?.repos[name] ?? (legacyClone ? { branch: "" } : null);
    if (!before) continue;
    const beforeWorktree = "worktree" in before ? before.worktree : null;
    const nowWorktree = "worktree" in now ? now.worktree : null;
    if (beforeWorktree !== nowWorktree) {
      if (!beforeWorktree && nowWorktree) {
        switching.push(name);
        continue;
      }
      const describe = (worktree: string | null) => (worktree ? `worktree ${worktree}` : "a clone");
      throw new SlotsError(
        `repo '${name}' of slot ${slot} uses ${describe(beforeWorktree)}, not ${describe(nowWorktree)}. Run 'slots down ${slot}' first`,
      );
    }
  }
  return switching;
}

// The files of a clone were just copied; those of a worktree are only read. Prints key names
// and ports, never values.
function warnShiftedPorts(
  config: Config,
  model: ComposeModel,
  slot: number,
  repoDirs: Record<string, string>,
  only: Set<string> | null,
): void {
  const ports = new Set(
    publishedPorts(model)
      .filter((entry) => !only || only.has(entry.service))
      .map((entry) => entry.port),
  );
  for (const repo of config.repos) {
    const skip = new Set(Object.keys(repo.env.set));
    for (const file of repo.env.copy) {
      const target = path.join(repoDirs[repo.name] as string, file);
      if (!existsSync(target)) continue;
      assertNoSymlinks(repoDirs[repo.name] as string, target);
      for (const { key, port } of findPortReferences(readFileSync(target, "utf8"), ports, skip)) {
        console.warn(
          `[${repo.name}] ${file}: ${key} contains port ${port}, which slot ${slot} publishes as ${port + slot * config.portStep}; use {port:${port}} in env.set`,
        );
      }
    }
  }
}

export const up = locked(upUnlocked);

async function upUnlocked(
  context: CommandContext,
  slot: number,
  options: UpOptions = {},
): Promise<void> {
  const { config } = context;
  const worktrees = await parseWorktrees(config, options.worktrees ?? []);
  const { branch } = options;
  const cloned = config.repos.filter((repo) => !worktrees.has(repo.name));
  if (branch === undefined && cloned.length > 0) {
    throw new SlotsError(
      `'up' needs --branch <name> to clone: ${cloned.map((repo) => repo.name).join(", ")}`,
    );
  }
  if (branch !== undefined) await assertBranchName(branch);
  await ensurePrerequisites();
  const services = options.services ?? [];
  // Read-only, and read first so a wrong service name fails before any clone or write.
  const model = await mainComposeModel(config);
  // a typo'd service key under services: would otherwise be silently ignored
  const unknownKeys = Object.keys(config.services).filter((name) => !(name in model.services));
  if (unknownKeys.length > 0) {
    throw new SlotsError(
      `slots.yaml services: unknown service(s): ${unknownKeys.join(", ")}` +
        ` (services: ${Object.keys(model.services).join(", ")})`,
    );
  }
  const starting = servicesToStart(model, services);
  const shared = findSharedResources(
    model,
    config.repos.map((repo) => repo.path),
    starting,
  );
  for (const warning of shared.warnings) console.warn(warning);
  if (shared.errors.length > 0) {
    throw new SlotsError(
      `the compose file shares state between slots:\n  ${shared.errors.join("\n  ")}`,
    );
  }

  const { root } = paths(config, slot, null);
  const wanted: SlotState = {
    config: config.file,
    repos: Object.fromEntries(
      config.repos.map((repo) => {
        const worktree = worktrees.get(repo.name);
        return [repo.name, worktree ? { worktree } : { branch: branch ?? "" }];
      }),
    ),
  };
  // every switching clone is validated before any is deleted, so a failure leaves them all
  const switching = cloneToWorktreeSwitches(slot, root, readState(root, slot), wanted);
  for (const name of switching) {
    const dir = path.join(root, name);
    const problems: string[] = [];
    const realRepo =
      existsSync(path.join(dir, ".git")) &&
      (await hostGitOrNull(dir, "rev-parse", "--git-dir")) !== null;
    if (realRepo) {
      if (await isDirty(dir)) problems.push("uncommitted changes");
      const unpushed = await unpushedCommits(dir);
      if (unpushed.length > 0) problems.push(`${unpushed.length} commit(s) not pushed`);
    }
    if (problems.length > 0) {
      throw new SlotsError(
        `[${name}] the clone has ${problems.join(" and ")}; commit and push from ${dir}, or run 'slots down ${slot}'`,
      );
    }
  }
  for (const name of switching) {
    await removeClone(path.join(root, name));
    console.log(`[${name}] removed the clone; using worktree ${worktrees.get(name)}`);
  }

  const slotPaths = paths(config, slot, wanted);
  const templates = templateContext(config, slot, slotPaths.repoDirs);
  await mkdir(root, { recursive: true });

  const environments = new Map<string, Record<string, string>>();
  for (const repo of config.repos) {
    const dir = slotPaths.repoDirs[repo.name] as string;
    if (worktrees.has(repo.name)) {
      // a worktree is the user's own folder: copy what is missing, never overwrite
      const missing = repo.env.copy.filter((file) => !existsSync(path.join(dir, file)));
      await copyEnvFiles(repo.path, dir, repo.env.copy);
      for (const file of missing) console.log(`[${repo.name}] copied ${file} into the worktree`);
      const entries = Object.entries(repo.env.set);
      if (entries.length > 0) {
        environments.set(
          repo.name,
          Object.fromEntries(
            entries.map(([key, value]) => [key, renderTemplate(value, templates)]),
          ),
        );
        console.warn(
          `[${repo.name}] env.set values go to the Compose environment of the services that use this worktree; apps that read .env themselves will not see them`,
        );
      }
      continue;
    }
    if (!existsSync(path.join(dir, ".git"))) {
      console.log(`[${repo.name}] cloning ${repo.path}`);
      await cloneRepo(repo.path, dir, [branch as string, repo.branchFrom]);
    }
    await copyEnvFiles(repo.path, dir, repo.env.copy);
    await setEnvValues(dir, repo.env.set, templates, repo.env.copy);
  }

  warnShiftedPorts(config, model, slot, slotPaths.repoDirs, starting);

  const slotRepos = config.repos.map((repo) => {
    const environment = environments.get(repo.name);
    const slotPath = slotPaths.repoDirs[repo.name] as string;
    return {
      name: repo.name,
      sourcePath: repo.path,
      slotPath,
      hasGit: existsSync(path.join(slotPath, ".git")),
      ...(environment ? { environment } : {}),
    };
  });
  const slotModel = toSlotCompose(model, {
    projectName: slotPaths.project,
    slot,
    maxSlots: config.maxSlots,
    portStep: config.portStep,
    repos: slotRepos,
    memory: config.memory,
    serviceMemory: Object.fromEntries(
      Object.entries(config.services).flatMap(([name, s]) =>
        s.memory === undefined ? [] : [[name, s.memory]],
      ),
    ),
  });
  assertCloneLinksSafe(slotModel, slotRepos);
  await writePrivateFile(slotPaths.composeFile, JSON.stringify(slotModel, null, 2) + "\n");
  await capture(...compose(slotPaths.project, slotPaths.composeFile, ["config", "--quiet"]));
  // a running or paused container holds its own ports, so only services without one are
  // checked (a partial-stack up must still check the services it is about to create)
  const states = await serviceStates(slotPaths.project);
  const candidates = starting ?? new Set(Object.keys(slotModel.services));
  const notRunning = new Set(
    [...candidates].filter((name) => !["running", "paused"].includes(states.get(name) ?? "")),
  );
  await assertPortsFree(slotModel, notRunning);

  for (const repo of cloned) {
    const dir = slotPaths.repoDirs[repo.name] as string;
    const result = await checkoutBranch(dir, repo.path, branch as string, repo.branchFrom);
    console.log(`[${repo.name}] branch ${branch} (${result})`);
  }

  // written only after the clones and branches above succeeded, so a mid-up failure never
  // leaves slot.json claiming a mode or branch the folders do not have
  await writePrivateFile(slotPaths.stateFile, JSON.stringify(wanted, null, 2) + "\n");

  // running containers may have created a link since the first check
  assertCloneLinksSafe(slotModel, slotRepos);
  const missing = missingBindSources(slotModel);
  if (missing.length > 0) {
    throw new SlotsError(
      `bind-mount sources do not exist, and Docker would create them as empty folders:\n  ${missing.join("\n  ")}`,
    );
  }
  await seedVolumes(slotPaths.project, slotModel, config.volumes, model.name);
  try {
    // bake refuses paths it was not granted (a dockerfile outside the build context);
    // slots.yaml is trusted input, so the entitlement check is disabled for those builds
    const bakeOff = buildReadAllowances(slotModel).length > 0;
    await stream(
      ...compose(slotPaths.project, slotPaths.composeFile, ["up", "-d", "--build", ...services]),
      { cwd: slotPaths.root, ...(bakeOff ? { env: BAKE_ENTITLEMENTS_OFF } : {}) },
    );

    const noWait = waitExclusions(config);
    await waitUntilHealthy(slotPaths, slotModel, starting, noWait);
    await warnUnhealthy(slotPaths, noWait);
  } catch (error) {
    console.log(`\nslot ${slot} did not come up. Its folders and ports:`);
    for (const [name, dir] of Object.entries(slotPaths.repoDirs)) console.log(`  ${name}: ${dir}`);
    for (const line of describePorts(slotModel, starting)) console.log(`  ${line}`);
    throw error;
  }

  for (const hook of config.hooks.onUp) {
    await shell(renderTemplate(hook, templates, shellQuote), { cwd: slotPaths.root });
  }

  console.log(`\nSlot ${slot} is up. Work in these folders and push with git:`);
  for (const [name, dir] of Object.entries(slotPaths.repoDirs)) console.log(`  ${name}: ${dir}`);
  for (const line of describePorts(slotModel, starting)) console.log(`  ${line}`);
}

/**
 * Copies the named volumes of `sourceProject`'s stack into the slot's own volumes, so a slot
 * starts with the same data (a database, uploads) without sharing the volume. `copy: true`
 * seeds every named volume of the project; a list seeds only those. `from` names another
 * source project and defaults to the compose project name. A slot volume that already holds
 * data is kept, never overwritten.
 */
async function seedVolumes(
  project: string,
  model: ComposeModel,
  volumes: Config["volumes"],
  projectName: string | undefined,
): Promise<void> {
  if (volumes.copy !== true && volumes.copy.length === 0) return;
  const declared = Object.keys(model.volumes ?? {});
  const names = volumes.copy === true ? declared : volumes.copy;
  const unknown = names.filter((name) => !declared.includes(name));
  if (unknown.length > 0) {
    throw new SlotsError(
      `volumes.copy names volumes not in the compose file: ${unknown.join(", ")}`,
    );
  }
  if (names.length === 0) return;
  const source = volumes.from ?? projectName;
  if (source === undefined) {
    throw new SlotsError(
      "volumes.copy needs 'volumes.from': the compose file declares no project name",
    );
  }

  for (const name of names) {
    const srcVolume = `${source}_${name}`;
    const dstVolume = `${project}_${name}`;
    try {
      await capture("docker", ["volume", "inspect", srcVolume]);
    } catch {
      console.warn(`source volume ${srcVolume} not found; ${name} starts empty`);
      continue;
    }
    // `docker run -v` auto-creates the volume without the compose project label, and
    // `compose down -v` would then leave it behind; label it so down removes it
    await capture("docker", [
      "volume",
      "create",
      "--label",
      `com.docker.compose.project=${project}`,
      "--label",
      `com.docker.compose.volume=${name}`,
      dstVolume,
    ]);
    const out = await capture("docker", [
      "run",
      "--rm",
      "-v",
      `${srcVolume}:/from:ro`,
      "-v",
      `${dstVolume}:/to`,
      "busybox:1.37",
      "sh",
      "-c",
      'if [ -z "$(ls -A /to)" ]; then cp -a /from/. /to/ && echo seeded; else echo kept; fi',
    ]);
    if (out.trim() === "kept") {
      console.warn(`${dstVolume} already holds data; kept it`);
    } else {
      console.log(`${name}: copied ${srcVolume}`);
    }
  }
}

/**
 * Waits until the services of `model` that define a healthcheck (limited to `only` when given)
 * are healthy, with Compose's own `up --wait`. Only those are named: `--wait` fails for a
 * service that exits on purpose (a migration job exits 0 and `--wait` reports it as an error).
 * `--no-deps --no-recreate --no-build` keep this call from starting or re-running anything, so
 * a job that is a dependency does not run a second time.
 * ponytail: a healthcheck that only the image defines (Dockerfile HEALTHCHECK) is not in the
 * model and is not waited for; declare it under `healthcheck:` in the compose file.
 */
async function waitUntilHealthy(
  slotPaths: ReturnType<typeof paths>,
  model: ComposeModel,
  only: Set<string> | null,
  skip: ReadonlySet<string> = new Set(),
): Promise<void> {
  const names = servicesWithHealthcheck(model).filter(
    (name) => (!only || only.has(name)) && !skip.has(name),
  );
  if (names.length === 0) return;
  await stream(
    ...compose(slotPaths.project, slotPaths.composeFile, [
      "up",
      "--wait",
      "--no-deps",
      "--no-recreate",
      "--no-build",
      ...names,
    ]),
    { cwd: slotPaths.root },
  );
}

const waitExclusions = (config: Config) =>
  new Set(
    Object.entries(config.services)
      .filter(([, service]) => !service.wait)
      .map(([name]) => name),
  );

// a `wait: false` service is excluded from --wait; its current status is reported once,
// without waiting for a health result
async function warnUnhealthy(
  slotPaths: ReturnType<typeof paths>,
  skip: ReadonlySet<string>,
): Promise<void> {
  if (skip.size === 0) return;
  const out = await capture(
    ...compose(slotPaths.project, slotPaths.composeFile, [
      "ps",
      "--format",
      "{{.Service}} {{.Health}}",
    ]),
  );
  const health = new Map(
    out
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter((entry): entry is [string, string] => entry.length === 2 && entry[0] !== ""),
  );
  for (const name of skip) {
    const status = health.get(name);
    if (status === "unhealthy" || status === "starting") {
      console.warn(`${name} reports '${status}'; health wait disabled`);
    }
  }
}

export function servicesWithHealthcheck(model: ComposeModel): string[] {
  return Object.entries(model.services).flatMap(([name, service]) => {
    const check = service.healthcheck;
    if (!check || typeof check !== "object") return [];
    const { disable, test } = check as { disable?: unknown; test?: unknown };
    const none = Array.isArray(test) && test[0] === "NONE";
    return disable === true || none ? [] : [name];
  });
}

// Listening on the port is the same bind Docker will attempt, so it fails for the same reasons.
function bindError(protocol: string, port: number, host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message);
    if (protocol === "udp") {
      const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
      socket.once("error", onError);
      socket.bind(port, host, () => socket.close(() => resolve(null)));
      return;
    }
    const server = createServer();
    server.once("error", onError);
    server.listen(port, host, () => server.close(() => resolve(null)));
  });
}

/**
 * The named services plus everything they depend on, or null (all services) when none are named.
 * Throws before any change when a name is not a service of `model`.
 */
export function servicesToStart(model: ComposeModel, names: string[]): Set<string> | null {
  if (names.length === 0) return null;
  const known = Object.keys(model.services);
  const unknown = names.find((name) => !known.includes(name));
  if (unknown !== undefined) {
    throw new SlotsError(`unknown service '${unknown}' (services: ${known.join(", ")})`);
  }
  const result = new Set<string>();
  const pending = [...names];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (result.has(name)) continue;
    result.add(name);
    const dependsOn = model.services[name]?.depends_on;
    if (dependsOn && typeof dependsOn === "object" && !Array.isArray(dependsOn)) {
      pending.push(...Object.keys(dependsOn));
    }
  }
  return result;
}

/** Throws when a published host port of `model` cannot be bound, naming each service. */
export async function assertPortsFree(
  model: ComposeModel,
  only: Set<string> | null = null,
): Promise<void> {
  const probes: { name: string; protocol: string; host: string; number: number }[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const port of servicePorts(service)) {
      if (!port.published) continue;
      const protocol = typeof port.protocol === "string" ? port.protocol : "tcp";
      if (protocol !== "tcp" && protocol !== "udp") continue;
      const host =
        typeof port.host_ip === "string" && port.host_ip !== "" ? port.host_ip : "0.0.0.0";
      probes.push({ name, protocol, host, number: Number(port.published) });
    }
  }
  const problems = (
    await Promise.all(
      probes.map(async ({ name, protocol, host, number }) => {
        // a wildcard publish binds both families; probing only 0.0.0.0 misses IPv6-only
        // listeners, and a machine without IPv6 answers EADDRNOTAVAIL which is not a conflict
        for (const probe of host === "0.0.0.0" || host === "::" ? [host, "::"] : [host]) {
          const error = await bindError(protocol, number, probe);
          if (error && error !== "EADDRNOTAVAIL") {
            return `${name}: ${host}:${number}/${protocol} (${error})`;
          }
        }
        return null;
      }),
    )
  ).filter((problem): problem is string => problem !== null);
  if (problems.length > 0) {
    throw new SlotsError(
      `host ports are not available (EADDRINUSE: another program uses it; EACCES: reserved by the system):\n  ${problems.join("\n  ")}\nStop that program, or change portStep in slots.yaml`,
    );
  }
}

function servicePorts(service: ComposeModel["services"][string]): Record<string, unknown>[] {
  return Array.isArray(service.ports) ? (service.ports as Record<string, unknown>[]) : [];
}

function describePorts(model: ComposeModel, only: Set<string> | null = null): string[] {
  const lines: string[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const port of servicePorts(service)) {
      if (port.published) {
        lines.push(`${name}: http://localhost:${String(port.published)} -> ${String(port.target)}`);
      }
    }
  }
  return lines;
}

// what could be lost in a repo path that is not a clone: a file, or a folder with content
function notACloneProblem(dir: string): string | null {
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return "the repo path is a file, not a git clone";
  return readdirSync(dir).length > 0 ? "folder is not empty but is not a git clone" : null;
}

// Repo folders that exist inside the slot: the repos slots.yaml knows, plus any other folder
// there (a repo removed from the config, or a leftover `*.partial` clone excluded as junk).
function repoFolderNames(root: string, repoNames: string[], state: SlotState | null): Set<string> {
  const names = new Set(repoNames);
  for (const name of Object.keys(state?.repos ?? {})) names.add(name);
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.endsWith(".partial")) names.add(entry.name);
    }
  }
  return names;
}

// Looks at the folders inside the slot folder, which are the ones `down` deletes — including
// clones of repos since removed from slots.yaml. The state only decides how a folder without
// a clone is judged, so a wrong state cannot hide a dirty clone.
async function blockers(
  root: string,
  repoNames: string[],
  state: SlotState | null,
): Promise<string[]> {
  const problems: string[] = [];
  const names = repoFolderNames(root, repoNames, state);
  for (const name of names) {
    const dir = path.join(root, name);
    if (!existsSync(path.join(dir, ".git"))) {
      const problem = worktreeOf(state, name) ? null : notACloneProblem(dir);
      if (problem) problems.push(`${name}: ${problem}`);
      continue;
    }
    if ((await hostGitOrNull(dir, "rev-parse", "--git-dir")) === null) {
      problems.push(`${name}: the .git data is unreadable; inspect ${dir}`);
      continue;
    }
    if (await isDirty(dir)) problems.push(`${name}: uncommitted changes`);
    const unpushed = await unpushedCommits(dir);
    if (unpushed.length > 0) problems.push(`${name}: ${unpushed.length} commit(s) not pushed`);
  }
  return problems;
}

// the slot folder is deleted whole, so a worktree inside it would be deleted too
function assertNoWorktreeInside(root: string, state: SlotState | null): void {
  for (const [name, entry] of Object.entries(state?.repos ?? {})) {
    if (!("worktree" in entry)) continue;
    if (isInside(root, entry.worktree)) {
      throw new SlotsError(
        `repo '${name}' uses worktree ${entry.worktree}, which is inside the slot folder ${root}; slots will not delete it`,
      );
    }
  }
}

// With --force an unreadable slot.json is ignored: every folder in the slot folder counts as
// slot-owned, and worktrees (which live outside it) are never touched.
function readStateForDown(root: string, slot: number, force: boolean): SlotState | null {
  try {
    return readState(root, slot);
  } catch (error) {
    if (!(error instanceof SlotsError)) throw error;
    if (!force) throw new SlotsError(`${error.message}, or use 'slots down ${slot} --force'`);
    console.warn(`slot ${slot}: slot.json is unreadable; --force removes the slot folder anyway`);
    return null;
  }
}

// what `down` is about to delete or leave alone, printed before anything changes
async function printLosses(
  config: Config,
  slotPaths: ReturnType<typeof paths>,
  state: SlotState | null,
): Promise<void> {
  const volumes = (
    await capture("docker", [
      "volume",
      "ls",
      "--quiet",
      "--filter",
      `label=com.docker.compose.project=${slotPaths.project}`,
    ])
  )
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const names = repoFolderNames(
    slotPaths.root,
    config.repos.map((repo) => repo.name),
    state,
  );
  const clones = [...names]
    .filter((name) => !worktreeOf(state, name))
    .map((name) => path.join(slotPaths.root, name))
    .filter((dir) => existsSync(dir));
  const worktrees = [...names].flatMap((name) => worktreeOf(state, name) ?? []);
  const list = (items: string[]) => (items.length > 0 ? items.join(", ") : "none");
  console.log(`volumes to delete: ${list(volumes)}`);
  console.log(`clone folders to delete: ${list(clones)}`);
  console.log(`worktrees kept: ${list(worktrees)}`);
}

export const down = locked(downUnlocked);

async function downUnlocked(context: CommandContext, slot: number, force: boolean): Promise<void> {
  const { config } = context;
  await ensurePrerequisites();
  const state = readStateForDown(paths(config, slot, null).root, slot, force);
  const slotPaths = paths(config, slot, state);
  assertNoWorktreeInside(slotPaths.root, state);
  await stopWatch(slotPaths.root);

  if (!force) {
    const problems = await blockers(
      slotPaths.root,
      config.repos.map((repo) => repo.name),
      state,
    );
    if (problems.length > 0) {
      throw new SlotsError(
        `slot ${slot} has work that would be lost:\n  ${problems.join("\n  ")}\n` +
          "Commit and push from the clone folders, or use --force.",
      );
    }
  }

  await printLosses(config, slotPaths, state);

  const templates = templateContext(config, slot, slotPaths.repoDirs);
  // no slot folder means nothing was brought up: the hooks' cwd would not exist
  for (const hook of existsSync(slotPaths.root) ? config.hooks.onDown : []) {
    try {
      await shell(renderTemplate(hook, templates, shellQuote), { cwd: slotPaths.root });
    } catch (error) {
      if (!force) throw error;
      console.warn(`onDown hook failed (ignored with --force): ${(error as Error).message}`);
    }
  }

  const downArgs = ["down", "--volumes", "--remove-orphans"];
  if (existsSync(slotPaths.composeFile)) {
    await stream(...compose(slotPaths.project, slotPaths.composeFile, downArgs));
  } else {
    await stream("docker", ["compose", "-p", slotPaths.project, ...downArgs]);
  }

  try {
    await removeClone(slotPaths.root);
  } catch (error) {
    throw new SlotsError(
      `could not delete ${slotPaths.root}: ${(error as Error).message}\n` +
        "a program is holding files open there (a running 'slots watch' is the usual cause)",
    );
  }
  console.log(`Slot ${slot} removed.`);
}

// Docker turns a missing bind-mount source into an empty folder, which almost always hides
// a file that should have been there (a .env the checkout does not have) — fail instead
function missingBindSources(model: ComposeModel): string[] {
  const missing: string[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      if (bind?.type === "bind" && typeof bind.source === "string" && !existsSync(bind.source)) {
        missing.push(`${name}: ${bind.source}`);
      }
    }
  }
  return missing;
}

// docker follows links on the host, and service containers can create them inside a clone
function assertCloneLinksSafe(model: ComposeModel, repos: SlotRepo[]): void {
  for (const entry of clonePaths(model, repos)) assertNoSymlinks(entry.root, entry.path);
}

function assertSlotLinksSafe(
  config: Config,
  slotPaths: ReturnType<typeof paths>,
  model: ComposeModel,
): void {
  assertCloneLinksSafe(
    model,
    config.repos.map((repo) => ({
      name: repo.name,
      sourcePath: repo.path,
      slotPath: slotPaths.repoDirs[repo.name] as string,
    })),
  );
}

// null when `up` never wrote the compose file
function readSlotModel(composeFile: string, slot: number): ComposeModel | null {
  if (!existsSync(composeFile)) return null;
  try {
    return JSON.parse(readFileSync(composeFile, "utf8")) as ComposeModel;
  } catch {
    throw new SlotsError(`slot ${slot}: compose.json is unreadable, run 'slots up' again`);
  }
}

function neverBroughtUp(slot: number): SlotsError {
  return new SlotsError(`slot ${slot} was never brought up; run 'slots up ${slot}'`);
}

// ponytail: watch takes no lock; it runs until Ctrl+C. It writes its pid so `down` can kill
// the compose processes it would otherwise leave holding the slot folder (Windows keeps
// them alive when only the parent dies).
export async function watch(context: CommandContext, slot: number): Promise<void> {
  assertSlot(context.config, slot);
  const state = readState(paths(context.config, slot, null).root, slot);
  const slotPaths = paths(context.config, slot, state);
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (!model) throw new SlotsError(`slot ${slot} has no compose file; run 'slots up' first`);
  assertSlotLinksSafe(context.config, slotPaths, model);
  await ensurePrerequisites();
  // watch without names builds and starts every service with a develop section;
  // --no-up keeps it to the containers that exist
  const created = [...(await serviceStates(slotPaths.project)).keys()];
  if (created.length === 0) {
    throw new SlotsError(`slot ${slot} has no containers; run 'slots up ${slot}'`);
  }
  const bakeOff = buildReadAllowances(model).length > 0;
  const pidFile = path.join(slotPaths.root, "watch.pid");
  await writeFile(pidFile, String(process.pid));
  // SIGINT/SIGTERM exit without running `finally`, so clean the pid file there too;
  // otherwise a later `down` could kill an unrelated process that reused the id
  const onSignal = () => {
    void rm(pidFile, { force: true }).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await stream(
      ...compose(slotPaths.project, slotPaths.composeFile, ["watch", "--no-up", ...created]),
      { cwd: slotPaths.root, ...(bakeOff ? { env: BAKE_ENTITLEMENTS_OFF } : {}) },
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await rm(pidFile, { force: true });
  }
}

// Kills the process a `slots watch` recorded and its children, then drops the pid file.
async function stopWatch(root: string): Promise<void> {
  const file = path.join(root, "watch.pid");
  let pid = 0;
  try {
    pid = Number((await readFile(file, "utf8")).trim());
  } catch {
    // no pid file: nothing was watching
  }
  // a junk value like -1 would signal whole process groups on POSIX, and pid is never this
  // process (a stale file could name a recycled id; at least it cannot be ourselves)
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isProcessAlive(pid)) {
    if (process.platform === "win32") {
      await capture("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => {});
    } else {
      const killTree = async (target: number): Promise<void> => {
        const out = await capture("pgrep", ["-P", String(target)]).catch(() => "");
        for (const child of out.split("\n").filter(Boolean).map(Number)) await killTree(child);
        try {
          process.kill(target, "SIGTERM");
        } catch {
          // already gone
        }
      };
      await killTree(pid);
    }
  }
  await rm(file, { force: true });
}

/** Stops the containers of slot `slot`; containers, volumes, clones and worktrees stay. */
export const stop = locked(stopUnlocked);

async function stopUnlocked(context: CommandContext, slot: number): Promise<void> {
  const slotPaths = paths(context.config, slot, null);
  if (!existsSync(slotPaths.composeFile)) throw neverBroughtUp(slot);
  await ensurePrerequisites();
  await stream(...compose(slotPaths.project, slotPaths.composeFile, ["stop"]), {
    cwd: slotPaths.root,
  });
}

/**
 * Starts the existing containers of slot `slot`. It does not build, clone or run onUp hooks.
 * The ports are checked only for services that have a container that is not running; running
 * ones hold their own ports.
 */
export const start = locked(startUnlocked);

async function startUnlocked(context: CommandContext, slot: number): Promise<void> {
  const state = readState(paths(context.config, slot, null).root, slot);
  const slotPaths = paths(context.config, slot, state);
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (!model) throw neverBroughtUp(slot);
  assertSlotLinksSafe(context.config, slotPaths, model);
  await ensurePrerequisites();
  const states = await serviceStates(slotPaths.project);
  if (states.size === 0) {
    throw new SlotsError(`slot ${slot} has no containers; run 'slots up ${slot}'`);
  }
  const stopped = new Set(
    [...states]
      .filter(([, state]) => state !== "running" && state !== "paused")
      .map(([name]) => name),
  );
  await assertPortsFree(model, stopped);
  await stream(...compose(slotPaths.project, slotPaths.composeFile, ["start"]), {
    cwd: slotPaths.root,
  });
  // wait only on services with a container: --wait would create the others
  const noWait = waitExclusions(context.config);
  await waitUntilHealthy(slotPaths, model, new Set(states.keys()), noWait);
  await warnUnhealthy(slotPaths, noWait);
}

interface ComposeProject {
  Name: string;
  Status: string;
}

async function worktreeLabel(dir: string): Promise<string> {
  const branch = await capture("git", ["-C", dir, "branch", "--show-current"]).then(
    (out) => out.trim() || "(detached)",
    () => "unknown",
  );
  return `worktree ${dir} (${branch})`;
}

async function branchLabel(dir: string): Promise<string> {
  if (!existsSync(path.join(dir, ".git"))) return "missing";
  // a corrupt .git or unborn HEAD is 'unknown'; only a real detached commit is '(detached)'
  if ((await hostGitOrNull(dir, "rev-parse", "--verify", "HEAD")) === null) return "unknown";
  return (await readHeadBranch(dir)) ?? "(detached)";
}

/**
 * Runs `git push -u origin <branch>` in every repo of the slot, clone or worktree: each
 * folder is a normal checkout, so pushing is a normal git push with the user's credentials.
 */
export async function push(context: CommandContext, slot: number): Promise<void> {
  const { config } = context;
  assertSlot(config, slot);
  const slotPaths = paths(config, slot, readState(paths(config, slot, null).root, slot));
  if (!existsSync(slotPaths.stateFile)) {
    throw new SlotsError(`slot ${slot} does not exist; run 'slots up ${slot}' first`);
  }
  for (const repo of config.repos) {
    const dir = slotPaths.repoDirs[repo.name] as string;
    if (!existsSync(dir)) {
      console.warn(`[${repo.name}] ${dir} does not exist; skipping`);
      continue;
    }
    const branch = await readHeadBranch(dir);
    if (branch === null) {
      console.warn(`[${repo.name}] ${dir} is on a detached HEAD; check out a branch, skipping`);
      continue;
    }
    console.log(`[${repo.name}] pushing ${branch} (${dir})`);
    await stream("git", ["-c", "core.fsmonitor=false", "-C", dir, "push", "-u", "origin", branch]);
  }
}

export async function ls(context: CommandContext): Promise<void> {
  const { config } = context;
  await ensurePrerequisites();
  const projects = JSON.parse(
    await capture("docker", ["compose", "ls", "--all", "--format", "json"]),
  ) as ComposeProject[];
  const status = new Map(projects.map((project) => [project.Name, project.Status]));

  const base = path.join(config.slotsDir, config.name);
  const folders = existsSync(base) ? await readdir(base) : [];
  const slots = folders
    .filter((folder) => /^\d+$/.test(folder))
    .map(Number)
    .sort((a, b) => a - b);

  if (slots.length === 0) {
    console.log(`No slots for '${config.name}'.`);
    return;
  }
  for (const slot of slots) {
    let state: SlotState | null;
    try {
      state = readState(paths(config, slot, null).root, slot);
    } catch (error) {
      console.log(`slot ${slot}  ${(error as Error).message}`);
      continue;
    }
    const slotPaths = paths(config, slot, state);
    const missing = existsSync(slotPaths.composeFile) ? "not running" : "not brought up";
    console.log(`slot ${slot}  ${status.get(slotPaths.project) ?? missing}`);
    for (const line of await Promise.all(
      Object.entries(slotPaths.repoDirs).map(async ([name, dir]) =>
        worktreeOf(state, name)
          ? `  ${name}: ${await worktreeLabel(dir)}`
          : `  ${name}: ${await branchLabel(dir)}  ${dir}`,
      ),
    )) {
      console.log(line);
    }
    if (existsSync(slotPaths.composeFile)) {
      try {
        const model = JSON.parse(await readFile(slotPaths.composeFile, "utf8")) as ComposeModel;
        // services that never had a container keep their port hidden: it was never bound
        const created = new Set((await serviceStates(slotPaths.project)).keys());
        for (const line of describePorts(model, created)) console.log(`  ${line}`);
      } catch {
        console.log(`  (could not read ${slotPaths.composeFile})`);
      }
    }
  }
}

function isInside(parent: string, child: string): boolean {
  // realpath makes a folder reached through a link or a short Windows name compare equal
  const real = (p: string) => (existsSync(p) ? realpathSync.native(p) : path.resolve(p));
  const relative = path.relative(real(parent), real(child));
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * Finds the slot whose clone folder or worktree contains `cwd`, looking at
 * `<slotsDir>/<project>/<n>/slot.json` (only `project` when given).
 */
export function findSlotFromFolder(
  cwd: string,
  slotsDir: string,
  project?: string,
): { slot: number; config: string | undefined; root: string } {
  const projects = project === undefined ? safeReaddir(slotsDir) : [project];
  const matches: { slot: number; config: string | undefined; root: string }[] = [];
  for (const name of projects) {
    const base = path.join(slotsDir, name);
    for (const folder of safeReaddir(base).filter((entry) => /^\d+$/.test(entry))) {
      const root = path.join(base, folder);
      let state: SlotState | null;
      try {
        state = readState(root, Number(folder));
      } catch {
        continue; // ponytail: an unreadable slot.json is skipped here; `ls` reports it
      }
      if (!state) continue;
      const worktrees = Object.values(state.repos).flatMap((r) =>
        "worktree" in r ? [r.worktree] : [],
      );
      if ([root, ...worktrees].some((entry) => isInside(entry, cwd))) {
        matches.push({ slot: Number(folder), config: state.config, root });
      }
    }
  }
  const [first, ...others] = matches;
  if (!first) throw new SlotsError("this folder is not part of a slot; pass a slot number");
  if (others.length > 0) {
    const list = matches.map((match) => match.root).join(", ");
    throw new SlotsError(`this folder is part of several slots (${list}); pass a slot number`);
  }
  return first;
}

/**
 * The config and slot number for `slots context`. With a slot number the config is `configFile`;
 * without one the slot comes from the current folder, and the config from `--config` or, when
 * that was not given, from the path `up` saved in slot.json.
 */
export function locateSlot(options: {
  slot: number | null;
  configFile: string | undefined;
  cwd: string;
  defaultSlotsDir?: string;
}): { config: Config; slot: number } {
  const { slot, configFile, cwd } = options;
  if (slot !== null) return { config: loadConfig(configFile ?? "slots.yaml"), slot };
  if (configFile !== undefined) {
    const config = loadConfig(configFile);
    return { config, slot: findSlotFromFolder(cwd, config.slotsDir, config.name).slot };
  }
  const found = findSlotFromFolder(cwd, options.defaultSlotsDir ?? path.join(homedir(), ".slots"));
  if (!found.config) {
    throw new SlotsError(
      `slot ${found.slot} has no saved config (made by an older slots); pass --config`,
    );
  }
  return { config: loadConfig(found.config), slot: found.slot };
}

async function serviceStates(project: string): Promise<Map<string, string>> {
  const out = (
    await capture("docker", ["compose", "-p", project, "ps", "--all", "--format", "json"])
  ).trim();
  // compose prints one JSON array or, in newer versions, one object per line
  const lines = out.startsWith("[") ? [out] : out.split("\n").filter(Boolean);
  const rows = lines.flatMap((line) => JSON.parse(line) as unknown) as {
    Service: string;
    State: string;
  }[];
  return new Map(rows.map((row) => [row.Service, row.State]));
}

/** Prints how to use slot `slot`: folders, services with addresses, logs and repo commands. */
export async function showContext(config: Config, slot: number): Promise<void> {
  assertSlot(config, slot);
  const state = readState(paths(config, slot, null).root, slot);
  const slotPaths = paths(config, slot, state);
  console.log(`slot ${slot} (${config.name})`);
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (!model) {
    console.log(`Slot ${slot} was never brought up. Run: slots up ${slot}`);
    return;
  }

  await ensurePrerequisites();
  console.log("repos:");
  for (const [name, dir] of Object.entries(slotPaths.repoDirs)) {
    const label = worktreeOf(state, name)
      ? await worktreeLabel(dir)
      : `clone ${dir} (${await branchLabel(dir)})`;
    console.log(`  ${name}: ${label}`);
  }

  const states = await serviceStates(slotPaths.project);
  console.log("services:");
  for (const [name, service] of Object.entries(model.services)) {
    const state = states.get(name);
    console.log(`  ${name}: ${state ?? "not created"}`);
    if (!state) continue;
    for (const port of servicePorts(service)) {
      const host = port.published ? `localhost:${String(port.published)}` : "not published";
      console.log(`    host ${host}, other containers ${name}:${String(port.target)}`);
    }
  }
  console.log(`logs: docker compose -p ${slotPaths.project} logs -f <service>`);

  const withCommands = config.repos.filter((repo) => Object.keys(repo.commands).length > 0);
  if (withCommands.length > 0) console.log("commands:");
  for (const repo of withCommands) {
    console.log(`  ${repo.name} (run in ${slotPaths.repoDirs[repo.name]}):`);
    for (const [name, command] of Object.entries(repo.commands)) {
      console.log(`    ${name}: ${command}`);
    }
  }
}
