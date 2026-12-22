import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import {
  asObject,
  findSharedResources,
  isRemoteContext,
  publishedPorts,
  validatePorts,
  ComposeError,
  type ComposeModel,
  type PublishedPort,
} from "./compose.ts";
import { composeModel, composeModelUnresolved } from "./docker.ts";
import { findPortReferences } from "./env.ts";
import { SlotsError } from "./errors.ts";
import { ensurePrerequisites } from "./preflight.ts";
import { ProcessError } from "./process.ts";
import { hostGitOrNull } from "./repos.ts";

export const COMPOSE_FILE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
];

const DEFAULT_MAX_SLOTS = 3;
const PORT_STEP_CANDIDATES = [100, 1000, 10000];

export const AGENTS_SNIPPET = "Run `slots context` to see how to run and test this checkout.";

export interface InitOptions {
  /** Compose file to inspect; auto-detected in `cwd` when not given. */
  compose?: string | undefined;
  /** slots.yaml to write (default: ./slots.yaml). */
  config?: string | undefined;
  /** Overwrite an existing file. */
  force?: boolean | undefined;
  cwd?: string | undefined;
}

export interface InitRepo {
  name: string;
  /** Absolute path of the main checkout. */
  root: string;
  /** Repo path as written into slots.yaml, relative to the config file's folder. */
  path: string;
  branchFrom: string;
  envCopy: string[];
  envSet: Record<string, string>;
}

export interface InitPlan {
  name: string;
  /** Compose path as written into slots.yaml, relative to the config file's folder. */
  compose: string;
  portStep: number;
  repos: InitRepo[];
  ports: PublishedPort[];
  /**
   * env.set entries held back from the file because writing them is unsafe: the value
   * may hold a secret ("secret"), it lives in a file the clone already ships ("tracked",
   * a rewrite would dirty every slot), the key differs across files ("conflict", one
   * shared value would misroute them), or it reaches the container inlined from the
   * main checkout's `env_file`/`${VAR}` interpolation before `up` can rewrite it
   * ("inlined"). Rendered as comments and printed as warnings.
   */
  manualSet: {
    repo: string;
    key: string;
    ports: number[];
    reason: "secret" | "tracked" | "conflict" | "inlined";
    files: string[];
  }[];
  warnings: string[];
}

/** slots.yaml identifiers accept lowercase letters, digits, '-' and '_'. */
export function sanitizeName(raw: string, fallback = "app"): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  return cleaned === "" ? fallback : cleaned;
}

