import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertPortsFree,
  down,
  ls,
  push,
  servicesToStart,
  servicesWithHealthcheck,
  SlotsError,
  start,
  stop,
  up,
  watch,
  type CommandContext,
} from "../src/commands.ts";
import { loadConfig } from "../src/config.ts";
import { legacyProcessStartTime, processStartTime } from "../src/lock.ts";
import { dockerAvailable } from "./docker.ts";

// Error paths that fail before any container is started.
let dir: string;

function context(extraYaml = ""): CommandContext {
  const file = path.join(dir, "slots.yaml");
  writeFileSync(
    file,
    `name: unit
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
  - name: web
    path: ./web
${extraYaml}`,
  );
  return { config: loadConfig(file) };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-commands-"));
  mkdirSync(path.join(dir, "api"));
  mkdirSync(path.join(dir, "web"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!dockerAvailable)("up", () => {
  it("rejects an unknown service name before creating the slot", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      "services:\n  web:\n    image: busybox\n  db:\n    image: busybox\n",
    );
    await expect(up(context(), 1, { branch: "b", services: ["web", "nope"] })).rejects.toThrow(
      "unknown service 'nope' (services: db, web)",
    );
    expect(existsSync(slotFolder())).toBe(false);
  });

  it("refuses a compose file that shares state, listing every problem, before creating the slot", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      "services:\n  web:\n    image: busybox\n    network_mode: host\n  db:\n    image: busybox\n    networks: [corp]\nnetworks:\n  corp:\n    external: true\n",
    );
    const check = up(context(), 1, { branch: "b" });
    await expect(check).rejects.toThrow(SlotsError);
    await expect(check).rejects.toThrow("service 'web': network_mode: host");
    await expect(check).rejects.toThrow("network 'corp' is external");
    expect(existsSync(slotFolder())).toBe(false);
  });

  // parallel Docker work in other test files can make the compose calls slow
  it(
    "reports a busy host port before cloning, leaving no clone folders",
    { timeout: 90_000 },
    async () => {
      writeFileSync(
        path.join(dir, "docker-compose.yml"),
        'services:\n  app:\n    image: busybox\n    ports:\n      - "4000:80"\n',
      );
      // slot 1 shifts 4000 by portStep 100, so 4100 is the port `up` will need
      const busy = createServer().listen(4100, "0.0.0.0");
      await new Promise<void>((resolve) => busy.once("listening", resolve));
      try {
        await expect(up(context(), 1, { branch: "b" })).rejects.toThrow(/4100\/tcp.*EADDRINUSE/);
      } finally {
        await new Promise((resolve) => busy.close(resolve));
      }
      expect(existsSync(path.join(slotFolder(), "api"))).toBe(false);
      expect(existsSync(path.join(slotFolder(), "web"))).toBe(false);
      expect(existsSync(path.join(slotFolder(), "slot.json"))).toBe(false);
    },
  );

  it("fails when a bind-mount source does not exist instead of letting Docker mkdir it", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      'services:\n  app:\n    image: busybox\n    command: ["sleep", "300"]\n    volumes:\n      - ./missing.env:/app/.env\n',
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");

    await expect(up(context(), 1, { worktrees: [`api=${api}`, `web=${web}`] })).rejects.toThrow(
      /bind-mount sources do not exist.*missing\.env/s,
    );
    expect(existsSync(path.join(dir, "missing.env"))).toBe(false);
  });

  it("ignores a missing bind source of a service it does not start", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      'services:\n  web:\n    image: busybox\n    command: ["sleep", "60"]\n  worker:\n    image: busybox\n    volumes:\n      - ./missing.env:/app/.env\n',
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    try {
      await up(context(), 1, { worktrees: [`api=${api}`, `web=${web}`], services: ["web"] });
      expect(existsSync(path.join(dir, "missing.env"))).toBe(false);
    } finally {
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("applies the configured memory cap to the running container", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      'services:\n  app:\n    image: busybox\n    command: ["sleep", "60"]\n',
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    try {
      await up(context("memory: 64m\n"), 1, { worktrees: [`api=${api}`, `web=${web}`] });
      const inspect = execFileSync(
        "docker",
        ["inspect", "--format", "{{.HostConfig.Memory}}", "unit-slot1-app-1"],
        { encoding: "utf8" },
      );
      expect(inspect.trim()).toBe(String(64 * 1024 * 1024));
    } finally {
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("reports starting without waiting for a wait:false service's first health result", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      'services:\n  bad:\n    image: busybox\n    command: ["sleep", "60"]\n    healthcheck:\n      test: ["CMD-SHELL", "exit 1"]\n      interval: 1m\n      retries: 1\n',
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await up(context("services:\n  bad:\n    wait: false\n"), 1, {
        worktrees: [`api=${api}`, `web=${web}`],
      });
      expect(stderr.mock.calls.flat().join(" ")).toContain(
        "reports 'starting'; health wait disabled",
      );
    } finally {
      stderr.mockRestore();
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("warns about a service.environment value holding a port the slot moves, never the value", async () => {
    const base = await freePort();
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `services:\n  app:\n    image: busybox\n    command: ["sleep", "60"]\n    ports:\n      - "${base}:80"\n    environment:\n      APP_URL: "http://localhost:${base}/secret-token"\n      DSN: "postgres://u@db:5432/x"\n`,
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await up(context(), 1, { worktrees: [`api=${api}`, `web=${web}`] });
      const warnings = stderr.mock.calls.flat().join(" ");
      expect(warnings).toContain(
        `service 'app': environment APP_URL contains port ${base}, which slot 1 publishes as ${base + 100}`,
      );
      expect(warnings).not.toContain("secret-token");
      // a container-internal name keeps its port and does not warn
      expect(warnings).not.toContain("DSN");
    } finally {
      stderr.mockRestore();
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("does not warn when rewriteComposePorts rewrites the reference", async () => {
    const base = await freePort();
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `services:\n  app:\n    image: busybox\n    command: ["sleep", "60"]\n    ports:\n      - "${base}:80"\n    environment: ["APP_URL=http://localhost:${base}"]\n`,
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await up(context("rewriteComposePorts: true\n"), 1, {
        worktrees: [`api=${api}`, `web=${web}`],
      });
      expect(stderr.mock.calls.flat().join(" ")).not.toContain("APP_URL");
      // the generated compose file holds the shifted value (docker compose config
      // normalizes environment to a map whatever the declared form was)
      const generated = JSON.parse(
        readFileSync(path.join(slotFolder(), "compose.json"), "utf8"),
      ) as { services: { app: { environment: Record<string, string> } } };
      expect(generated.services.app.environment).toEqual({
        APP_URL: `http://localhost:${base + 100}`,
      });
    } finally {
      stderr.mockRestore();
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("warns instead of failing on a services.<name> key for a profile-gated service", async () => {
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      'services:\n  web:\n    image: busybox\n    command: ["sleep", "60"]\n  tools:\n    image: busybox\n    command: ["sleep", "60"]\n    profiles: ["debug"]\n',
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await up(context('services:\n  tools:\n    env: { LEVEL: "1" }\n'), 1, {
        worktrees: [`api=${api}`, `web=${web}`],
      });
      expect(stderr.mock.calls.flat().join(" ")).toContain(
        "services.tools: 'tools' is not in the enabled services",
      );
      // a real typo next to a gated name fails listing only the typo
      const error = await up(
        context('services:\n  tools: { env: { A: "1" } }\n  nope: { env: { B: "1" } }\n'),
        1,
        { worktrees: [`api=${api}`, `web=${web}`] },
      ).catch((e: unknown) => e);
      expect(String(error)).toContain("unknown service(s): nope (services:");
    } finally {
      stderr.mockRestore();
      await down(context(), 1, true).catch(() => {});
    }
  });

  it("recreates a running service whose rewritten environment changed on a partial up", async () => {
    const base = await freePort();
    const dbPort = await freePort();
    writeFileSync(
      path.join(dir, "docker-compose.yml"),
      `services:\n  web:\n    image: busybox\n    command: ["sleep", "60"]\n    ports:\n      - "${base}:80"\n    environment:\n      DSN: "postgres://u@127.0.0.1:${dbPort}/x"\n  db:\n    image: busybox\n    command: ["sleep", "60"]\n    ports:\n      - "${dbPort}:5432"\n`,
    );
    const api = makeCheckout("wta");
    const web = makeCheckout("wtw");
    const liveDsn = (): string =>
      execFileSync(
        "docker",
        ["inspect", "--format", "{{range .Config.Env}}{{println .}}{{end}}", "unit-slot1-web-1"],
        { encoding: "utf8" },
      )
        .split("\n")
        .find((line) => line.startsWith("DSN=")) ?? "";
    try {
      // web alone: its DSN keeps the main-stack port (db is not publishing yet)
      await up(context("rewriteComposePorts: true\n"), 1, {
        worktrees: [`api=${api}`, `web=${web}`],
        services: ["web"],
      });
      expect(liveDsn()).toBe(`DSN=postgres://u@127.0.0.1:${dbPort}/x`);
      // db joins: the generated file repoints web's DSN at the slot's db, and the live
      // web container has to follow instead of keeping the main-stack port
      await up(context("rewriteComposePorts: true\n"), 1, {
        worktrees: [`api=${api}`, `web=${web}`],
        services: ["db"],
      });
      const port = Number(/127\.0\.0\.1:(\d+)\//.exec(liveDsn())?.[1]);
      expect(port).toBeGreaterThan(dbPort);
    } finally {
      await down(context(), 1, true).catch(() => {});
    }
  });

  it.each([0, 4, 1.5, Number.NaN])("rejects slot %s outside 1..maxSlots", async (slot) => {
    await expect(up(context(), slot, { branch: "feature/x" })).rejects.toThrow(/between 1 and 3/);
  });

  it.each(["a..b", "-x", "with space", "end.lock", ""])(
    "rejects branch name '%s'",
    async (branch) => {
      await expect(up(context(), 1, { branch })).rejects.toThrow(/not a valid branch name/);
    },
  );
});

// a real Git checkout outside the slot folder, like a worktree made by the developer
function makeCheckout(name: string): string {
  const folder = path.join(dir, name);
  mkdirSync(folder);
  execFileSync("git", ["init", "-b", "main"], { cwd: folder, stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "i",
    ],
    { cwd: folder, stdio: "ignore" },
  );
  return realpathSync.native(folder);
}

const slotFolder = () => path.join(dir, "slots", "unit", "1");

// published ports must not collide with whatever the host is already running; the
// slot shift adds up to 300, so probe a range that keeps the headroom under 65535
async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 24000 + Math.floor(Math.random() * 20000);
    const probe = createServer();
    const free = await new Promise<boolean>((resolve) => {
      probe.once("error", () => resolve(false));
      probe.listen(base, "127.0.0.1", () => probe.close(() => resolve(true)));
    });
    if (free) return base;
  }
  throw new Error("could not find a free port");
}

function writeState(repos: object): void {
  mkdirSync(slotFolder(), { recursive: true });
  writeFileSync(path.join(slotFolder(), "slot.json"), JSON.stringify({ repos }));
}

describe.skipIf(!dockerAvailable)("up with --worktree", () => {
  const upWith = (worktrees: string[], branch?: string) => up(context(), 1, { worktrees, branch });

  it("rejects a repo name that slots.yaml does not have", async () => {
    await expect(upWith(["db=" + dir], "b")).rejects.toThrow(
      /unknown repo 'db' \(repos in slots.yaml: api, web\)/,
    );
  });

  it("rejects the same repo twice", async () => {
    const checkout = makeCheckout("wt");
    await expect(upWith([`api=${checkout}`, `api=${checkout}`], "b")).rejects.toThrow(
      /repo 'api' is given more than once/,
    );
  });

  it("rejects a path that does not exist", async () => {
    await expect(upWith([`api=${path.join(dir, "nope")}`], "b")).rejects.toThrow(
      /folder not found/,
    );
  });

  it("rejects a path that is a file", async () => {
    writeFileSync(path.join(dir, "file.txt"), "x");
    await expect(upWith([`api=${path.join(dir, "file.txt")}`], "b")).rejects.toThrow(
      /folder not found/,
    );
  });

  it("rejects a folder that is not a Git checkout", async () => {
    mkdirSync(path.join(dir, "plain"));
    await expect(upWith([`api=${path.join(dir, "plain")}`], "b")).rejects.toThrow(
      /not the top folder of a Git checkout/,
    );
  });

  it("rejects a subfolder of a Git checkout", async () => {
    const checkout = makeCheckout("wt");
    mkdirSync(path.join(checkout, "sub"));
    await expect(upWith([`api=${path.join(checkout, "sub")}`], "b")).rejects.toThrow(
      /not the top folder of a Git checkout/,
    );
  });

  it.each(["api", "api=", "=somewhere"])("rejects the malformed value '%s'", async (spec) => {
    await expect(upWith([spec], "b")).rejects.toThrow(/must look like <repo>=<path>/);
  });

  it("needs --branch for the repos that are cloned, and names them", async () => {
    const checkout = makeCheckout("wt");
    await expect(upWith([`api=${checkout}`])).rejects.toThrow(
      /needs --branch <name> to clone: web/,
    );
  });

  it("removes a clean clone when the repo becomes a worktree, and refuses a dirty one", async () => {
    const checkout = makeCheckout("wt");
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: clone, stdio: "ignore" });
    writeState({ api: { branch: "b" }, web: { branch: "b" } });

    writeFileSync(path.join(clone, "dirty.txt"), "x");
    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(
      /cannot remove the clone: uncommitted changes.*'slots down 1'/,
    );

    rmSync(path.join(clone, "dirty.txt"));
    // the switch removes just this clone; the later failure is web, which is not a repo
    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(/web/);
    expect(existsSync(clone)).toBe(false);
  });

  it("refuses to remove a clone folder whose files it cannot inspect", async () => {
    const checkout = makeCheckout("wt");
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    writeFileSync(path.join(clone, "app.ts"), "edited");
    writeState({ api: { branch: "b" }, web: { branch: "b" } });

    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(
      /cannot remove the clone: folder is not empty but is not a git clone/,
    );
    expect(existsSync(path.join(clone, "app.ts"))).toBe(true);

    mkdirSync(path.join(clone, ".git"));
    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(
      /cannot remove the clone: the \.git data is unreadable/,
    );
    expect(existsSync(path.join(clone, "app.ts"))).toBe(true);
  });

  it("refuses a worktree that is the clone being removed", async () => {
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: clone, stdio: "ignore" });
    writeState({ api: { branch: "b" }, web: { branch: "b" } });

    await expect(upWith([`api=${clone}`], "b")).rejects.toThrow(
      /--worktree api: .* uses the Git data of .*which switching to a worktree deletes/,
    );
    expect(existsSync(path.join(clone, ".git"))).toBe(true);
  });

  it("refuses a linked worktree made from the clone being removed", async () => {
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd,
        stdio: "ignore",
      });
    git(clone, "init", "-b", "main");
    git(clone, "commit", "--allow-empty", "-m", "i");
    git(dir, "init", "--bare", "-b", "main", "remote.git");
    git(clone, "remote", "add", "origin", path.join(dir, "remote.git"));
    git(clone, "push", "origin", "main");
    const linked = path.join(dir, "linked");
    git(clone, "worktree", "add", "-b", "other", linked);
    writeState({ api: { branch: "b" }, web: { branch: "b" } });

    await expect(upWith([`api=${linked}`], "b")).rejects.toThrow(
      /--worktree api: .* uses the Git data of /,
    );
    expect(existsSync(path.join(clone, ".git"))).toBe(true);
  });

  it("refuses a slot whose repo used another worktree", async () => {
    const checkout = makeCheckout("wt");
    writeState({ api: { worktree: path.join(dir, "other") }, web: { branch: "b" } });
    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(/Run 'slots down 1' first/);
  });

  it("refuses a slot whose worktree repo is now a clone", async () => {
    writeState({ api: { worktree: path.join(dir, "other") }, web: { branch: "b" } });
    await expect(up(context(), 1, { branch: "b" })).rejects.toThrow(
      /repo 'api' of slot 1 uses worktree .*, not a clone/,
    );
  });

  it("treats a slot folder without slot.json that holds a clone as clone mode", async () => {
    const checkout = makeCheckout("wt");
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: clone, stdio: "ignore" });
    // the legacy clone switches to the worktree; the later failure is web, not a repo
    await expect(upWith([`api=${checkout}`], "b")).rejects.toThrow(/web/);
    expect(existsSync(clone)).toBe(false);
  });

  it("refuses an unreadable slot.json", async () => {
    mkdirSync(slotFolder(), { recursive: true });
    writeFileSync(path.join(slotFolder(), "slot.json"), "{not json");
    await expect(up(context(), 1, { branch: "b" })).rejects.toThrow(/slot\.json is unreadable/);
  });
});

