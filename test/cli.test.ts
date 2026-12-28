import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Argument errors that fail before any container or git command runs.
const cli = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
let dir: string;

function runRaw(
  cwd: string | undefined,
  ...args: string[]
): Promise<{ code: number; stderr: string; stdout: string }> {
  return runRawWithEnv(cwd, {}, ...args);
}

function runRawWithEnv(
  cwd: string | undefined,
  extraEnv: NodeJS.ProcessEnv,
  ...args: string[]
): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", cli, ...args],
      // an empty fake home keeps `remote`/`ls` from reading the real ~/.slots/remotes.json
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: path.join(dir, "fake-home"),
          USERPROFILE: path.join(dir, "fake-home"),
          ...extraEnv,
        },
      },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stderr,
          stdout,
        });
      },
    );
  });
}

const runIn = (cwd: string | undefined, ...args: string[]) =>
  runRaw(cwd, ...args, "--config", path.join(dir, "slots.yaml"));

const run = (...args: string[]) => runIn(undefined, ...args);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-cli-"));
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(
    path.join(dir, "slots.yaml"),
    `name: cli
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
`,
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("slot argument", () => {
  it.each(["abc", "1.5", "1e1", "0x1", "01x"])(
    "treats the non-numeric '%s' as an alias and reports it unknown",
    async (slot) => {
      const result = await run("down", slot);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`unknown alias '${slot}'`);
    },
  );

  it("asks for a slot when none can be found from the folder", async () => {
    const result = await run("down");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not part of a slot");
  });

  it("rejects a whole number outside 1..maxSlots", async () => {
    const result = await run("down", "7");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("between 1 and 3");
  });
});

describe("other arguments", () => {
  it("asks for --branch on up when a repo is cloned", async () => {
    const result = await run("up", "1");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'up' needs --branch <name> to clone: api");
  });

  it("rejects a repo given twice with --worktree", async () => {
    // both paths must resolve to real checkouts, or the test passes on 'folder not found'
    // without ever reaching the duplicate check
    execFileSync("git", ["init", "-b", "main"], { cwd: path.join(dir, "api") });
    const other = path.join(dir, "other");
    mkdirSync(other);
    execFileSync("git", ["init", "-b", "main"], { cwd: other });
    const result = await run(
      "up",
      "1",
      "--worktree",
      `api=${path.join(dir, "api")}`,
      "--worktree",
      `api=${other}`,
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("repo 'api' is given more than once");
  });

  it("rejects an unknown command", async () => {
    const result = await run("frobnicate", "1");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown command 'frobnicate'");
  });

  it.each(["ssh"])("rejects the removed command '%s'", async (command) => {
    const result = await run(command, "1");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`unknown command '${command}'`);
  });

  it("rejects the removed --ssh-config option", async () => {
    const result = await run("ls", "--ssh-config", "x");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ssh-config");
  });

  it("rejects extra positional arguments", async () => {
    const result = await run("down", "1", "2");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unexpected argument '2'");
  });
});

describe("push", () => {
  it("exits non-zero listing the skipped repos when one cannot be pushed", async () => {
    const slot = path.join(dir, "slots", "cli", "1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(
      path.join(slot, "slot.json"),
      JSON.stringify({ repos: { api: { worktree: path.join(dir, "gone") } } }),
    );

    const result = await run("push", "1");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not exist; skipping");
    expect(result.stderr).toContain("skipped 1 repo");
    expect(result.stderr).toContain("api");
  });
});

