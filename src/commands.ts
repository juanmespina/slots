import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  asObject,
  buildReadAllowances,
  clonePaths,
  environmentPortRefs,
  findSharedResources,
  isEphemeralPort,
  publishedPorts,
  serviceRepos,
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
  valuePortReferences,
} from "./env.ts";
import { focusedSlot, recordedStep, releaseFocus } from "./focus.ts";
import { assertResources, ensurePrerequisites, formatBytes, slotMemoryBytes } from "./preflight.ts";
import { capture, interactive, shell, shellQuote, stream } from "./process.ts";
import { lookupFolder, registerFolders, unregisterSlot } from "./registry.ts";
import {
  checkoutBranch,
  cloneRepo,
  hostGitOrNull,
  isDirty,
  readHeadBranch,
  removeClone,
  unpushedCommits,
} from "./repos.ts";
import {
  BAKE_ENTITLEMENTS_OFF,
  compose,
  composePullNeedsSshWorkaround,
  containerPorts,
  declaredComposeServices,
  mainComposeModel,
  pullModelImages,
  readSlotModel,
  serviceDetails,
  serviceStates,
} from "./docker.ts";
import { SlotsError } from "./errors.ts";
import { isProcessAlive, legacyProcessStartTime, locked, processStartTime } from "./lock.ts";
import {
  assertPortsFree,
  assignedPort,
  describePorts,
  hasEphemeralPorts,
  servicePorts,
} from "./ports.ts";
import { assertNoSymlinks } from "./safefs.ts";
import { postgresServices, seedFromSnapshot } from "./snapshot.ts";
import {
  assertSlot,
  repoDir,
  paths,
  readState,
  templateContext,
  worktreeOf,
  writePrivateFile,
  type CommandContext,
  type SlotState,
} from "./state.ts";
import { aliasesInUse, assertAlias, isSlotNumber, lowestFreeSlot, slotForAlias } from "./alias.ts";

export { SlotsError } from "./errors.ts";
export { assertPortsFree } from "./ports.ts";
export type { CommandContext } from "./state.ts";

async function assertBranchName(branch: string): Promise<void> {
  const valid =
    !branch.startsWith("-") &&
    (await capture("git", ["check-ref-format", "--branch", branch], { cwd: tmpdir() }).then(
      () => true,
      () => false,
    ));
  if (!valid) throw new SlotsError(`'${branch}' is not a valid branch name`);
}

export interface UpOptions {
  branch?: string | undefined;
  /** Each entry is `<repo>=<path>`. */
  worktrees?: string[] | undefined;
  /** Services to start; empty or missing means all. Compose adds their `depends_on`. */
  services?: string[] | undefined;
  /** Task name to record in slot.json and the registry (`slots up <task>`). */
  alias?: string | undefined;
  /** Skips the resource safety block (low disk, oversized memory limit). */
  force?: boolean | undefined;
}

/** What a finished `up` reports; `up --json` prints it as the result payload. */
export interface UpResult {
  slot: number;
  alias?: string | undefined;
  project: string;
  composeFile: string;
  repoDirs: Record<string, string>;
  ports: PortInfo[];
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

// A worktree made from a slot clone (or the clone itself) shares its Git data, so deleting
// the clone would break the worktree that replaces it.
async function assertWorktreesOutside(
  worktrees: Map<string, string>,
  removing: string[],
): Promise<void> {
  if (removing.length === 0) return;
  for (const [name, worktree] of worktrees) {
    const gitDirs = await Promise.all([
      hostGitOrNull(worktree, "rev-parse", "--absolute-git-dir"),
      hostGitOrNull(worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ]);
    const used = [worktree, ...gitDirs.filter((dir): dir is string => dir !== null)];
    const clone = removing.find((dir) => used.some((entry) => isInside(dir, entry)));
    if (clone) {
      throw new SlotsError(
        `--worktree ${name}: ${worktree} uses the Git data of ${clone}, which switching to a worktree deletes; make the worktree from the main checkout instead`,
      );
    }
  }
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
      const target = path.join(repoDir(repoDirs, repo.name), file);
      if (!existsSync(target)) continue;
      assertNoSymlinks(repoDir(repoDirs, repo.name), target);
      for (const { key, port } of findPortReferences(readFileSync(target, "utf8"), ports, skip)) {
        console.warn(
          `[${repo.name}] ${file}: ${key} contains port ${port}, which slot ${slot} publishes as ${port + slot * config.portStep}; use {port:${port}} in env.set`,
        );
      }
    }
  }
}

// The environment values that shadow a service's compose-declared ones: env.set of the
// repos the service uses, then services.<name>.env — judged on what reaches the container.
function serviceEnvOverrides(
  name: string,
  service: Record<string, unknown>,
  slotRepos: SlotRepo[],
  serviceEnv: Record<string, Record<string, string>>,
): Map<string, string> {
  const overrides = new Map<string, string>();
  for (const repo of serviceRepos(service, slotRepos)) {
    for (const [key, value] of Object.entries(repo.environment ?? {})) {
      overrides.set(key, value);
    }
  }
  for (const [key, value] of Object.entries(serviceEnv[name] ?? {})) overrides.set(key, value);
  return overrides;
}

// {key,port} refs whose value puts a port of `ports` behind a host-facing address, once
// per key and port, merged from the compose values and the override values
function envPortRefs(
  environment: unknown,
  ports: ReadonlySet<number>,
  overrides: ReadonlyMap<string, string>,
): { key: string; port: number }[] {
  const found = new Map<string, { key: string; port: number }>();
  for (const ref of environmentPortRefs(environment, ports, new Set(overrides.keys()))) {
    found.set(`${ref.key}:${ref.port}`, ref);
  }
  for (const [key, value] of overrides) {
    for (const port of valuePortReferences(value, ports)) {
      found.set(`${key}:${port}`, { key, port });
    }
  }
  return [...found.values()];
}