describe.skipIf(!dockerAvailable)("down", () => {
  it("rejects a slot outside 1..maxSlots", async () => {
    await expect(down(context(), 9, false)).rejects.toThrow(SlotsError);
  });

  it("stops before removing anything when an onDown hook fails", async () => {
    const ctx = context("hooks:\n  onDown: ['exit 1']\n");
    const slotRoot = path.join(dir, "slots", "unit", "1");
    mkdirSync(slotRoot, { recursive: true });
    writeFileSync(path.join(slotRoot, "keep.txt"), "x");

    await expect(down(ctx, 1, false)).rejects.toThrow(/exit 1/);

    expect(existsSync(path.join(slotRoot, "keep.txt"))).toBe(true);
  });
});

describe.skipIf(!dockerAvailable || process.platform === "win32")("down with a watch.pid", () => {
  const pidFile = () => `${slotFolder()}.watch.pid`;

  async function recorded(started: (pid: number) => Promise<string | null>) {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const pid = child.pid as number;
    mkdirSync(slotFolder(), { recursive: true });
    writeFileSync(pidFile(), JSON.stringify({ pid, started: await started(pid) }));
    return { child, exited };
  }

  it("kills the recorded watch when its pid and start time match", async () => {
    const { exited } = await recorded(processStartTime);
    await down(context(), 1, false);
    await exited;
    expect(existsSync(slotFolder())).toBe(false);
    expect(existsSync(pidFile())).toBe(false);
  });

  it("leaves a process alone whose start time does not match the record", async () => {
    const { child } = await recorded(async () => "Thu Jan  1 00:00:00 1970");
    try {
      await down(context(), 1, false);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      child.kill();
    }
  });

  it("stops a watcher recorded by the old pid file inside the slot folder", async () => {
    // versions before the move wrote <slot>/watch.pid with a `ps`-format token
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    mkdirSync(slotFolder(), { recursive: true });
    writeFileSync(
      path.join(slotFolder(), "watch.pid"),
      JSON.stringify({
        pid: child.pid,
        started: await legacyProcessStartTime(child.pid as number),
      }),
    );

    await down(context(), 1, false);

    await exited;
    expect(existsSync(slotFolder())).toBe(false);
  });

  it("keeps the pid file and the process when the watcher cannot be verified", async () => {
    // a null recorded token is what a watcher leaves when it cannot read its own start
    // time; the live process then cannot be proven to be the watcher
    const { child } = await recorded(async () => null);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await down(context(), 1, false);
      expect(child.exitCode).toBeNull();
      expect(warn.mock.calls.flat().join(" ")).toContain("could not verify");
      // the record survives outside the deleted slot folder, so a later down can stop it
      expect(JSON.parse(readFileSync(pidFile(), "utf8")).pid).toBe(child.pid);
    } finally {
      child.kill();
      rmSync(pidFile(), { force: true });
    }
  });
});

