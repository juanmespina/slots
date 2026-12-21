import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposeModel } from "../src/compose.ts";
import { loadConfig } from "../src/config.ts";
import {
  choosePortStep,
  detectDefaultBranch,
  discoverRepoRoots,
  init,
  initRun,
  planInit,
  renderSlotsYaml,
  resolveComposeFile,
  sanitizeName,
} from "../src/init.ts";
import { dockerAvailable } from "./docker.ts";

let dir: string;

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
  }).trim();

function makeRepo(name: string, files: Record<string, string> = {}, branch = "main"): string {
  mkdirSync(path.join(dir, name), { recursive: true });
  // realpathSync: on Windows CI runners the temp dir can be an 8.3 short name while
  // `git rev-parse --show-toplevel` reports the long spelling — compare canonical forms
  const repo = realpathSync.native(path.join(dir, name));
  git(repo, "init", "-b", branch);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), content);
  }
  git(repo, "add", ".");
  git(repo, "commit", "--allow-empty", "-m", "initial");
  return repo;
}

function model(overrides: Partial<ComposeModel> = {}): ComposeModel {
  return { name: "My App", services: {}, ...overrides };
}

function plan(
  model_: ComposeModel,
  configFile = path.join(dir, "slots.yaml"),
  envFiles: string[] = [],
): ReturnType<typeof planInit> {
  return planInit({
    model: model_,
    composeFile: path.join(dir, "compose.yaml"),
    configFile,
    cwd: dir,
    envFiles,
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-init-"));
  writeFileSync(path.join(dir, "compose.yaml"), "services: {}\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("resolveComposeFile", () => {
  it("prefers compose.yaml over the other names", () => {
    for (const name of ["docker-compose.yml", "compose.yml"]) {
      writeFileSync(path.join(dir, name), "services: {}\n");
    }
    expect(resolveComposeFile(dir, undefined)).toBe(path.join(dir, "compose.yaml"));
  });

  it("falls back to docker-compose.yml and honors --compose", () => {
    rmSync(path.join(dir, "compose.yaml"));
    writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
    expect(resolveComposeFile(dir, undefined)).toBe(path.join(dir, "docker-compose.yml"));
    writeFileSync(path.join(dir, "custom.yml"), "services: {}\n");
    expect(resolveComposeFile(dir, "custom.yml")).toBe(path.join(dir, "custom.yml"));
  });

  it("fails with the looked-for names when nothing is found", () => {
    rmSync(path.join(dir, "compose.yaml"));
    expect(() => resolveComposeFile(dir, undefined)).toThrow(
      /no compose file found.*compose\.yaml.*--compose/s,
    );
    expect(() => resolveComposeFile(dir, "missing.yml")).toThrow(/compose file not found/);
  });
});

describe("sanitizeName", () => {
  it.each([
    ["Shop", "shop"],
    ["My App_2", "my-app_2"],
    ["-weird-", "weird"],
    ["!!!", "app"],
  ])("%s -> %s", (raw, expected) => {
    expect(sanitizeName(raw)).toBe(expected);
  });
});

describe("discoverRepoRoots", () => {
  it("finds the single repo behind a build context", async () => {
    const repo = makeRepo("proj", { "app/x.txt": "x" });
    const { roots } = await discoverRepoRoots(
      model({ services: { api: { build: { context: path.join(repo, "app") } } } }),
      dir,
    );
    expect(roots).toEqual([repo]);
  });

  it("finds multiple repos behind bind mounts and dedupes them", async () => {
    const web = makeRepo("web", { "site/i.html": "x" });
    const api = makeRepo("api", { "a.txt": "x" });
    const { roots } = await discoverRepoRoots(
      model({
        services: {
          web: { volumes: [{ type: "bind", source: path.join(web, "site"), target: "/s" }] },
          api: {
            volumes: [
              { type: "bind", source: path.join(api, "a.txt"), target: "/a" },
              { type: "bind", source: api, target: "/root" },
            ],
          },
        },
      }),
      dir,
    );
    expect(roots).toEqual([web, api]);
  });

  it("falls back to the cwd's checkout for an image-only stack", async () => {
    const repo = makeRepo("only-images");
    const { roots } = await discoverRepoRoots(
      model({ services: { api: { image: "node:24-alpine" }, db: { image: "postgres:17" } } }),
      repo,
    );
    expect(roots).toEqual([repo]);
  });

  it("reports bind sources that do not exist", async () => {
    makeRepo("proj");
    const { missing } = await discoverRepoRoots(
      model({
        services: {
          api: { volumes: [{ type: "bind", source: path.join(dir, "nope.env"), target: "/e" }] },
        },
      }),
      dir,
    );
    expect(missing).toEqual([path.join(dir, "nope.env")]);
  });
});

describe("detectDefaultBranch", () => {
  it("uses origin/HEAD when the repo has an origin", async () => {
    const source = makeRepo("source", { "f.txt": "x" }, "develop");
    const clone = path.join(dir, "clone");
    git(dir, "clone", source, clone);
    expect(await detectDefaultBranch(clone)).toBe("develop");
  });

  it.each(["main", "master", "develop"])("uses the local %s branch", async (branch) => {
    const repo = makeRepo("local", { "f.txt": "x" }, branch);
    expect(await detectDefaultBranch(repo)).toBe(branch);
  });

  it("uses the current branch when none of main/master/develop exist", async () => {
    const repo = makeRepo("trunk-based", { "f.txt": "x" }, "trunk");
    expect(await detectDefaultBranch(repo)).toBe("trunk");
  });

  it("falls back to main on a detached HEAD with no matching branch", async () => {
    const repo = makeRepo("detached", { "f.txt": "x" }, "task");
    git(repo, "checkout", "--detach");
    expect(await detectDefaultBranch(repo)).toBe("main");
  });
});

describe("planInit", () => {
  it("builds a single-repo plan with relative paths and a sanitized name", async () => {
    const repo = makeRepo("proj", { "app/x.txt": "x" });
    const result = await plan(
      model({ services: { api: { build: { context: path.join(repo, "app") } } } }),
    );
    expect(result.name).toBe("my-app");
    expect(result.compose).toBe("./compose.yaml");
    expect(result.portStep).toBe(100);
    expect(result.repos).toHaveLength(1);
    expect(result.repos[0]).toMatchObject({
      name: "proj",
      path: "./proj",
      branchFrom: "main",
      envCopy: [],
      envSet: {},
    });
  });

  it("builds a multi-repo plan", async () => {
    const web = makeRepo("web", { "s/i.html": "x" });
    const api = makeRepo("api", { "a.txt": "x" }, "develop");
    const result = await plan(
      model({
        services: {
          web: { volumes: [{ type: "bind", source: path.join(web, "s"), target: "/s" }] },
          api: { volumes: [{ type: "bind", source: api, target: "/a" }] },
        },
      }),
    );
    expect(result.repos.map((r) => [r.name, r.path, r.branchFrom])).toEqual([
      ["web", "./web", "main"],
      ["api", "./api", "develop"],
    ]);
  });

  it("fails when no Git checkout is found", async () => {
    await expect(plan(model({ services: { api: { image: "busybox" } } }))).rejects.toThrow(
      /no Git checkout found/,
    );
  });

  it("copies a gitignored .env but not a tracked env_file", async () => {
    const repo = makeRepo("proj", {
      ".gitignore": ".env\n",
      ".env": "PLAIN=1\n",
      "tracked.env": "T=1\n",
    });
    const result = await plan(
      model({
        services: { api: { build: { context: repo } } },
      }),
      path.join(dir, "slots.yaml"),
      [path.join(repo, "tracked.env")],
    );
    expect(result.repos[0]?.envCopy).toEqual([".env"]);
  });

  it("discovers an untracked env_file inside the repo and skips one outside", async () => {
    const repo = makeRepo("proj");
    writeFileSync(path.join(repo, "db.env"), "DB=1\n");
    writeFileSync(path.join(dir, "outside.env"), "O=1\n");
    const result = await plan(
      model({
        services: { api: { build: { context: repo } } },
      }),
      path.join(dir, "slots.yaml"),
      [path.join(repo, "db.env"), path.join(dir, "outside.env")],
    );
    expect(result.repos[0]?.envCopy).toEqual(["db.env"]);
  });

  it("writes {port:N} templates for host-address values and never copies secrets", async () => {
    const repo = makeRepo("proj", { ".gitignore": ".env\n" });
    writeFileSync(
      path.join(repo, ".env"),
      [
        "API_URL=http://localhost:8080/api",
        `DB_URL=postgres://user:s3cr3t@localhost:5432/db`,
        "PLAIN=1",
      ].join("\n") + "\n",
    );
    const result = await plan(
      model({
        services: {
          api: {
            build: { context: repo },
            ports: [
              { target: 80, published: "8080" },
              { target: 5432, published: "5432" },
            ],
          },
        },
      }),
    );
    expect(result.repos[0]?.envSet).toEqual({
      API_URL: "http://localhost:{port:8080}/api",
    });
    expect(result.manualSet).toEqual([
      { repo: "proj", key: "DB_URL", ports: [5432], reason: "secret", files: [".env"] },
    ]);
    const yaml = renderSlotsYaml(result);
    expect(yaml).not.toContain("s3cr3t");
    expect(yaml).toContain("{port:8080}");
    expect(yaml).toContain("DB_URL");
  });

  it("holds back a query-string credential as a comment", async () => {
    const repo = makeRepo("proj", { ".gitignore": ".env\n" });
    writeFileSync(path.join(repo, ".env"), "API_URL=http://localhost:8080/cb?api_key=letmein\n");
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
    );
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet).toEqual([
      { repo: "proj", key: "API_URL", ports: [8080], reason: "secret", files: [".env"] },
    ]);
    expect(renderSlotsYaml(result)).not.toContain("letmein");
  });

  it("does not generate env.set for a tracked env file", async () => {
    const repo = makeRepo("proj", { ".env": "API_URL=http://localhost:8080/x\n" });
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
    );
    expect(result.repos[0]?.envCopy).toEqual([]);
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet).toEqual([
      { repo: "proj", key: "API_URL", ports: [8080], reason: "tracked", files: [".env"] },
    ]);
  });

  it("demotes every env.set key when the root .env is tracked", async () => {
    const repo = makeRepo("proj", { ".env": "PLAIN=1\n", ".gitignore": "api.env\n" });
    writeFileSync(path.join(repo, "api.env"), "API_URL=http://localhost:8080/x\n");
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
      path.join(dir, "slots.yaml"),
      [path.join(repo, "api.env")],
    );
    expect(result.repos[0]?.envCopy).toEqual(["api.env"]);
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet[0]).toMatchObject({ key: "API_URL", reason: "tracked" });
  });

  it("does not pick a side when files disagree on a key", async () => {
    const repo = makeRepo("proj", {
      ".gitignore": ".env\ndeploy/.env\n",
      "deploy/compose.yaml": "services: {}\n",
    });
    writeFileSync(path.join(repo, ".env"), "API_URL=http://localhost:8080/api\n");
    writeFileSync(path.join(repo, "deploy", ".env"), "API_URL=http://localhost:9090/jobs\n");
    const result = await planInit({
      model: model({
        services: {
          api: {
            build: { context: repo },
            ports: [
              { target: 80, published: "8080" },
              { target: 81, published: "9090" },
            ],
          },
        },
      }),
      composeFile: path.join(repo, "deploy", "compose.yaml"),
      configFile: path.join(dir, "slots.yaml"),
      cwd: dir,
    });
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet).toEqual([
      {
        repo: "proj",
        key: "API_URL",
        ports: [8080, 9090],
        reason: "conflict",
        files: [".env", "deploy/.env"],
      },
    ]);
  });

  it("does not generate env.set for values env_file inlines into the container", async () => {
    const repo = makeRepo("proj", { ".gitignore": "web.env\n" });
    writeFileSync(path.join(repo, "web.env"), "PUBLIC_URL=http://localhost:8080\n");
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
      path.join(dir, "slots.yaml"),
      [path.join(repo, "web.env")],
    );
    expect(result.repos[0]?.envCopy).toEqual(["web.env"]);
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet).toEqual([
      {
        repo: "proj",
        key: "PUBLIC_URL",
        ports: [8080],
        reason: "inlined",
        files: ["web.env"],
      },
    ]);
  });

  it("does not generate env.set for keys environment interpolates", async () => {
    const repo = makeRepo("proj", { ".gitignore": ".env\n" });
    writeFileSync(path.join(repo, ".env"), "API_URL=http://localhost:8080\n");
    const result = await planInit({
      model: model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
      composeFile: path.join(dir, "compose.yaml"),
      configFile: path.join(dir, "slots.yaml"),
      cwd: dir,
      inlinedKeys: new Set(["API_URL"]),
    });
    expect(result.repos[0]?.envSet).toEqual({});
    expect(result.manualSet).toEqual([
      {
        repo: "proj",
        key: "API_URL",
        ports: [8080],
        reason: "inlined",
        files: [".env"],
      },
    ]);
  });

  it("writes a loadable file when only env comments remain", async () => {
    const repo = makeRepo("proj", { ".env": "API_URL=http://localhost:8080/x\n" });
    const configFile = path.join(dir, "slots.yaml");
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
      configFile,
    );
    writeFileSync(configFile, renderSlotsYaml(result));
    expect(() => loadConfig(configFile)).not.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "copies an ignored .env symlink under its own name",
    async () => {
      const repo = makeRepo("proj", {
        ".gitignore": ".env\n",
        "config/local.env": "API_URL=http://localhost:8080\n",
      });
      symlinkSync(path.join(repo, "config", "local.env"), path.join(repo, ".env"), "file");
      const result = await plan(
        model({
          services: {
            api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
          },
        }),
      );
      expect(result.repos[0]?.envCopy).toEqual([".env"]);
      expect(result.repos[0]?.envSet).toEqual({
        API_URL: "http://localhost:{port:8080}",
      });
    },
  );

  it("discovers the .env next to a compose file inside a repo subfolder", async () => {
    const repo = makeRepo("proj", {
      ".gitignore": "deploy/.env\n",
      "deploy/compose.yaml": "services: {}\n",
    });
    writeFileSync(path.join(repo, "deploy", ".env"), "A=1\n");
    const result = await planInit({
      model: model({ services: { api: { build: { context: repo } } } }),
      composeFile: path.join(repo, "deploy", "compose.yaml"),
      configFile: path.join(dir, "slots.yaml"),
      cwd: dir,
    });
    expect(result.repos[0]?.envCopy).toEqual(["deploy/.env"]);
  });

  it("templates the last KEY= line when an env file repeats a key", async () => {
    const repo = makeRepo("proj", { ".gitignore": ".env\n" });
    writeFileSync(
      path.join(repo, ".env"),
      "API_URL=http://localhost:8080/old\nAPI_URL=http://localhost:8080/new\n",
    );
    const result = await plan(
      model({
        services: {
          api: { build: { context: repo }, ports: [{ target: 80, published: "8080" }] },
        },
      }),
    );
    expect(result.repos[0]?.envSet).toEqual({ API_URL: "http://localhost:{port:8080}/new" });
  });
});