// The same shifted-port check as warnShiftedPorts, for service.environment instead of
// copied env files. Skipped when rewriteComposePorts rewrites the references itself.
function warnShiftedEnvPorts(
  config: Config,
  model: ComposeModel,
  slot: number,
  only: Set<string> | null,
  slotRepos: SlotRepo[],
  serviceEnv: Record<string, Record<string, string>>,
): void {
  const ports = new Set(
    publishedPorts(model)
      .filter((entry) => !only || only.has(entry.service))
      .map((entry) => entry.port),
  );
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    const overrides = serviceEnvOverrides(name, service, slotRepos, serviceEnv);
    for (const { key, port } of envPortRefs(service.environment, ports, overrides)) {
      console.warn(
        `service '${name}': environment ${key} contains port ${port}, which slot ${slot} publishes as ${port + slot * config.portStep}; set services.${name}.env or rewriteComposePorts in slots.yaml`,
      );
    }
  }
}

export interface PortInfo {
  service: string;
  /** Host port the slot publishes; undefined while an ephemeral port is unassigned. */
  host?: number | undefined;
  /** The unshifted port the slot's publish replaces (the canonical port `focus` binds). */
  base?: number | undefined;
  /** For a remote slot with a live tunnel: the local port its host port is reached on. */
  localPort?: number | undefined;
  /** Transport protocol ("tcp" or "udp"); omitted by older remotes (treated as tcp). */
  protocol?: string | undefined;
  target: number;
}

/** The structured form of describePorts, for --json payloads. */
export function portInfos(
  model: ComposeModel,
  only: Set<string> | null,
  assigned: ReadonlyMap<string, ReadonlyMap<string, number>>,
): PortInfo[] {
  // base is recovered from the slot's own x-slots record (slot + portStep it was
  // written with), not from the current slots.yaml
  const meta = asObject(model["x-slots"]);
  const slot = typeof meta?.slot === "number" ? meta.slot : undefined;
  const step = typeof meta?.portStep === "number" ? meta.portStep : undefined;
  const ports: PortInfo[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const port of servicePorts(service)) {
      if (!port.published) continue;
      const ephemeral = isEphemeralPort(port.published);
      const host = ephemeral ? assignedPort(assigned, name, port) : Number(port.published);
      const base =
        !ephemeral && slot !== undefined && step !== undefined
          ? Number(port.published) - slot * step
          : undefined;
      const protocol = typeof port.protocol === "string" ? port.protocol : "tcp";
      ports.push({
        service: name,
        target: Number(port.target),
        protocol,
        ...(host === undefined ? {} : { host }),
        ...(base === undefined || base <= 0 ? {} : { base }),
      });
    }
  }
  return ports;
}

export const up = locked(upUnlocked);

