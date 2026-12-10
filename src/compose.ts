import path from "node:path";
import { shiftValuePorts, shiftablePortReferences, valuePortReferences } from "./env.ts";

type Json = Record<string, unknown>;

export interface ComposeModel extends Json {
  name?: string;
  services: Record<string, Json>;
  volumes?: Record<string, Json | null>;
  networks?: Record<string, Json | null>;
  secrets?: Record<string, Json | null>;
  configs?: Record<string, Json | null>;
}

export interface SlotRepo {
  name: string;
  /** Path of the main checkout, exactly as `docker compose config` prints it. */
  sourcePath: string;
  /** Path of this slot's clone, or of the worktree the slot uses directly. */
  slotPath: string;
  /** True when `slotPath/.git` exists; only then do bind mounts of the repo get a read-only `.git`. */
  hasGit?: boolean;
  /**
   * Values for the `environment` of every service that builds from or bind-mounts a path
   * inside this repo. Set for worktree repos, where slots never writes a `.env` file.
   */
  environment?: Record<string, string>;
}

export interface SlotComposeOptions {
  projectName: string;
  slot: number;
  maxSlots: number;
  portStep: number;
  repos: SlotRepo[];
  /** Memory cap for every service (docker size like "2g"); per-service values win. */
  memory?: string | undefined;
  serviceMemory?: Record<string, string>;
  /**
   * Environment values set on a service after its repo environment, already template-
   * rendered for this slot (`slots.yaml` `services.<name>.env`).
   */
  serviceEnvironment?: Record<string, Record<string, string>>;
  /**
   * Move host-facing port references in service environment by the slot offset (the
   * `rewriteComposePorts` opt-in; off by default because it edits declared values).
   */
  rewriteEnvPorts?: boolean;
  /**
   * The services whose published ports environment rewriting may move (default: all).
   * A service that is not started this `up` keeps its env pointing at the unshifted
   * port, where the main stack's container still listens.
   */
  rewritePortServices?: ReadonlySet<string> | undefined;
}

export class ComposeError extends Error {
  override name = "ComposeError";
}

const MAX_PORT = 65535;

// `docker compose config` prints host paths, so the path flavor comes from the
// input and not from the OS running this code (CI runs Linux on Windows fixtures).
function flavorOf(p: string): typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") ? path.win32 : path.posix;
}

function isAbsolute(p: string): boolean {
  return path.posix.isAbsolute(p) || path.win32.isAbsolute(p);
}

function comparable(p: string, flavor: typeof path.posix): string {
  const normalized = flavor.normalize(p);
  const trimmed = normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized;
  return flavor === path.win32 ? trimmed.toLowerCase() : trimmed;
}

/** Returns the path segments below `parent`, or null when `child` is not inside it. */
function relativeInside(parent: string, child: string): string[] | null {
  const flavor = flavorOf(parent);
  if (flavorOf(child) !== flavor) return null;
  const parentKey = comparable(parent, flavor);
  const childKey = comparable(child, flavor);
  if (childKey === parentKey) return [];
  // a parent that already ends in a separator ("/", "C:\") must not get a second one
  const prefix = parentKey.endsWith(flavor.sep) ? parentKey : parentKey + flavor.sep;
  if (!childKey.startsWith(prefix)) return null;
  const rest = flavor.normalize(child).slice(prefix.length);
  return rest.split(/[\\/]+/).filter(Boolean);
}

function findRepo(p: string, repos: SlotRepo[]): { repo: SlotRepo; rest: string[] } | null {
  if (!isAbsolute(p)) return null;
  let best: { repo: SlotRepo; rest: string[] } | null = null;
  for (const repo of repos) {
    const rest = relativeInside(repo.sourcePath, p);
    if (rest && (!best || repo.sourcePath.length > best.repo.sourcePath.length)) {
      best = { repo, rest };
    }
  }
  return best;
}

