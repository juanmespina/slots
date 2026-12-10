import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ComposeError,
  buildReadAllowances,
  clonePaths,
  findSharedResources,
  toSlotCompose,
  type ComposeModel,
  type SlotComposeOptions,
} from "../src/compose.ts";

const bs = String.fromCharCode(92);
const win = (...parts: string[]) => parts.join(bs);

const sourceRoot = win("C:", "src", "demo");
const repoNames = {
  api: "demo-api",
  web: "demo-web",
  worker: "demo-worker",
} as const;

const fixture: ComposeModel = {
  name: "demo",
  networks: { default: { name: "demo_default" } },
  volumes: {
    api_node_modules: { name: "demo_api_node_modules" },
    db_data: { name: "demo_db_data" },
  },
  services: {
    api: {
      container_name: "demo_api",
      build: {
        context: win(sourceRoot, repoNames.api),
        dockerfile: win(sourceRoot, "docker", "dev", "Dockerfile.api"),
      },
      develop: {
        watch: [
          { action: "sync", path: win(sourceRoot, repoNames.api), target: "/app" },
          { action: "rebuild", path: win(sourceRoot, repoNames.api, ".env") },
          { action: "rebuild", path: win(sourceRoot, repoNames.api, "package.json") },
          { action: "rebuild", path: win(sourceRoot, repoNames.api, "yarn.lock") },
        ],
      },
      ports: [
        { mode: "ingress", target: 8000, published: "8880", protocol: "tcp" },
        { mode: "ingress", target: 9230, published: "9230", protocol: "tcp" },
      ],
      volumes: [
        { type: "volume", source: "api_node_modules", target: "/app/node_modules", volume: {} },
      ],
    },
    web: {
      container_name: "demo_web",
      build: { context: win(sourceRoot, repoNames.web) },
      develop: {
        watch: [{ action: "rebuild", path: win(sourceRoot, repoNames.web, "yarn.lock") }],
      },
      ports: [{ mode: "ingress", target: 80, published: "8080", protocol: "tcp" }],
    },
    worker: {
      container_name: "demo_worker",
      build: { context: win(sourceRoot, repoNames.worker) },
      volumes: [
        { type: "bind", source: win(sourceRoot, repoNames.worker, "app"), target: "/app" },
        { type: "bind", source: win(sourceRoot, repoNames.worker, ".env"), target: "/.env" },
        { type: "volume", source: "worker_cache", target: "/cache", volume: {} },
      ],
    },
    db: {
      container_name: "demo_db",
      image: "postgres:16",
      ports: [{ mode: "ingress", target: 5432, published: "5432", protocol: "tcp" }],
    },
  },
};

function options(overrides: Partial<SlotComposeOptions> = {}): SlotComposeOptions {
  const slotRoot = "/home/dev/.slots/demo/2";
  return {
    projectName: "demo-slot2",
    slot: 2,
    maxSlots: 3,
    portStep: 100,
    repos: Object.entries(repoNames).map(([name, folder]) => ({
      name,
      sourcePath: win(sourceRoot, folder),
      slotPath: `${slotRoot}/${name}`,
    })),
    ...overrides,
  };
}

function service(model: ComposeModel, name: string): Record<string, any> {
  return model.services[name] as Record<string, any>;
}