async function upUnlocked(
  context: CommandContext,
  slot: number,
  options: UpOptions = {},
): Promise<UpResult> {
  const { config } = context;
  const worktrees = await parseWorktrees(config, options.worktrees ?? []);
  const { branch } = options;
  const cloned = config.repos.filter((repo) => !worktrees.has(repo.name));
  if (branch === undefined && cloned.length > 0) {
    throw new SlotsError(
      `'up' needs --branch <name> to clone: ${cloned.map((repo) => repo.name).join(", ")}`,
      "usage",
    );
  }
  // defined when a repo needs a clone, which is the only place it is read
  const cloneBranch = branch as string;
  if (branch !== undefined) await assertBranchName(branch);
  if (options.alias !== undefined) {
    assertAlias(options.alias);
    const other = (aliasesInUse(config).get(options.alias) ?? []).find((s) => s !== slot);
    if (other !== undefined) {
      throw new SlotsError(
        `alias '${options.alias}' is already used by slot ${other}; choose another task name`,
        "usage",
      );
    }
  }
  await ensurePrerequisites();
  const services = options.services ?? [];
  // Read-only, and read first so a wrong service name fails before any clone or write.
  const model = await mainComposeModel(config);
  // a typo'd service key under services: would otherwise be silently ignored. A key
  // naming a declared but profile-disabled service is inert config, not a typo — the
  // resolved model only lists services enabled by `profiles`, so the full declared
  // list decides which case it is (and only gets queried when a key is missing here).
  const unknownKeys = Object.keys(config.services).filter((name) => !(name in model.services));
  if (unknownKeys.length > 0) {
    const declared = await declaredComposeServices(config).catch(
      // cannot tell gated from typo without the list: keep the old hard error
      () => new Set(Object.keys(model.services)),
    );
    const typoed = unknownKeys.filter((name) => !declared.has(name));
    if (typoed.length > 0) {
      throw new SlotsError(
        `slots.yaml services: unknown service(s): ${typoed.join(", ")}` +
          ` (services: ${[...declared].join(", ") || Object.keys(model.services).join(", ")})`,
      );
    }
    for (const name of unknownKeys) {
      console.warn(
        `services.${name}: '${name}' is not in the enabled services ` +
          "(its profile is off; its settings apply once the profile is enabled)",
      );
    }
  }
  const starting = servicesToStart(model, services);
  await assertResources(config, options.force === true, starting ?? Object.keys(model.services));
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
  const stored = readState(root, slot);
  // a re-`up` keeps the task name it was created with unless a new one is given
  const alias = options.alias ?? stored?.alias;
  const wanted: SlotState = {
    config: config.file,
    ...(alias === undefined ? {} : { alias }),
    ...(stored?.seededServices === undefined ? {} : { seededServices: stored.seededServices }),
    repos: Object.fromEntries(
      config.repos.map((repo) => {
        const worktree = worktrees.get(repo.name);
        return [repo.name, worktree ? { worktree } : { branch: branch ?? "" }];
      }),
    ),
  };
  const slotPaths = paths(config, slot, wanted);
  // a busy port is found before the slow clones; it is checked again on the slot model
  // below, which also catches a program that binds in between
  const candidates = starting ?? new Set(Object.keys(model.services));
  const notRunning = (states: Map<string, string>) =>
    new Set(
      [...candidates].filter((name) => !["running", "paused"].includes(states.get(name) ?? "")),
    );
  await assertPortsFree(
    model,
    notRunning(await serviceStates(slotPaths.project)),
    slot * config.portStep,
  );

  // every switching clone is validated before any is deleted, so a failure leaves them all
  const switching = cloneToWorktreeSwitches(slot, root, stored, wanted);
  for (const name of switching) {
    const dir = path.join(root, name);
    const problems = await deletionProblems(dir, false);
    if (problems.length > 0) {
      throw new SlotsError(
        `[${name}] cannot remove the clone: ${problems.join("; ")}; commit and push from ${dir}, or run 'slots down ${slot}'`,
      );
    }
  }
  await assertWorktreesOutside(
    worktrees,
    switching.map((name) => path.join(root, name)),
  );
  for (const name of switching) {
    await removeClone(path.join(root, name));
    console.log(`[${name}] removed the clone; using worktree ${worktrees.get(name)}`);
  }

  const templates = templateContext(config, slot, slotPaths.repoDirs);
  await mkdir(root, { recursive: true });

  const environments = new Map<string, Record<string, string>>();
  try {
    for (const repo of config.repos) {
      const dir = repoDir(slotPaths.repoDirs, repo.name);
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
        await cloneRepo(repo.path, dir, [cloneBranch, repo.branchFrom]);
      }
      await copyEnvFiles(repo.path, dir, repo.env.copy);
      await setEnvValues(dir, repo.env.set, templates, repo.env.copy);
    }

    warnShiftedPorts(config, model, slot, slotPaths.repoDirs, starting);

    const slotRepos = config.repos.map((repo) => {
      const environment = environments.get(repo.name);
      const slotPath = repoDir(slotPaths.repoDirs, repo.name);
      return {
        name: repo.name,
        sourcePath: repo.path,
        slotPath,
        hasGit: existsSync(path.join(slotPath, ".git")),
        ...(environment ? { environment } : {}),
      };
    });
    // services.<name>.env, rendered for this slot like env.set values are
    const serviceEnv = Object.fromEntries(
      Object.entries(config.services).flatMap(([name, service]) =>
        Object.keys(service.env).length === 0
          ? []
          : [
              [
                name,
                Object.fromEntries(
                  Object.entries(service.env).map(([key, value]) => [
                    key,
                    renderTemplate(value, templates),
                  ]),
                ),
              ],
            ],
      ),
    );
    // the ports that get a shifted env reference: those published by services that will
    // run in this slot after this `up` — the ones starting now plus already-running
    // ones. A stopped service's port still belongs to the main stack's container.
    const slotStates = await serviceStates(slotPaths.project).catch(
      () => new Map<string, string>(),
    );
    const publishing =
      starting === null
        ? undefined
        : new Set([
            ...starting,
            ...[...slotStates]
              .filter(([, state]) => ["running", "paused"].includes(state))
              .map(([name]) => name),
          ]);
    // running services outside this up whose generated environment may have changed
    const rewrittenRunning: string[] = [];
    if (config.rewriteComposePorts) {
      const ports = new Set(
        publishedPorts(model)
          .filter((entry) => publishing === undefined || publishing.has(entry.service))
          .map((entry) => entry.port),
      );
      for (const [name, service] of Object.entries(model.services)) {
        if (starting && !starting.has(name)) continue;
        const overrides = serviceEnvOverrides(name, service, slotRepos, serviceEnv);
        const shifted = environmentPortRefs(
          service.environment,
          ports,
          new Set(overrides.keys()),
          true,
        );
        const shiftedIds = new Set(shifted.map((ref) => `${ref.key}:${ref.port}`));
        for (const { key, port } of shifted) {
          console.log(
            `service '${name}': rewrote environment ${key} port ${port} -> ${port + slot * config.portStep}`,
          );
        }
        // what was not rewritten still deserves a warning: a wildcard like 0.0.0.0 is a
        // listen address, and an override value is kept as written on purpose
        for (const { key, port } of environmentPortRefs(
          service.environment,
          ports,
          new Set(overrides.keys()),
        )) {
          if (shiftedIds.has(`${key}:${port}`)) continue;
          console.warn(
            `service '${name}': environment ${key} contains port ${port} behind a wildcard address; it is kept as written (probably a listen address)`,
          );
        }
        for (const [key, value] of overrides) {
          for (const port of valuePortReferences(value, ports)) {
            console.warn(
              `service '${name}': environment ${key} contains port ${port}, which slot ${slot} publishes as ${port + slot * config.portStep}; overrides are kept as written — use {port:${port}} in the value to follow the slot`,
            );
          }
        }
      }
      // a running service this up does not start keeps its live environment even
      // though the generated file now points it at the slot's services, so it gets
      // recreated after the up (compose leaves it alone when its config is unchanged)
      if (starting !== null) {
        for (const [name, service] of Object.entries(model.services)) {
          if (starting.has(name) || !publishing?.has(name)) continue;
          const overrides = serviceEnvOverrides(name, service, slotRepos, serviceEnv);
          if (
            environmentPortRefs(service.environment, ports, new Set(overrides.keys()), true)
              .length > 0
          ) {
            rewrittenRunning.push(name);
          }
        }
      }
    } else {
      warnShiftedEnvPorts(config, model, slot, starting, slotRepos, serviceEnv);
    }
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
      serviceEnvironment: serviceEnv,
      rewriteEnvPorts: config.rewriteComposePorts,
      rewritePortServices: publishing,
    });
    assertCloneLinksSafe(slotModel, slotRepos);
    await writePrivateFile(slotPaths.composeFile, JSON.stringify(slotModel, null, 2) + "\n");
    await capture(
      ...compose(slotPaths.project, [slotPaths.composeFile], ["config", "--quiet"], config),
    );
    // checked again on the final model: a program may have bound the port during the clones
    await assertPortsFree(slotModel, notRunning(slotStates));

    for (const repo of cloned) {
      const dir = repoDir(slotPaths.repoDirs, repo.name);
      const result = await checkoutBranch(dir, repo.path, cloneBranch, repo.branchFrom);
      console.log(`[${repo.name}] branch ${branch} (${result})`);
    }

    // written only after the clones and branches above succeeded, so a mid-up failure never
    // leaves slot.json claiming a mode or branch the folders do not have
    await writePrivateFile(slotPaths.stateFile, JSON.stringify(wanted, null, 2) + "\n");

    // running containers may have created a link since the first check
    assertCloneLinksSafe(slotModel, slotRepos);
    const missing = missingBindSources(slotModel, starting);
    if (missing.length > 0) {
      throw new SlotsError(
        `bind-mount sources do not exist, and Docker would create them as empty folders:\n  ${missing.join("\n  ")}`,
      );
    }
    if (!config.snapshots?.seedOnUp) {
      await seedVolumes(slotPaths.project, slotModel, config.volumes, model.name);
    }
    try {
      // on a Windows host reached over ssh, compose's credential helper cannot
      // resolve registry auth; `docker pull` works, so the images come in first
      if (composePullNeedsSshWorkaround(process.platform, process.env)) {
        await pullModelImages(slotModel, starting);
      }
      // bake refuses paths it was not granted (a dockerfile outside the build context);
      // slots.yaml is trusted input, so the entitlement check is disabled for those builds
      const bakeOff = buildReadAllowances(slotModel).length > 0;
      await stream(
        ...compose(
          slotPaths.project,
          [slotPaths.composeFile],
          ["up", "-d", "--build", ...services],
          config,
        ),
        { cwd: slotPaths.root, ...(bakeOff ? { env: BAKE_ENTITLEMENTS_OFF } : {}) },
      );

      if (rewrittenRunning.length > 0) {
        console.log(
          `recreating ${rewrittenRunning.map((name) => `'${name}'`).join(", ")} if its rewritten environment changed`,
        );
        await stream(
          ...compose(
            slotPaths.project,
            [slotPaths.composeFile],
            ["up", "-d", "--no-deps", "--no-build", ...rewrittenRunning],
            config,
          ),
          { cwd: slotPaths.root },
        );
      }

      const noWait = waitExclusions(config);
      await waitUntilHealthy(
        slotPaths,
        slotModel,
        starting === null ? null : new Set([...starting, ...rewrittenRunning]),
        noWait,
        config,
      );
      await warnUnhealthy(slotPaths, noWait, config);
      // the slot exists from here on: index its folders so commands run from inside a
      // clone or worktree find it without a slot argument or --config
      await registerFolders(
        {
          configFile: config.file,
          project: slotPaths.project,
          slot,
          ...(alias === undefined ? {} : { alias }),
        },
        [slotPaths.root, ...config.repos.flatMap((repo) => worktreeOf(wanted, repo.name) ?? [])],
      ).catch((error: unknown) => {
        console.warn(`could not update the slots registry: ${(error as Error).message}`);
      });
    } catch (error) {
      console.log(`\nslot ${slot} did not come up. Its folders and ports:`);
      for (const [name, dir] of Object.entries(slotPaths.repoDirs))
        console.log(`  ${name}: ${dir}`);
      const assigned = await assignedPorts(slotPaths.project, slotModel, starting);
      for (const line of describePorts(slotModel, starting, assigned)) console.log(`  ${line}`);
      throw error;
    }

    // Seed every Postgres service in this up's scope that has not completed seeding —
    // recorded in slot.json only after the restore succeeds — not only services whose
    // container this up created: a failed first seed leaves the container behind, and
    // skipping it would report the slot up with an empty or half-restored database.
    if (config.snapshots?.seedOnUp) {
      const seeded = new Set(wanted.seededServices ?? []);
      const unseeded = postgresServices(slotModel, config.snapshots).filter(
        (service) => !seeded.has(service) && (starting === null || starting.has(service)),
      );
      if (unseeded.length > 0) await seedFromSnapshot(context, slot, unseeded);
    }

    for (const hook of config.hooks.onUp) {
      await shell(renderTemplate(hook, templates, shellQuote), { cwd: slotPaths.root });
    }

    console.log(
      `\nSlot ${slot}${alias === undefined ? "" : ` (${alias})`} is up. Work in these folders and push with git:`,
    );
    for (const [name, dir] of Object.entries(slotPaths.repoDirs)) console.log(`  ${name}: ${dir}`);
    const assigned = await assignedPorts(slotPaths.project, slotModel, starting);
    for (const line of describePorts(slotModel, starting, assigned)) console.log(`  ${line}`);
    return {
      slot,
      alias,
      project: slotPaths.project,
      composeFile: slotPaths.composeFile,
      repoDirs: slotPaths.repoDirs,
      ports: portInfos(slotModel, starting, assigned),
    };
  } catch (error) {
    // a clone left on the source's detached HEAD looks like --branch was ignored; say so
    for (const repo of cloned) {
      const dir = repoDir(slotPaths.repoDirs, repo.name);
      if (existsSync(path.join(dir, ".git")) && (await readHeadBranch(dir)) !== cloneBranch) {
        console.warn(
          `[${repo.name}] ${dir} was cloned but is not on ${cloneBranch} yet; run 'slots up ${slot} --branch ${cloneBranch}' again to finish`,
        );
      }
    }
    throw error;
  }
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
  config: Config,
): Promise<void> {
  const names = servicesWithHealthcheck(model).filter(
    (name) => (!only || only.has(name)) && !skip.has(name),
  );
  if (names.length === 0) return;
  await stream(
    ...compose(
      slotPaths.project,
      [slotPaths.composeFile],
      [
        "up",
        "--wait",
        "--no-deps",
        "--no-recreate",
        "--no-build",
        // --wait-timeout is whole seconds; a stuck container fails instead of hanging
        "--wait-timeout",
        String(config.waitTimeoutSeconds),
        ...names,
      ],
      config,
    ),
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
  config: Config,
): Promise<void> {
  if (skip.size === 0) return;
  const out = await capture(
    ...compose(
      slotPaths.project,
      [slotPaths.composeFile],
      ["ps", "--format", "{{.Service}} {{.Health}}"],
      config,
    ),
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
    for (const problem of await deletionProblems(dir, Boolean(worktreeOf(state, name)))) {
      problems.push(`${name}: ${problem}`);
    }
  }
  return problems;
}

// What deleting the repo folder `dir` of a slot would lose. A worktree repo's slot folder
// holds no clone, so only a clone there counts.
async function deletionProblems(dir: string, worktreeRepo: boolean): Promise<string[]> {
  if (!existsSync(path.join(dir, ".git"))) {
    const problem = worktreeRepo ? null : notACloneProblem(dir);
    return problem ? [problem] : [];
  }
  if ((await hostGitOrNull(dir, "rev-parse", "--git-dir")) === null) {
    return [`the .git data is unreadable; inspect ${dir}`];
  }
  const problems: string[] = [];
  if (await isDirty(dir)) problems.push("uncommitted changes");
  const unpushed = await unpushedCommits(dir);
  if (unpushed.length > 0) problems.push(`${unpushed.length} commit(s) not pushed`);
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

async function downUnlocked(
  context: CommandContext,
  slot: number,
  force: boolean,
): Promise<{ slot: number; project: string }> {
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
        "safety",
      );
    }
  }

  await printLosses(config, slotPaths, state);
  // past the point of refusal: a focused slot that goes away releases the base ports
  await releaseFocus(config, slot);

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
    await stream(...compose(slotPaths.project, [slotPaths.composeFile], downArgs, config));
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
  await unregisterSlot(slotPaths.project, slot).catch((error: unknown) => {
    console.warn(`could not update the slots registry: ${(error as Error).message}`);
  });
  console.log(`Slot ${slot} removed.`);
  return { slot, project: slotPaths.project };
}

