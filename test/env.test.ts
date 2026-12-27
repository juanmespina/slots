import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EnvError,
  copyEnvFiles,
  findPortReferences,
  renameWithRetry,
  renderTemplate,
  setEnvValues,
  type TemplateContext,
} from "../src/env.ts";

let root: string;
let source: string;
let dest: string;

const context: TemplateContext = { slot: 2, portStep: 100, dirs: { api: "/slots/2/api" } };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "slots-env-"));
  source = path.join(root, "main");
  dest = path.join(root, "slot");
  mkdirSync(source);
  mkdirSync(dest);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("renderTemplate", () => {
  it("replaces slot, port and dir placeholders", () => {
    expect(renderTemplate("n={slot} u=http://localhost:{port:3000} d={dir:api}", context)).toBe(
      "n=2 u=http://localhost:3200 d=/slots/2/api",
    );
  });

  it("leaves other braces untouched", () => {
    expect(renderTemplate("awk '{print $1}' {unknown} {port:abc}", context)).toBe(
      "awk '{print $1}' {unknown} {port:abc}",
    );
  });

  it("fails on a dir placeholder for an unknown repo", () => {
    expect(() => renderTemplate("{dir:web}", context)).toThrow(/unknown repo 'web'/);
  });
});

describe("copyEnvFiles", () => {
  it("copies listed files, creating folders", async () => {
    mkdirSync(path.join(source, "config"));
    writeFileSync(path.join(source, ".env"), "A=1\n");
    writeFileSync(path.join(source, "config", "local.env"), "B=2\n");

    await copyEnvFiles(source, dest, [".env", "config/local.env"]);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\n");
    expect(readFileSync(path.join(dest, "config", "local.env"), "utf8")).toBe("B=2\n");
  });

  it("fails when a listed file does not exist in the main checkout", async () => {
    await expect(copyEnvFiles(source, dest, [".env"])).rejects.toThrow(/env file not found/);
  });

  it("rejects paths that leave the repo", async () => {
    await expect(copyEnvFiles(source, dest, ["../secret"])).rejects.toThrow(EnvError);
    await expect(copyEnvFiles(source, dest, [path.resolve(root, "x")])).rejects.toThrow(EnvError);
    await expect(copyEnvFiles(source, dest, ["."])).rejects.toThrow(EnvError);
  });
});

