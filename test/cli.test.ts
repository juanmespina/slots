import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Argument errors that fail before any container or git command runs.
const cli = path.resolve(import.meta.dirname, "..", "src", "cli.ts");
let dir: string;

function run(...args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "node",
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        cli,
        ...args,
        "--config",
        path.join(dir, "slots.yaml"),
      ],
      { encoding: "utf8" },
      (error, _stdout, stderr) => {
        resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stderr });
      },
    );
  });
}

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
  it.each(["abc", "1.5", "1e1", "0x1", "01x"])("rejects '%s' as a slot number", async (slot) => {
    const result = await run("down", slot);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`'${slot}' is not a slot number`);
  });

  it("asks for a slot number when it is missing", async () => {
    const result = await run("down");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("'down' needs a slot number");
  });

  it("rejects a whole number outside 1..maxSlots", async () => {
    const result = await run("down", "7");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("between 1 and 3");
  });
});

describe("other arguments", () => {
  it("asks for --branch on up when a repo is cloned", async () => {
    const result = await run("up", "1");

    expect(result.code).toBe(1);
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

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unknown command 'frobnicate'");
  });

  it.each(["ssh"])("rejects the removed command '%s'", async (command) => {
    const result = await run(command, "1");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`unknown command '${command}'`);
  });

  it("rejects the removed --ssh-config option", async () => {
    const result = await run("ls", "--ssh-config", "x");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("ssh-config");
  });

  it("rejects extra positional arguments", async () => {
    const result = await run("down", "1", "2");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unexpected argument '2'");
  });
});