function mapPath(p: string, repos: SlotRepo[]): string {
  const best = findRepo(p, repos);
  if (!best) return p;
  return flavorOf(best.repo.slotPath).join(best.repo.slotPath, ...best.rest);
}

export function asObject(value: unknown): Json | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function mapEnvFile(value: unknown, repos: SlotRepo[]): unknown {
  if (typeof value === "string") return mapPath(value, repos);
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (typeof entry === "string") return mapPath(entry, repos);
    const object = asObject(entry);
    return object && typeof object.path === "string"
      ? { ...object, path: mapPath(object.path, repos) }
      : entry;
  });
}

// a URL or git reference is not a host path: nothing to rewrite
export const isRemoteContext = (context: string) =>
  /^[A-Za-z][A-Za-z0-9+.-]*:[/][/]/.test(context) || context.startsWith("git@");

function mapBuild(service: Json, repos: SlotRepo[]): void {
  const build = asObject(service.build);
  if (!build) return;
  const originalContext = typeof build.context === "string" ? build.context : null;
  if (originalContext && isRemoteContext(originalContext)) return;

  if (typeof build.dockerfile === "string" && originalContext) {
    const absolute = isAbsolute(build.dockerfile)
      ? build.dockerfile
      : flavorOf(originalContext).resolve(originalContext, build.dockerfile);
    build.dockerfile = mapPath(absolute, repos);
  }
  if (originalContext) build.context = mapPath(originalContext, repos);
  // compose watch resolves '<context>/<dockerfile>.dockerignore' and only works with a
  // relative dockerfile; absolute paths make it concatenate two host paths
  if (
    typeof build.dockerfile === "string" &&
    typeof build.context === "string" &&
    isAbsolute(build.context) &&
    isAbsolute(build.dockerfile) &&
    flavorOf(build.context) === flavorOf(build.dockerfile)
  ) {
    build.dockerfile = flavorOf(build.context).relative(build.context, build.dockerfile);
  }

  const extra = asObject(build.additional_contexts);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value === "string") extra[key] = mapPath(value, repos);
    }
  }
}

// A container that could write `.git` could make host git run commands (config, hooks, a
// worktree's `.git` file pointing elsewhere), so it gets `.git` read-only on top of the mount.
function readOnlyGitMounts(bind: Json, repos: SlotRepo[]): Json[] {
  const { source, target } = bind;
  if (typeof source !== "string" || typeof target !== "string") return [];
  const extra: Json[] = [];
  for (const repo of repos) {
    if (!repo.hasGit) continue;
    const inside = relativeInside(repo.slotPath, source);
    // .git casing matters on a case-insensitive filesystem: C:\repo\.GIT is the same folder
    const isGit =
      inside?.[0] !== undefined &&
      (flavorOf(repo.slotPath) === path.win32
        ? inside[0].toLowerCase() === ".git"
        : inside[0] === ".git");
    if (isGit) {
      bind.read_only = true;
      continue;
    }
    // the mount shows the repo root (source is the root or a parent of it); a subfolder does not
    const below = inside
      ? inside.length === 0
        ? []
        : null
      : relativeInside(source, repo.slotPath);
    if (!below) continue;
    extra.push({
      type: "bind",
      source: flavorOf(repo.slotPath).join(repo.slotPath, ".git"),
      target: path.posix.join(target, ...below, ".git"),
      read_only: true,
    });
  }
  return extra;
}

function mapVolumes(service: Json, repos: SlotRepo[]): void {
  if (!Array.isArray(service.volumes)) return;
  const targets = new Set(
    service.volumes.map((volume) => asObject(volume)?.target).filter((t) => typeof t === "string"),
  );
  const extra: Json[] = [];
  for (const volume of service.volumes) {
    const object = asObject(volume);
    if (object?.type === "bind" && typeof object.source === "string") {
      object.source = mapPath(object.source, repos);
      // skip an overlay the service already declares at the same container path
      for (const mount of readOnlyGitMounts(object, repos)) {
        if (!targets.has(mount.target as string)) extra.push(mount);
      }
    }
  }
  service.volumes.push(...extra);
}