// Docker turns a missing bind-mount source into an empty folder, which almost always hides
// a file that should have been there (a .env the checkout does not have), so `up` fails
// instead. Only the services being started count (null: all of them).
function missingBindSources(model: ComposeModel, only: Set<string> | null): string[] {
  const missing: string[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      if (bind?.type === "bind" && typeof bind.source === "string" && !existsSync(bind.source)) {
        missing.push(`${name}: ${bind.source}`);
      }
    }
  }
  return missing;
}

// The host ports Docker actually assigned, for printing ephemeral (`published: "0"`)
// ports. Empty when nothing is ephemeral or when the query fails — a failing `up`
// must still print what it can.
async function assignedPorts(
  project: string,
  model: ComposeModel,
  only: Set<string> | null,
): Promise<Map<string, Map<string, number>>> {
  if (!hasEphemeralPorts(model, only)) return new Map();
  return containerPorts(project).catch(() => new Map<string, Map<string, number>>());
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
      slotPath: repoDir(slotPaths.repoDirs, repo.name),
    })),
  );
}

function neverBroughtUp(slot: number): SlotsError {
  return new SlotsError(`slot ${slot} was never brought up; run 'slots up ${slot}'`);
}

// Next to the slot folder, not inside it: the record must survive `down` removing the
// folder so a watcher that could not be verified stays tracked for a later run.
const watchPidFile = (root: string) => `${root}.watch.pid`;