/** The compose file `init` inspects: `given`, or the first known name found in `cwd`. */
export function resolveComposeFile(cwd: string, given: string | undefined): string {
  for (const name of given === undefined ? COMPOSE_FILE_NAMES : [given]) {
    const file = path.resolve(cwd, name);
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  if (given !== undefined) {
    throw new SlotsError(`compose file not found: ${path.resolve(cwd, given)}`);
  }
  throw new SlotsError(
    `no compose file found in ${cwd} (looked for ${COMPOSE_FILE_NAMES.join(", ")}); ` +
      "pass --compose <file>",
  );
}

/**
 * The real path of `p`, or `p` unchanged when it does not exist. `git rev-parse` resolves
 * 8.3 short names and junctions while `process.cwd()` and `os.tmpdir()` can hand back the
 * unresolved spelling on Windows, so every path is canonicalized before it is compared.
 */
function canon(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

// `git rev-parse --show-toplevel` prints forward slashes everywhere; resolve normalizes
// the separators and realpath the short-name spelling before it is compared.
async function repoRootOf(dir: string): Promise<string | null> {
  const top = await hostGitOrNull(dir, "rev-parse", "--show-toplevel");
  return top === null || top === "" ? null : canon(path.resolve(top));
}

/**
 * A copy of `model` with its host paths (build contexts, bind sources, env files)
 * canonicalized, so they compare equal to the canonical repo roots.
 */
function canonicalizeModel(model: ComposeModel): ComposeModel {
  const result = structuredClone(model);
  for (const service of Object.values(result.services)) {
    const build = asObject(service.build);
    if (typeof build?.context === "string" && !isRemoteContext(build.context)) {
      build.context = canon(build.context);
    }
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      if (bind?.type === "bind" && typeof bind.source === "string") {
        bind.source = canon(bind.source);
      }
    }
    const envFile = service.env_file;
    if (Array.isArray(envFile)) {
      for (let i = 0; i < envFile.length; i++) {
        const object = asObject(envFile[i]);
        if (typeof envFile[i] === "string") envFile[i] = canon(envFile[i]);
        else if (object && typeof object.path === "string") object.path = canon(object.path);
      }
    } else if (typeof envFile === "string") {
      service.env_file = canon(envFile);
    } else {
      const object = asObject(envFile);
      if (object && typeof object.path === "string") object.path = canon(object.path);
    }
  }
  return result;
}

/**
 * The Git checkouts behind `model`'s build contexts and bind mount sources, plus `cwd`'s
 * checkout when nothing else matched (image-only stacks living inside the repo itself).
 * `missing` lists bind sources that do not exist (`up` would fail on them anyway).
 */
export async function discoverRepoRoots(
  model: ComposeModel,
  cwd: string,
): Promise<{ roots: string[]; missing: string[] }> {
  const candidates: string[] = [];
  for (const service of Object.values(model.services)) {
    const build = asObject(service.build);
    if (typeof build?.context === "string" && !isRemoteContext(build.context)) {
      candidates.push(build.context);
    }
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      if (bind?.type === "bind" && typeof bind.source === "string") {
        candidates.push(bind.source);
      }
    }
  }

  const roots: string[] = [];
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const candidate of candidates) {
    let stat;
    try {
      stat = statSync(candidate);
    } catch {
      missing.push(candidate);
      continue;
    }
    const root = await repoRootOf(stat.isDirectory() ? candidate : path.dirname(candidate));
    if (root === null) continue;
    const key = process.platform === "win32" ? root.toLowerCase() : root;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(root);
    }
  }
  if (roots.length === 0) {
    const root = await repoRootOf(cwd);
    if (root !== null) roots.push(root);
  }
  return { roots, missing };
}

/**
 * The repo's default branch: origin/HEAD, then a local main/master/develop, then the
 * checked-out branch, then "main". Never a hardcoded guess when Git can answer.
 */