describe("remote arguments", () => {
  it("rejects --remote on commands that do not take it", async () => {
    const result = await run("push", "1", "--remote", "box");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'push' does not take --remote");
  });

  it("rejects an unknown remote name before any ssh call", async () => {
    const result = await run("down", "1", "--remote", "ghost");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown remote 'ghost'");
  });

  it("doctor rejects --off and unknown options, and allows --config only with --remote", async () => {
    const off = await runRaw(undefined, "doctor", "--off");
    expect(off.code).toBe(2);
    expect(off.stderr).toContain("'doctor' does not take --off");

    const bad = await run("doctor", "--remote", "x", "--tail", "3");
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("'doctor' does not take --tail");

    const configOnly = await run("doctor");
    expect(configOnly.code).toBe(2);
    expect(configOnly.stderr).toContain("'doctor' takes --config only with --remote");

    // --remote + --config passes flag validation and reaches remote lookup
    const withConfig = await run("doctor", "--remote", "ghost");
    expect(withConfig.code).toBe(2);
    expect(withConfig.stderr).toContain("unknown remote 'ghost'");
  });

  it("'remote' needs a subcommand and 'remote add' needs all three arguments", async () => {
    const bare = await run("remote");
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("needs a subcommand");

    const add = await runRaw(undefined, "remote", "add", "box", "host.only");
    expect(add.code).toBe(2);
    expect(add.stderr).toContain("needs <name> <ssh-host> <remote-path>");
  });

  it("'remote' subcommands reject flags they do not accept", async () => {
    const addConfig = await run("remote", "add", "box", "box.lan", "/p");
    expect(addConfig.code).toBe(2);
    expect(addConfig.stderr).toContain("'remote add' does not take --config");

    for (const args of [
      ["remote", "ls", "--bin", "/b"],
      ["remote", "rm", "box", "--bin", "/b"],
      ["remote", "check", "box", "--bin", "/b"],
    ]) {
      const result = await run(...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`'remote ${args[1]}' does not take --bin`);
    }
  });

  it("'remote ls' reports an empty remote list instead of failing", async () => {
    const result = await run("remote", "ls");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No remotes configured");
  });

  it("'remote rm' on an unknown remote is a usage error", async () => {
    const result = await run("remote", "rm", "ghost");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown remote 'ghost'");
  });

  it("'reconnect' with no recorded tunnels says so and exits 0", async () => {
    const result = await run("reconnect");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no remote slot tunnels recorded");
  });

  it("'reconnect' for an unmatched slot is a usage error", async () => {
    const result = await run("reconnect", "nothere");
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("no remote slot tunnel matches");
  });

  it("remote-only calls work from a folder with no slots.yaml", async () => {
    const empty = path.join(dir, "elsewhere");
    mkdirSync(empty);
    const result = await runRaw(empty, "reconnect");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("no remote slot tunnels recorded");

    const routed = await runRaw(empty, "down", "1", "--remote", "ghost");
    expect(routed.code).toBe(2);
    expect(routed.stderr).toContain("unknown remote 'ghost'");

    const unfocus = await runRaw(empty, "focus", "--off");
    expect(unfocus.code).toBe(0);
    expect(unfocus.stderr).not.toContain("config file not found");
  });

  it("auto-routed remote commands work from a folder with no slots.yaml", async () => {
    const empty = path.join(dir, "elsewhere");
    mkdirSync(empty);
    const fakeSlotsDir = path.join(dir, "fake-home", ".slots");
    mkdirSync(path.join(fakeSlotsDir, "remote", "tunnels"), { recursive: true });
    writeFileSync(
      path.join(fakeSlotsDir, "remotes.json"),
      JSON.stringify({ box: { host: "box.lan", path: "/srv/app", bin: "/usr/bin/slots" } }),
    );
    writeFileSync(
      path.join(fakeSlotsDir, "remote", "tunnels", "box-2.json"),
      JSON.stringify({
        pid: 4_000_000,
        started: null,
        remote: "box",
        host: "box.lan",
        slot: 2,
        alias: "remote-task",
        mappings: [],
      }),
    );

    // empty PATH prevents spawning a real ssh binary while proving routing reached remoteDispatch
    for (const args of [
      ["logs", "remote-task"],
      ["exec", "remote-task", "api", "sh"],
      ["down", "remote-task"],
    ]) {
      const result = await runRawWithEnv(empty, { PATH: "", Path: "" }, ...args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("ssh is not on PATH");
      expect(result.stderr).not.toContain("config file not found");
    }
  });

  it("reports a missing explicit --config instead of falling back to the remote namespace", async () => {
    const empty = path.join(dir, "elsewhere");
    mkdirSync(empty);
    const result = await runRaw(empty, "reconnect", "--config", path.join(dir, "missing.yaml"));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("config file not found");
  });
});

describe("defaultRemote", () => {
  const setDefaultRemote = (name: string) =>
    appendFileSync(path.join(dir, "slots.yaml"), `defaultRemote: ${name}\n`);

  it("routes 'up' to defaultRemote when neither --remote nor --local is passed", async () => {
    setDefaultRemote("ghost");

    const result = await run("up", "task", "--branch", "feat/x");

    // without routing this would fail locally on the clone, not on remote lookup
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown remote 'ghost'");
  });

  it("reaches ssh for 'up' on a registered defaultRemote", async () => {
    setDefaultRemote("box");
    const fakeSlotsDir = path.join(dir, "fake-home", ".slots");
    mkdirSync(fakeSlotsDir, { recursive: true });
    writeFileSync(
      path.join(fakeSlotsDir, "remotes.json"),
      JSON.stringify({ box: { host: "box.lan", path: "/srv/app", bin: "/usr/bin/slots" } }),
    );

    // an empty PATH proves routing reached remoteDispatch without a real ssh
    const result = await runRawWithEnv(
      dir,
      { PATH: "", Path: "" },
      "up",
      "task",
      "--branch",
      "feat/x",
      "--config",
      path.join(dir, "slots.yaml"),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ssh is not on PATH");
  });

  it("'up --local' runs locally and ignores defaultRemote", async () => {
    setDefaultRemote("ghost");

    const result = await run("up", "1", "--local");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'up' needs --branch");
    expect(result.stderr).not.toContain("unknown remote");
  });

  it("rejects --local combined with --remote", async () => {
    const result = await run("up", "1", "--local", "--remote", "box");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("not both");
  });

  it("updates the local slot for plain 'up' inside a local slot folder even with defaultRemote", async () => {
    setDefaultRemote("ghost");
    const slot = path.join(dir, "slots", "cli", "1");
    mkdirSync(slot, { recursive: true });
    writeFileSync(
      path.join(slot, "slot.json"),
      JSON.stringify({
        config: path.join(dir, "slots.yaml"),
        repos: { api: { branch: "main" } },
      }),
    );

    const result = await runIn(slot, "up");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'up' needs --branch");
    expect(result.stderr).not.toContain("unknown remote");
  });

  it("'up --remote' overrides defaultRemote", async () => {
    setDefaultRemote("ghost");
    const fakeSlotsDir = path.join(dir, "fake-home", ".slots");
    mkdirSync(fakeSlotsDir, { recursive: true });
    writeFileSync(
      path.join(fakeSlotsDir, "remotes.json"),
      JSON.stringify({ box: { host: "box.lan", path: "/srv/app", bin: "/usr/bin/slots" } }),
    );

    const result = await runRawWithEnv(
      dir,
      { PATH: "", Path: "" },
      "up",
      "task",
      "--remote",
      "box",
      "--branch",
      "feat/x",
      "--config",
      path.join(dir, "slots.yaml"),
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ssh is not on PATH");
    expect(result.stderr).not.toContain("unknown remote");
  });
});

describe("remote bootstrap arguments", () => {
  it("needs <name> <ssh-host> <remote-path>", async () => {
    const result = await runRaw(undefined, "remote", "bootstrap", "box", "host.only");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("needs <name> <ssh-host> <remote-path>");
  });

  it("rejects --bin and --config", async () => {
    const withBin = await runRaw(undefined, "remote", "bootstrap", "box", "h", "/p", "--bin", "/b");
    expect(withBin.code).toBe(2);
    expect(withBin.stderr).toContain("'remote bootstrap' does not take --bin");

    // run() adds --config, which bootstrap refuses
    const withConfig = await run("remote", "bootstrap", "box", "h", "/p");
    expect(withConfig.code).toBe(2);
    expect(withConfig.stderr).toContain("'remote bootstrap' does not take --config");
  });

  it.each([
    ["remote", "add", "box", "h", "/p", "--tarball", "f.tgz"],
    ["remote", "add", "box", "h", "/p", "--init"],
    ["remote", "ls", "--tarball", "f.tgz"],
    ["remote", "ls", "--init"],
    ["remote", "rm", "box", "--tarball", "f.tgz"],
    ["remote", "check", "box", "--init"],
  ])("rejects bootstrap-only flags on '%s %s'", async (...args: string[]) => {
    const result = await runRaw(undefined, ...args);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("only 'remote bootstrap' takes --tarball and --init");
  });

  it("rejects a missing --tarball file before any ssh call", async () => {
    const result = await runRaw(
      undefined,
      "remote",
      "bootstrap",
      "box",
      "h",
      "/p",
      "--json",
      "--tarball",
      path.join(dir, "missing.tgz"),
    );

    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "usage" });
    expect(result.stdout).toContain("file not found");
  });

  it("reaches ssh once arguments and flags validate", async () => {
    const result = await runRawWithEnv(
      undefined,
      { PATH: "", Path: "" },
      "remote",
      "bootstrap",
      "box",
      "h",
      "/p",
    );

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ssh is not on PATH");
  });
});

describe("init arguments", () => {
  it("rejects options it does not take", async () => {
    const result = await run("init", "--branch", "x");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain("'init' does not take --branch");
  });

  it.each([["ls"], ["up", "1"]])("rejects --compose on '%s'", async (...args: string[]) => {
    const result = await run(...args, "--compose", "x.yml");

    expect(result.code).toBe(2);
    expect(result.stderr).toContain(`'${args[0]}' does not take --compose`);
  });

  it("rejects positional arguments", async () => {
    const one = await run("init", "1");
    expect(one.code).toBe(2);
    expect(one.stderr).toContain("unexpected argument '1'");

    const two = await run("init", "a", "b");
    expect(two.code).toBe(2);
    expect(two.stderr).toContain("unexpected argument 'b'");
  });

  it("fails when a given compose file is missing", async () => {
    const result = await runIn(dir, "init", "--compose", "missing.yml");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("compose file not found");
  });

  it("fails when no compose file can be detected", async () => {
    rmSync(path.join(dir, "docker-compose.yml"));

    const result = await runIn(dir, "init");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no compose file found");
  });

  it("refuses to overwrite an existing slots.yaml without --force", async () => {
    const result = await runIn(dir, "init");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(result.stderr).toContain("--force");
  });
});