// Every place a watcher may have recorded itself. Versions that wrote the record inside
// the slot folder also wrote the `ps`/PowerShell start-time token, so each location is
// probed with the format that wrote it — an upgrader's live watcher otherwise survives
// `down` while its record is deleted with the folder.
const watchPidFiles = (root: string) => [
  { file: watchPidFile(root), probe: processStartTime },
  { file: path.join(root, "watch.pid"), probe: legacyProcessStartTime },
];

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
  const pidFile = watchPidFile(slotPaths.root);
  const record: WatchRecord = { pid: process.pid, started: await processStartTime(process.pid) };
  await writeFile(pidFile, JSON.stringify(record));
  // SIGINT/SIGTERM exit without running `finally`, so clean the pid file there too;
  // otherwise a later `down` could kill an unrelated process that reused the id
  const onSignal = () => {
    void rm(pidFile, { force: true }).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await stream(
      ...compose(
        slotPaths.project,
        [slotPaths.composeFile],
        ["watch", "--no-up", ...created],
        context.config,
      ),
      { cwd: slotPaths.root, ...(bakeOff ? { env: BAKE_ENTITLEMENTS_OFF } : {}) },
    );
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await rm(pidFile, { force: true });
  }
}

interface WatchRecord {
  pid: number;
  /** processStartTime of `pid` when watch began; null when it could not be read. */
  started: string | null;
}

function readWatchRecord(text: string): WatchRecord | null {
  try {
    const value = JSON.parse(text) as Partial<WatchRecord> | null;
    if (typeof value?.pid !== "number") return null;
    return { pid: value.pid, started: typeof value.started === "string" ? value.started : null };
  } catch {
    return null;
  }
}

// Kills `pid` and every process below it, so the `compose watch` children that would
// keep holding the slot folder die with their parent.
async function killWatchTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    await capture("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => {});
    return;
  }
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

// Kills the process a `slots watch` recorded and its children, then drops the pid file.
// Only a process whose pid and start time both match the record is killed: after an abrupt
// exit the OS may have given that pid to an unrelated program. When the identity probe
// cannot run on a live process, the record is kept: deleting it would orphan the watcher.
async function stopWatch(root: string): Promise<void> {
  for (const { file, probe } of watchPidFiles(root)) {
    let record: WatchRecord | null = null;
    try {
      record = readWatchRecord(await readFile(file, "utf8"));
    } catch {
      // no pid file: nothing was watching
    }
    const pid = record?.pid ?? 0;
    // a junk value like -1 would signal whole process groups on POSIX, and pid is never this
    // process
    const alive = Number.isInteger(pid) && pid > 0 && pid !== process.pid && isProcessAlive(pid);
    const started = alive ? await probe(pid) : null;
    if (alive && (!record?.started || started === null)) {
      console.warn(
        `could not verify that pid ${pid} in ${file} is a 'slots watch'; stop it yourself if it still runs`,
      );
      continue;
    }
    if (alive && started !== null && started === record?.started) await killWatchTree(pid);
    await rm(file, { force: true });
  }
}