describe.skipIf(!dockerAvailable)("down with work in a clone", () => {
  const clone = () => path.join(dir, "slots", "unit", "1", "api");

  function git(...args: string[]): void {
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: clone(),
      stdio: "ignore",
    });
  }

  // a clone whose only commit is already known to the remote
  function pushedClone(): void {
    mkdirSync(clone(), { recursive: true });
    git("init", "-b", "main");
    git("commit", "--allow-empty", "-m", "initial");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
  }

  it("refuses to remove a clone with uncommitted changes, and --force removes it", async () => {
    const ctx = context();
    pushedClone();
    writeFileSync(path.join(clone(), "draft.txt"), "x");

    await expect(down(ctx, 1, false)).rejects.toThrow(/api: uncommitted changes/);
    expect(existsSync(path.join(clone(), "draft.txt"))).toBe(true);

    await down(ctx, 1, true);
    expect(existsSync(clone())).toBe(false);
  });

  it("refuses to remove a clone with commits that no remote branch contains", async () => {
    const ctx = context();
    pushedClone();
    git("commit", "--allow-empty", "-m", "local work");

    await expect(down(ctx, 1, false)).rejects.toThrow(/api: 1 commit\(s\) not pushed/);
    expect(existsSync(clone())).toBe(true);
  });

  it("does not block on a clean clone whose commits are on the remote", async () => {
    const ctx = context();
    pushedClone();

    await down(ctx, 1, false);
    expect(existsSync(clone())).toBe(false);
  });
});

