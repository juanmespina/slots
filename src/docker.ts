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

export async function mainComposeModel(config: Config): Promise<ComposeModel> {
  const out = await capture(
    "docker",
    ["compose", "-f", config.composeFile, "config", "--format", "json"],
    { cwd: path.dirname(config.composeFile) },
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

export async function serviceStates(project: string): Promise<Map<string, string>> {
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