describe("setEnvValues", () => {
  it("updates matching keys in copied files without adding unrelated keys", async () => {
    writeFileSync(path.join(dest, ".env.local"), "PORT=old\r\nPORT=older\r\nKEEP=yes\r\n");
    writeFileSync(path.join(dest, ".env.production"), "OTHER=yes\n");
    await setEnvValues(dest, { PORT: "{port:3000}", NEW: "value" }, context, [
      ".env",
      ".env.local",
      ".env.production",
    ]);
    expect(readFileSync(path.join(dest, ".env.local"), "utf8")).toBe("PORT=3200\r\nKEEP=yes\r\n");
    expect(readFileSync(path.join(dest, ".env.production"), "utf8")).toBe("OTHER=yes\n");
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("PORT=3200\nNEW=value\n");
  });
  it("replaces existing keys, appends new ones and renders templates", async () => {
    writeFileSync(path.join(dest, ".env"), "KEEP=1\nCORS=old\n");

    await setEnvValues(dest, { CORS: "http://localhost:{port:3000}", SLOT: "{slot}" }, context);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe(
      "KEEP=1\nCORS=http://localhost:3200\nSLOT=2\n",
    );
  });

  it("does not match keys that only share a prefix", async () => {
    writeFileSync(path.join(dest, ".env"), "CORS_ORIGIN=x\n");
    await setEnvValues(dest, { CORS: "y" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("CORS_ORIGIN=x\nCORS=y\n");
  });

  // dotenv loaders take the last value of a repeated key, so a later duplicate wins
  it("removes repeated keys instead of leaving a later value to win", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\nCORS=old\nKEEP=1\nCORS=older\n");

    await setEnvValues(dest, { CORS: "new" }, context);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\nCORS=new\nKEEP=1\n");
  });

  it("creates the file when it does not exist", async () => {
    await setEnvValues(dest, { A: "1" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\n");
  });

  it("keeps CRLF line endings", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\r\nB=2\r\n");
    await setEnvValues(dest, { B: "3" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\r\nB=3\r\n");
  });

  it("does nothing when there is nothing to set", async () => {
    await setEnvValues(dest, {}, context);
    expect(() => readFileSync(path.join(dest, ".env"))).toThrow();
  });
});

describe("copyEnvFiles with existing files", () => {
  it("keeps files that already exist in the clone and fills in the missing ones", async () => {
    writeFileSync(path.join(source, ".env"), "FROM_MAIN=1\n");
    writeFileSync(path.join(source, ".env.local"), "LOCAL=1\n");
    writeFileSync(path.join(dest, ".env"), "EDITED_IN_SLOT=1\n");

    await copyEnvFiles(source, dest, [".env", ".env.local"]);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("EDITED_IN_SLOT=1\n");
    expect(readFileSync(path.join(dest, ".env.local"), "utf8")).toBe("LOCAL=1\n");
  });
});

describe("copyEnvFiles interrupted writes", () => {
  it("a write that fails partway leaves no truncated file a retry would keep", async () => {
    writeFileSync(path.join(source, ".env"), "FULL=0123456789\n");
    // an ENOSPC-style failure: a few bytes land, then the write dies. FileHandle is not
    // exported at runtime, so the prototype comes from a real handle.
    const probe = await open(path.join(root, "probe.tmp"), "w");
    const proto = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const write = proto.writeFile;
    const spy = vi.spyOn(proto, "writeFile").mockImplementationOnce(async function (
      this: FileHandle,
      data: Parameters<FileHandle["writeFile"]>[0],
    ) {
      const partial =
        typeof data === "string" ? data.slice(0, 4) : Buffer.from(String(data).slice(0, 4));
      await write.call(this, partial);
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });

    await expect(copyEnvFiles(source, dest, [".env"])).rejects.toThrow(/no space/);
    spy.mockRestore();

    // neither a truncated destination nor a leftover temp file
    expect(readdirSync(dest)).toEqual([]);

    await copyEnvFiles(source, dest, [".env"]);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("FULL=0123456789\n");
  });

  it("leaves no temporary files behind on success", async () => {
    writeFileSync(path.join(source, ".env"), "A=1\n");
    await copyEnvFiles(source, dest, [".env"]);
    expect(readdirSync(dest)).toEqual([".env"]);
  });
});

describe("renderTemplate quoting", () => {
  it("passes folder values through the quote function and leaves other values alone", () => {
    const quote = (value: string) => `<${value}>`;
    expect(renderTemplate("cd {dir:api} && echo {slot} {port:3000}", context, quote)).toBe(
      "cd </slots/2/api> && echo 2 3200",
    );
  });
});

describe("links planted in the clone", () => {
  const linkDir = (target: string, link: string) =>
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  it("copyEnvFiles refuses a linked folder and writes nothing outside the clone", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    mkdirSync(path.join(source, "config"));
    writeFileSync(path.join(source, "config", "app.env"), "A=1\n");
    linkDir(outside, path.join(dest, "config"));

    await expect(copyEnvFiles(source, dest, ["config/app.env"])).rejects.toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "setEnvValues refuses a linked .env and leaves the target unchanged",
    async () => {
      const target = path.join(root, "outside.env");
      writeFileSync(target, "SECRET=1\n");
      symlinkSync(target, path.join(dest, ".env"), "file");

      await expect(setEnvValues(dest, { A: "1" }, context)).rejects.toThrow(/symlink/);
      expect(readFileSync(target, "utf8")).toBe("SECRET=1\n");
    },
  );

  it.skipIf(process.platform === "win32")(
    "copyEnvFiles unlinks a link planted at the copy's temporary name without following it",
    async () => {
      const outside = path.join(root, "outside.env");
      writeFileSync(outside, "SECRET=1\n");
      writeFileSync(path.join(source, ".env"), "A=1\n");
      const temporary = `${path.join(dest, ".env")}.slots-${process.pid}.tmp`;
      symlinkSync(outside, temporary, "file");

      await copyEnvFiles(source, dest, [".env"]);

      expect(readFileSync(outside, "utf8")).toBe("SECRET=1\n");
      expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\n");
    },
  );
});

describe("findPortReferences", () => {
  const ports = new Set([3000, 5432]);
  const find = (text: string, skip: string[] = []) =>
    findPortReferences(text, ports, new Set(skip));

  it.each([
    ["API_URL=http://localhost:3000/api", "API_URL", 3000],
    ["DB=postgres://u@127.0.0.1:5432/app", "DB", 5432],
    ['QUOTED="localhost:3000"', "QUOTED", 3000],
    ["BIND=0.0.0.0:3000", "BIND", 3000],
    ["INTERNAL=host.docker.internal:5432", "INTERNAL", 5432],
  ])("finds %s", (line, key, port) => {
    expect(find(line)).toEqual([{ key, port }]);
  });

  // a port on a container-internal name or address keeps its meaning inside a slot:
  // only host-facing addresses need the shifted port
  it.each([
    "PORT=3000",
    "DB=postgres://u@db:5432/app",
    "REDIS=redis://cache:3000",
    "export EXPORTED=3000",
    "  SPACED = 3000",
    "LONGER=localhost:30001",
    "WORD=localhost:a3000",
    "VERSION=1.3000",
    "# COMMENTED=localhost:3000",
    "NOT_A_PORT=localhost:2999",
    "NO_VALUE=",
    "no equals sign localhost:3000",
    "=localhost:3000",
  ])("ignores %s", (line) => {
    expect(find(line)).toEqual([]);
  });

  it("skips keys that env.set sets", () => {
    expect(find("A=localhost:3000\nB=localhost:3000", ["A"])).toEqual([{ key: "B", port: 3000 }]);
  });

  it("reports a key and port once, and each port of one value", () => {
    expect(find("A=localhost:3000,localhost:3000\nA=localhost:3000")).toEqual([
      { key: "A", port: 3000 },
    ]);
    expect(find("A=localhost:3000,127.0.0.1:5432")).toEqual([
      { key: "A", port: 3000 },
      { key: "A", port: 5432 },
    ]);
  });

  it("handles CRLF files", () => {
    expect(find("A=1\r\nB=localhost:3000\r\n")).toEqual([{ key: "B", port: 3000 }]);
  });

  it("returns nothing for an empty file", () => {
    expect(find("")).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("env file permissions", () => {
  const mode = (file: string) => statSync(file).mode & 0o777;

  it("keeps the mode of a file it rewrites, so a container user can still read it", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\n");
    chmodSync(path.join(dest, ".env"), 0o644);
    await setEnvValues(dest, { A: "2" }, context);
    expect(mode(path.join(dest, ".env"))).toBe(0o644);
  });

  it("creates a new env file private", async () => {
    await setEnvValues(dest, { A: "1" }, context);
    expect(mode(path.join(dest, ".env"))).toBe(0o600);
  });

  it("keeps the source mode when the source is as reachable as the copy", async () => {
    chmodSync(root, 0o755);
    writeFileSync(path.join(source, ".env"), "A=1\n");
    chmodSync(path.join(source, ".env"), 0o644);
    await copyEnvFiles(source, dest, [".env"]);
    expect(mode(path.join(dest, ".env"))).toBe(0o644);
  });

  it("does not expose a copy that the source's folders hid from other users", async (ctx) => {
    // on macOS the temp folder is private to the user, so no copy there is reachable anyway
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      if (!(statSync(dir).mode & 0o001)) ctx.skip();
      if (path.dirname(dir) === dir) break;
    }
    chmodSync(root, 0o755);
    chmodSync(source, 0o700);
    chmodSync(dest, 0o755);
    writeFileSync(path.join(source, ".env"), "SECRET=1\n");
    chmodSync(path.join(source, ".env"), 0o644);
    await copyEnvFiles(source, dest, [".env"]);
    expect(mode(path.join(dest, ".env"))).toBe(0o600);
  });

  it("applies the source mode even under a restrictive umask", async () => {
    chmodSync(root, 0o755);
    chmodSync(source, 0o755);
    chmodSync(dest, 0o755);
    writeFileSync(path.join(source, ".env"), "A=1\n");
    chmodSync(path.join(source, ".env"), 0o664);
    const mask = process.umask();
    process.umask(0o077);
    try {
      await copyEnvFiles(source, dest, [".env"]);
    } finally {
      process.umask(mask);
    }
    expect(mode(path.join(dest, ".env"))).toBe(0o664);
  });
});

// A folder's group bits grant its own group: the copy must not reach a group the source
// folder did not let in. Needs a second group id, so it skips where the user has one.
describe.skipIf(process.platform === "win32")("cross-group exposure", () => {
  const mode = (file: string) => statSync(file).mode & 0o777;
  const chgrp = (dir: string, gid: number) => chownSync(dir, statSync(dir).uid, gid);

  // A supplementary group the destination path does not already grant. The destination's
  // own gid and the gids of ancestors that grant group traversal are "taken": picking one
  // of them would be covered and prove nothing. An ancestor denying other and group
  // traversal makes the file unreachable to any group member, so there is nothing to test.
  function otherGroup(ctx: { skip: () => void }): number {
    const taken = new Set<number>([process.getegid?.() ?? -1, statSync(dest).gid]);
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      const { mode, gid } = statSync(dir);
      if (!(mode & 0o011)) ctx.skip();
      if (!(mode & 0o001)) taken.add(gid);
      if (path.dirname(dir) === dir) break;
    }
    const gid = (process.getgroups?.() ?? []).find((g) => !taken.has(g));
    if (gid === undefined) ctx.skip();
    return gid as number;
  }

  it("drops group bits when the destination folder belongs to another group", async (ctx) => {
    const gid = otherGroup(ctx);
    chmodSync(root, 0o755);
    chmodSync(source, 0o750);
    chmodSync(dest, 0o750);
    writeFileSync(path.join(source, ".env"), "SECRET=1\n");
    chmodSync(path.join(source, ".env"), 0o640);
    // the source's folder and file grant the group `gid`; the destination folder grants
    // the process group instead, so the copy must not carry the group bits
    chgrp(source, gid);
    chgrp(path.join(source, ".env"), gid);

    await copyEnvFiles(source, dest, [".env"]);

    expect(mode(path.join(dest, ".env"))).toBe(0o600);
  });

  it("caps the copy's group bits at what the source granted everyone", async (ctx) => {
    const gid = otherGroup(ctx);
    chmodSync(root, 0o755);
    chmodSync(source, 0o755);
    chmodSync(dest, 0o750);
    writeFileSync(path.join(source, ".env"), "SECRET=1\n");
    // group r-x, other r--: a member of the copy's different group had only other's read
    // on the source, so the copy keeps group read but drops the group-only execute
    chmodSync(path.join(source, ".env"), 0o654);
    chgrp(path.join(source, ".env"), gid);

    await copyEnvFiles(source, dest, [".env"]);

    expect(mode(path.join(dest, ".env"))).toBe(0o644);
  });

  it("keeps group bits when the destination folder grants the same group", async (ctx) => {
    const gid = otherGroup(ctx);
    chmodSync(root, 0o755);
    chmodSync(source, 0o750);
    chmodSync(dest, 0o750);
    chgrp(source, gid);
    chgrp(dest, gid);
    writeFileSync(path.join(source, ".env"), "SECRET=1\n");
    chmodSync(path.join(source, ".env"), 0o640);
    chownSync(path.join(source, ".env"), statSync(path.join(source, ".env")).uid, gid);

    await copyEnvFiles(source, dest, [".env"]);

    expect(mode(path.join(dest, ".env"))).toBe(0o640);
  });
});

describe("renameWithRetry", () => {
  const errno = (code: string, message = code) =>
    Object.assign(new Error(message), { code }) as NodeJS.ErrnoException;

  it("recovers from transient EPERM and EBUSY errors", async () => {
    const errors = [errno("EPERM"), errno("EBUSY")];
    const renameFn = vi.fn(async () => {
      const next = errors.shift();
      if (next !== undefined) throw next;
    });

    await renameWithRetry("a.tmp", "a", renameFn);

    expect(renameFn).toHaveBeenCalledTimes(3);
    expect(renameFn).toHaveBeenCalledWith("a.tmp", "a");
  });

  it("throws immediately on non-transient errors without retrying", async () => {
    const err = errno("ENOENT");
    const renameFn = vi.fn(async () => {
      throw err;
    });

    await expect(renameWithRetry("a.tmp", "a", renameFn)).rejects.toBe(err);
    expect(renameFn).toHaveBeenCalledTimes(1);
  });

  it("throws the last error after exhausting retries on persistent EPERM", async () => {
    let count = 0;
    const renameFn = vi.fn(async () => {
      count += 1;
      throw errno("EPERM", `eperm-${count}`);
    });

    await expect(renameWithRetry("a.tmp", "a", renameFn)).rejects.toThrow("eperm-6");
    expect(renameFn).toHaveBeenCalledTimes(6);
  });
});