describe.skipIf(!dockerAvailable)("down with a worktree", () => {
  it("keeps the worktree and its uncommitted files, and skips the dirty check", async () => {
    const checkout = makeCheckout("wt");
    writeFileSync(path.join(checkout, "draft.txt"), "uncommitted");
    writeState({ api: { worktree: checkout }, web: { branch: "b" } });

    await down(context(), 1, false);

    expect(readFileSync(path.join(checkout, "draft.txt"), "utf8")).toBe("uncommitted");
    expect(existsSync(slotFolder())).toBe(false);
  });

  it("checks a dirty clone in the slot folder even when slot.json calls the repo a worktree", async () => {
    const checkout = makeCheckout("wt");
    const clone = path.join(slotFolder(), "api");
    mkdirSync(clone, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: clone, stdio: "ignore" });
    writeFileSync(path.join(clone, "draft.txt"), "x");
    writeState({ api: { worktree: checkout } });

    await expect(down(context(), 1, false)).rejects.toThrow(/api: uncommitted changes/);
    expect(existsSync(path.join(clone, "draft.txt"))).toBe(true);
  });

  it("refuses a worktree inside the slot folder, even with --force", async () => {
    const inside = path.join(slotFolder(), "api");
    mkdirSync(inside, { recursive: true });
    writeState({ api: { worktree: inside } });

    await expect(down(context(), 1, true)).rejects.toThrow(/inside the slot folder/);
    expect(existsSync(inside)).toBe(true);
  });

  it("refuses a worktree whose folder name only starts with two dots, even with --force", async () => {
    const inside = path.join(slotFolder(), "..api");
    mkdirSync(inside, { recursive: true });
    writeState({ api: { worktree: inside } });

    await expect(down(context(), 1, true)).rejects.toThrow(/inside the slot folder/);
    expect(existsSync(inside)).toBe(true);
  });

  it("refuses an unreadable slot.json without --force and points to --force", async () => {
    mkdirSync(slotFolder(), { recursive: true });
    writeFileSync(path.join(slotFolder(), "slot.json"), "[]");
    await expect(down(context(), 1, false)).rejects.toThrow(
      /slot\.json is unreadable.*slots down 1 --force/,
    );
    expect(existsSync(slotFolder())).toBe(true);
  });

  it("with --force and an unreadable slot.json, warns and removes the slot folder only", async () => {
    const checkout = makeCheckout("wt");
    mkdirSync(path.join(slotFolder(), "api"), { recursive: true });
    writeFileSync(path.join(slotFolder(), "api", "draft.txt"), "x");
    writeFileSync(path.join(slotFolder(), "slot.json"), "{not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await down(context(), 1, true);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("slot.json is unreadable"));
    expect(existsSync(slotFolder())).toBe(false);
    expect(existsSync(checkout)).toBe(true);
  });
});