function mapWatch(service: Json, repos: SlotRepo[]): void {
  const watch = asObject(service.develop)?.watch;
  if (!Array.isArray(watch)) return;
  for (const rule of watch) {
    const object = asObject(rule);
    if (object && typeof object.path === "string") object.path = mapPath(object.path, repos);
  }
}

/** The repos whose code a service builds from or bind-mounts (main-checkout paths). */
export function serviceRepos(service: Json, repos: SlotRepo[]): SlotRepo[] {
  const build = asObject(service.build);
  const paths = [typeof build?.context === "string" ? build.context : null];
  for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
    const object = asObject(volume);
    if (object?.type === "bind")
      paths.push(typeof object.source === "string" ? object.source : null);
  }
  const used = new Set(paths.flatMap((p) => (p === null ? [] : [findRepo(p, repos)?.repo])));
  return [...used].filter((repo): repo is SlotRepo => repo !== undefined);
}

// environment may be a mapping or a list of KEY=value entries; keep the existing form.
// `$` becomes `$$`: the resolved model round-trips through `docker compose config`,
// which escapes it the same way, but these values are merged after that call — a
// literal `$` (a bcrypt `$2b$12$…` hash) would be re-interpolated as a variable
// reference when Compose loads the generated file.
function mergeEnvironment(service: Json, values: Record<string, string>): void {
  const escaped = Object.fromEntries(
    // "$$" in a replacement string is the escape for a literal "$" — a function
    // replacer returns the doubled sign verbatim instead
    Object.entries(values).map(([key, value]) => [key, value.replaceAll("$", () => "$$")]),
  );
  if (Object.keys(escaped).length === 0) return;
  if (Array.isArray(service.environment)) {
    const keys = new Set(Object.keys(escaped));
    service.environment = [
      ...(service.environment as unknown[]).filter(
        (entry) => !keys.has(String(entry).split("=")[0] ?? ""),
      ),
      ...Object.entries(escaped).map(([key, value]) => `${key}=${value}`),
    ];
  } else {
    service.environment = { ...asObject(service.environment), ...escaped };
  }
}

// runs on the unmapped service: a worktree repo's values go to the services that use its code
function addRepoEnvironment(service: Json, repos: SlotRepo[]): void {
  for (const repo of serviceRepos(service, repos)) {
    mergeEnvironment(service, repo.environment ?? {});
  }
}

// moves host-facing port references that name a port the slot shifts; a bare KEY entry
// (value taken from the shell) has no literal to rewrite, and keys in `skip` are left
// alone — an explicit env.set / services.<name>.env value is authoritative (it may pin
// the base port on purpose, e.g. for `slots focus`)
function shiftEnvironment(
  service: Json,
  ports: ReadonlySet<number>,
  offset: number,
  skip: ReadonlySet<string> = new Set(),
): void {
  const env = service.environment;
  if (Array.isArray(env)) {
    service.environment = env.map((entry) => {
      if (typeof entry !== "string") return entry;
      const separator = entry.indexOf("=");
      if (separator === -1 || skip.has(entry.slice(0, separator))) return entry;
      return (
        entry.slice(0, separator + 1) + shiftValuePorts(entry.slice(separator + 1), ports, offset)
      );
    });
    return;
  }
  const object = asObject(env);
  if (!object) return;
  for (const [key, value] of Object.entries(object)) {
    if (!skip.has(key) && typeof value === "string") {
      object[key] = shiftValuePorts(value, ports, offset);
    }
  }
}

/**
 * The keys of a service `environment` (mapping or KEY=value list) whose value puts one of
 * `ports` behind a host-facing address, once per key and port. Keys in `skip` are ignored
 * (an override replaces the value, so it is scanned there instead). With `shiftableOnly`
 * only references shiftValuePorts would move are reported (wildcard listen addresses like
 * `0.0.0.0:3000` are excluded). Key and port only, never values, so callers can print
 * them safely.
 */