describe("toSlotCompose", () => {
  it("names the project after the slot", () => {
    expect(toSlotCompose(fixture, options()).name).toBe("demo-slot2");
  });

  it("removes container_name from every original service", () => {
    const result = toSlotCompose(fixture, options());
    for (const name of Object.keys(fixture.services)) {
      expect(service(result, name)).not.toHaveProperty("container_name");
    }
    expect(service(fixture, "api").container_name).toBe("demo_api");
  });

  it("sets restart to 'no' on every service", () => {
    const model = structuredClone(fixture);
    service(model, "api").restart = "always";
    const result = toSlotCompose(model, options());
    for (const name of Object.keys(result.services))
      expect(service(result, name).restart).toBe("no");
  });

  it("offsets published ports by slot * portStep and keeps targets", () => {
    const result = toSlotCompose(fixture, options());
    expect(service(result, "api").ports).toEqual([
      { mode: "ingress", target: 8000, published: "9080", protocol: "tcp" },
      { mode: "ingress", target: 9230, published: "9430", protocol: "tcp" },
    ]);
    expect(service(result, "web").ports[0]).toMatchObject({
      target: 80,
      published: "8280",
    });
    expect(service(result, "db").ports[0]).toMatchObject({ target: 5432, published: "5632" });
  });

  it("caps every service's memory, with a per-service override winning", () => {
    const model: ComposeModel = {
      services: {
        api: { deploy: { resources: { limits: { cpus: "1.0" }, reservations: { cpus: "0.5" } } } },
        db: {},
      },
    };
    const result = toSlotCompose(
      model,
      options({ repos: [], memory: "2g", serviceMemory: { api: "4g" } }),
    );
    expect(service(result, "api").deploy).toEqual({
      resources: { limits: { cpus: "1.0", memory: "4g" }, reservations: { cpus: "0.5" } },
    });
    expect(service(result, "db").deploy).toEqual({ resources: { limits: { memory: "2g" } } });
  });

  it("drops a mem_limit that would conflict with the slot's memory cap", () => {
    const model: ComposeModel = { services: { api: { mem_limit: "268435456" } } };
    const result = toSlotCompose(model, options({ repos: [], memory: "2g" }));
    expect(service(result, "api")).not.toHaveProperty("mem_limit");
    expect(service(result, "api").deploy).toEqual({ resources: { limits: { memory: "2g" } } });
  });

  it("keeps mem_limit when no memory cap is configured", () => {
    const model: ComposeModel = { services: { api: { mem_limit: "268435456" } } };
    expect(service(toSlotCompose(model, options({ repos: [] })), "api").mem_limit).toBe(
      "268435456",
    );
  });

  it.each(["0", "00", 0])("leaves an ephemeral published port %j for Docker to pick", (zero) => {
    const model: ComposeModel = {
      services: {
        a: { ports: [{ target: 80, published: zero }] },
        b: { ports: [{ target: 81, published: zero }] },
      },
    };
    const result = toSlotCompose(model, options({ repos: [] }));
    expect(service(result, "a").ports).toEqual([{ target: 80, published: zero }]);
    expect(service(result, "b").ports).toEqual([{ target: 81, published: zero }]);
  });

  it("leaves services untouched when no memory limit is configured", () => {
    const model: ComposeModel = { services: { api: { image: "x" } } };
    expect(service(toSlotCompose(model, options({ repos: [] })), "api").deploy).toBeUndefined();
  });

  it("leaves container-only ports without a published port alone", () => {
    const model: ComposeModel = {
      services: { db: { ports: [{ target: 5432, protocol: "tcp" }] } },
    };
    const result = toSlotCompose(model, options({ repos: [] }));
    expect(service(result, "db").ports).toEqual([{ target: 5432, protocol: "tcp" }]);
  });

  it("rejects port ranges", () => {
    const model: ComposeModel = {
      services: { db: { ports: [{ target: 5432, published: "5432-5433" }] } },
    };
    expect(() => toSlotCompose(model, options({ repos: [] }))).toThrow(/port ranges/);
  });

  it("fails when ports of different slots collide", () => {
    expect(() => toSlotCompose(fixture, options({ portStep: 800 }))).toThrow(ComposeError);
    expect(() => toSlotCompose(fixture, options({ portStep: 800 }))).toThrow(/host port 8880/);
  });

  it("fails when a slot port passes 65535", () => {
    expect(() => toSlotCompose(fixture, options({ portStep: 20000 }))).toThrow(/exceeds 65535/);
  });

  it("removes pinned names from volumes and networks so the project prefix applies", () => {
    const result = toSlotCompose(fixture, options());
    expect(Object.keys(fixture.volumes ?? {})).toContain("api_node_modules");
    expect(fixture.volumes?.api_node_modules).toEqual({ name: "demo_api_node_modules" });
    for (const definition of Object.values(result.volumes ?? {})) {
      expect(definition).not.toHaveProperty("name");
    }
    expect(result.networks?.default).not.toHaveProperty("name");
  });

  it("fails on external volumes because they would be shared", () => {
    const model = structuredClone(fixture);
    model.volumes = { shared: { name: "shared", external: true } };
    expect(() => toSlotCompose(model, options())).toThrow(/external volume 'shared'/);
  });

  it("fails on external networks because they would be shared", () => {
    const model = structuredClone(fixture);
    model.networks = { corp: { name: "corp", external: true } };
    expect(() => toSlotCompose(model, options())).toThrow(/external network 'corp'/);
  });

  it("points build context, bind sources and watch paths at the slot copy", () => {
    const result = toSlotCompose(fixture, options());
    expect(service(result, "api").build.context).toBe("/home/dev/.slots/demo/2/api");
    expect(service(result, "web").build.context).toBe("/home/dev/.slots/demo/2/web");

    const workerBinds = service(result, "worker")
      .volumes.filter((volume: { type: string }) => volume.type === "bind")
      .map((volume: { source: string }) => volume.source);
    expect(workerBinds).toEqual([
      "/home/dev/.slots/demo/2/worker/app",
      "/home/dev/.slots/demo/2/worker/.env",
    ]);

    const watchPaths = service(result, "api").develop.watch.map(
      (rule: { path: string }) => rule.path,
    );
    expect(watchPaths).toEqual([
      "/home/dev/.slots/demo/2/api",
      "/home/dev/.slots/demo/2/api/.env",
      "/home/dev/.slots/demo/2/api/package.json",
      "/home/dev/.slots/demo/2/api/yarn.lock",
    ]);
    for (const folder of Object.values(repoNames)) {
      expect(JSON.stringify(result)).not.toContain(folder);
    }
  });

  it("keeps named volume sources unchanged", () => {
    const result = toSlotCompose(fixture, options());
    expect(service(result, "api").volumes).toEqual([
      { type: "volume", source: "api_node_modules", target: "/app/node_modules", volume: {} },
    ]);
  });

  // compose watch joins '<context>/<dockerfile>.dockerignore', so the dockerfile stays
  // relative to the build context; a mixed-flavor pair keeps its absolute dockerfile
  it("keeps a dockerfile outside every repo reachable from the build context", () => {
    const result = toSlotCompose(fixture, options());
    const build = service(result, "api").build;
    expect(build.dockerfile).toBe(win(sourceRoot, "docker", "dev", "Dockerfile.api"));
  });

  it("relativizes a dockerfile to its build context when flavors match", () => {
    const model: ComposeModel = {
      services: {
        api: {
          build: { context: "/slots/2/api", dockerfile: "/srv/main/docker/Dockerfile.api" },
        },
      },
    };
    const result = toSlotCompose(model, options({ repos: [] }));
    const build = service(result, "api").build;
    expect(build.dockerfile).toBe("../../../srv/main/docker/Dockerfile.api");
    expect(path.posix.resolve(build.context, build.dockerfile)).toBe(
      "/srv/main/docker/Dockerfile.api",
    );
  });

  // win32.relative across drives returns the target unchanged, so the dockerfile
  // stays absolute; compose watch cannot handle it, which is a documented limit
  it("keeps a dockerfile absolute when it sits on a different Windows drive", () => {
    const model: ComposeModel = {
      services: {
        api: {
          build: {
            context: win("C:", "slots", "2", "api"),
            dockerfile: win("D:", "docker", "Dockerfile"),
          },
        },
      },
    };
    const result = toSlotCompose(model, options({ repos: [] }));
    expect(service(result, "api").build.dockerfile).toBe(win("D:", "docker", "Dockerfile"));
  });

  it("maps a dockerfile that lives inside a repo to the copy", () => {
    const model = structuredClone(fixture);
    service(model, "api").build.dockerfile = "docker/Dockerfile";
    const result = toSlotCompose(model, options());
    expect(service(result, "api").build.dockerfile).toBe("docker/Dockerfile");
  });

  it("does not map paths of a repo whose name only shares a prefix", () => {
    const model: ComposeModel = {
      services: {
        web: {
          volumes: [{ type: "bind", source: win(sourceRoot, "demo-api2"), target: "/x" }],
        },
      },
    };
    const result = toSlotCompose(model, options());
    expect(service(result, "web").volumes[0].source).toBe(win(sourceRoot, "demo-api2"));
  });

  it("matches repo prefixes regardless of drive letter case and slash style", () => {
    const model: ComposeModel = {
      services: { web: { build: { context: "c:/SRC/demo/demo-api/sub" } } },
    };
    const result = toSlotCompose(model, options());
    expect(service(result, "web").build.context).toBe("/home/dev/.slots/demo/2/api/sub");
  });

  it("maps env_file entries in string and object form", () => {
    const model: ComposeModel = {
      services: {
        a: { env_file: [win(sourceRoot, repoNames.api, ".env")] },
        b: { env_file: [{ path: win(sourceRoot, repoNames.api, ".env"), required: false }] },
      },
    };
    const result = toSlotCompose(model, options());
    expect(service(result, "a").env_file).toEqual(["/home/dev/.slots/demo/2/api/.env"]);
    expect(service(result, "b").env_file).toEqual([
      { path: "/home/dev/.slots/demo/2/api/.env", required: false },
    ]);
  });

  it("maps secret and config files that live inside a repo", () => {
    const model: ComposeModel = {
      services: {},
      secrets: { token: { file: win(sourceRoot, repoNames.api, "secret.txt") } },
      configs: { conf: { file: win(sourceRoot, "elsewhere", "conf.txt") } },
    };
    const result = toSlotCompose(model, options());
    expect(result.secrets?.token).toEqual({ file: "/home/dev/.slots/demo/2/api/secret.txt" });
    expect(result.configs?.conf).toEqual({ file: win(sourceRoot, "elsewhere", "conf.txt") });
  });

  it("builds Windows slot paths when the slot copy is on a Windows drive", () => {
    const slotRoot = win("D:", "slots", "demo", "1");
    const result = toSlotCompose(
      fixture,
      options({
        slot: 1,
        repos: [
          {
            name: "api",
            sourcePath: win(sourceRoot, repoNames.api),
            slotPath: win(slotRoot, "api"),
          },
        ],
      }),
    );
    expect(service(result, "api").build.context).toBe(win(slotRoot, "api"));
    expect(service(result, "api").develop.watch[1].path).toBe(win(slotRoot, "api", ".env"));
  });

  it("handles POSIX model paths", () => {
    const model: ComposeModel = {
      services: {
        web: { build: { context: "/srv/main/api", dockerfile: "../docker/Dockerfile" } },
      },
    };
    const result = toSlotCompose(
      model,
      options({ repos: [{ name: "api", sourcePath: "/srv/main/api", slotPath: "/slots/2/api" }] }),
    );
    expect(service(result, "web").build).toEqual({
      context: "/slots/2/api",
      dockerfile: "../../../srv/main/docker/Dockerfile",
    });
  });

  it("rejects slot numbers outside 1..maxSlots", () => {
    expect(() => toSlotCompose(fixture, options({ slot: 0 }))).toThrow(/between 1 and 3/);
    expect(() => toSlotCompose(fixture, options({ slot: 4 }))).toThrow(/between 1 and 3/);
  });

  it("does not mutate its input", () => {
    const before = JSON.stringify(fixture);
    toSlotCompose(fixture, options());
    expect(JSON.stringify(fixture)).toBe(before);
  });
});

