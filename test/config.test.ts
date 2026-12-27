import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, expandHome, loadConfig, remoteFallbackConfig } from "../src/config.ts";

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
      composeFiles: [path.join(dir, "docker-compose.yml")],
      profiles: [],
      envFiles: [],
      waitTimeoutSeconds: 120,
      rewriteComposePorts: false,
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
    expect(config.services["api"]).toEqual({ wait: false, memory: "4g", env: {} });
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

  it("auto-detects the compose file and its override when compose is omitted", () => {
    writeFileSync(path.join(dir, "docker-compose.override.yml"), "services: {}\n");
    writeFileSync(path.join(dir, "docker-compose.override.yaml"), "services: {}\n");
    // the override need not share the base's family, and only the first found is merged —
    // verified against `docker compose config`: compose.override.yml beats both
    writeFileSync(path.join(dir, "compose.override.yml"), "services: {}\n");
    writeFileSync(path.join(dir, "compose.override.yaml"), "services: {}\n");
    const config = loadConfig(writeConfig(minimal), home);
    expect(config.composeFiles).toEqual([
      path.join(dir, "docker-compose.yml"),
      path.join(dir, "compose.override.yml"),
    ]);
  });

  it("merges a docker-compose.override.yml onto a docker-compose.yml base when it is first", () => {
    writeFileSync(path.join(dir, "docker-compose.override.yml"), "services: {}\n");
    const config = loadConfig(writeConfig(minimal), home);
    expect(config.composeFiles).toEqual([
      path.join(dir, "docker-compose.yml"),
      path.join(dir, "docker-compose.override.yml"),
    ]);
  });

  it("prefers compose.yaml over docker-compose.yml on auto-detect", () => {
    writeFileSync(path.join(dir, "compose.yaml"), "services: {}\n");
    writeFileSync(path.join(dir, "compose.override.yml"), "services: {}\n");
    writeFileSync(path.join(dir, "docker-compose.override.yml"), "services: {}\n");
    const config = loadConfig(writeConfig(minimal), home);
    expect(config.composeFiles).toEqual([
      path.join(dir, "compose.yaml"),
      path.join(dir, "compose.override.yml"),
    ]);
  });

  it("fails naming the candidates when no compose file exists at all", () => {
    rmSync(path.join(dir, "docker-compose.yml"));
    expect(() => loadConfig(writeConfig(minimal), home)).toThrow(
      /no compose file found.*docker-compose\.yml/s,
    );
  });

  it("accepts compose as an ordered file list and checks each entry", () => {
    writeFileSync(path.join(dir, "extra.yml"), "services: {}\n");
    const file = writeConfig(minimal + "compose: [./docker-compose.yml, ./extra.yml]\n");
    expect(loadConfig(file, home).composeFiles).toEqual([
      path.join(dir, "docker-compose.yml"),
      path.join(dir, "extra.yml"),
    ]);
    // an explicit list disables auto-detection of the override companions
    writeFileSync(path.join(dir, "compose.override.yml"), "services: {}\n");
    expect(loadConfig(file, home).composeFiles).toHaveLength(2);

    const missing = writeConfig(minimal + "compose: [./docker-compose.yml, ./nope.yml]\n");
    expect(() => loadConfig(missing, home)).toThrow(/compose: file not found/);
    expect(() => loadConfig(writeConfig(minimal + "compose: []\n"), home)).toThrow(/compose: /);
  });

  it("parses profiles, envFile, waitTimeout and rewriteComposePorts", () => {
    writeFileSync(path.join(dir, "stack.env"), "X=1\n");
    writeFileSync(path.join(dir, "local.env"), "Y=2\n");
    const config = loadConfig(
      writeConfig(
        minimal +
          "profiles: [tools, debug]\n" +
          "envFile: [./stack.env, ./local.env]\n" +
          "waitTimeout: 2m\n" +
          "rewriteComposePorts: true\n",
      ),
      home,
    );
    expect(config.profiles).toEqual(["tools", "debug"]);
    expect(config.envFiles).toEqual([path.join(dir, "stack.env"), path.join(dir, "local.env")]);
    expect(config.waitTimeoutSeconds).toBe(120);
    expect(config.rewriteComposePorts).toBe(true);
  });

  it("accepts a single envFile string and validates the file exists", () => {
    writeFileSync(path.join(dir, "stack.env"), "X=1\n");
    const file = writeConfig(minimal + "envFile: ./stack.env\n");
    expect(loadConfig(file, home).envFiles).toEqual([path.join(dir, "stack.env")]);
    expect(() => loadConfig(writeConfig(minimal + "envFile: ./nope.env\n"), home)).toThrow(
      /envFile: file not found/,
    );
  });

  it("rejects a waitTimeout that is not a whole-unit duration", () => {
    // "0s" would pass --wait-timeout 0, which disables the cap entirely
    for (const value of ["120", "1.5s", "soon", "0s", "0m"]) {
      expect(() => loadConfig(writeConfig(minimal + `waitTimeout: ${value}\n`), home)).toThrow(
        /waitTimeout/,
      );
    }
    expect(loadConfig(writeConfig(minimal + "waitTimeout: 1h\n"), home).waitTimeoutSeconds).toBe(
      3600,
    );
  });

  it("parses services.<name>.env overrides", () => {
    const config = loadConfig(
      writeConfig(
        minimal + 'services: { api: { env: { APP_URL: "http://localhost:{port:3000}" } } }\n',
      ),
      home,
    );
    expect(config.services["api"]?.env).toEqual({ APP_URL: "http://localhost:{port:3000}" });
  });

  it("fails on duplicate repo names", () => {
    const file = writeConfig(minimal + "  - name: api\n    path: ./api\n");
    expect(() => loadConfig(file, home)).toThrow(/repos\.1\.name: duplicate/);
  });

  it("parses a remotes map with host, path and optional bin", () => {
    const config = loadConfig(
      writeConfig(
        minimal +
          "remotes:\n" +
          "  linuxbox: { host: dev@192.168.1.20, path: ~/work/app }\n" +
          "  tailbox: { host: tailnet-box, path: /srv/app, bin: /home/me/bin/slots }\n",
      ),
      home,
    );
    expect(config.remotes).toEqual({
      linuxbox: { host: "dev@192.168.1.20", path: "~/work/app" },
      tailbox: { host: "tailnet-box", path: "/srv/app", bin: "/home/me/bin/slots" },
    });
    // no remotes key at all means an empty map
    expect(loadConfig(writeConfig(minimal), home).remotes).toEqual({});
  });

  it("rejects remote entries missing host or path and unknown keys inside them", () => {
    for (const entry of ["{ path: /p }", "{ host: h }", "{ host: h, path: /p, port: 22 }"]) {
      expect(() => loadConfig(writeConfig(minimal + `remotes: { box: ${entry} }\n`), home)).toThrow(
        /remotes/,
      );
    }
  });

  it("parses defaultRemote without requiring a matching remotes entry", () => {
    const config = loadConfig(writeConfig(minimal + "defaultRemote: box\n"), home);
    expect(config.defaultRemote).toBe("box");
    // it may name a remote that only lives in ~/.slots/remotes.json
    expect(config.remotes).toEqual({});
    // absent when not set, so `!== undefined` is a clean check
    expect("defaultRemote" in loadConfig(writeConfig(minimal), home)).toBe(false);
  });

  it.each(["../escape", "has space", "42"])("rejects defaultRemote '%s'", (value) => {
    expect(() => loadConfig(writeConfig(minimal + `defaultRemote: "${value}"\n`), home)).toThrow(
      /defaultRemote/,
    );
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

describe("remoteFallbackConfig", () => {
  it("namespaces records under ~/.slots/remote for remote-only calls", () => {
    const config = remoteFallbackConfig(home);
    expect(config.name).toBe("remote");
    expect(config.slotsDir).toBe(path.join(home, ".slots"));
    expect(config.repos).toEqual([]);
    expect(config.remotes).toEqual({});
  });
});