export function environmentPortRefs(
  environment: unknown,
  ports: ReadonlySet<number>,
  skip: ReadonlySet<string> = new Set(),
  shiftableOnly = false,
): { key: string; port: number }[] {
  const refs = shiftableOnly ? shiftablePortReferences : valuePortReferences;
  const found = new Map<string, { key: string; port: number }>();
  const scan = (key: string, value: unknown) => {
    if (skip.has(key) || typeof value !== "string") return;
    for (const port of refs(value, ports)) {
      found.set(`${key}:${port}`, { key, port });
    }
  };
  if (Array.isArray(environment)) {
    for (const entry of environment) {
      if (typeof entry !== "string") continue;
      const separator = entry.indexOf("=");
      if (separator !== -1) scan(entry.slice(0, separator), entry.slice(separator + 1));
    }
  } else {
    for (const [key, value] of Object.entries(asObject(environment) ?? {})) scan(key, value);
  }
  return [...found.values()];
}

export interface PublishedPort {
  service: string;
  protocol: string;
  port: number;
  hostIp: string | null;
}

/** A published port of 0 (in any spelling, like "00") asks Docker for an ephemeral host port. */
export function isEphemeralPort(published: unknown): boolean {
  return /^0+$/.test(String(published));
}

export function publishedPorts(model: ComposeModel): PublishedPort[] {
  const found: PublishedPort[] = [];
  for (const [service, definition] of Object.entries(model.services)) {
    if (!Array.isArray(definition.ports)) continue;
    for (const entry of definition.ports) {
      const port = asObject(entry);
      const published = port?.published;
      if (published === undefined || published === null || published === "") continue;
      // nothing to shift or collide on
      if (isEphemeralPort(published)) continue;
      if (!/^\d+$/.test(String(published))) {
        throw new ComposeError(
          `service '${service}': unsupported published port '${String(published)}' (port ranges are not supported)`,
        );
      }
      found.push({
        service,
        protocol: typeof port?.protocol === "string" ? port.protocol : "tcp",
        port: Number(published),
        hostIp: typeof port?.host_ip === "string" && port.host_ip !== "" ? port.host_ip : null,
      });
    }
  }
  return found;
}

/**
 * Throws when any host port is out of range or used twice across the main
 * stack (slot 0) and slots 1..maxSlots.
 */
export function validatePorts(
  model: ComposeModel,
  options: Pick<SlotComposeOptions, "maxSlots" | "portStep">,
): void {
  const base = publishedPorts(model);
  const claimed = new Map<string, { hostIp: string | null; owner: string }[]>();
  const claim = (entry: Omit<PublishedPort, "service">, owner: string) => {
    if (entry.port > MAX_PORT) {
      throw new ComposeError(`${owner}: host port ${entry.port} exceeds ${MAX_PORT}`);
    }
    const key = `${entry.protocol}:${entry.port}`;
    const others = claimed.get(key) ?? [];
    // a wildcard bind (no host_ip, 0.0.0.0 or ::) overlaps every address
    const clash = others.find((other) => overlaps(other.hostIp, entry.hostIp));
    if (clash) {
      throw new ComposeError(
        `host port ${entry.port}/${entry.protocol} used by both ${clash.owner} and ${owner}`,
      );
    }
    claimed.set(key, [...others, { hostIp: entry.hostIp, owner }]);
  };

  for (let slot = 0; slot <= options.maxSlots; slot++) {
    for (const { service, protocol, port, hostIp } of base) {
      claim(
        { protocol, port: port + slot * options.portStep, hostIp },
        `slot ${slot} service '${service}'`,
      );
    }
  }
}

const isWildcard = (ip: string | null) => ip === null || ip === "0.0.0.0" || ip === "::";
const overlaps = (a: string | null, b: string | null) => isWildcard(a) || isWildcard(b) || a === b;

