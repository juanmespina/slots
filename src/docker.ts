import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { asObject, type ComposeModel } from "./compose.ts";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { capture } from "./process.ts";

export const BAKE_ENTITLEMENTS_OFF = { ...process.env, BUILDX_BAKE_ENTITLEMENTS_FS: "0" };

// profiles and envFiles are top-level Compose flags: they go before the subcommand
export interface ComposeFlags {
  profiles?: readonly string[];
  envFiles?: readonly string[];
}

function flagArgs(flags: ComposeFlags): string[] {
  return [
    ...(flags.profiles ?? []).flatMap((profile) => ["--profile", profile]),
    ...(flags.envFiles ?? []).flatMap((file) => ["--env-file", file]),
  ];
}

export function compose(
  project: string,
  composeFiles: string[],
  args: string[],
  flags: ComposeFlags = {},
): [string, string[]] {
  return [
    "docker",
    [
      "compose",
      "-p",
      project,
      ...composeFiles.flatMap((file) => ["-f", file]),
      ...flagArgs(flags),
      ...args,
    ],
  ];
}

/**
 * Docker Desktop's compose build resolves registry credentials through
 * docker-credential-desktop, which needs the interactive logon session a
 * Windows ssh login does not have: `compose up` dies pulling with "a specified
 * logon session does not exist". `docker pull` talks to the engine instead and
 * works over ssh, so pre-pulling gets the images in.
 */
export function composePullNeedsSshWorkaround(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): boolean {
  return platform === "win32" && env.SSH_CONNECTION !== undefined;
}

/**
 * `docker pull` every `image:` of the services in scope that have no `build:` —
 * a compose up on a Windows ssh session then finds them cached and never hits
 * the credential helper. A failed pull only warns; compose reports its own
 * error for an image it still cannot get.
 */
export async function pullModelImages(
  model: ComposeModel,
  only: ReadonlySet<string> | null,
  pull: (image: string) => Promise<unknown> = (image) => capture("docker", ["pull", image]),
): Promise<void> {
  const images = new Set(
    Object.entries(model.services).flatMap(([name, entry]) => {
      const service = asObject(entry);
      if (service === null || (only !== null && !only.has(name))) return [];
      return service.build === undefined && typeof service.image === "string"
        ? [service.image]
        : [];
    }),
  );
  for (const image of images) {
    await pull(image).catch((error: unknown) => {
      console.warn(`could not pull ${image}: ${(error as Error).message}`);
    });
  }
}

export async function composeModel(composeFile: string): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    ["compose", "-f", composeFile, "config", "--format", "json"],
    { cwd: path.dirname(composeFile) },
  );
  return JSON.parse(out) as ComposeModel;
}

export async function mainComposeModel(config: Config): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    [
      "compose",
      ...config.composeFiles.flatMap((file) => ["-f", file]),
      ...flagArgs(config),
      "config",
      "--format",
      "json",
    ],
    { cwd: path.dirname(config.composeFiles[0] as string) },
  );
  return JSON.parse(out) as ComposeModel;
}

/**
 * The model without environment resolution: variables stay as `${VAR}` but `env_file`
 * entries survive (the resolved model inlines them into `environment` and drops them).
 * Used by `init` to discover env file paths.
 */
export async function composeModelUnresolved(composeFile: string): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    ["compose", "-f", composeFile, "config", "--no-env-resolution", "--format", "json"],
    { cwd: path.dirname(composeFile) },
  );
  return JSON.parse(out) as ComposeModel;
}

// `config --services` honors profiles, so the full declared list needs every declared
// profile enabled. Used only to explain an unknown services.<name> key — the resolved
// model (enabled profiles only) still drives everything else.
export async function declaredComposeServices(config: Config): Promise<Set<string>> {
  const base = [
    "compose",
    ...config.composeFiles.flatMap((file) => ["-f", file]),
    ...flagArgs(config),
  ];
  const cwd = { cwd: path.dirname(config.composeFiles[0] as string) };
  const profiles = (await capture("docker", [...base, "config", "--profiles"], cwd))
    .split("\n")
    .filter(Boolean);
  const services = (
    await capture(
      "docker",
      [...base, ...profiles.flatMap((profile) => ["--profile", profile]), "config", "--services"],
      cwd,
    )
  )
    .split("\n")
    .filter(Boolean);
  return new Set(services);
}
// null when `up` never wrote the compose file
export function readSlotModel(composeFile: string, slot: number): ComposeModel | null {
  if (!existsSync(composeFile)) return null;
  try {
    return JSON.parse(readFileSync(composeFile, "utf8")) as ComposeModel;
  } catch {
    throw new SlotsError(`slot ${slot}: compose.json is unreadable, run 'slots up' again`);
  }
}

async function psRows(
  project: string,
  options?: { timeout?: number },
): Promise<Record<string, unknown>[]> {
  const out = (
    await capture("docker", ["compose", "-p", project, "ps", "--all", "--format", "json"], options)
  ).trim();
  // compose prints one JSON array or, in newer versions, one object per line
  const lines = out.startsWith("[") ? [out] : out.split("\n").filter(Boolean);
  return lines.flatMap((line) => JSON.parse(line) as unknown) as Record<string, unknown>[];
}

export async function serviceStates(
  project: string,
  options?: { timeout?: number },
): Promise<Map<string, string>> {
  const rows = (await psRows(project, options)) as { Service: string; State: string }[];
  return new Map(rows.map((row) => [row.Service, row.State]));
}

/** State plus healthcheck status per service; `health` is undefined when none is set. */
export async function serviceDetails(
  project: string,
): Promise<Map<string, { state: string; health?: string }>> {
  const rows = (await psRows(project)) as { Service: string; State: string; Health?: string }[];
  return new Map(
    rows.map((row) => [
      row.Service,
      { state: row.State, ...(row.Health ? { health: row.Health } : {}) },
    ]),
  );
}

/**
 * The host ports Docker assigned to the running containers of `project`, keyed by
 * service and `protocol/targetPort` (like `tcp/80`). Services without a running
 * container have no entry; a stopped container reports no publishers. Needed for
 * `published: "0"`, where the model cannot name the port Docker picked.
 */
export async function containerPorts(project: string): Promise<Map<string, Map<string, number>>> {
  const rows = (await psRows(project)) as {
    Service: string;
    Publishers?: { TargetPort: number; PublishedPort: number; Protocol?: string }[];
  }[];
  const ports = new Map<string, Map<string, number>>();
  for (const row of rows) {
    for (const pub of row.Publishers ?? []) {
      if (typeof pub.PublishedPort !== "number" || pub.PublishedPort <= 0) continue;
      const service = ports.get(row.Service) ?? new Map<string, number>();
      service.set(`${pub.Protocol ?? "tcp"}/${pub.TargetPort}`, pub.PublishedPort);
      ports.set(row.Service, service);
    }
  }
  return ports;
}