describe("toSlotCompose hardening and edge cases", () => {
  it("allows the same port on different host addresses", () => {
    const model: ComposeModel = {
      services: {
        a: { ports: [{ target: 1, published: "5000", host_ip: "127.0.0.1" }] },
        b: { ports: [{ target: 1, published: "5000", host_ip: "127.0.0.2" }] },
      },
    };
    expect(() => toSlotCompose(model, options({ repos: [] }))).not.toThrow();
  });

  it("treats a bind on all addresses as overlapping a specific address", () => {
    const model: ComposeModel = {
      services: {
        a: { ports: [{ target: 1, published: "5000", host_ip: "127.0.0.1" }] },
        b: { ports: [{ target: 1, published: "5000" }] },
      },
    };
    expect(() => toSlotCompose(model, options({ repos: [] }))).toThrow(/host port 5000/);
  });

  it("does not rewrite a build context that is a URL", () => {
    const model: ComposeModel = {
      services: {
        a: {
          build: { context: "https://github.com/acme/app.git#main", dockerfile: "Dockerfile.dev" },
        },
        b: { build: { context: "git@github.com:acme/app.git" } },
      },
    };
    const result = toSlotCompose(model, options({ repos: [] }));
    expect(service(result, "a").build).toEqual({
      context: "https://github.com/acme/app.git#main",
      dockerfile: "Dockerfile.dev",
    });
    expect(service(result, "b").build.context).toBe("git@github.com:acme/app.git");
  });
});