/** Stops the containers of slot `slot`; containers, volumes, clones and worktrees stay. */
export const stop = locked(stopUnlocked);

async function stopUnlocked(context: CommandContext, slot: number): Promise<void> {
  const slotPaths = paths(context.config, slot, null);
  if (!existsSync(slotPaths.composeFile)) throw neverBroughtUp(slot);
  await ensurePrerequisites();
  await stream(...compose(slotPaths.project, [slotPaths.composeFile], ["stop"], context.config), {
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
  await stream(...compose(slotPaths.project, [slotPaths.composeFile], ["start"], context.config), {
    cwd: slotPaths.root,
  });
  // wait only on services with a container: --wait would create the others
  const noWait = waitExclusions(context.config);
  await waitUntilHealthy(slotPaths, model, new Set(states.keys()), noWait, context.config);
  await warnUnhealthy(slotPaths, noWait, context.config);
}

interface ComposeProject {
  Name: string;
  Status: string;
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
 * A repo that cannot be pushed (its folder is missing, or it sits on a detached HEAD) is
 * skipped — but the command still pushes every other repo and then fails, so an exit
 * status of 0 always means every repo of the slot was pushed.
 */
export async function push(context: CommandContext, slot: number): Promise<void> {
  const { config } = context;
  assertSlot(config, slot);
  const slotPaths = paths(config, slot, readState(paths(config, slot, null).root, slot));
  if (!existsSync(slotPaths.stateFile)) {
    throw new SlotsError(`slot ${slot} does not exist; run 'slots up ${slot}' first`);
  }
  const skipped: string[] = [];
  for (const repo of config.repos) {
    const dir = repoDir(slotPaths.repoDirs, repo.name);
    if (!existsSync(dir)) {
      skipped.push(`${repo.name}: ${dir} does not exist`);
      console.warn(`[${repo.name}] ${dir} does not exist; skipping`);
      continue;
    }
    if (!existsSync(path.join(dir, ".git"))) {
      skipped.push(`${repo.name}: ${dir} is not a git clone`);
      console.warn(`[${repo.name}] ${dir} is not a git clone; skipping`);
      continue;
    }
    const branch = await readHeadBranch(dir);
    if (branch === null) {
      skipped.push(`${repo.name}: ${dir} is on a detached HEAD`);
      console.warn(`[${repo.name}] ${dir} is on a detached HEAD; check out a branch, skipping`);
      continue;
    }
    console.log(`[${repo.name}] pushing ${branch} (${dir})`);
    await stream("git", ["-c", "core.fsmonitor=false", "-C", dir, "push", "-u", "origin", branch]);
  }
  if (skipped.length > 0) {
    throw new SlotsError(
      `slot ${slot}: skipped ${skipped.length} repo(s):\n  ${skipped.join("\n  ")}`,
    );
  }
}

/** One slot's state as `ls` gathers it; `ls --json` prints the whole list as the payload. */
export interface SlotInfo {
  slot: number;
  alias?: string | undefined;
  focused: boolean;
  /** Remote name for a slot living on an SSH remote (absent for local slots). */
  host?: string | undefined;
  /** Local tunnel state of a remote slot; absent when no tunnel was ever recorded. */
  tunnel?: "connected" | "disconnected" | undefined;
  project: string;
  composeFile: string;
  status: string;
  repos: {
    name: string;
    dir: string;
    kind: "clone" | "worktree";
    branch: string;
  }[];
  services: Record<string, { state: string; health?: string }>;
  ports: PortInfo[];
  /** Live RAM of the slot's containers, when Docker could report it. */
  memoryBytes?: number | undefined;
  error?: string | undefined;
}

export async function ls(context: CommandContext, collect?: SlotInfo[]): Promise<void> {
  const { config } = context;
  await ensurePrerequisites();
  const projects = JSON.parse(
    await capture("docker", ["compose", "ls", "--all", "--format", "json"]),
  ) as ComposeProject[];
  const status = new Map(projects.map((project) => [project.Name, project.Status]));

  const base = path.join(config.slotsDir, config.name);
  const focused = await focusedSlot(config);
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
      collect?.push({
        slot,
        focused: focused === slot,
        project: `${config.name}-slot${slot}`,
        composeFile: "",
        status: "error",
        repos: [],
        services: {},
        ports: [],
        error: (error as Error).message,
      });
      continue;
    }
    const slotPaths = paths(config, slot, state);
    const missing = existsSync(slotPaths.composeFile) ? "not running" : "not brought up";
    const info: SlotInfo = {
      slot,
      alias: state?.alias,
      focused: focused === slot,
      project: slotPaths.project,
      composeFile: slotPaths.composeFile,
      status: status.get(slotPaths.project) ?? missing,
      repos: [],
      services: {},
      ports: [],
    };
    collect?.push(info);
    console.log(
      `slot ${slot}${info.alias === undefined ? "" : ` (${info.alias})`}  ${info.status}${info.focused ? "  (focused)" : ""}`,
    );
    const labels = await Promise.all(
      Object.entries(slotPaths.repoDirs).map(async ([name, dir]) => {
        const worktree = worktreeOf(state, name);
        const branch = worktree !== undefined ? await worktreeBranch(dir) : await branchLabel(dir);
        info.repos.push({
          name,
          dir,
          kind: worktree !== undefined ? "worktree" : "clone",
          branch,
        });
        return worktree !== undefined
          ? `  ${name}: worktree ${dir} (${branch})`
          : `  ${name}: ${branch}  ${dir}`;
      }),
    );
    for (const line of labels) console.log(line);
    if (existsSync(slotPaths.composeFile)) {
      try {
        const model = JSON.parse(await readFile(slotPaths.composeFile, "utf8")) as ComposeModel;
        // services that never had a container keep their port hidden: it was never bound
        const details = await serviceDetails(slotPaths.project);
        const created = new Set(details.keys());
        info.services = Object.fromEntries(details);
        const assigned = await assignedPorts(slotPaths.project, model, created);
        info.ports = portInfos(model, created, assigned);
        for (const line of describePorts(model, created, assigned)) console.log(`  ${line}`);
        info.memoryBytes = await slotMemoryBytes(slotPaths.project).catch(() => undefined);
        if (info.memoryBytes !== undefined && info.memoryBytes > 0) {
          console.log(`  memory: ${formatBytes(info.memoryBytes)} live`);
        }
      } catch {
        console.log(`  (could not read ${slotPaths.composeFile})`);
      }
    }
  }
}

// branchLabel without the "missing" fallback differences: a worktree always has .git data
async function worktreeBranch(dir: string): Promise<string> {
  return capture("git", ["-C", dir, "branch", "--show-current"]).then(
    (out) => out.trim() || "(detached)",
    () => "unknown",
  );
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
  if (!first) {
    throw new SlotsError("this folder is not part of a slot; pass a slot number", "usage");
  }
  if (others.length > 0) {
    const list = matches.map((match) => match.root).join(", ");
    throw new SlotsError(
      `this folder is part of several slots (${list}); pass a slot number`,
      "usage",
    );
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

/** What `context` gathers; `context --json` prints it as the result payload. */
export interface ContextInfo {
  slot: number;
  alias?: string | undefined;
  project: string;
  composeFile: string;
  broughtUp: boolean;
  focused: boolean;
  repos: { name: string; dir: string; kind: "clone" | "worktree"; branch: string }[];
  services: {
    name: string;
    state: string;
    health?: string | undefined;
    ports: {
      host: string;
      hostPort?: number | undefined;
      base?: number | undefined;
      protocol?: string | undefined;
      target: number;
    }[];
  }[];
  logs: string;
  commands: { repo: string; dir: string | undefined; name: string; command: string }[];
}

/** Prints how to use slot `slot`: folders, services with addresses, logs and repo commands. */
export async function showContext(config: Config, slot: number): Promise<ContextInfo> {
  assertSlot(config, slot);
  const state = readState(paths(config, slot, null).root, slot);
  const slotPaths = paths(config, slot, state);
  const info: ContextInfo = {
    slot,
    alias: state?.alias,
    project: slotPaths.project,
    composeFile: slotPaths.composeFile,
    broughtUp: false,
    focused: (await focusedSlot(config)) === slot,
    repos: [],
    services: [],
    logs: `slots logs ${slot} <service>`,
    commands: [],
  };
  console.log(
    `slot ${slot} (${config.name})${info.alias === undefined ? "" : ` alias ${info.alias}`}`,
  );
  const model = readSlotModel(slotPaths.composeFile, slot);
  if (!model) {
    console.log(`Slot ${slot} was never brought up. Run: slots up ${slot}`);
    return info;
  }
  info.broughtUp = true;

  await ensurePrerequisites();
  console.log("repos:");
  for (const [name, dir] of Object.entries(slotPaths.repoDirs)) {
    const worktree = worktreeOf(state, name);
    const kind = worktree !== undefined ? "worktree" : "clone";
    const branch = worktree !== undefined ? await worktreeBranch(dir) : await branchLabel(dir);
    info.repos.push({ name, dir, kind, branch });
    const label = kind === "worktree" ? `worktree ${dir}` : `clone ${dir}`;
    console.log(`  ${name}: ${label} (${branch})`);
  }

  const details = await serviceDetails(slotPaths.project);
  const assigned = await assignedPorts(slotPaths.project, model, null);
  // the base port (what focus binds, what a remote tunnel maps) comes from the portStep
  // the slot was written with, read back from its generated model
  const step = recordedStep(model, config.portStep);
  console.log("services:");
  for (const [name, service] of Object.entries(model.services)) {
    const detail = details.get(name);
    const entry: ContextInfo["services"][number] = {
      name,
      state: detail?.state ?? "not created",
      health: detail?.health,
      ports: [],
    };
    info.services.push(entry);
    console.log(`  ${name}: ${entry.state}${detail?.health ? ` (${detail.health})` : ""}`);
    if (!detail) continue;
    for (const port of servicePorts(service)) {
      let host = "not published";
      if (port.published) {
        const ephemeral = isEphemeralPort(port.published);
        const bound = ephemeral ? assignedPort(assigned, name, port) : Number(port.published);
        const base = !ephemeral && bound !== undefined ? bound - slot * step : undefined;
        const protocol = typeof port.protocol === "string" ? port.protocol : "tcp";
        host = bound === undefined ? "not assigned yet" : `localhost:${bound}`;
        entry.ports.push({
          host,
          hostPort: bound,
          ...(base === undefined || base <= 0 ? {} : { base }),
          protocol,
          target: Number(port.target),
        });
      }
      console.log(`    host ${host}, other containers ${name}:${String(port.target)}`);
    }
  }
  console.log(
    `logs: slots logs ${slot} <service> (docker compose -p ${slotPaths.project} logs -f)`,
  );

  const withCommands = config.repos.filter((repo) => Object.keys(repo.commands).length > 0);
  if (withCommands.length > 0) console.log("commands:");
  for (const repo of withCommands) {
    console.log(`  ${repo.name} (run in ${slotPaths.repoDirs[repo.name]}):`);
    for (const [name, command] of Object.entries(repo.commands)) {
      info.commands.push({
        repo: repo.name,
        dir: slotPaths.repoDirs[repo.name],
        name,
        command,
      });
      console.log(`    ${name}: ${command}`);
    }
  }
  return info;
}

/**
 * The logs of a slot. `--tail` defaults to 100 so a plain call always returns; `--follow`
 * is the opt-in that blocks. A missing compose file means the slot was never brought up.
 */
export interface LogsOptions {
  service?: string | undefined;
  tail?: number | undefined;
  follow?: boolean | undefined;
}

export async function logs(
  context: CommandContext,
  slot: number,
  options: LogsOptions = {},
): Promise<void> {
  assertSlot(context.config, slot);
  const slotPaths = paths(context.config, slot, null);
  if (!existsSync(slotPaths.composeFile)) throw neverBroughtUp(slot);
  if (options.tail !== undefined && (!Number.isInteger(options.tail) || options.tail < 0)) {
    throw new SlotsError("--tail needs a whole number", "usage");
  }
  await ensurePrerequisites();
  await stream(
    ...compose(
      slotPaths.project,
      [slotPaths.composeFile],
      [
        "logs",
        "--tail",
        String(options.tail ?? 100),
        ...(options.follow ? ["--follow"] : []),
        ...(options.service === undefined ? [] : [options.service]),
      ],
      context.config,
    ),
    { cwd: slotPaths.root },
  );
}

/** Builds the `compose exec` arguments; factored out so the TTY rule is unit-tested. */
export function execArgs(service: string, cmd: string[], stdinIsTTY: boolean): string[] {
  return ["exec", ...(stdinIsTTY ? [] : ["-T"]), service, ...cmd];
}

/**
 * Runs `cmd` inside `service` of the slot. With no terminal on stdin (an agent, a pipe)
 * compose gets `-T`; stdio is inherited either way so binary output and blank lines pass
 * through untouched.
 */
export async function exec(
  context: CommandContext,
  slot: number,
  service: string,
  cmd: string[],
): Promise<void> {
  assertSlot(context.config, slot);
  if (cmd.length === 0) throw new SlotsError("'exec' needs a command after the service", "usage");
  const slotPaths = paths(context.config, slot, null);
  if (!existsSync(slotPaths.composeFile)) throw neverBroughtUp(slot);
  await ensurePrerequisites();
  const tty = process.stdin.isTTY === true;
  const args = compose(
    slotPaths.project,
    [slotPaths.composeFile],
    execArgs(service, cmd, tty),
    context.config,
  );
  await interactive(...args, { cwd: slotPaths.root });
}

/** The config and slot a command targets: explicit number, alias, or the folder's slot. */
export interface SlotTarget {
  config: Config;
  slot: number;
  alias?: string | undefined;
}

/**
 * Resolves `<slot | alias>` (or no argument, from the folder) to a slot and its config.
 *
 * Config lookup order: `--config`, the registry entry for `cwd`, a folder scan of the
 * default `~/.slots` directory (for pre-registry slots), then `./slots.yaml`. Checking
 * the slot's recorded config before `./slots.yaml` keeps a container-writable checkout
 * from shadowing the trusted config that created the slot. With `allowNew` (`up`), an
 * unknown alias or a folder outside every slot picks the lowest free slot instead of
 * failing.
 */
export async function resolveTarget(options: {
  arg?: string | undefined;
  configFile?: string | undefined;
  cwd: string;
  home?: string | undefined;
  allowNew?: boolean | undefined;
  branch?: string | undefined;
  newAlias?: string | undefined;
}): Promise<SlotTarget> {
  const { arg, cwd } = options;
  const home = options.home ?? homedir();
  let configFile = options.configFile;
  let registered = null;
  let scanned: { slot: number; config: string | undefined; root: string } | null = null;
  if (configFile === undefined) {
    registered = await lookupFolder(cwd, home);
    if (registered) {
      configFile = registered.configFile;
    } else {
      try {
        scanned = findSlotFromFolder(cwd, path.join(home, ".slots"));
        if (scanned.config !== undefined) {
          configFile = scanned.config;
        } else if (arg === undefined) {
          throw new SlotsError(
            `slot ${scanned.slot} has no saved config (made by an older slots); pass --config`,
          );
        }
      } catch (error) {
        if (
          !(error instanceof SlotsError) ||
          !error.message.startsWith("this folder is not part of a slot")
        ) {
          throw error;
        }
      }
      if (configFile === undefined && existsSync(path.join(cwd, "slots.yaml"))) {
        configFile = path.join(cwd, "slots.yaml");
      }
    }
  }
  const config = loadConfig(configFile ?? "slots.yaml");

  if (arg !== undefined) {
    if (isSlotNumber(arg)) return { config, slot: Number(arg) };
    const alias = assertAlias(arg);
    const known = slotForAlias(config, alias);
    if (known !== undefined) return { config, slot: known, alias };
    if (!options.allowNew) {
      throw new SlotsError(`unknown alias '${alias}'`, "usage");
    }
    return { config, slot: lowestFreeSlot(config), alias };
  }

  if (registered) {
    return {
      config,
      slot: registered.slot,
      ...(registered.alias === undefined ? {} : { alias: registered.alias }),
    };
  }
  if (scanned) {
    const alias = readState(scanned.root, scanned.slot)?.alias;
    return { config, slot: scanned.slot, ...(alias === undefined ? {} : { alias }) };
  }
  try {
    const found = findSlotFromFolder(cwd, config.slotsDir, config.name);
    const alias = readState(found.root, found.slot)?.alias;
    return { config, slot: found.slot, ...(alias === undefined ? {} : { alias }) };
  } catch (error) {
    if (!options.allowNew) throw error;
    if (options.newAlias === undefined) {
      throw new SlotsError(
        `'up' needs a slot number, a task name, or --branch (inside a slot folder it finds the slot itself)`,
        "usage",
      );
    }
    const alias = assertAlias(options.newAlias);
    const known = slotForAlias(config, alias);
    if (known !== undefined) {
      const state = readState(paths(config, known, null).root, known);
      const branches = Object.values(state?.repos ?? {}).flatMap((repo) =>
        "branch" in repo ? [repo.branch] : [],
      );
      if (
        options.branch !== undefined &&
        branches.length > 0 &&
        branches.every((existing) => existing === options.branch)
      ) {
        return { config, slot: known, alias };
      }
      throw new SlotsError(
        `alias '${alias}' is already used by slot ${known}; pass an explicit task name or slot number`,
        "usage",
      );
    }
    return { config, slot: lowestFreeSlot(config), alias };
  }
}