describe.skipIf(!dockerAvailable)("ls with a worktree", () => {
  it("shows the worktree path and its branch, and 'detached' without one", async () => {
    const checkout = makeCheckout("wt");
    execFileSync("git", ["checkout", "-b", "task"], { cwd: checkout, stdio: "ignore" });
    const detached = makeCheckout("wt2");
    execFileSync("git", ["checkout", "--detach"], { cwd: detached, stdio: "ignore" });
    writeState({ api: { worktree: checkout }, web: { worktree: detached } });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await ls(context());

    expect(lines).toContain(`  api: worktree ${checkout} (task)`);
    expect(lines).toContain(`  web: worktree ${detached} ((detached))`);
  });
});

describe.skipIf(!dockerAvailable)("ls", () => {
  it("says 'missing' for a repo folder that does not exist and shows detached HEADs", async () => {
    const ctx = context();
    const slotRoot = path.join(dir, "slots", "unit", "1");
    const web = path.join(slotRoot, "web");
    mkdirSync(web, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: web, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "x",
      ],
      { cwd: web, stdio: "ignore" },
    );
    execFileSync("git", ["checkout", "--detach"], { cwd: web, stdio: "ignore" });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await ls(ctx);

    expect(lines).toContain(`  api: missing  ${path.join(slotRoot, "api")}`);
    expect(lines).toContain(`  web: (detached)  ${path.join(slotRoot, "web")}`);
  });
});

describe.skipIf(!dockerAvailable)("down with a folder that is not a clone", () => {
  it("refuses a non-empty repo folder without .git unless forced", async () => {
    const ctx = context();
    const folder = path.join(dir, "slots", "unit", "1", "api");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "precious.txt"), "x");

    await expect(down(ctx, 1, false)).rejects.toThrow(
      /api: folder is not empty but is not a git clone/,
    );
    expect(existsSync(path.join(folder, "precious.txt"))).toBe(true);

    await down(ctx, 1, true);
    expect(existsSync(folder)).toBe(false);
  });

  it("does not block on an empty repo folder", async () => {
    const ctx = context();
    mkdirSync(path.join(dir, "slots", "unit", "1", "api"), { recursive: true });
    await expect(down(ctx, 1, false)).resolves.toMatchObject({ slot: 1 });
  });
});

describe.skipIf(!dockerAvailable)("ls with a damaged clone", () => {
  it("prints 'unknown' when .git/HEAD is missing instead of aborting", async () => {
    const ctx = context();
    const slotRoot = path.join(dir, "slots", "unit", "1");
    mkdirSync(path.join(slotRoot, "api", ".git"), { recursive: true });
    const ok = path.join(slotRoot, "web");
    mkdirSync(ok, { recursive: true });
    execFileSync("git", ["init", "-b", "ok"], { cwd: ok, stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "x",
      ],
      { cwd: ok, stdio: "ignore" },
    );
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await ls(ctx);

    expect(lines).toContain(`  api: unknown  ${path.join(slotRoot, "api")}`);
    expect(lines).toContain(`  web: ok  ${path.join(slotRoot, "web")}`);
  });
});

describe.skipIf(!dockerAvailable)("down when the repo path is a file", () => {
  it("explains the problem instead of failing with ENOTDIR, and --force still removes the slot", async () => {
    const ctx = context();
    const slotRoot = path.join(dir, "slots", "unit", "1");
    mkdirSync(slotRoot, { recursive: true });
    writeFileSync(path.join(slotRoot, "api"), "not a folder");

    const refused = down(ctx, 1, false);
    await expect(refused).rejects.toThrow(/api: the repo path is a file, not a git clone/);
    await expect(refused).rejects.not.toThrow(/ENOTDIR/);

    await down(ctx, 1, true);
    expect(existsSync(slotRoot)).toBe(false);
  });
});