describe("clonePaths", () => {
  const repos = () => options().repos;

  it("lists every host path of the slot model that lies inside a clone", () => {
    const model = toSlotCompose(fixture, options());
    const found = clonePaths(model, repos()).map((entry) => entry.path);

    expect(found).toContain("/home/dev/.slots/demo/2/worker/app");
    expect(found).toContain("/home/dev/.slots/demo/2/worker/.env");
    expect(found).toContain("/home/dev/.slots/demo/2/api/package.json");
    expect(found).toContain("/home/dev/.slots/demo/2/web/yarn.lock");
    expect(found).not.toContain("/home/dev/.slots/demo/2/api");
  });

  it("pairs each path with the root of its clone", () => {
    const model = toSlotCompose(fixture, options());
    for (const entry of clonePaths(model, repos())) {
      expect(entry.path.startsWith(entry.root + "/")).toBe(true);
    }
  });

  it("leaves out named volumes, and paths outside every clone", () => {
    const model = toSlotCompose(fixture, options());
    const found = clonePaths(model, repos()).map((entry) => entry.path);
    expect(found.some((entry) => entry.includes("docker"))).toBe(false);
    expect(found.some((entry) => entry.includes("node_modules"))).toBe(false);
    expect(found.some((entry) => entry.startsWith("/opt/slots"))).toBe(false);
  });

  it("covers build dockerfiles, env_file entries, secrets and configs inside a clone", () => {
    const model: ComposeModel = {
      services: {
        a: {
          build: { context: "/slots/api/sub", dockerfile: "/slots/api/docker/Dockerfile" },
          env_file: ["/slots/api/.env", { path: "/slots/api/.env.local", required: false }],
        },
      },
      secrets: { token: { file: "/slots/api/secret.txt" } },
      configs: { conf: { file: "/elsewhere/conf.txt" } },
    };
    const found = clonePaths(model, [
      { name: "api", sourcePath: "/m/api", slotPath: "/slots/api" },
    ]);

    expect(found.map((entry) => entry.path).sort()).toEqual([
      "/slots/api/.env",
      "/slots/api/.env.local",
      "/slots/api/docker/Dockerfile",
      "/slots/api/secret.txt",
      "/slots/api/sub",
    ]);
  });

  it("resolves a relative dockerfile against its build context for link checks", () => {
    const model: ComposeModel = {
      services: {
        a: { build: { context: "/slots/api/app", dockerfile: "../docker/Dockerfile" } },
      },
    };
    const found = clonePaths(model, [
      { name: "api", sourcePath: "/m/api", slotPath: "/slots/api" },
    ]);
    expect(found.map((entry) => entry.path).sort()).toEqual([
      "/slots/api/app",
      "/slots/api/docker/Dockerfile",
    ]);
  });
});

