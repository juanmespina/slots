import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

const identifier = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "must be lowercase letters, digits, '-' or '_'");

const repoSchema = z.strictObject({
  name: identifier,
  path: z.string().min(1),
  branchFrom: z.string().min(1).default("develop"),
  env: z
    .strictObject({
      copy: z.array(z.string().min(1)).default([]),
      set: z.record(z.string(), z.string()).default({}),
    })
    .prefault({}),
  // only printed by `slots context`, never run
  commands: z.record(z.string(), z.string()).default({}),
});

// a docker size (512m, 2g); the value is not validated further — compose reports bad units
const memoryLimit = z
  .string()
  .regex(/^\d+(\.\d+)?[kmgt]?b?$/i, "memory must look like 512m or 2g")
  .optional();

// a single file or an ordered list, merged by Compose in the order given
const fileOrFiles = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

// The files Compose loads when `compose:` is not set, in preference order: the first
// existing base name plus the first existing override name (verified against
// `docker compose config`: the override need not share the base's family, and within
// the docker-compose.* names `.yml` beats `.yaml` — unlike the compose.* bases).
const COMPOSE_BASE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yml",
  "docker-compose.yaml",
];

const COMPOSE_OVERRIDE_NAMES = [
  "compose.override.yml",
  "compose.override.yaml",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
];

// a duration the compose --wait-timeout flag accepts, in whole units (120s, 2m, 1h);
// 0 disables the timeout, which is exactly the hang this option exists to prevent
const duration = z
  .string()
  .regex(/^[1-9]\d*[smh]$/, "must look like 120s, 5m or 1h")
  .default("120s");

// A remote name names files under <slotsDir>/<name>/tunnels/, so it must stay a plain
// identifier — path separators and `..` would escape that folder, and an all-digit
// name would collide with slot numbers.
export const remoteNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "use letters, digits, '.', '_' or '-'")
  .refine((name) => !/^\d+$/.test(name), "an all-digit name clashes with slot numbers");

// One entry of `remotes:` in slots.yaml or ~/.slots/remotes.json: `host` is anything
// ssh understands (a hostname, user@host or an ~/.ssh/config alias), `path` the remote
// project folder (leading ~ expands on the remote), `bin` the slots binary there.
// A host starting with '-' would parse as an ssh option; it is rejected outright even
// though `--` is passed too, because `ssh host` tolerates no other way to say it.
export const remoteSpecSchema = z.strictObject({
  host: z
    .string()
    .min(1)
    .refine((host) => !host.startsWith("-"), "must not start with '-'"),
  path: z.string().min(1),
  bin: z.string().min(1).optional(),
});

const configSchema = z.strictObject({
  name: identifier,
  compose: fileOrFiles.optional(),
  profiles: z.array(z.string().min(1)).default([]),
  envFile: fileOrFiles.default([]),
  waitTimeout: duration,
  // rewrites host-facing port references in service environment for the slot's ports
  rewriteComposePorts: z.boolean().default(false),
  maxSlots: z.number().int().min(1).max(99).default(3),
  memory: memoryLimit,
  portStep: z.number().int().min(1).default(100),
  slotsDir: z.string().min(1).default("~/.slots"),
  repos: z.array(repoSchema).min(1),
  hooks: z
    .strictObject({
      onUp: z.array(z.string()).default([]),
      onDown: z.array(z.string()).default([]),
    })
    .prefault({}),
  // wait: false skips compose's health wait for a service that stays unhealthy on purpose;
  // memory overrides the top-level memory limit for that service; env sets environment
  // values on that service ({slot}, {port:N} and {dir:repo} templates are rendered)
  services: z
    .record(
      z.string(),
      z.strictObject({
        wait: z.boolean().default(true),
        memory: memoryLimit,
        env: z.record(z.string(), z.string()).default({}),
      }),
    )
    .prefault({}),
  // named SSH remotes that run slots themselves; merged over ~/.slots/remotes.json
  remotes: z.record(remoteNameSchema, remoteSpecSchema).prefault({}),
  // the remote `up` targets when neither --remote nor --local is passed; it is
  // resolved at command time, so it may live in ~/.slots/remotes.json only
  defaultRemote: remoteNameSchema.optional(),
  snapshots: z
    .strictObject({
      source: z.string().min(1).optional(),
      engine: z.literal("postgres").optional(),
      seedOnUp: z.boolean().default(false),
    })
    .refine((value) => (value.source === undefined) === (value.engine === undefined), {
      message: "source and engine must be specified together",
    })
    .prefault({}),
  volumes: z
    .strictObject({
      // true seeds every named volume of the project; a list seeds only those
      copy: z.union([z.literal(true), z.array(z.string().min(1))]).default([]),
      // project whose volumes are copied; defaults to the compose project name
      from: z.string().min(1).optional(),
    })
    .prefault({}),
});

export interface RepoConfig {
  name: string;
  path: string;
  branchFrom: string;
  env: { copy: string[]; set: Record<string, string> };
  commands: Record<string, string>;
}