describe.skipIf(!dockerAvailable)("watch", () => {
  const slotRoot = () => path.join(dir, "slots", "unit", "1");

  function writeSlotCompose(service: object): void {
    mkdirSync(slotRoot(), { recursive: true });
    writeFileSync(
      path.join(slotRoot(), "compose.json"),
      JSON.stringify({ services: { api: service } }),
    );
  }

  function linkedClone(): string {
    const clone = path.join(slotRoot(), "api");
    const outside = path.join(dir, "outside");
    mkdirSync(path.join(clone, ".git"), { recursive: true });
    mkdirSync(outside);
    symlinkSync(
      outside,
      path.join(clone, "src"),
      process.platform === "win32" ? "junction" : "dir",
    );
    return path.join(clone, "src");
  }

  it("asks for 'slots up' when the slot has no compose file", async () => {
    await expect(watch(context(), 1)).rejects.toThrow(/run 'slots up' first/);
  });

  it("refuses to start when a bind path inside a clone is now a link", async () => {
    const ctx = context();
    writeSlotCompose({ volumes: [{ type: "bind", source: linkedClone(), target: "/app" }] });

    await expect(watch(ctx, 1)).rejects.toThrow(/symlink/);
  });

  it("refuses to start when a develop.watch path inside a clone is now a link", async () => {
    const ctx = context();
    writeSlotCompose({
      develop: { watch: [{ action: "sync", path: linkedClone(), target: "/app" }] },
    });

    await expect(watch(ctx, 1)).rejects.toThrow(/symlink/);
  });

  it("refuses to start when a bind path inside a worktree is now a link", async () => {
    const checkout = makeCheckout("wt");
    const outside = path.join(dir, "outside");
    mkdirSync(outside);
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, path.join(checkout, "src"), kind);
    writeState({ api: { worktree: checkout }, web: { branch: "b" } });
    writeSlotCompose({
      volumes: [{ type: "bind", source: path.join(checkout, "src"), target: "/app" }],
    });

    await expect(watch(context(), 1)).rejects.toThrow(/symlink/);
  });

  it("reports a corrupt compose.json as a SlotsError", async () => {
    const ctx = context();
    mkdirSync(slotRoot(), { recursive: true });
    writeFileSync(path.join(slotRoot(), "compose.json"), '{"services": ');

    await expect(watch(ctx, 1)).rejects.toThrow(/compose\.json is unreadable.*slots up/);
    await expect(watch(ctx, 1)).rejects.toThrow(SlotsError);
  });
});