describe("toSlotCompose with worktree environment", () => {
  const model = (): ComposeModel => ({
    services: {
      app: { build: { context: "/src/api" }, environment: { KEEP: "1", PORT: "old" } },
      files: { image: "nginx", volumes: [{ type: "bind", source: "/src/api/site", target: "/x" }] },
      other: { build: { context: "/src/web" } },
      plain: { image: "redis", volumes: [{ type: "volume", source: "data", target: "/d" }] },
      remote: { build: { context: "https://github.com/org/api.git" } },
    },
  });
  const repos = [
    { name: "api", sourcePath: "/src/api", slotPath: "/work/api", environment: { PORT: "4100" } },
    { name: "web", sourcePath: "/src/web", slotPath: "/work/web" },
  ];
  const slotOptions = (): SlotComposeOptions => ({
    projectName: "p-slot1",
    slot: 1,
    maxSlots: 3,
    portStep: 100,
    repos,
  });

  it("adds the values to services that build from or bind-mount the repo, overriding old keys", () => {
    const { services } = toSlotCompose(model(), slotOptions());

    expect(services.app?.environment).toEqual({ KEEP: "1", PORT: "4100" });
    expect(services.files?.environment).toEqual({ PORT: "4100" });
  });

  it("leaves other services alone", () => {
    const { services } = toSlotCompose(model(), slotOptions());

    for (const name of ["other", "plain", "remote"]) {
      expect(services[name]).not.toHaveProperty("environment");
    }
  });

  it("still maps the paths to the worktree", () => {
    const { services } = toSlotCompose(model(), slotOptions());

    expect(services.app?.build).toEqual({ context: "/work/api" });
  });
});

