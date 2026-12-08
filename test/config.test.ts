import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, expandHome, loadConfig } from "../src/config.ts";

let dir: string;
const home = path.join(tmpdir(), "slots-fake-home");

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-config-"));
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(yaml: string): string {
  const file = path.join(dir, "slots.yaml");
  writeFileSync(file, yaml);
  return file;
}

const minimal = `
name: demo
repos:
  - name: api
    path: ./api
`;

describe("loadConfig", () => {
  it("applies defaults and resolves paths against the config folder", () => {
    const config = loadConfig(writeConfig(minimal), home);

    expect(config).toMatchObject({
      name: "demo",
      maxSlots: 3,
      portStep: 100,
      composeFile: path.join(dir, "docker-compose.yml"),
      slotsDir: path.join(home, ".slots"),
      hooks: { onUp: [], onDown: [] },
    });
    expect(config.repos).toEqual([
      {
        name: "api",
        path: path.join(dir, "api"),
        branchFrom: "develop",
        env: { copy: [], set: {} },
        commands: {},
      },
    ]);
  });

  it("keeps explicit values", () => {
    const config = loadConfig(
      writeConfig(`
name: demo
maxSlots: 5
portStep: 10
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
    branchFrom: main
    env:
      copy: [.env]
      set: { CORS: "http://localhost:{port:3000}" }
hooks: { onUp: ["echo {slot}"] }
`),
      home,
    );

    expect(config.maxSlots).toBe(5);
    expect(config.portStep).toBe(10);
    expect(config.slotsDir).toBe(path.join(dir, "slots"));
    expect(config.repos[0]?.branchFrom).toBe("main");
    expect(config.repos[0]?.env).toEqual({
      copy: [".env"],
      set: { CORS: "http://localhost:{port:3000}" },
    });
    expect(config.hooks.onUp).toEqual(["echo {slot}"]);
  });

  it("parses volumes.copy as a list, as true, and keeps volumes.from", () => {
    const config = loadConfig(
      writeConfig(minimal + "volumes: { copy: [db_data], from: main }\n"),
      home,
    );
    expect(config.volumes).toEqual({ copy: ["db_data"], from: "main" });

    expect(loadConfig(writeConfig(minimal + "volumes: { copy: true }\n"), home).volumes).toEqual({
      copy: true,
    });
    expect(loadConfig(writeConfig(minimal), home).volumes).toEqual({ copy: [] });
  });

  it("parses a global memory cap and a per-service override", () => {
    const config = loadConfig(
      writeConfig(minimal + "memory: 2g\nservices: { api: { wait: false, memory: 4g } }\n"),
      home,
    );
    expect(config.memory).toBe("2g");
    expect(config.services["api"]).toEqual({ wait: false, memory: "4g" });
  });

  it("rejects a memory value that does not look like a docker size", () => {
    expect(() => loadConfig(writeConfig(minimal + "memory: plenty\n"), home)).toThrow(/memory/);
  });

  it("fails when the config file is missing", () => {
    expect(() => loadConfig(path.join(dir, "nope.yaml"), home)).toThrow(/config file not found/);
  });

  it("fails on malformed YAML", () => {
    expect(() => loadConfig(writeConfig("name: [unclosed"), home)).toThrow(/invalid YAML/);
  });

  it("names the field when a value has the wrong type", () => {
    const file = writeConfig(minimal + "maxSlots: many\n");
    expect(() => loadConfig(file, home)).toThrow(/maxSlots: /);
  });

  it("names the field when a required field is missing", () => {
    const file = writeConfig("repos:\n  - name: api\n    path: ./api\n");
    expect(() => loadConfig(file, home)).toThrow(/name: /);
  });

  it("rejects unknown keys so typos are not silently ignored", () => {
    const file = writeConfig(minimal + "maxSlot: 2\n");
    expect(() => loadConfig(file, home)).toThrow(/maxSlot/);
  });

  it("rejects an empty repo list", () => {
    expect(() => loadConfig(writeConfig("name: demo\nrepos: []\n"), home)).toThrow(/repos: /);
  });

  it("rejects names that are not valid compose project names", () => {
    const file = writeConfig("name: Demo App\nrepos:\n  - name: api\n    path: ./api\n");
    expect(() => loadConfig(file, home)).toThrow(/name: must be lowercase/);
  });

  it("fails naming the repo field when the repo path does not exist", () => {
    const file = writeConfig("name: demo\nrepos:\n  - name: web\n    path: ./missing\n");
    expect(() => loadConfig(file, home)).toThrow(/repos\.0\.path: directory not found/);
  });

  it("fails when the repo path is a file", () => {
    const file = writeConfig(
      "name: demo\ncompose: ./docker-compose.yml\nrepos:\n  - name: web\n    path: ./docker-compose.yml\n",
    );
    expect(() => loadConfig(file, home)).toThrow(/repos\.0\.path: directory not found/);
  });

  it("fails when the compose file does not exist", () => {
    const file = writeConfig(minimal + "compose: ./other.yml\n");
    expect(() => loadConfig(file, home)).toThrow(/compose: file not found/);
  });

  it("fails on duplicate repo names", () => {
    const file = writeConfig(minimal + "  - name: api\n    path: ./api\n");
    expect(() => loadConfig(file, home)).toThrow(/repos\.1\.name: duplicate/);
  });

  it("rejects the removed workspace section as an unknown key", () => {
    const file = writeConfig(minimal + "workspace: { sshPort: 2200 }\n");
    expect(() => loadConfig(file, home)).toThrow(ConfigError);
    expect(() => loadConfig(file, home)).toThrow(/workspace/);
  });
});

describe("expandHome", () => {
  it("expands a leading tilde only", () => {
    expect(expandHome("~", "/h")).toBe("/h");
    expect(expandHome("~/x", "/h")).toBe(path.join("/h", "x"));
    expect(expandHome("~\\x", "/h")).toBe(path.join("/h", "x"));
    expect(expandHome("/a/~/b", "/h")).toBe("/a/~/b");
    expect(expandHome("~user/x", "/h")).toBe("~user/x");
  });
});

describe("repo commands", () => {
  it("defaults to none and parses name to command pairs", () => {
    expect(loadConfig(writeConfig(minimal), home).repos[0]?.commands).toEqual({});
    const file = writeConfig(minimal + "    commands: { test: pnpm test, lint: pnpm lint }\n");
    expect(loadConfig(file, home).repos[0]?.commands).toEqual({
      test: "pnpm test",
      lint: "pnpm lint",
    });
  });

  it("rejects a command that is not a string", () => {
    const file = writeConfig(minimal + "    commands: { test: [pnpm, test] }\n");
    expect(() => loadConfig(file, home)).toThrow(/repos\.0\.commands\.test/);
  });

  it("records the absolute path of the loaded file", () => {
    const file = writeConfig(minimal);
    expect(loadConfig(file, home).file).toBe(file);
  });
});
