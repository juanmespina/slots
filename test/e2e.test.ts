import { execFile, execFileSync, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Real Docker and real git. Needs Docker running and network access to pull images.
vi.setConfig({ testTimeout: 15 * 60_000, hookTimeout: 15 * 60_000 });

const repoRoot = path.resolve(import.meta.dirname, "..");
const cli = path.join(repoRoot, "dist", "cli.js");
const demo = path.join(repoRoot, "examples", "demo");

const id = `e2e${randomBytes(3).toString("hex")}`;
const projectOf = (slot: number) => `${id}-slot${slot}`;

let tmp: string;
let main: string;
let configFile: string;
let slotsDir: string;
const ports = { web: 0, db: 0 };

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  command: string,
  args: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<Result> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr });
      },
    );
  });
}

const describeResult = (result: Result) =>
  `exit ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`;

async function ok(result: Promise<Result>): Promise<string> {
  const finished = await result;
  if (finished.code !== 0) throw new Error(describeResult(finished));
  return finished.stdout;
}

const slots = (...args: string[]) => run("node", [cli, ...args, "--config", configFile]);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

// Every port the test will publish: base + slot * 100 for slots 0..3.
async function pickPorts(): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 8000) * 3;
    const candidate = { web: base, db: base + 1000 };
    const needed = [0, 1, 2, 3].flatMap((slot) => [
      candidate.web + slot * 100,
      candidate.db + slot * 100,
    ]);
    if ((await Promise.all(needed.map(isFree))).every(Boolean)) {
      Object.assign(ports, candidate);
      return;
    }
  }
  throw new Error("could not find free ports");
}

// The init test's api and db: 8 consecutive stride-100 ports, api = base, db = base + 400.
async function pickInitPorts(target: { api: number; db: number }): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 8000) * 3;
    const needed = [...Array(8).keys()].map((i) => base + i * 100);
    if ((await Promise.all(needed.map(isFree))).every(Boolean)) {
      Object.assign(target, { api: base, db: base + 400 });
      return;
    }
  }
  throw new Error("could not find free ports");
}

function containersIn(project: string, service?: string, all = false): string[] {
  const filters = ["--filter", `label=com.docker.compose.project=${project}`];
  if (service) filters.push("--filter", `label=com.docker.compose.service=${service}`);
  const out = execFileSync(
    "docker",
    ["ps", ...(all ? ["-a"] : []), ...filters, "--format", "{{.Names}}"],
    { encoding: "utf8" },
  );
  return out.split("\n").filter(Boolean);
}

const containers = (slot: number, service?: string, all = false) =>
  containersIn(projectOf(slot), service, all);