describe("findSharedResources", () => {
  const sources = ["/work/api", "C:\\src\\web"];
  const withService = (service: Record<string, unknown>): ComposeModel => ({
    services: { app: service },
  });

  it.each([
    ["network_mode", withService({ network_mode: "host" })],
    ["pid", withService({ pid: "host" })],
    ["ipc", withService({ ipc: "host" })],
  ])("rejects %s: host", (key, model) => {
    expect(findSharedResources(model, sources).errors).toEqual([
      `service 'app': ${key}: host is not isolated between slots`,
    ]);
  });

  it.each([
    ["volume", "volumes"],
    ["network", "networks"],
  ] as const)("rejects an external %s and ignores the others", (kind, section) => {
    const model: ComposeModel = {
      services: {},
      [section]: { shared: { external: true }, own: {}, empty: null },
    };
    expect(findSharedResources(model, sources)).toEqual({
      errors: [`${kind} 'shared' is external: every slot shares it and slots cannot isolate it`],
      warnings: [],
    });
  });

  it.each([
    ["/var/data", true],
    ["/work/api-other", true],
    ["C:\\data", true],
    ["/work/api", false],
    ["/work/api/src", false],
    ["C:\\Src\\web\\src", false],
  ])("bind source %s outside every repo warns: %s", (source, warns) => {
    const model = withService({ volumes: [{ type: "bind", source, target: "/data" }] });
    const { errors, warnings } = findSharedResources(model, sources);
    expect(errors).toEqual([]);
    expect(warnings).toEqual(
      warns ? [`service 'app': bind mount ${source} is shared by every slot`] : [],
    );
  });

  it("accepts a named volume, a pinned name, other network modes and a plain model", () => {
    const model: ComposeModel = {
      services: {
        app: {
          network_mode: "service:db",
          pid: "service:db",
          volumes: [{ type: "volume", source: "data", target: "/data" }],
        },
        db: { ipc: "shareable" },
      },
      volumes: { data: { name: "pinned" } },
      networks: { default: { name: "pinned" } },
    };
    expect(findSharedResources(model, sources)).toEqual({ errors: [], warnings: [] });
  });

  it("lists every problem, not only the first", () => {
    const model: ComposeModel = {
      services: {
        app: { network_mode: "host", volumes: [{ type: "bind", source: "/var/data" }] },
        job: { pid: "host" },
      },
      volumes: { shared: { external: true } },
      networks: { corp: { external: true } },
    };
    const { errors, warnings } = findSharedResources(model, sources);
    expect(errors).toHaveLength(4);
    expect(warnings).toHaveLength(1);
  });
});

describe("read-only .git", () => {
  const slotRoot = "/home/dev/.slots/demo/2";
  const gitMount = (name: string, target: string) => ({
    type: "bind",
    source: `${slotRoot}/${name}/.git`,
    target,
    read_only: true,
  });
  const withMounts = (mounts: Record<string, unknown>[]): ComposeModel => ({
    services: { app: { image: "x", volumes: mounts } },
  });
  const gitOptions = (hasGit = true) =>
    options({
      repos: [
        {
          name: "worker",
          sourcePath: win(sourceRoot, repoNames.worker),
          slotPath: `${slotRoot}/worker`,
          hasGit,
        },
      ],
    });
  const mounts = (model: ComposeModel) => service(model, "app").volumes;

  it("adds a read-only .git when the repo root is mounted", () => {
    const model = withMounts([
      { type: "bind", source: win(sourceRoot, repoNames.worker), target: "/app" },
    ]);
    expect(mounts(toSlotCompose(model, gitOptions()))).toEqual([
      { type: "bind", source: `${slotRoot}/worker`, target: "/app" },
      gitMount("worker", "/app/.git"),
    ]);
  });

  it("nests the target when a parent folder of the repo is mounted", () => {
    const model = withMounts([{ type: "bind", source: slotRoot, target: "/work" }]);
    expect(mounts(toSlotCompose(model, gitOptions()))).toEqual([
      { type: "bind", source: slotRoot, target: "/work" },
      gitMount("worker", "/work/worker/.git"),
    ]);
  });

  it("nests the target when the filesystem root is mounted", () => {
    const model = withMounts([{ type: "bind", source: "/", target: "/host" }]);
    expect(mounts(toSlotCompose(model, gitOptions()))).toEqual([
      { type: "bind", source: "/", target: "/host" },
      gitMount("worker", "/host/home/dev/.slots/demo/2/worker/.git"),
    ]);
  });

  it("marks a .git mount read-only whatever its casing on Windows", () => {
    const model = withMounts([
      { type: "bind", source: win("C:", "slots", "2", "worker", ".GIT"), target: "/git" },
    ]);
    const result = toSlotCompose(
      model,
      options({
        repos: [
          {
            name: "worker",
            sourcePath: win("C:", "src", "demo", "demo-worker"),
            slotPath: win("C:", "slots", "2", "worker"),
            hasGit: true,
          },
        ],
      }),
    );
    expect(mounts(result)).toEqual([
      {
        type: "bind",
        source: win("C:", "slots", "2", "worker", ".GIT"),
        target: "/git",
        read_only: true,
      },
    ]);
  });

  it("adds nothing for a subfolder of the repo", () => {
    const model = withMounts([
      { type: "bind", source: win(sourceRoot, repoNames.worker, "app"), target: "/app" },
    ]);
    expect(mounts(toSlotCompose(model, gitOptions()))).toHaveLength(1);
  });

  it("adds a read-only .git for a worktree, where .git is a file", () => {
    const model = withMounts([
      { type: "bind", source: win(sourceRoot, repoNames.worker), target: "/" },
    ]);
    const result = toSlotCompose(model, gitOptions());
    expect(mounts(result)[1]).toEqual(gitMount("worker", "/.git"));
  });

  it("adds nothing when .git does not exist", () => {
    const model = withMounts([
      { type: "bind", source: win(sourceRoot, repoNames.worker), target: "/app" },
    ]);
    expect(mounts(toSlotCompose(model, gitOptions(false)))).toHaveLength(1);
  });

  it("makes a mount inside .git read-only", () => {
    const model = withMounts([
      { type: "bind", source: win(sourceRoot, repoNames.worker, ".git", "hooks"), target: "/h" },
    ]);
    expect(mounts(toSlotCompose(model, gitOptions()))).toEqual([
      { type: "bind", source: `${slotRoot}/worker/.git/hooks`, target: "/h", read_only: true },
    ]);
  });
});

