import { lstatSync } from "node:fs";
import path from "node:path";

export class UnsafePathError extends Error {
  override name = "UnsafePathError";
}

/**
 * Throws when any part of `target` below `root` is a symlink (or a Windows junction).
 * Service containers can create links inside a clone, and a host read or write
 * that follows one would reach files outside the slot. Parts that do not exist yet are fine.
 */
export function assertNoSymlinks(root: string, target: string): void {
  const relative = path.relative(root, target);
  // '..' escapes the root, but a name that merely starts with '..' ('..env') is inside it
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new UnsafePathError(`${target} is not inside ${root}`);
  }
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let isLink: boolean;
    try {
      isLink = lstatSync(current).isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (isLink) {
      throw new UnsafePathError(
        `refusing to use ${current}: it is a symlink, and service containers can create those`,
      );
    }
  }
}