export interface Config {
  /** Absolute path of the slots.yaml that was loaded. */
  file: string;
  name: string;
  /** Every compose file to merge, in -f order, absolute. */
  composeFiles: string[];
  /** Compose profiles to enable, passed as --profile to every compose call. */
  profiles: string[];
  /** --env-file paths for `compose config`/`up`/`start`, absolute. */
  envFiles: string[];
  /** `waitTimeout` rendered for `compose up --wait-timeout`, in seconds. */
  waitTimeoutSeconds: number;
  rewriteComposePorts: boolean;
  maxSlots: number;
  portStep: number;
  slotsDir: string;
  repos: RepoConfig[];
  hooks: { onUp: string[]; onDown: string[] };
  memory?: string | undefined;
  services: Record<
    string,
    { wait: boolean; memory?: string | undefined; env: Record<string, string> }
  >;
  snapshots?: { source?: string | undefined; engine?: "postgres" | undefined; seedOnUp: boolean };
  volumes: { copy: string[] | true; from?: string };
  remotes: Record<string, RemoteSpec>;
  defaultRemote?: string | undefined;
}

export type RemoteSpec = z.infer<typeof remoteSpecSchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * The stand-in config for remote-only calls from a folder with no slots.yaml:
 * `--remote` commands read only `remotes`, `slotsDir` and `name` (the namespace
 * of tunnel and focus records), so defaults under the fixed "remote" namespace
 * suffice — and every remote-only call sees the same records regardless of cwd.
 */
export function remoteFallbackConfig(home: string = homedir()): Config {
  return {
    file: "",
    name: "remote",
    composeFiles: [],
    profiles: [],
    envFiles: [],
    waitTimeoutSeconds: 120,
    rewriteComposePorts: false,
    maxSlots: 3,
    portStep: 100,
    slotsDir: path.join(home, ".slots"),
    repos: [],
    hooks: { onUp: [], onDown: [] },
    services: {},
    volumes: { copy: [] },
    remotes: {},
  };
}

export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function requireKind(target: string, kind: "file" | "directory", field: string): void {
  let isMatch = false;
  try {
    const stat = statSync(target);
    isMatch = kind === "file" ? stat.isFile() : stat.isDirectory();
  } catch {
    // reported below with the field name
  }
  if (!isMatch) throw new ConfigError(`${field}: ${kind} not found: ${target}`);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.map(String).join(".") || "(root)";
      return `${field}: ${issue.message}`;
    })
    .join("\n");
}

export function loadConfig(file: string, home: string = homedir()): Config {
  const absoluteFile = path.resolve(file);
  let text: string;
  try {
    text = readFileSync(absoluteFile, "utf8");
  } catch (error) {
    // only ENOENT means "not found"; a denied or wrong-kind path should say what it is
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(`config file not found: ${absoluteFile}`);
    }
    throw new ConfigError(`cannot read ${absoluteFile}: ${(error as Error).message}`);
  }

  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new ConfigError(`invalid YAML in ${absoluteFile}: ${(error as Error).message}`);
  }

  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(formatIssues(parsed.error));
  const data = parsed.data;

  const configDir = path.dirname(absoluteFile);
  const resolveFromConfig = (p: string) => path.resolve(configDir, expandHome(p, home));

  const names = new Set<string>();
  const repos = data.repos.map((repo, index) => {
    if (names.has(repo.name)) {
      throw new ConfigError(`repos.${index}.name: duplicate repo name '${repo.name}'`);
    }
    names.add(repo.name);
    const repoPath = resolveFromConfig(repo.path);
    requireKind(repoPath, "directory", `repos.${index}.path`);
    return { ...repo, path: repoPath };
  });

  const asFiles = (value: string | string[]): string[] =>
    (Array.isArray(value) ? value : [value]).map(resolveFromConfig);

  let composeFiles: string[];
  if (data.compose === undefined) {
    // like `docker compose` without -f: the first base name plus its override companions
    const base = COMPOSE_BASE_NAMES.map((name) => path.join(configDir, name)).find((file) =>
      isFile(file),
    );
    if (base === undefined) {
      throw new ConfigError(
        `compose: no compose file found in ${configDir} (looked for ${COMPOSE_BASE_NAMES.join(", ")})`,
      );
    }
    const override = COMPOSE_OVERRIDE_NAMES.map((name) => path.join(configDir, name)).find(isFile);
    composeFiles = override === undefined ? [base] : [base, override];
  } else {
    // an explicit list disables auto-detection, exactly like -f does for Compose
    composeFiles = asFiles(data.compose);
    for (const file of composeFiles) requireKind(file, "file", "compose");
  }

  const envFiles = asFiles(data.envFile);
  for (const file of envFiles) requireKind(file, "file", "envFile");

  const timeoutMatch = /^(\d+)([smh])$/.exec(data.waitTimeout) as RegExpExecArray;
  const unitSeconds = { s: 1, m: 60, h: 3600 }[timeoutMatch[2] as "s" | "m" | "h"];

  return {
    file: absoluteFile,
    name: data.name,
    composeFiles,
    profiles: data.profiles,
    envFiles,
    waitTimeoutSeconds: Number(timeoutMatch[1]) * unitSeconds,
    rewriteComposePorts: data.rewriteComposePorts,
    maxSlots: data.maxSlots,
    portStep: data.portStep,
    slotsDir: resolveFromConfig(data.slotsDir),
    repos,
    hooks: data.hooks,
    memory: data.memory,
    services: data.services,
    snapshots: data.snapshots,
    volumes: {
      copy: data.volumes.copy,
      ...(data.volumes.from === undefined ? {} : { from: data.volumes.from }),
    },
    remotes: data.remotes,
    ...(data.defaultRemote === undefined ? {} : { defaultRemote: data.defaultRemote }),
  };
}
