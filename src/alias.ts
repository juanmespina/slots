// Task aliases: `slots up fix-login` picks the lowest free slot and names it `fix-login`;
// every command that takes a slot number also takes the alias. Aliases live in slot.json
// (field `alias`) and are mirrored into ~/.slots/registry.json by `up`.

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { paths, readState } from "./state.ts";

// a slot number is all digits; an alias is everything else that parses. Widely usable
// characters only, so an alias also works as a branch or folder name fragment.
const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const isSlotNumber = (arg: string): boolean => /^\d+$/.test(arg);

/** Throws unless `arg` is a legal alias: the alias pattern and not all digits. */
export function assertAlias(arg: string): string {
  if (isSlotNumber(arg)) {
    throw new SlotsError(`'${arg}' is a slot number, not an alias`, "usage");
  }
  if (!ALIAS_PATTERN.test(arg)) {
    throw new SlotsError(
      `'${arg}' is not a valid alias (use letters, digits, '.', '_' or '-')`,
      "usage",
    );
  }
  return arg;
}

// A branch name becomes the default task name when `up --branch` is given without one:
// the last path segment, with characters the alias pattern rejects folded to '-'.
export function aliasForBranch(branch: string): string {
  const leaf = branch.split("/").filter(Boolean).at(-1) ?? "";
  const alias = leaf.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "");
  return assertAlias(alias);
}

/** Slot numbers that already have a folder under <slotsDir>/<name>. */
export function usedSlots(config: Config): number[] {
  const base = path.join(config.slotsDir, config.name);
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .sort((a, b) => a - b);
}

/** The lowest free slot number, or an error when every slot 1..maxSlots is taken. */
export function lowestFreeSlot(config: Config): number {
  const used = new Set(usedSlots(config));
  for (let slot = 1; slot <= config.maxSlots; slot++) {
    if (!used.has(slot)) return slot;
  }
  throw new SlotsError(
    `all ${config.maxSlots} slots are taken; run 'slots down <slot>' or raise maxSlots`,
    "usage",
  );
}

/** Alias -> slots for every slot that recorded one in slot.json. */
export function aliasesInUse(config: Config): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (const slot of usedSlots(config)) {
    try {
      const alias = readState(paths(config, slot, null).root, slot)?.alias;
      if (alias !== undefined) {
        const slots = found.get(alias);
        if (slots) slots.push(slot);
        else found.set(alias, [slot]);
      }
    } catch {
      // an unreadable slot.json is skipped here; the command that touches it reports it
    }
  }
  return found;
}

/**
 * The slot an alias names, or undefined when no slot recorded it. Throws when several
 * slots share the alias so a command never guesses which one to touch.
 */
export function slotForAlias(config: Config, alias: string): number | undefined {
  const slots = aliasesInUse(config).get(alias);
  if (!slots || slots.length === 0) return undefined;
  if (slots.length > 1) {
    throw new SlotsError(
      `alias '${alias}' matches multiple slots (${slots.join(", ")}); pass a slot number`,
      "usage",
    );
  }
  return slots[0];
}
