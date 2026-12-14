import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { procStatStartTime, processStartTime, withPidLockFile } from "../src/lock.ts";

// fields 3..21 (19 items), then starttime at index 19; fields after it do not matter
const statLine = (starttime: string, comm = "node") =>
  `1234 (${comm}) S 1 1234 1234 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 1 0 ${starttime} 12345 18446744073709551615 1 2 0 0 0 0`;

describe("procStatStartTime", () => {
  it("reads the starttime field of a /proc/<pid>/stat line", () => {
    expect(procStatStartTime(statLine("987654"))).toBe("987654");
  });

  it("counts fields from the last ')', so comm may hold spaces and parens", () => {
    expect(procStatStartTime(statLine("555", "my weird) (cmd"))).toBe("555");
  });

  it.each(["", "no parens at all", "1234 (unterminated"])(
    "returns null for a malformed line '%s'",
    (text) => {
      expect(procStatStartTime(text)).toBeNull();
    },
  );

  it("returns null when the line ends before the starttime field", () => {
    expect(procStatStartTime("1234 (node) S 1 1234")).toBeNull();
  });

  it("returns null for a non-numeric starttime", () => {
    expect(procStatStartTime(statLine("soon"))).toBeNull();
  });
});

describe("processStartTime", () => {
  it("returns a stable token for a live process", async () => {
    const token = await processStartTime(process.pid);
    expect(token).not.toBeNull();
    expect(await processStartTime(process.pid)).toBe(token);
  });

  it.each([0, -1, 2.5])("returns null for pid %s", async (pid) => {
    expect(await processStartTime(pid)).toBeNull();
  });

  it("returns null for a pid no process has", async () => {
    expect(await processStartTime(999_999_99)).toBeNull();
  });
});

describe("withPidLockFile", () => {
  let dir: string;
  const file = () => path.join(dir, "x.lock");
  const busy = (owner: number) => `busy, held by ${owner}`;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "slots-lock-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // wait until the holder's link() has published the lock file
  async function waitForLock(): Promise<void> {
    for (const deadline = Date.now() + 5_000; ;) {
      if (existsSync(file()) && readFileSync(file(), "utf8") === String(process.pid)) return;
      if (Date.now() >= deadline) throw new Error("lock file did not appear");
      await sleep(10);
    }
  }

  it("reports busy while another command holds the lock, then releases it", async () => {
    let release!: () => void;
    const holding = withPidLockFile(
      file(),
      () => new Promise<void>((resolve) => (release = resolve)),
      busy,
    );
    await waitForLock();

    await expect(withPidLockFile(file(), async () => "never ran", busy)).rejects.toThrow(
      `busy, held by ${process.pid}`,
    );
    // the busy contender left the lock alone
    expect(readFileSync(file(), "utf8")).toBe(String(process.pid));

    release();
    await holding;
    expect(existsSync(file())).toBe(false);
  });

  it("takes over a lock whose recorded owner no longer exists", async () => {
    const dead = Number(
      execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).trim(),
    );
    writeFileSync(file(), String(dead));

    await expect(withPidLockFile(file(), async () => "ran", busy)).resolves.toBe("ran");
    expect(existsSync(file())).toBe(false);
  });

  it("takes over a lock file that holds no process id", async () => {
    writeFileSync(file(), "not a pid");

    await expect(withPidLockFile(file(), async () => "ran", busy)).resolves.toBe("ran");
    expect(existsSync(file())).toBe(false);
  });

  it("retires a directory at the lock path as a stale ownerless lock", async () => {
    // `registry.lock/` used to be a mkdir lock: a directory holds no pid for lockOwner,
    // so it is retired inside the retry loop rather than failing with EISDIR
    mkdirSync(file(), { recursive: true });
    writeFileSync(path.join(file(), "pid"), String(process.pid));

    await expect(withPidLockFile(file(), async () => "ran", busy)).resolves.toBe("ran");
    expect(existsSync(file())).toBe(false);
  });

  it("leaves no temp files behind after busy contention and takeover", async () => {
    const leftovers = () => readdirSync(dir).filter((name) => name.includes(".tmp"));

    writeFileSync(file(), "not a pid");
    await withPidLockFile(file(), async () => "ran", busy);
    expect(leftovers()).toEqual([]);

    let release!: () => void;
    const holding = withPidLockFile(
      file(),
      () => new Promise<void>((resolve) => (release = resolve)),
      busy,
    );
    await waitForLock();
    await expect(withPidLockFile(file(), async () => "never ran", busy)).rejects.toThrow(/busy/);
    release();
    await holding;
    expect(leftovers()).toEqual([]);
  });

  it("does not remove the lock when another owner replaced it during the command", async () => {
    // simulates the displaced-owner race: a foreign process takes the lock while this
    // command still runs — the finally must not delete a lock it does not own
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 5000)"], {
      stdio: "ignore",
    });
    try {
      await withPidLockFile(
        file(),
        async () => {
          rmSync(file(), { force: true });
          writeFileSync(file(), String(child.pid));
        },
        busy,
      );
      expect(readFileSync(file(), "utf8")).toBe(String(child.pid));
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("releases the lock when the command throws", async () => {
    await expect(
      withPidLockFile(
        file(),
        async () => {
          throw new Error("boom");
        },
        busy,
      ),
    ).rejects.toThrow("boom");
    expect(existsSync(file())).toBe(false);
  });
});