describe.skipIf(!dockerAvailable)("stop and start", () => {
  const slotRoot = () => path.join(dir, "slots", "unit", "1");

  it.each([
    ["stop", stop],
    ["start", start],
  ])("%s asks for 'slots up' when the slot was never brought up", async (_name, command) => {
    await expect(command(context(), 1)).rejects.toThrow(
      "slot 1 was never brought up; run 'slots up 1'",
    );
  });

  it.each([
    ["stop", stop],
    ["start", start],
  ])("%s rejects a slot outside 1..maxSlots", async (_name, command) => {
    await expect(command(context(), 9)).rejects.toThrow(/between 1 and 3/);
  });

  it("start asks for 'slots up' when the slot has no containers", async () => {
    mkdirSync(slotRoot(), { recursive: true });
    writeFileSync(
      path.join(slotRoot(), "compose.json"),
      JSON.stringify({ services: { web: { image: "busybox" } } }),
    );

    await expect(start(context(), 1)).rejects.toThrow("slot 1 has no containers; run 'slots up 1'");
  });

  it("start refuses when a bind path inside a clone is now a link", async () => {
    const clone = path.join(slotRoot(), "api");
    const outside = path.join(dir, "outside");
    mkdirSync(path.join(clone, ".git"), { recursive: true });
    mkdirSync(outside);
    const source = path.join(clone, "src");
    symlinkSync(outside, source, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(
      path.join(slotRoot(), "compose.json"),
      JSON.stringify({
        services: { api: { volumes: [{ type: "bind", source, target: "/app" }] } },
      }),
    );

    await expect(start(context(), 1)).rejects.toThrow(/symlink/);
  });

  it("start reports a corrupt compose.json as a SlotsError", async () => {
    mkdirSync(slotRoot(), { recursive: true });
    writeFileSync(path.join(slotRoot(), "compose.json"), '{"services": ');

    await expect(start(context(), 1)).rejects.toThrow(/compose\.json is unreadable.*slots up/);
  });
});

describe.skipIf(!dockerAvailable)("slot lock", () => {
  const lockFile = () => path.join(dir, "slots", "unit", "1.lock");

  function writeLock(content: string): void {
    mkdirSync(path.dirname(lockFile()), { recursive: true });
    writeFileSync(lockFile(), content);
  }

  it.each([
    ["up", (ctx: CommandContext) => up(ctx, 1, { branch: "b" })],
    ["down", (ctx: CommandContext) => down(ctx, 1, true)],
    ["stop", (ctx: CommandContext) => stop(ctx, 1)],
    ["start", (ctx: CommandContext) => start(ctx, 1)],
  ])("%s refuses while a running process holds the lock, and keeps the lock", async (_n, run) => {
    writeLock(String(process.pid));

    await expect(run(context())).rejects.toThrow(
      `slot 1 is busy: another slots command (pid ${process.pid}) is running on it`,
    );
    expect(readFileSync(lockFile(), "utf8")).toBe(String(process.pid));
  });

  it("takes over the lock of a process that has finished, and releases it", async () => {
    const finished = execFileSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" });
    writeLock(finished.trim());

    await down(context(), 1, true);

    expect(existsSync(lockFile())).toBe(false);
  });

  it("takes over a lock file that holds no process id", async () => {
    writeLock("not a pid");

    await down(context(), 1, true);

    expect(existsSync(lockFile())).toBe(false);
  });

  it("releases the lock when the command throws", async () => {
    const ctx = context("hooks:\n  onDown: ['exit 1']\n");
    mkdirSync(slotFolder(), { recursive: true });

    await expect(down(ctx, 1, false)).rejects.toThrow(/exit 1/);

    expect(existsSync(lockFile())).toBe(false);
  });

  it("is not listed by ls as a slot", async () => {
    writeLock(String(process.pid));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await ls(context());

    expect(lines).toEqual(["No slots for 'unit'."]);
  });
});

describe.skipIf(!dockerAvailable)("down says what it deletes and keeps", () => {
  it("lists volumes, clone folders and worktrees before the hooks run", async () => {
    const checkout = makeCheckout("wt");
    writeState({ api: { worktree: checkout }, web: { branch: "b" } });
    mkdirSync(path.join(slotFolder(), "web"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await expect(down(context("hooks:\n  onDown: ['exit 1']\n"), 1, false)).rejects.toThrow(
      /exit 1/,
    );

    expect(lines).toEqual([
      "volumes to delete: none",
      `clone folders to delete: ${path.join(slotFolder(), "web")}`,
      `worktrees kept: ${checkout}`,
    ]);
  });
});

describe.skipIf(!dockerAvailable)("after an up that failed midway", () => {
  // ./api is not a Git repository, so the clone fails after slot.json was written
  it("ls shows the slot as not brought up, and down removes it with a leftover .partial folder", async () => {
    const ctx = context();
    await expect(up(ctx, 1, { branch: "b" })).rejects.toThrow(/git clone/);
    // slot.json is written only after clones succeed, so a failed up leaves none
    expect(existsSync(path.join(slotFolder(), "slot.json"))).toBe(false);
    mkdirSync(path.join(slotFolder(), "api.partial"));
    writeFileSync(path.join(slotFolder(), "api.partial", "half.txt"), "x");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await ls(ctx);
    expect(lines).toContain("slot 1  not brought up");

    await down(ctx, 1, false);
    expect(existsSync(slotFolder())).toBe(false);
  });
});

describe.skipIf(!dockerAvailable)("snapshots.seedOnUp", () => {
  const snapDir = () => path.join(dir, "slots", "unit", "snapshots", "default");
  const stateFile = () => path.join(slotFolder(), "slot.json");

  function writeSnapshot(dump: Buffer): void {
    mkdirSync(snapDir(), { recursive: true });
    writeFileSync(path.join(snapDir(), "0.dump"), dump);
    writeFileSync(
      path.join(snapDir(), "snapshot.json"),
      JSON.stringify({
        version: 1,
        timestamp: new Date().toISOString(),
        project: "unit",
        entries: [
          {
            service: "db",
            engine: "postgres",
            image: "postgres:17-alpine",
            format: "custom",
            file: "0.dump",
            sha256: createHash("sha256").update(dump).digest("hex"),
          },
        ],
      }),
    );
  }

  // A seed that fails after `compose up` created the container used to be invisible to
  // the next `up` (which only seeded fresh containers), leaving the slot "up" with an
  // empty database. The seed must be retried until slot.json records it.
  it(
    "retries a failed seed on the next up, then leaves the seeded database alone",
    { timeout: 300_000 },
    async () => {
      writeFileSync(
        path.join(dir, "docker-compose.yml"),
        "services:\n  db:\n    image: postgres:17-alpine\n    environment:\n      POSTGRES_HOST_AUTH_METHOD: trust\n",
      );
      const api = makeCheckout("wta");
      const web = makeCheckout("wtw");
      const ctx = context("snapshots:\n  seedOnUp: true\n");
      const worktrees = [`api=${api}`, `web=${web}`];
      const logs: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(line));

      try {
        // a dump pg_restore cannot read: the seed fails after the container exists
        writeSnapshot(Buffer.from("not a real dump"));
        await expect(up(ctx, 1, { worktrees })).rejects.toThrow(/exit 1/);

        const [dbContainer] = execFileSync(
          "docker",
          [
            "ps",
            "-aq",
            "--filter",
            "label=com.docker.compose.project=unit-slot1",
            "--filter",
            "label=com.docker.compose.service=db",
          ],
          { encoding: "utf8" },
        )
          .split("\n")
          .filter(Boolean);
        expect(dbContainer).toBeTruthy();

        // a dump the restore accepts, captured from the slot's own database
        writeSnapshot(
          execFileSync("docker", [
            "exec",
            dbContainer as string,
            "pg_dump",
            "-Fc",
            "-U",
            "postgres",
            "postgres",
          ]),
        );

        logs.length = 0;
        await up(ctx, 1, { worktrees });
        expect(logs).toContain("Reset 'db' from snapshot 'default'");
        let state = JSON.parse(readFileSync(stateFile(), "utf8")) as {
          seededServices?: string[];
        };
        expect(state.seededServices).toEqual(["db"]);

        // once slot.json records the seed, a re-up does not touch the database
        logs.length = 0;
        await up(ctx, 1, { worktrees });
        expect(logs).not.toContain("Reset 'db' from snapshot 'default'");
        state = JSON.parse(readFileSync(stateFile(), "utf8"));
        expect(state.seededServices).toEqual(["db"]);
      } finally {
        await down(ctx, 1, true).catch(() => {});
      }
    },
  );
});

describe("push", () => {
  const remote = () => {
    const bare = path.join(dir, "remote.git");
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" });
    return bare;
  };
  const pushable = (name: string, branch: string, bare: string) => {
    const repo = makeCheckout(name);
    execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
    execFileSync("git", ["checkout", "-b", branch], { cwd: repo });
    return repo;
  };

  it("refuses a slot that was never brought up", async () => {
    await expect(push(context(), 1)).rejects.toThrow(/does not exist/);
  });

  it("pushes the current branch of every repo to origin", async () => {
    const bare = remote();
    const api = pushable("wta", "api-work", bare);
    const web = pushable("wtw", "web-work", bare);
    writeState({ api: { worktree: api }, web: { worktree: web } });

    await push(context(), 1);

    const refs = execFileSync(
      "git",
      ["--git-dir", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
      { encoding: "utf8" },
    );
    expect(refs.trim().split("\n").sort()).toEqual(["api-work", "web-work"]);
  });

  it("pushes the valid repos, then rejects naming the repo on a detached HEAD", async () => {
    const bare = remote();
    const api = pushable("wta", "api-work", bare);
    const web = makeCheckout("wtw");
    execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: web });
    writeState({ api: { worktree: api }, web: { worktree: web } });
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const check = push(context(), 1);
      await expect(check).rejects.toThrow(SlotsError);
      await expect(check).rejects.toThrow(/skipped 1 repo.*web.*detached HEAD/s);
      expect(warnings.mock.calls.flat().join(" ")).toContain("detached HEAD");
    } finally {
      warnings.mockRestore();
    }
    const refs = execFileSync(
      "git",
      ["--git-dir", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
      { encoding: "utf8" },
    );
    // the valid repo was still pushed before the command failed
    expect(refs.trim()).toBe("api-work");
  });

  it("rejects when a repo folder is missing, and still pushes the rest", async () => {
    const bare = remote();
    const api = pushable("wta", "api-work", bare);
    const gone = path.join(dir, "gone");
    writeState({ api: { worktree: api }, web: { worktree: gone } });

    const check = push(context(), 1);
    await expect(check).rejects.toThrow(/skipped 1 repo.*web.*does not exist/s);
    await expect(check).rejects.toThrow(gone);

    const refs = execFileSync(
      "git",
      ["--git-dir", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
      { encoding: "utf8" },
    );
    expect(refs.trim()).toBe("api-work");
  });

  it("reports a folder that is not a git clone as its own reason", async () => {
    // a folder that exists but has no .git is neither missing nor detached: the
    // error must name the real reason so whoever reads it fixes the right thing
    const bare = remote();
    const web = pushable("wtw", "web-work", bare);
    const plain = path.join(dir, "plain");
    mkdirSync(plain, { recursive: true });
    writeState({ api: { worktree: plain }, web: { worktree: web } });

    const check = push(context(), 1);
    await expect(check).rejects.toThrow(/skipped 1 repo/);
    await expect(check).rejects.toThrow(/api: .*is not a git clone/);
  });

  it("lists every skipped repo in the error", async () => {
    const web = makeCheckout("wtw");
    execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: web });
    writeState({
      api: { worktree: path.join(dir, "gone") },
      web: { worktree: web },
    });

    const check = push(context(), 1);
    await expect(check).rejects.toThrow(/skipped 2 repo/);
    await expect(check).rejects.toThrow(/api: .*does not exist/);
    await expect(check).rejects.toThrow(/web: .*detached HEAD/);
  });
});