describe("choosePortStep", () => {
  const ports = (...published: string[]): ComposeModel =>
    model({
      services: Object.fromEntries(
        published.map((p, i) => [`s${i}`, { ports: [{ target: 80, published: p }] }]),
      ),
    });

  it("keeps 100 when nothing collides", () => {
    expect(choosePortStep(ports("8080", "5432"))).toBe(100);
  });

  it("raises the step when 100 collides", () => {
    const plan_ = ports("8080", "8180");
    expect(choosePortStep(plan_)).toBe(1000);
  });

  it("fails with the last error when nothing works", () => {
    expect(() => choosePortStep(ports("66000"))).toThrow(/portStep/);
  });
});

describe("warnings", () => {
  it("reports external volumes, host networking, profiles and shared binds", async () => {
    const repo = makeRepo("proj");
    const result = await plan(
      model({
        services: {
          net: { network_mode: "host", build: { context: repo } },
          gated: { profiles: ["debug"] },
          shared: {
            volumes: [{ type: "bind", source: path.join(dir, "data"), target: "/d" }],
          },
        },
        volumes: { cache: { external: true } },
      }),
    );
    const text = result.warnings.join("\n");
    expect(text).toContain("volume 'cache' is external");
    expect(text).toContain("network_mode: host");
    expect(text).toContain("service 'gated' only runs under Compose profile(s) debug");
    expect(text).toContain(`bind mount ${path.join(dir, "data")} is shared by every slot`);
    expect(text).toContain(
      `${path.join(dir, "data")} does not exist (a build context or bind mount source)`,
    );
  });

  it("names the fix when a missing bind source has a template sibling", async () => {
    const repo = makeRepo("proj");
    writeFileSync(path.join(dir, ".env.example"), "API_URL=http://localhost:3000\n");
    const result = await plan(
      model({
        services: {
          api: {
            build: { context: repo },
            volumes: [{ type: "bind", source: path.join(dir, ".env"), target: "/e" }],
          },
        },
      }),
    );
    expect(result.warnings.join("\n")).toContain(".env.example exists — copy it");
  });

  it("warns when a bind source reaches the repo through a link", async () => {
    const repo = makeRepo("proj", { "app/x.txt": "x" });
    const link = path.join(dir, "proj-link");
    symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
    const result = await plan(
      model({
        services: {
          api: {
            build: { context: repo },
            volumes: [{ type: "bind", source: path.join(link, "app"), target: "/app" }],
          },
        },
      }),
    );
    expect(result.warnings.join("\n")).toContain("resolves to");
  });
});