function stripSharedNames(
  section: Record<string, Json | null> | undefined,
  kind: "volume" | "network",
): void {
  if (!section) return;
  for (const [key, definition] of Object.entries(section)) {
    if (!definition) continue;
    if (definition.external) {
      throw new ComposeError(
        `external ${kind} '${key}' would be shared between slots and the main stack`,
      );
    }
    delete definition.name;
  }
}

function mapFileSection(section: Record<string, Json | null> | undefined, repos: SlotRepo[]): void {
  if (!section) return;
  for (const definition of Object.values(section)) {
    if (definition && typeof definition.file === "string") {
      definition.file = mapPath(definition.file, repos);
    }
  }
}

/** Pure: turns the resolved compose model of the main stack into the model of slot N. */
export function toSlotCompose(model: ComposeModel, options: SlotComposeOptions): ComposeModel {
  if (options.slot < 1 || options.slot > options.maxSlots) {
    throw new ComposeError(`slot must be between 1 and ${options.maxSlots}`);
  }
  validatePorts(model, options);

  const result = structuredClone(model);
  result.name = options.projectName;
  const offset = options.slot * options.portStep;
  // a compose extension field (compose ignores `x-*`): lets `slots focus` recover the
  // base ports even when slots.yaml's portStep changed since this model was generated
  result["x-slots"] = { slot: options.slot, portStep: options.portStep };
  const basePorts = new Set(
    publishedPorts(model)
      .filter(
        (entry) =>
          options.rewritePortServices === undefined ||
          options.rewritePortServices.has(entry.service),
      )
      .map((entry) => entry.port),
  );

  for (const [name, service] of Object.entries(result.services)) {
    delete service.container_name;
    const memory = options.serviceMemory?.[name] ?? options.memory;
    if (memory !== undefined) {
      const deploy = asObject(service.deploy) ?? {};
      const resources = asObject(deploy.resources) ?? {};
      const limits = asObject(resources.limits) ?? {};
      limits.memory = memory;
      // Compose rejects a mem_limit that differs from deploy.resources.limits.memory
      delete service.mem_limit;
      resources.limits = limits;
      deploy.resources = resources;
      service.deploy = deploy;
    }
    if (Array.isArray(service.ports)) {
      for (const entry of service.ports) {
        const port = asObject(entry);
        const published = port?.published;
        if (
          port &&
          published !== undefined &&
          published !== null &&
          published !== "" &&
          !isEphemeralPort(published)
        ) {
          port.published = String(Number(published) + offset);
        }
      }
    }
    // keys an override owns: rewriting them would fight the explicit value
    const overrideKeys = new Set([
      ...serviceRepos(service, options.repos).flatMap((repo) =>
        Object.keys(repo.environment ?? {}),
      ),
      ...Object.keys(options.serviceEnvironment?.[name] ?? {}),
    ]);
    addRepoEnvironment(service, options.repos);
    mergeEnvironment(service, options.serviceEnvironment?.[name] ?? {});
    if (options.rewriteEnvPorts) shiftEnvironment(service, basePorts, offset, overrideKeys);
    mapBuild(service, options.repos);
    mapVolumes(service, options.repos);
    mapWatch(service, options.repos);
    if ("env_file" in service) service.env_file = mapEnvFile(service.env_file, options.repos);
  }

  stripSharedNames(result.volumes, "volume");
  stripSharedNames(result.networks, "network");
  mapFileSection(result.secrets, options.repos);
  mapFileSection(result.configs, options.repos);

  // only `slots up` restarts a service, because it re-runs the link check on the clones
  for (const service of Object.values(result.services)) service.restart = "no";
  return result;
}

/**
 * Every host path of a finished slot model that lies inside a clone (bind sources, env files,
 * watch paths, build contexts and dockerfiles, secret and config files). Docker follows links
 * in these paths on the host, so the caller checks them before `compose up`.
 */