describe("buildReadAllowances", () => {
  it("returns the folder of a dockerfile outside its build context", () => {
    const model: ComposeModel = {
      services: {
        api: {
          build: {
            context: win("C:", "src", "demo", "api"),
            dockerfile: win("C:", "src", "demo", "docker", "Dockerfile.api"),
          },
        },
        web: {
          build: {
            context: "/srv/web",
            dockerfile: "/srv/web/Dockerfile",
          },
        },
      },
    };
    expect(buildReadAllowances(model)).toEqual([win("C:", "src", "demo", "docker")]);
  });

  it("ignores services without a build and relative paths", () => {
    const model: ComposeModel = {
      services: {
        app: { image: "x" },
        job: { build: { context: "/srv", dockerfile: "docker/Dockerfile" } },
      },
    };
    expect(buildReadAllowances(model)).toEqual([]);
  });

  // the generated model writes external dockerfiles relative to the context
  it("detects an external dockerfile written relative to the context", () => {
    const model: ComposeModel = {
      services: {
        api: { build: { context: "/srv/app/api", dockerfile: "../docker/Dockerfile" } },
      },
    };
    expect(buildReadAllowances(model)).toEqual(["/srv/app/docker"]);
  });
});

describe("service environment and shifted ports", () => {
  const envModel = (environment: unknown): ComposeModel => ({
    services: {
      web: {
        image: "nginx",
        ports: [{ mode: "ingress", target: 80, published: "3000", protocol: "tcp" }],
        environment,
      },
      db: {
        image: "postgres",
        ports: [{ mode: "ingress", target: 5432, published: "5432", protocol: "tcp" }],
      },
    },
  });

  it("rewrites host-facing port references of published ports, in mapping form", () => {
    const model = envModel({
      APP_URL: "http://localhost:3000/app",
      DB_DSN: "postgres://u@127.0.0.1:5432/db",
      INTERNAL: "postgres://u@db:5432/db",
      PLAIN: "3000",
      SECRET: "s3cret",
    });
    const result = toSlotCompose(model, options({ repos: [], rewriteEnvPorts: true }));
    expect(service(result, "web").environment).toEqual({
      APP_URL: "http://localhost:3200/app",
      DB_DSN: "postgres://u@127.0.0.1:5632/db",
      // a container-internal hostname keeps its port: inside the slot db is still db:5432
      INTERNAL: "postgres://u@db:5432/db",
      PLAIN: "3000",
      SECRET: "s3cret",
    });
  });

  it("rewrites KEY=value list entries and leaves bare keys and wildcards alone", () => {
    const model = envModel([
      "APP_URL=http://localhost:3000",
      "HOST_DOCKER=http://host.docker.internal:5432/x",
      "V6=http://[::1]:3000",
      // a wildcard is a listen address, not a URL: its port is the container's own and
      // moving it would leave the app listening where nothing publishes
      "WILDCARD=http://0.0.0.0:3000",
      "PASSTHROUGH",
      "LONGER=localhost:30001",
    ]);
    const result = toSlotCompose(model, options({ repos: [], rewriteEnvPorts: true }));
    expect(service(result, "web").environment).toEqual([
      "APP_URL=http://localhost:3200",
      "HOST_DOCKER=http://host.docker.internal:5632/x",
      "V6=http://[::1]:3200",
      "WILDCARD=http://0.0.0.0:3000",
      "PASSTHROUGH",
      "LONGER=localhost:30001",
    ]);
  });

  it("does not rewrite ports of services outside the publishing set", () => {
    // a partial `up` started web but not db: web's reference to db's published port
    // still reaches the main stack's database on 5432, so it keeps it
    const model = envModel({ DB_DSN: "postgres://u@127.0.0.1:5432/db", ME: "localhost:3000" });
    const result = toSlotCompose(
      model,
      options({ repos: [], rewriteEnvPorts: true, rewritePortServices: new Set(["web"]) }),
    );
    expect(service(result, "web").environment).toEqual({
      DB_DSN: "postgres://u@127.0.0.1:5432/db",
      ME: "localhost:3200",
    });
  });

  it("escapes literal dollar signs in merged env values for the compose reload", () => {
    const model = envModel({});
    const result = toSlotCompose(
      model,
      options({
        repos: [],
        // like a bcrypt hash: a raw `$` would be re-interpolated as a variable when
        // Compose loads the generated file, so it goes in escaped ($$)
        serviceEnvironment: { web: { PASSWORD_HASH: "$2b$12$saltvalue" } },
      }),
    );
    expect(service(result, "web").environment).toEqual({
      PASSWORD_HASH: "$$2b$$12$$saltvalue",
    });
  });

  it("records the slot and portStep the model was generated with", () => {
    const model = envModel({});
    const result = toSlotCompose(model, options({ repos: [], slot: 2, portStep: 50 }));
    expect(result["x-slots"]).toEqual({ slot: 2, portStep: 50 });
  });

  it("keeps services.<name>.env values as written when rewriting", () => {
    const model = envModel({ APP_URL: "http://localhost:3000", KEEP: "1" });
    const result = toSlotCompose(
      model,
      options({
        repos: [],
        rewriteEnvPorts: true,
        // an explicit value is authoritative: pinning the base port is the point of
        // writing it (e.g. the URL a `slots focus` forwarder answers on)
        serviceEnvironment: { web: { APP_URL: "http://localhost:3000" } },
      }),
    );
    expect(service(result, "web").environment).toEqual({
      APP_URL: "http://localhost:3000",
      KEEP: "1",
    });
  });

  it("leaves environment untouched without the rewriteComposePorts opt-in", () => {
    const model = envModel({ APP_URL: "http://localhost:3000" });
    const result = toSlotCompose(model, options({ repos: [] }));
    expect(service(result, "web").environment).toEqual({ APP_URL: "http://localhost:3000" });
  });

  it("merges services.<name>.env values before rewriting, in the file's own form", () => {
    const model = envModel({ APP_URL: "old", KEEP: "1" });
    const result = toSlotCompose(
      model,
      options({
        repos: [],
        serviceEnvironment: { web: { APP_URL: "http://localhost:{port:3000}" } },
      }),
    );
    // the values arrive already rendered; overrides are kept as written even when
    // rewriting is on (the caller renders {port:3000} to the slot port already)
    expect(service(result, "web").environment).toEqual({
      APP_URL: "http://localhost:{port:3000}",
      KEEP: "1",
    });
  });

  it("merges services.<name>.env into a KEY=value list without duplicating keys", () => {
    const model = envModel(["APP_URL=old", "KEEP=1"]);
    const result = toSlotCompose(
      model,
      options({ repos: [], serviceEnvironment: { web: { APP_URL: "new", EXTRA: "x" } } }),
    );
    expect(service(result, "web").environment).toEqual(["KEEP=1", "APP_URL=new", "EXTRA=x"]);
  });
});