export async function detectDefaultBranch(root: string): Promise<string> {
  const head = await hostGitOrNull(
    root,
    "symbolic-ref",
    "--short",
    "--quiet",
    "refs/remotes/origin/HEAD",
  );
  if (head !== null && head.startsWith("origin/") && head.length > "origin/".length) {
    return head.slice("origin/".length);
  }
  for (const name of ["main", "master", "develop"]) {
    const found = await hostGitOrNull(
      root,
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${name}`,
    );
    if (found !== null) return name;
  }
  const current = await hostGitOrNull(root, "branch", "--show-current");
  return current === null || current === "" ? "main" : current;
}

// a port that follows a host-facing address, inside an .env value
const HOST_PORT_VALUE = /(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal):(\d+)/g;

// env_file entries of every service, as absolute paths (docker compose config resolves them)
function modelEnvFiles(model: ComposeModel): string[] {
  const files: string[] = [];
  for (const service of Object.values(model.services)) {
    const envFile = service.env_file;
    const entries = Array.isArray(envFile) ? envFile : envFile === undefined ? [] : [envFile];
    for (const entry of entries) {
      const file = typeof entry === "string" ? entry : asObject(entry)?.path;
      if (typeof file === "string") files.push(file);
    }
  }
  return files;
}

/**
 * Keys that `environment` entries interpolate (`${KEY}` / `$KEY`) in the unresolved model:
 * the resolved model inlines them from the main checkout, so 'env.set' cannot reach them.
 */
export function interpolatedEnvKeys(model: ComposeModel): Set<string> {
  const keys = new Set<string>();
  for (const service of Object.values(model.services)) {
    const env = service.environment;
    const values = Array.isArray(env)
      ? env.filter((v): v is string => typeof v === "string").map((v) => v.split("=")[1] ?? "")
      : Object.values(asObject(env) ?? {}).map((v) => String(v));
    for (const value of values) {
      for (const match of value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g)) {
        keys.add(match[1] as string);
      }
    }
  }
  return keys;
}

/** `abs` as a `/`-separated path inside `root`, or null when it lies outside. */
function insideRepoRel(root: string, abs: string): string | null {
  const rel = path.relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join("/");
}

/**
 * True when `rel` exists under `root` and Git does not track it: a clone will not have it,
 * so it belongs to env.copy. Tracked files ship with the clone and are skipped.
 */
async function needsCopy(root: string, rel: string): Promise<boolean> {
  const abs = path.join(root, rel);
  if (!existsSync(abs) || !statSync(abs).isFile()) return false;
  return (await hostGitOrNull(root, "ls-files", "--error-unmatch", "--", rel)) === null;
}

/** KEY → last `KEY=` (or `export KEY=`) value of a dotenv file, quotes stripped; dotenv last-wins. */
function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = (match[2] ?? "").trim();
    const quote = value[0];
    if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) {
      value = value.slice(1, -1);
    }
    values.set(match[1] as string, value);
  }
  return values;
}

// a credential is `user:pass@` or a credential-looking query parameter (?token=, &api_key=)
const CREDENTIAL_VALUE =
  /@|[?&][a-z0-9_-]*(?:token|secret|password|passwd|pwd|key|auth|credential|session)[a-z0-9_-]*=/i;

interface EnvPlan {
  copy: string[];
  set: Record<string, string>;
  manual: {
    key: string;
    ports: number[];
    reason: "secret" | "tracked" | "conflict" | "inlined";
    files: string[];
  }[];
}

/**
 * Untracked env files for `env.copy` (`.env` at the root plus the `env_file`s the compose
 * model points into the repo) and `env.set` templates for the values that name a published
 * port behind a host address. A value holding credentials (`user:pass@`) is never written
 * into slots.yaml: it goes to `manual` so the file can carry a comment instead.
 */
/**
 * Env discovery for one repo. `env.copy` lists the untracked files a clone is missing.
 * `env.set` templates every published-port value behind a host address — but `up` applies
 * `set` by rewriting the repo-root `.env` plus the `copy` files, so a key is demoted to
 * `manual` (commented, never written) when that rewrite cannot reach it safely: the value
 * looks secret, every file holding it is tracked by Git (a rewrite would dirty the clone
 * and block `down`), the root `.env` itself is tracked (any `set` dirties it), or files
 * disagree on the key and one shared value would misroute them.
 */
async function discoverEnv(
  root: string,
  published: ReadonlySet<number>,
  composeDir: string,
  envFiles: string[],
  inlinedKeys: ReadonlySet<string>,
): Promise<EnvPlan> {
  const copy: string[] = [];
  // `inlined` marks files a service `env_file` inlines into the container environment
  // when 'compose config' runs — 'env.set' rewrites files but cannot reach those values
  const found: { rel: string; tracked: boolean; inlined: boolean }[] = [];
  const add = async (abs: string, inlined = false): Promise<void> => {
    // keep the in-repo spelling for the copy name (a bind mounts `.env`, not the target
    // its symlink points at); the canonical path only validates the target stays inside
    const spelled = insideRepoRel(root, abs);
    const real = insideRepoRel(root, canon(abs));
    if (real === null) return;
    const rel = spelled ?? real;
    const existing = found.find((file) => file.rel === rel);
    if (existing) {
      existing.inlined ||= inlined;
      return;
    }
    const file = path.join(root, rel);
    if (!existsSync(file) || !statSync(file).isFile()) return;
    const tracked = !(await needsCopy(root, rel));
    found.push({ rel, tracked, inlined });
    if (!tracked) copy.push(rel);
  };
  await add(path.join(root, ".env"));
  // the project `.env` sits next to the compose file, which can live in a repo subfolder
  await add(path.join(composeDir, ".env"));
  for (const abs of envFiles) await add(abs, true);

  const keyPorts = new Map<string, Set<number>>();
  const owners = new Map<
    string,
    { rel: string; value: string; tracked: boolean; inlined: boolean }[]
  >();
  for (const { rel, tracked, inlined } of found) {
    const text = await readFile(path.join(root, rel), "utf8");
    for (const { key, port } of findPortReferences(text, published, new Set())) {
      const ports = keyPorts.get(key) ?? new Set<number>();
      ports.add(port);
      keyPorts.set(key, ports);
    }
    for (const [key, value] of parseEnvFile(text)) {
      const list = owners.get(key) ?? [];
      list.push({ rel, value, tracked, inlined });
      owners.set(key, list);
    }
  }

  // `up` rewrites every `set` key into the root `.env`; a tracked one goes dirty on the
  // first `up` of every slot and `down` refuses it without --force
  const rootEnvTracked = found.some((file) => file.rel === ".env" && file.tracked);

  const set: Record<string, string> = {};
  const manual: EnvPlan["manual"] = [];
  for (const [key, ports] of keyPorts) {
    const sources = owners.get(key) ?? [];
    const files = sources.map((source) => source.rel);
    const values = new Set(sources.map((source) => source.value));
    const reason =
      rootEnvTracked || sources.every((source) => source.tracked)
        ? ("tracked" as const)
        : inlinedKeys.has(key) || sources.some((source) => source.inlined)
          ? ("inlined" as const)
          : values.size > 1
            ? ("conflict" as const)
            : CREDENTIAL_VALUE.test(sources[0]?.value ?? "")
              ? ("secret" as const)
              : null;
    if (reason !== null) {
      manual.push({ key, ports: [...ports], reason, files });
      continue;
    }
    const value = sources[0]?.value;
    if (value === undefined) continue;
    set[key] = value.replace(HOST_PORT_VALUE, (match, host: string, port: string) =>
      ports.has(Number(port)) ? `${host}:{port:${port}}` : match,
    );
  }
  return { copy, set, manual };
}

/** The smallest candidate step that lets slots 0..maxSlots publish without colliding. */
export function choosePortStep(model: ComposeModel, maxSlots = DEFAULT_MAX_SLOTS): number {
  let last: ComposeError | null = null;
  for (const step of PORT_STEP_CANDIDATES) {
    try {
      validatePorts(model, { maxSlots, portStep: step });
      return step;
    } catch (error) {
      if (!(error instanceof ComposeError)) throw error;
      last = error;
    }
  }
  throw new SlotsError(
    `could not find a working portStep (tried ${PORT_STEP_CANDIDATES.join(", ")}): ` +
      `${last?.message}; lower maxSlots or change the published ports`,
  );
}

/**
 * Everything `slots init` knows about the project: repo roots, branches, env files,
 * a working portStep and the warnings worth printing. Pure logic over the resolved model;
 * Git and the filesystem are the only side effects (read-only).
 */
export async function planInit(options: {
  model: ComposeModel;
  composeFile: string;
  configFile: string;
  cwd: string;
  /** Service env_file paths; the resolved model inlines them, so they come from a
   * `--no-env-resolution` config run. */
  envFiles?: string[];
  /** Keys `environment` entries interpolate (`${KEY}`), per the unresolved model. */
  inlinedKeys?: ReadonlySet<string>;
}): Promise<InitPlan> {
  const { composeFile, configFile } = options;
  const model = canonicalizeModel(options.model);
  const cwd = canon(options.cwd);
  const composeAbs = canon(composeFile);
  const configDir = canon(path.dirname(configFile));
  const relative = (p: string): string => {
    const rel = path.relative(configDir, p);
    // another drive on Windows: keep the absolute path, with '/' separators
    if (path.isAbsolute(rel)) return rel.split(path.sep).join("/");
    const slashed = rel.split(path.sep).join("/");
    return slashed === "" ? "." : slashed.startsWith(".") ? slashed : `./${slashed}`;
  };

  const { roots, missing } = await discoverRepoRoots(model, cwd);
  if (roots.length === 0) {
    throw new SlotsError(
      `no Git checkout found: none of the build contexts or bind mounts of ` +
        `${path.basename(composeFile)} is inside a Git repository, and ${cwd} is not one ` +
        "either; 'slots init' needs at least one repository to clone",
    );
  }

  const warnings = missing.map((source) => {
    // a sibling template (`.env` ships as `.env.example`) names the usual fix
    const template = [".example", ".sample", ".template"]
      .map((suffix) => source + suffix)
      .find((candidate) => existsSync(candidate));
    const hint = template === undefined ? "" : `; ${path.basename(template)} exists — copy it`;
    return (
      `${source} does not exist (a build context or bind mount source); ` +
      `'slots up' fails on missing paths${hint}`
    );
  });
  // `up` rewrites contexts and binds by the spelling the resolved model reports, while
  // discovery compares canonical paths: a link or 8.3 spelling looks isolated to `init`
  // but keeps pointing at the main checkout in every slot
  for (const service of Object.values(options.model.services)) {
    const aliased: string[] = [];
    const build = asObject(service.build);
    if (typeof build?.context === "string" && !isRemoteContext(build.context)) {
      aliased.push(build.context);
    }
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      if (bind?.type === "bind" && typeof bind.source === "string") {
        aliased.push(bind.source);
      }
    }
    for (const source of aliased) {
      const real = canon(source);
      if (real !== source) {
        warnings.push(
          `${source} resolves to ${real} through a link or short name; 'slots up' rewrites ` +
            "mounts by path spelling, so slot containers would share the main checkout — " +
            "point the compose file at the real path",
        );
      }
    }
  }
  const shared = findSharedResources(model, roots);
  warnings.push(...shared.warnings);
  for (const error of shared.errors) {
    warnings.push(`'slots up' will refuse this stack until it is fixed: ${error}`);
  }
  for (const [name, service] of Object.entries(model.services)) {
    const profiles = Array.isArray(service.profiles)
      ? service.profiles.filter((p): p is string => typeof p === "string")
      : [];
    if (profiles.length > 0) {
      warnings.push(
        `service '${name}' only runs under Compose profile(s) ${profiles.join(", ")}; ` +
          "'slots up' does not start profile-gated services",
      );
    }
  }

  const ports = publishedPorts(model);
  const published = new Set(ports.map((port) => port.port));
  const usedNames = new Set<string>();
  const repos: InitRepo[] = [];
  const manualSet: InitPlan["manualSet"] = [];
  for (const root of roots) {
    const base = sanitizeName(path.basename(root));
    let name = base;
    for (let i = 2; usedNames.has(name); i++) name = `${base}-${i}`;
    usedNames.add(name);
    const env = await discoverEnv(
      root,
      published,
      path.dirname(composeAbs),
      options.envFiles ?? [],
      options.inlinedKeys ?? new Set(),
    );
    repos.push({
      name,
      root,
      path: relative(root),
      branchFrom: await detectDefaultBranch(root),
      envCopy: env.copy,
      envSet: env.set,
    });
    manualSet.push(...env.manual.map((m) => ({ repo: name, ...m })));
  }

  const portStep = choosePortStep(model);
  if (portStep !== PORT_STEP_CANDIDATES[0]) {
    warnings.push(
      `portStep ${PORT_STEP_CANDIDATES[0]} collides with the ports of this compose file; ` +
        `wrote portStep ${portStep}`,
    );
  }

  return {
    name: sanitizeName(
      typeof model.name === "string" && model.name !== ""
        ? model.name
        : path.basename(path.dirname(composeFile)),
    ),
    compose: relative(composeAbs),
    portStep,
    repos,
    ports,
    manualSet,
    warnings,
  };
}

/** The commented slots.yaml. Strings go through JSON quoting, which YAML accepts. */
export function renderSlotsYaml(plan: InitPlan): string {
  const q = (value: string): string => JSON.stringify(value);
  const lines: string[] = [
    "# Generated by `slots init`. Docs: https://github.com/juanmespina/slots",
    `name: ${q(plan.name)} # Compose project prefix; slot N is ${plan.name}-slotN`,
    `compose: ${q(plan.compose)}`,
    `maxSlots: ${DEFAULT_MAX_SLOTS} # highest slot number`,
    `portStep: ${plan.portStep} # slot N publishes each host port + N * portStep`,
    "# slotsDir: ~/.slots # clones and generated files; keep it outside synced folders",
    "# Optional keys: hooks.onUp/onDown, services.<name>.wait/memory, volumes.copy, memory",
    "repos:",
  ];
  for (const repo of plan.repos) {
    lines.push(
      `  - name: ${q(repo.name)}`,
      `    path: ${q(repo.path)} # main checkout; only read`,
      `    branchFrom: ${q(repo.branchFrom)} # start point when the slot branch does not exist`,
    );
    const envEntries: string[] = [];
    if (repo.envCopy.length > 0) {
      envEntries.push(
        `      copy: [${repo.envCopy.map(q).join(", ")}] # untracked files copied into the clone when missing`,
      );
    }
    const entries = Object.entries(repo.envSet);
    if (entries.length > 0) {
      envEntries.push("      set: # KEY=value lines written into <repo>/.env on every 'up'");
      for (const [key, value] of entries) envEntries.push(`        ${q(key)}: ${q(value)}`);
    }
    const envComments: string[] = [];
    for (const manual of plan.manualSet.filter((m) => m.repo === repo.name)) {
      const ports = manual.ports.join(", ");
      if (manual.reason === "secret") {
        envComments.push(
          `# ${manual.key} referenced localhost:${ports} but may hold a secret,`,
          `# so the value was not copied. Set it yourself, e.g.:`,
          `#   ${q(manual.key)}: ${q(`postgres://user:pass@localhost:{port:${manual.ports[0]}}/db`)}`,
        );
      } else if (manual.reason === "tracked") {
        envComments.push(
          `# ${manual.key} holds localhost:${ports} in ${manual.files.join(", ")}, which the`,
          `# clone already ships; 'env.set' is not generated for tracked files (rewriting`,
          `# them would dirty every slot). Update the file for each slot yourself.`,
        );
      } else if (manual.reason === "inlined") {
        envComments.push(
          `# ${manual.key} reaches the container inlined from ${manual.files.join(", ")} when`,
          `# 'compose config' runs, before 'env.set' can rewrite it. To shift its port, mount`,
          `# the file for the app to read or set the value per slot.`,
        );
      } else {
        envComments.push(
          `# ${manual.key} is defined differently across ${manual.files.join(", ")};`,
          `# one 'env.set' value would misroute them. Set it yourself.`,
        );
      }
    }
    if (envEntries.length > 0) {
      // an 'env:' with only comments parses as null and loadConfig rejects it
      lines.push("    env:", ...envEntries, ...envComments.map((c) => `      ${c}`));
    } else {
      lines.push(...envComments.map((c) => `    ${c}`));
    }
  }
  return lines.join("\n") + "\n";
}

function printPlan(plan: InitPlan, configFile: string, nextArgs: string): void {
  console.log(`Wrote ${configFile}`);
  console.log("repos:");
  for (const repo of plan.repos) {
    console.log(`  ${repo.name}: ${repo.path} (branchFrom: ${repo.branchFrom})`);
  }
  if (plan.ports.length > 0) {
    console.log("published ports:");
    for (const port of plan.ports) {
      console.log(
        `  ${port.service}: http://${port.hostIp ?? "localhost"}:${port.port} ` +
          `(slot 1: ${port.port + plan.portStep})`,
      );
    }
  }
  for (const warning of plan.warnings) console.warn(`warning: ${warning}`);
  for (const manual of plan.manualSet) {
    const where = `[${manual.repo}] ${manual.key} (${manual.files.join(", ")})`;
    const ports = manual.ports.join(", ");
    if (manual.reason === "secret") {
      console.warn(
        `warning: ${where} holds localhost:${ports} but may contain a secret; ` +
          "the file comments how to set it",
      );
    } else if (manual.reason === "tracked") {
      console.warn(
        `warning: ${where} holds localhost:${ports} but the file is tracked; ` +
          "update it per slot yourself",
      );
    } else if (manual.reason === "inlined") {
      console.warn(
        `warning: ${where} holds localhost:${ports} but the container gets it inlined ` +
          "before 'env.set' can rewrite it; set it per slot yourself",
      );
    } else {
      console.warn(`warning: ${where} is defined differently across files; set it manually`);
    }
  }
  console.log("\nNext:");
  console.log(`  slots up 1${nextArgs} --branch <branch>`);
  console.log("Tell your coding agent (add to AGENTS.md or CLAUDE.md of each repo):");
  console.log(`  ${AGENTS_SNIPPET}`);
}

/**
 * Writes the slots.yaml for `plan`'s inputs and prints the summary. Split from `init` so
 * tests can run the whole file-writing flow with an injected compose model, no Docker.
 */
export async function initRun(options: {
  model: ComposeModel;
  composeFile: string;
  configFile: string;
  cwd: string;
  /** Service env_file paths from a `--no-env-resolution` config run. */
  envFiles?: string[];
  /** Keys `environment` entries interpolate (`${KEY}`), per the unresolved model. */
  inlinedKeys?: ReadonlySet<string>;
  /** Extra warnings merged into the plan before it is printed. */
  extraWarnings?: string[];
  force?: boolean | undefined;
}): Promise<InitPlan> {
  const { configFile } = options;
  if (canon(configFile) === canon(options.composeFile)) {
    throw new SlotsError(
      `${configFile} is also the compose file; 'slots init' cannot write over its own input`,
    );
  }
  if (!options.force && existsSync(configFile)) {
    throw new SlotsError(`${configFile} already exists; pass --force to overwrite it`);
  }
  const plan = await planInit(options);
  plan.warnings.push(...(options.extraWarnings ?? []));
  await mkdir(path.dirname(configFile), { recursive: true });
  try {
    const handle = await open(configFile, options.force ? "w" : "wx");
    try {
      await handle.writeFile(renderSlotsYaml(plan));
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new SlotsError(`${configFile} already exists; pass --force to overwrite it`);
    }
    throw error;
  }
  const configRel = path.relative(canon(options.cwd), canon(configFile));
  const nextArgs =
    configRel === "slots.yaml" ? "" : ` --config "${configRel.split(path.sep).join("/")}"`;
  printPlan(plan, configFile, nextArgs);
  return plan;
}

/** `slots init`: find the compose file, resolve it with Docker and write a slots.yaml. */
export async function init(options: InitOptions = {}): Promise<void> {
  const cwd = options.cwd ?? process.cwd();
  const composeFile = resolveComposeFile(cwd, options.compose);
  const configFile = path.resolve(cwd, options.config ?? "slots.yaml");
  if (!options.force && existsSync(configFile)) {
    throw new SlotsError(`${configFile} already exists; pass --force to overwrite it`);
  }
  await ensurePrerequisites();
  let model: ComposeModel;
  try {
    model = await composeModel(composeFile);
  } catch (error) {
    if (error instanceof ProcessError) {
      throw new SlotsError(
        `could not resolve ${composeFile}:\n${error.stderr.trim()}\n` +
          "A missing variable usually comes from a .env file next to the compose file; " +
          "create it (or export the variable) and run 'slots init' again.",
      );
    }
    throw error;
  }
  // the resolved model inlines env_file into `environment`; the paths need a second,
  // unresolved run. Compose < 2.35 lacks the flag — degrade to a warning, not a failure.
  let envFiles: string[] = [];
  let inlinedKeys: Set<string> = new Set();
  const extraWarnings: string[] = [];
  try {
    const unresolved = await composeModelUnresolved(composeFile);
    envFiles = modelEnvFiles(unresolved);
    inlinedKeys = interpolatedEnvKeys(unresolved);
  } catch (error) {
    const stderr = error instanceof ProcessError ? error.stderr : String(error);
    if (!/no-env-resolution|unknown (shorthand )?flag/i.test(stderr)) throw error;
    extraWarnings.push(
      "service env files were not discovered: 'compose config --no-env-resolution' needs " +
        "Docker Compose >= 2.35 — update Compose or list env files in 'env.copy' yourself",
    );
  }
  await initRun({
    model,
    composeFile,
    configFile,
    cwd,
    envFiles,
    inlinedKeys,
    extraWarnings,
    force: options.force,
  });
}
