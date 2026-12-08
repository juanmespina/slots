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

const configSchema = z.strictObject({
  name: identifier,
  compose: z.string().min(1).default("./docker-compose.yml"),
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
  // memory overrides the top-level memory limit for that service
  services: z
    .record(
      z.string(),
      z.strictObject({
        wait: z.boolean().default(true),
        memory: memoryLimit,
      }),
    )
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
  composeFile: string;
  maxSlots: number;
  portStep: number;
  slotsDir: string;
  repos: RepoConfig[];
  hooks: { onUp: string[]; onDown: string[] };
  memory?: string | undefined;
  services: Record<string, { wait: boolean; memory?: string | undefined }>;
  volumes: { copy: string[] | true; from?: string };
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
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

  const composeFile = resolveFromConfig(data.compose);
  requireKind(composeFile, "file", "compose");

  return {
    file: absoluteFile,
    name: data.name,
    composeFile,
    maxSlots: data.maxSlots,
    portStep: data.portStep,
    slotsDir: resolveFromConfig(data.slotsDir),
    repos,
    hooks: data.hooks,
    memory: data.memory,
    services: data.services,
    volumes: {
      copy: data.volumes.copy,
      ...(data.volumes.from === undefined ? {} : { from: data.volumes.from }),
    },
  };
}