export function clonePaths(
  model: ComposeModel,
  repos: SlotRepo[],
): { root: string; path: string }[] {
  const candidates: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string") candidates.push(value);
  };

  for (const service of Object.values(model.services)) {
    const build = asObject(service.build);
    if (build) {
      add(build.context);
      if (
        typeof build.dockerfile === "string" &&
        typeof build.context === "string" &&
        isAbsolute(build.context) &&
        !isAbsolute(build.dockerfile)
      ) {
        add(flavorOf(build.context).resolve(build.context, build.dockerfile));
      } else {
        add(build.dockerfile);
      }
      Object.values(asObject(build.additional_contexts) ?? {}).forEach(add);
    }
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const object = asObject(volume);
      if (object?.type === "bind") add(object.source);
    }
    const watch = asObject(service.develop)?.watch;
    for (const rule of Array.isArray(watch) ? watch : []) add(asObject(rule)?.path);
    const envFile = service.env_file;
    for (const entry of Array.isArray(envFile) ? envFile : [envFile]) {
      add(typeof entry === "string" ? entry : asObject(entry)?.path);
    }
  }
  for (const section of [model.secrets, model.configs]) {
    for (const definition of Object.values(section ?? {})) add(definition?.file);
  }

  return candidates.flatMap((candidate) => {
    // deepest slotPath wins: a nested repo path must claim its own candidates
    let best: (typeof repos)[number] | undefined;
    for (const repo of repos) {
      const depth = relativeInside(repo.slotPath, candidate)?.length ?? 0;
      if (depth > 0 && (best === undefined || repo.slotPath.length > best.slotPath.length)) {
        best = repo;
      }
    }
    return best ? [{ root: best.slotPath, path: candidate }] : [];
  });
}

/**
 * Dockerfiles that lie outside their build context (returned folders hold them). Docker's
 * bake builder refuses to read them, so the caller falls back to the classic builder.
 */
export function buildReadAllowances(model: ComposeModel): string[] {
  const dirs = new Set<string>();
  for (const service of Object.values(model.services)) {
    const build = asObject(service.build);
    if (!build) continue;
    const { context, dockerfile } = build;
    if (typeof context !== "string" || typeof dockerfile !== "string") continue;
    if (!isAbsolute(context)) continue;
    const resolved = isAbsolute(dockerfile)
      ? dockerfile
      : flavorOf(context).resolve(context, dockerfile);
    if (relativeInside(context, resolved) === null) {
      dirs.add(flavorOf(resolved).dirname(resolved));
    }
  }
  return [...dirs];
}

/**
 * What in the main model makes slots share state or break port shifting. `errors` stop `up`;
 * `warnings` only get printed. `sourcePaths` are the main checkouts: a bind mount inside one is
 * mapped to the slot's copy, any other host path is shared by every slot.
 * Pinned `name:` on volumes and networks is not reported: `toSlotCompose` removes it.
 */
export function findSharedResources(
  model: ComposeModel,
  sourcePaths: string[],
  only: Set<string> | null = null,
): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const key of ["network_mode", "pid", "ipc"]) {
      if (service[key] === "host") {
        errors.push(`service '${name}': ${key}: host is not isolated between slots`);
      }
    }
    for (const volume of Array.isArray(service.volumes) ? service.volumes : []) {
      const bind = asObject(volume);
      const source = bind?.type === "bind" ? bind.source : null;
      if (
        typeof source === "string" &&
        !sourcePaths.some((sourcePath) => relativeInside(sourcePath, source) !== null)
      ) {
        warnings.push(`service '${name}': bind mount ${source} is shared by every slot`);
      }
    }
  }
  for (const [kind, section] of [
    ["volume", model.volumes],
    ["network", model.networks],
  ] as const) {
    for (const [key, definition] of Object.entries(section ?? {})) {
      if (definition?.external) {
        errors.push(
          `${kind} '${key}' is external: every slot shares it and slots cannot isolate it`,
        );
      }
    }
  }
  return { errors, warnings };
}
