import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { TemplateContext } from "./env.ts";
import { SlotsError } from "./errors.ts";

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
  // the task name `slots up <task>` gave this slot; also written into the registry
  alias: z.string().min(1).optional(),
  // Postgres services whose snapshot seed completed; a service absent here is
  // (re)seeded on the next `up` with snapshots.seedOnUp, even when it already has a
  // container — that is exactly the state a failed first seed leaves behind
  seededServices: z.array(z.string().min(1)).optional(),
});
export type SlotState = z.infer<typeof stateSchema>;

export function readState(root: string, slot: number): SlotState | null {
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

export function worktreeOf(state: SlotState | null, repo: string): string | undefined {
  const entry = state?.repos[repo];
  return entry && "worktree" in entry ? entry.worktree : undefined;
}

export function paths(config: Config, slot: number, state: SlotState | null) {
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

// `paths` builds one entry per slots.yaml repo; a missing name here means the caller
// looked up a repo the config does not have, which is a bug rather than user error.
export function repoDir(repoDirs: Record<string, string>, name: string): string {
  const dir = repoDirs[name];
  if (dir === undefined) throw new SlotsError(`repo '${name}' is not in slots.yaml`);
  return dir;
}

export const templateContext = (
  config: Config,
  slot: number,
  repoDirs: Record<string, string>,
): TemplateContext => ({ slot, portStep: config.portStep, dirs: repoDirs });

export function assertSlot(config: Config, slot: number): void {
  if (!Number.isInteger(slot) || slot < 1 || slot > config.maxSlots) {
    throw new SlotsError(`slot must be a whole number between 1 and ${config.maxSlots}`, "usage");
  }
}

// The model holds interpolated environment values, so the file must stay private to the
// user. It is renamed into place so a crash never leaves a half-written file. Windows
// ignores the mode; there the folder permissions of the user profile apply.
export async function writePrivateFile(file: string, content: string): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, content, { mode: 0o600 });
  await rename(temporary, file);
}
