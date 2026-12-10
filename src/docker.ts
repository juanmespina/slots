import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ComposeModel } from "./compose.ts";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { capture } from "./process.ts";

export const BAKE_ENTITLEMENTS_OFF = { ...process.env, BUILDX_BAKE_ENTITLEMENTS_FS: "0" };
export function compose(project: string, composeFile: string, args: string[]): [string, string[]] {
  return ["docker", ["compose", "-p", project, "-f", composeFile, ...args]];
}

export async function composeModel(composeFile: string): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    ["compose", "-f", composeFile, "config", "--format", "json"],
    { cwd: path.dirname(composeFile) },
  );
  return JSON.parse(out) as ComposeModel;
}

export function mainComposeModel(config: Config): Promise<ComposeModel> {
  return composeModel(config.composeFile);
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
// null when `up` never wrote the compose file
export function readSlotModel(composeFile: string, slot: number): ComposeModel | null {
  if (!existsSync(composeFile)) return null;
  try {
    return JSON.parse(readFileSync(composeFile, "utf8")) as ComposeModel;
  } catch {
    throw new SlotsError(`slot ${slot}: compose.json is unreadable, run 'slots up' again`);
  }
}

async function psRows(project: string): Promise<Record<string, unknown>[]> {
  const out = (
    await capture("docker", ["compose", "-p", project, "ps", "--all", "--format", "json"])
  ).trim();
  // compose prints one JSON array or, in newer versions, one object per line
  const lines = out.startsWith("[") ? [out] : out.split("\n").filter(Boolean);
  return lines.flatMap((line) => JSON.parse(line) as unknown) as Record<string, unknown>[];
}

export async function serviceStates(project: string): Promise<Map<string, string>> {
  const rows = (await psRows(project)) as { Service: string; State: string }[];
  return new Map(rows.map((row) => [row.Service, row.State]));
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