describe("initRun", () => {
  async function writeOnce(extra: Record<string, string> = {}): Promise<string> {
    const repo = makeRepo("proj", { "app/x.txt": "x", ...extra });
    const configFile = path.join(dir, "slots.yaml");
    await initRun({
      model: model({ services: { api: { build: { context: path.join(repo, "app") } } } }),
      composeFile: path.join(dir, "compose.yaml"),
      configFile,
      cwd: dir,
    });
    return configFile;
  }

  it("writes a slots.yaml that loadConfig accepts", async () => {
    const configFile = await writeOnce();
    const config = loadConfig(configFile);
    expect(config.name).toBe("my-app");
    expect(config.repos.map((r) => r.name)).toEqual(["proj"]);
    expect(config.repos[0]?.branchFrom).toBe("main");
  });

  it("refuses to overwrite an existing file unless forced", async () => {
    const configFile = await writeOnce();
    const before = readFileSync(configFile, "utf8");
    await expect(
      initRun({
        model: model({ services: {} }),
        composeFile: path.join(dir, "compose.yaml"),
        configFile,
        cwd: dir,
      }),
    ).rejects.toThrow(/already exists.*--force/);
    expect(readFileSync(configFile, "utf8")).toBe(before);

    const repo = makeRepo("proj2", { "app/x.txt": "x" });
    await initRun({
      model: model({ services: { api: { build: { context: path.join(repo, "app") } } } }),
      composeFile: path.join(dir, "compose.yaml"),
      configFile,
      cwd: dir,
      force: true,
    });
    expect(loadConfig(configFile).repos.map((r) => r.name)).toEqual(["proj2"]);
  });

  it("prints repos, ports, warnings and the next command", async () => {
    const logged: string[] = [];
    const warned: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => void logged.push(String(line)));
    vi.spyOn(console, "warn").mockImplementation((line) => void warned.push(String(line)));

    const repo = makeRepo("proj", { ".gitignore": ".env\n" });
    writeFileSync(path.join(repo, ".env"), "API_URL=http://localhost:8080\n");
    await initRun({
      model: model({
        services: {
          api: {
            build: { context: repo },
            ports: [{ target: 80, published: "8080" }],
          },
        },
      }),
      composeFile: path.join(dir, "compose.yaml"),
      configFile: path.join(dir, "slots.yaml"),
      cwd: dir,
    });

    const out = logged.join("\n");
    expect(out).toContain(`Wrote ${path.join(dir, "slots.yaml")}`);
    expect(out).toContain("proj: ./proj (branchFrom: main)");
    expect(out).toContain("api: http://localhost:8080 (slot 1: 8180)");
    expect(out).toContain("slots up 1 --branch <branch>");
    expect(out).toContain("slots context");
    expect(warned).toEqual([]);
  });

  it("refuses --config that names the compose file itself", async () => {
    const compose = path.join(dir, "compose.yaml");
    await expect(
      initRun({
        model: model({ services: {} }),
        composeFile: compose,
        configFile: compose,
        cwd: dir,
        force: true,
      }),
    ).rejects.toThrow(/cannot write over its own input/);
    expect(readFileSync(compose, "utf8")).toBe("services: {}\n");
  });

  it("suggests --config in the next command for a custom config path", async () => {
    const logged: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => void logged.push(String(line)));
    const repo = makeRepo("proj", { "app/x.txt": "x" });
    await initRun({
      model: model({ services: { api: { build: { context: repo } } } }),
      composeFile: path.join(dir, "compose.yaml"),
      configFile: path.join(dir, "config", "slots.dev.yaml"),
      cwd: dir,
    });
    expect(logged.join("\n")).toContain('slots up 1 --config "config/slots.dev.yaml" --branch');
  });
});

describe.skipIf(!dockerAvailable)("init with real docker compose", () => {
  it("resolves the model, writes slots.yaml and reports a missing .env clearly", async () => {
    const repo = makeRepo("proj", { "app/x.txt": "x" });
    writeFileSync(
      path.join(dir, "compose.yaml"),
      `services:\n  api:\n    image: busybox\n    environment:\n      MISSING: \${NEEDS_ENV:?create a .env first}\n    volumes:\n      - ${path.join(repo, "app").replaceAll("\\", "/")}:/app\n`,
    );
    await expect(init({ cwd: dir, config: "slots.yaml" })).rejects.toThrow(/could not resolve/);

    writeFileSync(
      path.join(dir, "compose.yaml"),
      `services:\n  api:\n    image: busybox\n    volumes:\n      - ${path.join(repo, "app").replaceAll("\\", "/")}:/app\n`,
    );
    await init({ cwd: dir, config: "slots.yaml" });
    const config = loadConfig(path.join(dir, "slots.yaml"));
    expect(config.repos[0]?.name).toBe("proj");
  });
});