const volumes = (slot: number) =>
  execFileSync(
    "docker",
    ["volume", "ls", "--filter", `label=com.docker.compose.project=${projectOf(slot)}`, "-q"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean);

async function psql(slot: number, sql: string): Promise<string> {
  const [name] = containers(slot, "db");
  return (
    await ok(run("docker", ["exec", name as string, "psql", "-U", "postgres", "-tA", "-c", sql]))
  ).trim();
}

async function waitFor(what: string, check: () => Promise<boolean>, seconds = 90): Promise<void> {
  for (let i = 0; i < seconds; i++) {
    if (await check()) return;
    await sleep(1000);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const waitForPostgres = (slot: number) =>
  waitFor(`postgres of slot ${slot}`, async () => {
    const [name] = containers(slot, "db");
    return (
      !!name && (await run("docker", ["exec", name, "pg_isready", "-U", "postgres"])).code === 0
    );
  });

// nginx behind Docker Desktop's port forward can accept and close a connection while it starts,
// so a fetch right after `up` retries until the server answers.
async function fetchText(port: number, file = ""): Promise<string> {
  let text = "";
  await waitFor(`port ${port}`, async () => {
    try {
      text = await (await fetch(`http://127.0.0.1:${port}/${file}`)).text();
      return true;
    } catch {
      return false;
    }
  });
  return text;
}

function makeRepo(name: string, files: Record<string, string>): string {
  const dir = path.join(main, name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return dir;
}

function replaceAll(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replaceAll(from, to);
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "slots-e2e-"));
  main = path.join(tmp, "main");
  slotsDir = path.join(tmp, "slots");
  mkdirSync(main);
  await pickPorts();

  const web = makeRepo("web", {
    "site/index.html": "<h1>main</h1>\n",
    ".gitignore": ".env\nconfig/app.env\n",
  });
  writeFileSync(path.join(web, ".env"), `FROM_MAIN=1\nWEB_URL=http://localhost:${ports.web}\n`);
  mkdirSync(path.join(web, "config"));
  writeFileSync(path.join(web, "config", "app.env"), "APP=1\n");
  makeRepo("api", { "app.txt": "api\n" });

  let compose = readFileSync(path.join(demo, "docker-compose.yml"), "utf8");
  compose = replaceAll(compose, "demo_", `${id}_`);
  compose = replaceAll(compose, '"8080:80"', `"${ports.web}:80"`);
  // an ephemeral published port: Docker picks the host port, `slots` must print it
  compose = replaceAll(compose, `"${ports.web}:80"`, `"${ports.web}:80"\n      - "0:8080"`);
  compose = replaceAll(compose, '"5433:5432"', `"${ports.db}:5432"`);
  // `up` must return only after this check passes
  compose = replaceAll(
    compose,
    "      - db_data:/var/lib/postgresql/data",
    `      - db_data:/var/lib/postgresql/data\n    healthcheck:\n      test: ["CMD-SHELL", "pg_isready -U postgres"]\n      interval: 1s\n      start_period: 20s\n      retries: 60`,
  );
  compose = replaceAll(
    compose,
    "      - ./web/site:/usr/share/nginx/html:ro",
    `      - ./web/site:/usr/share/nginx/html:ro\n    healthcheck:\n      test: ["CMD-SHELL", "wget -q -O /dev/null 127.0.0.1 || exit 1"]\n      interval: 1s\n      start_period: 10s\n      retries: 60`,
  );
  writeFileSync(path.join(main, "docker-compose.yml"), compose);

  let config = readFileSync(path.join(demo, "slots.yaml"), "utf8");
  config = replaceAll(config, "name: demo", `name: ${id}`);
  config = replaceAll(config, "copy: [.env]", "copy: [.env, config/app.env]");
  config = replaceAll(config, "{port:8080}", `{port:${ports.web}}`);
  config += `slotsDir: ${slotsDir.replaceAll("\\", "/")}\n`;
  configFile = path.join(main, "slots.yaml");
  writeFileSync(configFile, config);

  execSync("pnpm build", { cwd: repoRoot, stdio: "ignore" });
});

afterAll(async () => {
  for (const slot of [1, 2, 3]) {
    await slots("down", String(slot), "--force");
    await run("docker", [
      "compose",
      "-p",
      projectOf(slot),
      "down",
      "--volumes",
      "--remove-orphans",
    ]);
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("crash-safe snapshots", () => {
  it("resets one live slot exactly in under five seconds without touching main or slot two", async () => {
    const name = `${id}-snap`;
    const source = `${name}-main`;
    const composeFile = path.join(tmp, "snapshot-compose.yaml");
    const snapshotConfig = path.join(tmp, "snapshot-slots.yaml");
    writeFileSync(
      composeFile,
      `name: ${source}\nservices:\n  db:\n    image: postgres:17-alpine\n    environment:\n      POSTGRES_PASSWORD: snapshot-secret\n    volumes:\n      - data:/var/lib/postgresql/data\n    healthcheck:\n      test: [CMD-SHELL, "pg_isready -U postgres"]\n      interval: 1s\n      retries: 60\n  files:\n    image: busybox:1.37\n    command: [sleep, '3600']\n    volumes:\n      - files:/data\nvolumes:\n  data: {}\n  files: {}\n`,
    );
    writeFileSync(
      snapshotConfig,
      `name: ${name}\ncompose: ${composeFile.replaceAll("\\", "/")}\nslotsDir: ${slotsDir.replaceAll("\\", "/")}\nrepos:\n  - name: api\n    path: ${path.join(main, "api").replaceAll("\\", "/")}\n    branchFrom: main\nsnapshots:\n  seedOnUp: true\nhooks:\n  onUp:\n    - node -e "require('node:fs').writeFileSync('reset-hook', 'ran')"\n`,
    );
    const command = (...args: string[]) => run("node", [cli, ...args, "--config", snapshotConfig]);
    const sql = (project: string, query: string) =>
      ok(
        run("docker", [
          "exec",
          containersIn(project, "db")[0] as string,
          "psql",
          "-U",
          "postgres",
          "-tA",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          query,
        ]),
      ).then((out) => out.trim());
    try {
      await ok(run("docker", ["compose", "-f", composeFile, "up", "-d", "--wait"]));
      await sql(
        source,
        "CREATE TABLE snapshot_rows(id integer primary key, value text); INSERT INTO snapshot_rows VALUES (1, 'before'), (2, 'café');",
      );
      const mainId = containersIn(source, "db")[0];
      await ok(
        run("docker", [
          "exec",
          containersIn(source, "files")[0] as string,
          "sh",
          "-c",
          "printf from-main >/data/test.txt",
        ]),
      );
      const captured = await command("snapshot", "--json");
      expect(captured.code, describeResult(captured)).toBe(0);
      const captureResult = JSON.parse(captured.stdout) as {
        ok: boolean;
        name: string;
        entries: number;
      };
      expect(captureResult).toMatchObject({ ok: true, name: "default", entries: 2 });
      expect(captured.stderr).toContain("running source containers");
      expect(
        readFileSync(path.join(slotsDir, name, "snapshots", "default", "1.tar")).includes(
          Buffer.from("test.txt"),
        ),
      ).toBe(true);
      const saved = JSON.parse(
        readFileSync(path.join(slotsDir, name, "snapshots", "default", "snapshot.json"), "utf8"),
      ) as { entries: { format: string }[] };
      expect(saved.entries[0]?.format).toBe("custom");
      const listed = JSON.parse(await ok(command("snapshot", "ls", "--json"))) as {
        snapshots: { name: string }[];
      };
      expect(listed.snapshots.map((entry) => entry.name)).toEqual(["default"]);
      await ok(command("up", "snapshot-one", "--branch", "snapshot/one"));
      await ok(command("up", "snapshot-two", "--branch", "snapshot/two"));
      expect(await sql(`${name}-slot1`, "SELECT id, value FROM snapshot_rows ORDER BY id")).toBe(
        "1|before\n2|café",
      );
      await sql(source, "INSERT INTO snapshot_rows VALUES (3, 'main-after-snapshot')");
      await sql(`${name}-slot2`, "UPDATE snapshot_rows SET value = 'slot-two' WHERE id = 1");
      await ok(command("up", "snapshot-two", "--branch", "snapshot/two"));
      const slotFiles = containersIn(`${name}-slot1`, "files")[0] as string;
      await ok(run("docker", ["exec", slotFiles, "sh", "-c", "printf kept >/data/slot.txt"]));
      await sql(
        `${name}-slot1`,
        "DROP TABLE snapshot_rows; CREATE TABLE accidental(value text); INSERT INTO accidental VALUES ('broken')",
      );
      const before = containersIn(`${name}-slot1`, "db");
      const hook = path.join(slotsDir, name, "1", "reset-hook");
      rmSync(hook);
      const active = sql(
        `${name}-slot1`,
        "SET application_name = 'slots-reset-test'; SELECT pg_sleep(60)",
      ).catch(() => "terminated");
      await waitFor(
        "active reset connection",
        async () =>
          (await sql(
            `${name}-slot1`,
            "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'slots-reset-test'",
          )) === "1",
      );
      const start = performance.now();
      const restored = await command("reset", "snapshot-one", "--json");
      expect(restored.code, describeResult(restored)).toBe(0);
      const resetResult = JSON.parse(restored.stdout) as {
        ok: boolean;
        alias: string;
        slot: number;
        snapshot: string;
        restored: string[];
        skipped: string[];
      };
      expect(resetResult).toMatchObject({
        ok: true,
        alias: "snapshot-one",
        slot: 1,
        snapshot: "default",
        restored: ["db"],
        skipped: ["files"],
      });
      expect(restored.stderr).toContain("skipping volume");
      const elapsed = performance.now() - start;
      console.log(`snapshot reset elapsed: ${Math.round(elapsed)}ms`);
      expect(elapsed).toBeLessThan(5000);
      expect(await active).toBe("terminated");
      expect(existsSync(hook)).toBe(false);
      expect(await sql(`${name}-slot1`, "SELECT id, value FROM snapshot_rows ORDER BY id")).toBe(
        "1|before\n2|café",
      );
      expect(await sql(`${name}-slot1`, "SELECT to_regclass('accidental') IS NULL")).toBe("t");
      expect(await sql(source, "SELECT count(*) FROM snapshot_rows")).toBe("3");
      expect(await sql(`${name}-slot2`, "SELECT value FROM snapshot_rows WHERE id = 1")).toBe(
        "slot-two",
      );
      expect(containersIn(source, "db")[0]).toBe(mainId);
      expect(containersIn(`${name}-slot1`, "db")).toEqual(before);
      expect((await ok(run("docker", ["exec", slotFiles, "cat", "/data/slot.txt"]))).trim()).toBe(
        "kept",
      );
      await ok(command("reset", "snapshot-one", "--hooks", "db"));
      expect(readFileSync(hook, "utf8")).toBe("ran");
      const removed = JSON.parse(await ok(command("snapshot", "rm", "default", "--json"))) as {
        removed: string;
      };
      expect(removed.removed).toBe("default");
      expect(JSON.parse(await ok(command("snapshot", "ls", "--json")))).toEqual({
        ok: true,
        snapshots: [],
      });
    } finally {
      await command("down", "snapshot-one", "--force");
      await command("down", "snapshot-two", "--force");
      for (const project of [source, `${name}-slot1`, `${name}-slot2`]) {
        await run("docker", [
          "compose",
          "-f",
          composeFile,
          "-p",
          project,
          "down",
          "--volumes",
          "--remove-orphans",
        ]);
      }
    }
  });
});

describe("two slots at once", () => {
  it("up 1 and up 2 run together without collisions", async () => {
    const [first, second] = await Promise.all([
      slots("up", "1", "--branch", "feature/one"),
      slots("up", "2", "--branch", "feature/two"),
    ]);
    expect(first.code, describeResult(first)).toBe(0);
    expect(second.code, describeResult(second)).toBe(0);

    const one = containers(1);
    const two = containers(2);
    expect(one).toHaveLength(2);
    expect(two).toHaveLength(2);
    expect(new Set([...one, ...two]).size).toBe(4);
    expect([...one, ...two].filter((name) => name.startsWith(`${id}_`))).toEqual([]);

    // up waited for the healthcheck, so the database is healthy right away
    for (const slot of [1, 2]) {
      const [db] = containers(slot, "db");
      const health = execFileSync(
        "docker",
        ["inspect", "--format", "{{.State.Health.Status}}", db as string],
        { encoding: "utf8" },
      );
      expect(health.trim()).toBe("healthy");
    }

    // env files that hold a port the slot moves get a warning with the key and port, no value
    expect(second.stderr).toContain(
      `[web] .env: WEB_URL contains port ${ports.web}, which slot 2 publishes as ${ports.web + 200}; use {port:${ports.web}} in env.set`,
    );
    expect(second.stderr).not.toContain("localhost:");

    // the ephemeral published port shows the host port Docker assigned, never localhost:0
    for (const result of [first, second]) {
      expect(result.stdout).toMatch(/web: http:\/\/localhost:\d+ -> 8080/);
      expect(result.stdout).not.toContain("localhost:0");
    }
  });

  it("publishes every service on the slot's own port", async () => {
    expect(await fetchText(ports.web + 100)).toContain("main");
    expect(await fetchText(ports.web + 200)).toContain("main");
    await expect(fetch(`http://127.0.0.1:${ports.web}/`)).rejects.toThrow();
  });

  it("serves each slot's own copy of the code", async () => {
    writeFileSync(path.join(slotsDir, id, "1", "web", "site", "slot.txt"), "one");
    writeFileSync(path.join(slotsDir, id, "2", "web", "site", "slot.txt"), "two");

    expect(await fetchText(ports.web + 100, "slot.txt")).toBe("one");
    expect(await fetchText(ports.web + 200, "slot.txt")).toBe("two");
    expect(existsSync(path.join(main, "web", "site", "slot.txt"))).toBe(false);
  });

  it("keeps the main checkouts untouched", () => {
    for (const repo of ["web", "api"]) {
      const dir = path.join(main, repo);
      expect(git(dir, "branch", "--show-current")).toBe("main");
      expect(git(dir, "branch", "--format=%(refname:short)")).toBe("main");
      expect(git(dir, "status", "--short")).toBe("");
    }
  });

  it("copies .env from the main checkout and applies env.set with the slot port", () => {
    const env = readFileSync(path.join(slotsDir, id, "2", "web", ".env"), "utf8");
    expect(env).toContain("FROM_MAIN=1");
    expect(env).toContain(`SLOT_PORT=${ports.web + 200}`);
  });

  it("gives each slot its own database", async () => {
    await waitForPostgres(1);
    await waitForPostgres(2);

    await psql(1, "create table t(v text)");
    await psql(1, "insert into t values ('one')");
    await expect(psql(2, "select * from t")).rejects.toThrow(/does not exist/);

    await psql(2, "create table t(v text)");
    await psql(2, "insert into t values ('two')");

    expect(await psql(1, "select v from t")).toBe("one");
    expect(await psql(2, "select v from t")).toBe("two");
  });

  it("does not interpolate literal dollar signs a second time", async () => {
    const [name] = containers(1, "db");
    const literal = await ok(run("docker", ["exec", name as string, "printenv", "LITERAL"]));
    expect(literal.trim()).toBe("a$b");
  });

  it("re-running up on a running slot reuses the clone and keeps it serving", async () => {
    const marker = path.join(slotsDir, id, "1", "web", "rerun.txt");
    writeFileSync(marker, "kept");

    const again = await slots("up", "1", "--branch", "feature/one");

    expect(again.code, describeResult(again)).toBe(0);
    expect(readFileSync(marker, "utf8")).toBe("kept");
    expect(git(path.join(slotsDir, id, "1", "web"), "branch", "--show-current")).toBe(
      "feature/one",
    );
    expect(containers(1)).toHaveLength(2);
    expect(await fetchText(ports.web + 100)).toContain("main");

    rmSync(marker);
  });

  it("lists both slots with their branches", async () => {
    const out = await ok(slots("ls"));
    expect(out).toContain("slot 1");
    expect(out).toContain("slot 2");
    expect(out).toContain(`web: feature/one  ${path.join(slotsDir, id, "1", "web")}`);
    expect(out).toContain(`api: feature/two  ${path.join(slotsDir, id, "2", "api")}`);
    // ls resolves the ephemeral published port to the one Docker assigned
    expect(out).toMatch(/web: http:\/\/localhost:\d+ -> 8080/);
    expect(out).not.toContain("localhost:0");
  });
});

describe("working in the clone", () => {
  const clone = (slot: number, repo: string) => path.join(slotsDir, id, String(slot), repo);

  it("has the slot branch checked out and normal host git works", () => {
    expect(git(clone(1, "web"), "branch", "--show-current")).toBe("feature/one");
    expect(git(clone(2, "api"), "branch", "--show-current")).toBe("feature/two");
    expect(git(clone(1, "api"), "status", "--short")).toBe("");
  });

  it("has no workspace container", () => {
    expect(containers(1, "workspace")).toEqual([]);
  });
});

describe("down", () => {
  it("refuses while the slot has uncommitted changes", async () => {
    // slot.txt was written into the web clone by an earlier test
    rmSync(path.join(slotsDir, id, "1", "web", "site", "slot.txt"));
    const dirty = path.join(slotsDir, id, "1", "api", "dirty.txt");
    writeFileSync(dirty, "work in progress");

    const result = await slots("down", "1");

    expect(result.code).toBe(4);
    expect(result.stderr).toContain("api: uncommitted changes");
    expect(containers(1)).toHaveLength(2);
    expect(existsSync(dirty)).toBe(true);

    rmSync(dirty);
  });

  it("refuses while the slot has commits that were not pushed", async () => {
    const api = path.join(slotsDir, id, "1", "api");
    writeFileSync(path.join(api, "work.txt"), "committed");
    git(api, "add", ".");
    git(api, "commit", "-m", "local work");

    const result = await slots("down", "1");

    expect(result.code).toBe(4);
    expect(result.stderr).toContain("api: 1 commit(s) not pushed");
    expect(containers(1)).toHaveLength(2);
    expect(existsSync(api)).toBe(true);
  });

  it("accepts the commit once it is pushed from the clone with plain git", async () => {
    const api = path.join(slotsDir, id, "1", "api");
    git(api, "push", "origin", "feature/one");

    expect(git(path.join(main, "api"), "log", "-1", "--format=%s", "feature/one")).toBe(
      "local work",
    );
    expect(git(path.join(main, "api"), "branch", "--show-current")).toBe("main");

    writeFileSync(path.join(api, "more.txt"), "more");
    git(api, "add", ".");
    git(api, "commit", "-m", "after the push");
    const result = await slots("down", "1");
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("api: 1 commit(s) not pushed");

    git(api, "reset", "--hard", "HEAD~1");
  });

  it("removes slot 1 completely and leaves slot 2 running", async () => {
    await ok(slots("down", "1"));

    expect(containers(1, undefined, true)).toEqual([]);
    expect(volumes(1)).toEqual([]);
    expect(existsSync(path.join(slotsDir, id, "1"))).toBe(false);

    expect(containers(2)).toHaveLength(2);
    expect(await psql(2, "select v from t")).toBe("two");
    expect(await fetchText(ports.web + 200, "slot.txt")).toBe("two");
  });

  it("removes a dirty slot with --force", async () => {
    writeFileSync(path.join(slotsDir, id, "2", "api", "dirty.txt"), "x");

    await ok(slots("down", "2", "--force"));

    expect(containers(2, undefined, true)).toEqual([]);
    expect(volumes(2)).toEqual([]);
    expect(existsSync(path.join(slotsDir, id, "2"))).toBe(false);
  });
});

describe("worktree mode", () => {
  const worktree = () => path.join(tmp, "wt-web");
  const page = () => path.join(worktree(), "site", "index.html");

  it("serves uncommitted and new files of the worktree", async () => {
    git(path.join(main, "web"), "worktree", "add", worktree(), "-b", "task-wt");
    writeFileSync(page(), "<h1>uncommitted</h1>\n");
    writeFileSync(path.join(worktree(), "site", "new.txt"), "brand new");

    const up = await slots("up", "1", "--branch", "feature/wt", "--worktree", `web=${worktree()}`);

    expect(up.code, describeResult(up)).toBe(0);
    expect(await fetchText(ports.web + 100)).toContain("uncommitted");
    expect(await fetchText(ports.web + 100, "new.txt")).toBe("brand new");
  });

  it("copies missing env files into the worktree and gives env.set to the service", async () => {
    // both files are gitignored, so they do not dirty the worktree's status
    expect(git(worktree(), "status", "--short")).toBe(
      ["M site/index.html", "?? site/new.txt"].join("\n"),
    );
    expect(readFileSync(path.join(worktree(), ".env"), "utf8")).toContain(
      `WEB_URL=http://localhost:${ports.web}`,
    );
    expect(existsSync(path.join(worktree(), "config", "app.env"))).toBe(true);

    const [name] = containers(1, "web");
    const value = await ok(run("docker", ["exec", name as string, "printenv", "SLOT_PORT"]));
    expect(value.trim()).toBe(String(ports.web + 100));

    const again = await slots(
      "up",
      "1",
      "--branch",
      "feature/wt",
      "--worktree",
      `web=${worktree()}`,
    );
    expect(again.stderr).toContain("apps that read .env themselves will not see them");
  });

  it("lists the worktree and refuses to switch the repo to a clone", async () => {
    const out = await ok(slots("ls"));
    expect(out).toContain(`web: worktree ${realpathSync.native(worktree())} (task-wt)`);
    expect(out).toContain(`api: feature/wt  ${path.join(slotsDir, id, "1", "api")}`);

    const clone = await slots("up", "1", "--branch", "feature/wt");
    expect(clone.code).toBe(1);
    expect(clone.stderr).toContain("Run 'slots down 1' first");
  });

  it("context finds the slot from the worktree folder and prints the port and status", async () => {
    const out = await ok(run("node", [cli, "context", "--config", configFile], worktree()));

    expect(out).toContain(`slot 1 (${id})`);
    expect(out).toContain(`localhost:${ports.web + 100}`);
    expect(out).toMatch(/host localhost:\d+, other containers web:8080/);
    expect(out).not.toContain("localhost:0");
    expect(out).toMatch(/web: running/);
    const state = JSON.parse(readFileSync(path.join(slotsDir, id, "1", "slot.json"), "utf8"));
    expect(state.config).toBe(configFile);
  });

  it("down removes the slot and leaves the worktree with its uncommitted files", async () => {
    await ok(slots("down", "1"));

    expect(containers(1, undefined, true)).toEqual([]);
    expect(existsSync(path.join(slotsDir, id, "1"))).toBe(false);
    expect(readFileSync(page(), "utf8")).toBe("<h1>uncommitted</h1>\n");
    expect(readFileSync(path.join(worktree(), "site", "new.txt"), "utf8")).toBe("brand new");
    expect(git(worktree(), "branch", "--show-current")).toBe("task-wt");
  });
});

describe("up with a service name", () => {
  it("starts only that service and its dependencies", async () => {
    const up = await slots("up", "1", "--branch", "feature/subset", "db");

    expect(up.code, describeResult(up)).toBe(0);
    expect(containers(1, "db")).toHaveLength(1);
    expect(containers(1, "web", true)).toEqual([]);
    expect(up.stdout).toContain(`db: http://localhost:${ports.db + 100}`);
    expect(up.stdout).not.toContain(`web: http://localhost`);
    await ok(slots("down", "1", "--force"));
  });

  it("refuses an unknown service and lists the valid ones", async () => {
    const up = await slots("up", "1", "--branch", "feature/subset", "nope");

    expect(up.code).toBe(1);
    expect(up.stderr).toContain("unknown service 'nope' (services: ");
    expect(existsSync(path.join(slotsDir, id, "1"))).toBe(false);
  });

  // `start` waited for every healthchecked service in the model, which made
  // compose create and wait on services that were never brought up
  it("stop and start after a partial up touch only the created services", async () => {
    const up = await slots("up", "1", "--branch", "feature/partial", "db");
    expect(up.code, describeResult(up)).toBe(0);
    expect(containers(1, "web", true)).toEqual([]);

    await ok(slots("stop", "1"));
    const started = await slots("start", "1");

    expect(started.code, describeResult(started)).toBe(0);
    expect(containers(1, "web", true)).toEqual([]);
    await waitForPostgres(1);
    await ok(slots("down", "1", "--force"));
  });
});

describe("volume seeding", () => {
  const mainCompose = () => path.join(main, "docker-compose.yml");
  const seedFile = () => path.join(main, "slots-seed.yaml");
  // a real project named "main" could live on a developer machine; never collide with it
  const mainProject = `${id}-main`;

  afterEach(async () => {
    for (const slot of [1, 2]) await slots("down", String(slot), "--force");
    await run("docker", ["compose", "-p", mainProject, "-f", mainCompose(), "down", "-v"]);
  });

  it("copies the main stack's volume into fresh slots and keeps existing data", async () => {
    await ok(run("docker", ["compose", "-p", mainProject, "-f", mainCompose(), "up", "-d", "db"]));
    // the bootstrap server answers on the socket and then restarts; it does not listen on
    // TCP, so a query over TCP only passes on the final server
    await waitFor("main db", async () => {
      const probe = await run("docker", [
        "exec",
        `${id}_db`,
        "psql",
        "-h",
        "127.0.0.1",
        "-U",
        "postgres",
        "-tA",
        "-c",
        "select 1",
      ]);
      return probe.code === 0;
    });
    await ok(
      run("docker", [
        "exec",
        `${id}_db`,
        "psql",
        "-U",
        "postgres",
        "-c",
        "create table t(v text); insert into t values ('main')",
      ]),
    );
    // a stopped source gives a clean copy instead of a crash-recovery image
    await ok(run("docker", ["compose", "-p", mainProject, "-f", mainCompose(), "stop", "db"]));

    // slot 1 seeds with an explicit source project matching the stack that is running
    const base = readFileSync(configFile, "utf8");
    writeFileSync(seedFile(), `${base}\nvolumes: { copy: [db_data], from: ${mainProject} }\n`);
    const one = await run("node", [
      cli,
      "up",
      "1",
      "--branch",
      "feature/seed",
      "--config",
      seedFile(),
    ]);
    expect(one.code, describeResult(one)).toBe(0);
    expect(one.stdout).toContain(`db_data: copied ${mainProject}_db_data`);
    await waitForPostgres(1);
    expect(await psql(1, "select v from t")).toBe("main");

    // slot 2 seeds with copy:true (every named volume)
    writeFileSync(seedFile(), `${base}\nvolumes: { copy: true, from: ${mainProject} }\n`);
    const two = await run("node", [
      cli,
      "up",
      "2",
      "--branch",
      "feature/seed",
      "--config",
      seedFile(),
    ]);
    expect(two.code, describeResult(two)).toBe(0);
    await waitForPostgres(2);
    expect(await psql(2, "select v from t")).toBe("main");
    await psql(2, "insert into t values ('two')");

    // a slot volume that already holds data is kept on the next up
    const again = await run("node", [
      cli,
      "up",
      "2",
      "--branch",
      "feature/seed",
      "--config",
      seedFile(),
    ]);
    expect(again.code, describeResult(again)).toBe(0);
    expect(again.stderr + again.stdout).toContain("already holds data; kept it");
    expect(await psql(2, "select string_agg(v, ',') from t")).toBe("main,two");
  });
});

describe("stop and start", () => {
  it("stop keeps containers and volumes, start brings the same data back", async () => {
    const up = await slots("up", "1", "--branch", "feature/stop");
    expect(up.code, describeResult(up)).toBe(0);
    await waitForPostgres(1);
    await psql(1, "create table t(v text)");
    await psql(1, "insert into t values ('kept')");
    const volumeNames = volumes(1);
    expect(volumeNames.length).toBeGreaterThan(0);

    await ok(slots("stop", "1"));

    expect(containers(1)).toEqual([]);
    expect(containers(1, undefined, true)).toHaveLength(2);
    expect(volumes(1)).toEqual(volumeNames);
    expect(existsSync(path.join(slotsDir, id, "1", "web"))).toBe(true);

    await ok(slots("start", "1"));

    expect(containers(1)).toHaveLength(2);
    await waitForPostgres(1);
    expect(await psql(1, "select v from t")).toBe("kept");
    expect(await fetchText(ports.web + 100)).toContain("main");

    const down = await ok(slots("down", "1"));
    expect(down).toContain(`volumes to delete: ${volumeNames.join(", ")}`);
    expect(down).toContain(
      `clone folders to delete: ${path.join(slotsDir, id, "1", "web")}, ${path.join(slotsDir, id, "1", "api")}`,
    );
    expect(down).toContain("worktrees kept: none");
    expect(volumes(1)).toEqual([]);
  });

  it("start refuses when another program took a port of the stopped slot", async () => {
    await ok(slots("up", "1", "--branch", "feature/stop"));
    await ok(slots("stop", "1"));
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(ports.web + 100, "0.0.0.0", resolve));
    try {
      const start = await slots("start", "1");

      expect(start.code).toBe(4);
      expect(start.stderr).toContain("host ports are not available");
      expect(containers(1)).toEqual([]);
    } finally {
      await new Promise((resolve) => taken.close(resolve));
    }
    await ok(slots("down", "1", "--force"));
  });
});

describe("recovery after an up that failed midway", () => {
  const webGit = () => path.join(main, "web", ".git");
  const brokenGit = () => path.join(main, "web", ".git.off");

  it("lists the slot as not brought up, then up succeeds and down removes it with a .partial folder", async () => {
    renameSync(webGit(), brokenGit());
    let failed: Result;
    try {
      failed = await slots("up", "1", "--branch", "feature/recover");
    } finally {
      renameSync(brokenGit(), webGit());
    }
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("git clone");
    expect(await ok(slots("ls"))).toContain("slot 1  not brought up");

    const again = await slots("up", "1", "--branch", "feature/recover");
    expect(again.code, describeResult(again)).toBe(0);
    expect(containers(1)).toHaveLength(2);

    mkdirSync(path.join(slotsDir, id, "1", "web.partial"));
    await ok(slots("down", "1"));
    expect(existsSync(path.join(slotsDir, id, "1"))).toBe(false);
    expect(containers(1, undefined, true)).toEqual([]);
  });
});

describe("host file operations do not follow links planted in a slot", () => {
  const webClone = () => path.join(slotsDir, id, "3", "web");
  const outside = () => path.join(tmp, "outside");
  const linkDir = (target: string, link: string) =>
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  it("refuses a linked folder in an env.copy path and leaves the folder outside the slot alone", async () => {
    const first = await slots("up", "3", "--branch", "feature/links");
    expect(first.code, describeResult(first)).toBe(0);
    mkdirSync(outside());
    writeFileSync(path.join(outside(), "keep.txt"), "keep");
    rmSync(path.join(webClone(), "config"), { recursive: true });
    linkDir(outside(), path.join(webClone(), "config"));

    const again = await slots("up", "3", "--branch", "feature/links");

    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/symlink/);
    expect(readdirSync(outside())).toEqual(["keep.txt"]);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a linked .env and does not write through it",
    async () => {
      rmSync(path.join(webClone(), "config"));
      mkdirSync(path.join(webClone(), "config"));
      const target = path.join(tmp, "outside.env");
      writeFileSync(target, "SECRET=1\n");
      rmSync(path.join(webClone(), ".env"));
      symlinkSync(target, path.join(webClone(), ".env"), "file");

      const again = await slots("up", "3", "--branch", "feature/links");

      expect(again.code).toBe(1);
      expect(again.stderr).toMatch(/symlink/);
      expect(readFileSync(target, "utf8")).toBe("SECRET=1\n");
    },
  );

  it("refuses a link at a path that docker would bind-mount, and mounts nothing", async () => {
    // earlier tests left links behind; restore real files so only the mount path is wrong
    rmSync(path.join(webClone(), "config"), { recursive: true, force: true });
    mkdirSync(path.join(webClone(), "config"));
    rmSync(path.join(webClone(), ".env"), { force: true });
    writeFileSync(path.join(webClone(), ".env"), "FROM_MAIN=1\n");

    const webBefore = containers(3, "web");
    const idBefore = await ok(
      run("docker", ["inspect", "--format", "{{.Id}}", webBefore[0] as string]),
    );
    const secretDir = path.join(tmp, "secret-site");
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(path.join(secretDir, "index.html"), "<h1>host secret</h1>");
    rmSync(path.join(webClone(), "site"), { recursive: true });
    linkDir(secretDir, path.join(webClone(), "site"));

    const again = await slots("up", "3", "--branch", "feature/links");

    expect(again.code, describeResult(again)).toBe(1);
    expect(again.stderr).toMatch(/symlink/);
    // up stopped before compose: the service container was not recreated
    expect(containers(3, "web")).toEqual(webBefore);
    expect(
      await ok(run("docker", ["inspect", "--format", "{{.Id}}", webBefore[0] as string])),
    ).toBe(idBefore);
    expect(readFileSync(path.join(secretDir, "index.html"), "utf8")).toBe("<h1>host secret</h1>");
  });

  it("removes the slot without touching what the links point to", async () => {
    await slots("down", "3", "--force");
    expect(readFileSync(path.join(outside(), "keep.txt"), "utf8")).toBe("keep");
  });
});

const slotsWith = (file: string, ...args: string[]) =>
  run("node", [cli, ...args, "--config", file]);

const containersOf = (project: string): string[] =>
  execFileSync(
    "docker",
    ["ps", "--filter", `label=com.docker.compose.project=${project}`, "--format", "{{.Names}}"],
    { encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean)
    .sort();

const containerIdsOf = (project: string): string[] =>
  execFileSync("docker", ["ps", "-q", "--filter", `label=com.docker.compose.project=${project}`], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    .sort();

describe("multi-file compose with profiles and port rewriting", () => {
  const multi = () => path.join(tmp, "multi");
  const multiName = `${id}-multi`;
  const multiConfig = () => path.join(multi(), "slots.yaml");
  const multiProject = (slot: number) => `${multiName}-slot${slot}`;
  // a port distinct from the demo slots so all of them can coexist
  const base = () => ports.web + 500;

  beforeAll(() => {
    mkdirSync(multi(), { recursive: true });
    const site = path.join(main, "web", "site").replaceAll("\\", "/");
    writeFileSync(
      path.join(multi(), "compose.yaml"),
      `name: ${multiName}
services:
  web:
    image: nginx:alpine
    ports:
      - "${base()}:80"
    volumes:
      - ${site}:/usr/share/nginx/html:ro
    environment:
      APP_URL: "http://localhost:${base()}"
`,
    );
    writeFileSync(
      path.join(multi(), "compose.override.yaml"),
      `services:
  web:
    environment:
      FROM_OVERRIDE: "yes"
  tools:
    image: nginx:alpine
    profiles: ["tools"]
`,
    );
    writeFileSync(
      multiConfig(),
      `name: ${multiName}
slotsDir: ${slotsDir.replaceAll("\\", "/")}
profiles: [tools]
rewriteComposePorts: true
repos:
  - name: web
    path: ../main/web
    branchFrom: main
services:
  web:
    env: { FROM_SLOTS: "slot {slot} on {port:${base()}}" }
`,
    );
  });

  afterAll(async () => {
    for (const slot of [1, 2]) {
      await slotsWith(multiConfig(), "down", String(slot), "--force");
      await run("docker", [
        "compose",
        "-p",
        multiProject(slot),
        "down",
        "--volumes",
        "--remove-orphans",
      ]);
    }
  });

  it("merges compose.yaml + compose.override.yaml, enables profiles, rewrites env ports", async () => {
    const result = await slotsWith(multiConfig(), "up", "1", "--branch", "multi-work");
    expect(result.code, describeResult(result)).toBe(0);

    // web from the base file + tools from the override, started because of --profile
    expect(containersOf(multiProject(1))).toHaveLength(2);
    // the override file's environment made it into the merged model
    const env = await ok(
      run("docker", ["exec", `${multiProject(1)}-web-1`, "printenv", "FROM_OVERRIDE"]),
    );
    expect(env.trim()).toBe("yes");
    // rewriteComposePorts shifted the declared APP_URL to the slot port
    const appUrl = await ok(
      run("docker", ["exec", `${multiProject(1)}-web-1`, "printenv", "APP_URL"]),
    );
    expect(appUrl.trim()).toBe(`http://localhost:${base() + 100}`);
    // services.web.env rendered its templates for slot 1
    const fromSlots = await ok(
      run("docker", ["exec", `${multiProject(1)}-web-1`, "printenv", "FROM_SLOTS"]),
    );
    expect(fromSlots.trim()).toBe(`slot 1 on ${base() + 100}`);
    expect(result.stdout).toContain(`rewrote environment APP_URL port ${base()}`);
    expect(await fetchText(base() + 100)).toContain("main");
  });

  it("warns about an unshifted environment port when rewriting is off", async () => {
    const plain = path.join(multi(), "slots-plain.yaml");
    writeFileSync(
      plain,
      readFileSync(multiConfig(), "utf8").replace("rewriteComposePorts: true\n", ""),
    );
    const result = await slotsWith(plain, "up", "2", "--branch", "multi-work");
    expect(result.code, describeResult(result)).toBe(0);
    expect(result.stderr).toContain(
      `service 'web': environment APP_URL contains port ${base()}, which slot 2 publishes as ${base() + 200}`,
    );
    expect(result.stderr).not.toContain("localhost:");
    await slotsWith(plain, "down", "2", "--force");
  });
});

describe("slots focus", () => {
  const index = (slot: number) =>
    path.join(slotsDir, id, String(slot), "web", "site", "index.html");

  it("forwards the canonical port to the focused slot without restarting containers", async () => {
    await ok(slots("up", "1", "--branch", "focus-one"));
    await ok(slots("up", "2", "--branch", "focus-two"));
    writeFileSync(index(1), "<h1>slot one</h1>\n");
    writeFileSync(index(2), "<h1>slot two</h1>\n");

    try {
      const first = await slots("focus", "1");
      expect(first.code, describeResult(first)).toBe(0);
      expect(first.stdout).toContain(`web: http://localhost:${ports.web} -> ${ports.web + 100}`);
      expect(await fetchText(ports.web)).toContain("slot one");

      const before = containerIdsOf(projectOf(2));
      const switchStart = Date.now();
      const second = await slots("focus", "2");
      const switchMs = Date.now() - switchStart;
      expect(second.code, describeResult(second)).toBe(0);
      expect(await fetchText(ports.web)).toContain("slot two");
      // the switch only moves the forwarder: slot 2's containers never restarted
      expect(containerIdsOf(projectOf(2))).toEqual(before);
      console.log(`focus switch took ${switchMs}ms`);

      const list = await slots("ls");
      expect(list.stdout).toMatch(/slot 2 {2}running\(2\) {2}\(focused\)/);
      expect(list.stdout).not.toMatch(/slot 1 {2}.*\(focused\)/);
    } finally {
      await slots("focus", "--off");
    }

    // undo the marker edit so `down` takes its normal path, not the refusal for
    // uncommitted work (which correctly keeps the focus — the slot stays)
    git(path.join(slotsDir, id, "2", "web"), "checkout", "--", "site/index.html");
    await ok(slots("down", "2"));
    // down released the focus: nothing answers on the canonical port anymore
    await expect(fetch(`http://127.0.0.1:${ports.web}/`)).rejects.toThrow();
    git(path.join(slotsDir, id, "1", "web"), "checkout", "--", "site/index.html");
    await ok(slots("down", "1"));
  });
});

describe("slots init on a fresh single-repo project", () => {
  const initName = `${id}-sr`;
  const initDir = () => path.join(tmp, "single-repo");
  const initHome = () => path.join(tmp, "init-home");
  const initConfig = () => path.join(initDir(), "slots.yaml");
  const initPorts = { api: 0, db: 0 };
  // HOME/USERPROFILE redirect the default ~/.slots; DOCKER_CONFIG keeps the login
  const initEnv = () => ({
    ...process.env,
    HOME: initHome(),
    USERPROFILE: initHome(),
    DOCKER_CONFIG: path.join(homedir(), ".docker"),
  });
  const initSlots = (...args: string[]) =>
    run("node", [cli, ...args, "--config", initConfig()], initDir(), initEnv());
  const initClone = (slot: number) =>
    path.join(initHome(), ".slots", initName, String(slot), "single-repo");

  afterAll(async () => {
    for (const slot of [1, 2]) {
      await initSlots("down", String(slot), "--force");
      await run(
        "docker",
        ["compose", "-p", `${initName}-slot${slot}`, "down", "-v"],
        initDir(),
        initEnv(),
      );
    }
  });

  it("generates a slots.yaml that brings up two slots without edits", async () => {
    cpSync(path.join(repoRoot, "examples", "single-repo"), initDir(), { recursive: true });
    mkdirSync(initHome(), { recursive: true });
    await pickInitPorts(initPorts);

    let compose = readFileSync(path.join(initDir(), "compose.yaml"), "utf8");
    compose = replaceAll(compose, "name: single-repo", `name: ${initName}`);
    compose = replaceAll(compose, '"3000:3000"', `"${initPorts.api}:3000"`);
    compose = replaceAll(compose, '"5432:5432"', `"${initPorts.db}:5432"`);
    writeFileSync(path.join(initDir(), "compose.yaml"), compose);
    writeFileSync(path.join(initDir(), ".env"), `API_URL=http://localhost:${initPorts.api}\n`);
    git(initDir(), "init", "-b", "main");
    git(initDir(), "add", ".");
    git(initDir(), "commit", "-m", "initial");

    const init = await initSlots("init");

    expect(init.code, describeResult(init)).toBe(0);
    const yaml = readFileSync(initConfig(), "utf8");
    expect(yaml).toContain(`name: "${initName}"`);
    expect(yaml).toContain('branchFrom: "main"');
    expect(yaml).toContain('copy: [".env"]');
    expect(yaml).toContain(`{port:${initPorts.api}}`);

    const [one, two] = await Promise.all([
      initSlots("up", "1", "--branch", "feat-a"),
      initSlots("up", "2", "--branch", "feat-b"),
    ]);
    expect(one.code, describeResult(one)).toBe(0);
    expect(two.code, describeResult(two)).toBe(0);
    expect(containersIn(`${initName}-slot1`)).toHaveLength(2);
    expect(containersIn(`${initName}-slot2`)).toHaveLength(2);

    writeFileSync(path.join(initClone(1), "app", "message.txt"), "one");
    writeFileSync(path.join(initClone(2), "app", "message.txt"), "two");

    // each slot serves its own copy, and env.set moved API_URL to the slot's port
    expect(await fetchText(initPorts.api + 100)).toBe(
      `one (API_URL=http://localhost:${initPorts.api + 100})\n`,
    );
    expect(await fetchText(initPorts.api + 200)).toBe(
      `two (API_URL=http://localhost:${initPorts.api + 200})\n`,
    );
  });
});

describe("agent-style task workflow", () => {
  // the alias loop an agent runs: claim by task name, work from inside the clone,
  // verify with --json, tear down by alias. The slot number is whatever up picked.
  it("up <task> -> context/exec/logs/ls --json -> down <alias>", async () => {
    const up = await slots("up", "agent-task", "--branch", "feature/agent", "--json");
    expect(up.code, describeResult(up)).toBe(0);
    const upResult = JSON.parse(up.stdout);
    expect(upResult.ok).toBe(true);
    const slot: number = upResult.slot;
    expect(upResult.alias).toBe("agent-task");
    expect(upResult.project).toBe(`${id}-slot${slot}`);
    expect(upResult.repoDirs.web).toContain(`${id}${path.sep}${slot}${path.sep}web`);
    expect(upResult.ports).toContainEqual(
      expect.objectContaining({ service: "web", host: ports.web + slot * 100 }),
    );
    // diagnostics stayed off stdout: the payload parses as one JSON document
    expect(() => JSON.parse(up.stdout)).not.toThrow();

    try {
      // context from inside the clone folder: no slot arg, no --config, custom slotsDir
      const cloneDir = path.join(slotsDir, id, String(slot), "web");
      const context = await run("node", [cli, "context", "--json"], cloneDir);
      expect(context.code, describeResult(context)).toBe(0);
      const info = JSON.parse(context.stdout);
      expect(info).toMatchObject({
        ok: true,
        slot,
        alias: "agent-task",
        project: `${id}-slot${slot}`,
      });
      expect(info.services).toContainEqual(
        expect.objectContaining({ name: "db", health: "healthy" }),
      );

      // exec runs a command in the service, logs come back without blocking
      const exec = await slots("exec", "agent-task", "web", "sh", "-c", "echo agent-ok");
      expect(exec.code, describeResult(exec)).toBe(0);
      expect(exec.stdout).toContain("agent-ok");

      const logs = await slots("logs", "agent-task", "web", "--tail", "10");
      expect(logs.code, describeResult(logs)).toBe(0);

      // ls --json carries the machine fields the workflow relies on
      const list = await slots("ls", "--json");
      expect(list.code, describeResult(list)).toBe(0);
      const listing = JSON.parse(list.stdout);
      const entry = (listing.slots as { alias?: string }[]).find((s) => s.alias === "agent-task");
      expect(entry).toMatchObject({ slot, project: `${id}-slot${slot}`, focused: false });
      expect(entry).toHaveProperty("composeFile");
      expect(entry).toHaveProperty("services.web.state", "running");
      expect(entry).toHaveProperty("memoryBytes");
    } finally {
      // the registry must have recorded the clone folder while the slot existed
      const registry = JSON.parse(
        readFileSync(path.join(homedir(), ".slots", "registry.json"), "utf8"),
      ) as Record<string, { project: string; slot: number; alias?: string }[]>;
      const recorded = Object.values(registry)
        .flat()
        .find((entry) => entry.project === `${id}-slot${slot}`);
      expect(recorded).toMatchObject({ slot, alias: "agent-task" });

      const down = await slots("down", "agent-task", "--force", "--json");
      expect(down.code, describeResult(down)).toBe(0);
      expect(JSON.parse(down.stdout)).toMatchObject({ ok: true, slot });
      expect(containers(slot, undefined, true)).toEqual([]);
    }

    // down pruned the registry entry
    const registry = JSON.parse(
      readFileSync(path.join(homedir(), ".slots", "registry.json"), "utf8"),
    ) as Record<string, { project: string }[]>;
    expect(
      Object.values(registry)
        .flat()
        .some((entry) => entry.project === `${id}-slot${slot}`),
    ).toBe(false);
  });

  it("a second up with the same alias reuses the slot, and bare commands work inside it", async () => {
    const first = await slots("up", "reused", "--branch", "feature/agent", "--json");
    expect(first.code, describeResult(first)).toBe(0);
    const slot = JSON.parse(first.stdout).slot;

    const again = await slots("up", "reused", "--branch", "feature/agent", "--json");
    expect(again.code, describeResult(again)).toBe(0);
    expect(JSON.parse(again.stdout).slot).toBe(slot);

    try {
      // logs without a slot argument finds the slot from the clone folder
      const cloneDir = path.join(slotsDir, id, String(slot), "api");
      const logs = await run("node", [cli, "logs"], cloneDir);
      expect(logs.code, describeResult(logs)).toBe(0);
    } finally {
      await ok(slots("down", "reused", "--force"));
    }
  });

  it("a usage error under --json prints the structured error on stdout with exit 2", async () => {
    const result = await slots("down", "no-such-task", "--json");
    expect(result.code).toBe(2);
    const error = JSON.parse(result.stdout);
    expect(error).toMatchObject({ ok: false, code: "usage" });
    expect(error.message).toContain("no-such-task");
  });
});