describe("servicesToStart", () => {
  const model = {
    services: {
      web: { depends_on: { api: { condition: "service_started" } } },
      api: { depends_on: { db: { condition: "service_started" }, cache: {} } },
      db: {},
      cache: {},
      worker: { depends_on: { db: {} } },
    },
  };

  it("returns null when no service is named", () => {
    expect(servicesToStart(model, [])).toBeNull();
  });

  it("adds the depends_on closure of the named services", () => {
    expect([...(servicesToStart(model, ["web"]) ?? [])].sort()).toEqual([
      "api",
      "cache",
      "db",
      "web",
    ]);
  });

  it("does not add services nothing depends on", () => {
    expect([...(servicesToStart(model, ["db"]) ?? [])]).toEqual(["db"]);
  });

  it("stops on a dependency cycle", () => {
    const cyclic = { services: { a: { depends_on: { b: {} } }, b: { depends_on: { a: {} } } } };
    expect([...(servicesToStart(cyclic, ["a"]) ?? [])].sort()).toEqual(["a", "b"]);
  });

  it("lists the valid services when a name is unknown", () => {
    expect(() => servicesToStart(model, ["nope"])).toThrow(
      "unknown service 'nope' (services: web, api, db, cache, worker)",
    );
  });
});

describe("servicesWithHealthcheck", () => {
  it("lists services with a healthcheck, not disabled ones or one-shot jobs", () => {
    const model = {
      services: {
        db: { healthcheck: { test: ["CMD", "pg_isready"] } },
        web: { healthcheck: { test: "curl -f localhost" } },
        off: { healthcheck: { disable: true } },
        none: { healthcheck: { test: ["NONE"] } },
        job: { restart: "no" },
        empty: { healthcheck: null },
      },
    };
    expect(servicesWithHealthcheck(model)).toEqual(["db", "web"]);
  });

  it("returns nothing when no service has one", () => {
    expect(servicesWithHealthcheck({ services: { a: {}, b: {} } })).toEqual([]);
    expect(servicesWithHealthcheck({ services: {} })).toEqual([]);
  });
});

describe("assertPortsFree", () => {
  const model = (ports: Record<string, unknown>[]) => ({ services: { web: { ports } } });

  async function holdTcp(): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const { port } = server.address() as AddressInfo;
    return { port, close: () => new Promise((resolve) => server.close(() => resolve())) };
  }

  it("names the service and port when another program holds a tcp port", async () => {
    const held = await holdTcp();
    try {
      const check = assertPortsFree(model([{ published: String(held.port), target: 80 }]));
      await expect(check).rejects.toThrow(SlotsError);
      await expect(check).rejects.toThrow(`web: 0.0.0.0:${held.port}/tcp (EADDRINUSE)`);
    } finally {
      await held.close();
    }
  });

  it("detects a held udp port", async () => {
    const socket = createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "0.0.0.0", resolve));
    const { port } = socket.address();
    try {
      await expect(
        assertPortsFree(model([{ published: String(port), target: 53, protocol: "udp" }])),
      ).rejects.toThrow(`web: 0.0.0.0:${port}/udp`);
    } finally {
      await new Promise<void>((resolve) => socket.close(resolve));
    }
  });

  it("passes for free ports and ignores entries without a published port", async () => {
    const held = await holdTcp();
    await held.close();
    await expect(
      assertPortsFree(model([{ published: String(held.port), target: 80 }, { target: 9000 }])),
    ).resolves.toBeUndefined();
  });
});
