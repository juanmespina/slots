import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, type Config } from "../src/config.ts";
import { processStartTime } from "../src/lock.ts";
import {
  ensureTunnel,
  reconnectCommand,
  remoteDispatch,
  remoteExecArgs,
  remoteSlotInfos,
  tryRemoteRoute,
  type RemoteDeps,
} from "../src/remote-commands.ts";
import type { Remote } from "../src/remotes.ts";
import {
  listTunnels,
  tunnelsDir,
  tunnelFile,
  type TunnelRecord,
  type TunnelStatus,
} from "../src/tunnel.ts";

// Every ssh/tunnel seam is injected, so these tests exercise the orchestration logic —
// routing, reuse, cleanup — without a real remote. Record files are real files in a
// temp slotsDir where the real readers can see them.
let dir: string;
let config: Config;
const children: ChildProcess[] = [];

const remote: Remote = { name: "box", host: "box.lan", path: "/p", bin: "/b" };

const remoteArgs = (overrides: Record<string, unknown> = {}) => ({
  slotArg: undefined,
  extra: [],
  services: [],
  values: { follow: false, hooks: false, force: false },
  execTail: [],
  json: false,
  ...overrides,
});

const upResult = (ports: number[]) => ({
  slot: 2,
  alias: "login",
  project: "demo-slot2",
  repoDirs: { api: "/p/slots/2/api" },
  ports: ports.map((host) => ({ service: "web", host, base: host - 100, target: 80 })),
});

const record = (overrides: Partial<TunnelRecord> = {}): TunnelRecord => ({
  pid: 1234,
  started: "t0",
  remote: "box",
  host: "box.lan",
  slot: 2,
  alias: "login",
  mappings: [{ service: "web", remotePort: 3100, localPort: 3100 }],
  ...overrides,
});

// a deps object where every seam — default or overridden — records its calls
function fakeDeps(overrides: Partial<RemoteDeps> = {}) {
  const calls: Record<string, unknown[][]> = {};
  const defaults: RemoteDeps = {
    namedRemotes: async () => new Map(),
    remoteJson: async () => ({}),
    remoteStream: async () => {},
    remotePorts: async () => ({
      context: { slot: 2, broughtUp: true, services: [] },
      ports: [],
    }),
    resolveRemote: async (name: string) => ({ ...remote, name }) as Remote,
    listTunnels: async () => [],
    matchTunnel: (statuses: TunnelStatus[], arg: string) =>
      statuses.filter((s) => s.record.alias === arg || String(s.record.slot) === arg),
    openTunnel: async () => record(),
    readTunnelRecord: async () => null,
    reconnectTunnel: async () => record(),
    stopTunnel: async () => "stopped" as const,
    tunnelAlive: async () => false,
    releaseFocus: async () => {},
    focusRemote: async () => {},
    focusedTarget: async () => null,
  };
  const deps = Object.fromEntries(
    Object.entries({ ...defaults, ...overrides }).map(([key, fn]) => {
      calls[key] = [];
      return [
        key,
        (...args: unknown[]) => (
          calls[key]!.push(args),
          (fn as (...a: unknown[]) => unknown)(...args)
        ),
      ];
    }),
  ) as unknown as RemoteDeps;
  return { deps, calls };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-rcmd-"));
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(
    path.join(dir, "slots.yaml"),
    `name: rct
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
`,
  );
  config = loadConfig(path.join(dir, "slots.yaml"));
});

afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  children.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("remoteDispatch up", () => {
  const upArgs = () =>
    remoteArgs({ slotArg: "login", values: { follow: false, hooks: false, force: false } });

  it("opens a tunnel for a fresh remote slot", async () => {
    const { deps, calls } = fakeDeps({
      remoteJson: async () => upResult([3100]),
      readTunnelRecord: async () => null,
    });
    await remoteDispatch("up", remote, config, upArgs(), deps);
    expect(calls.openTunnel).toHaveLength(1);
    expect(calls.reconnectTunnel).toHaveLength(0);
  });

  it("reuses a live tunnel covering the same remote ports", async () => {
    const existing = record();
    const { deps, calls } = fakeDeps({
      remoteJson: async () => upResult([3100]),
      readTunnelRecord: async () => existing,
      tunnelAlive: async () => true,
    });
    await remoteDispatch("up", remote, config, upArgs(), deps);
    // a repeat `up` must not leak an ssh process or remap the user's bookmarks
    expect(calls.openTunnel).toHaveLength(0);
    expect(calls.reconnectTunnel).toHaveLength(0);
    expect(calls.stopTunnel).toHaveLength(0);
  });

  it("reconnects when the recorded tunnel died between runs", async () => {
    const { deps, calls } = fakeDeps({
      remoteJson: async () => upResult([3100]),
      readTunnelRecord: async () => record(),
      tunnelAlive: async () => false,
    });
    await remoteDispatch("up", remote, config, upArgs(), deps);
    expect(calls.reconnectTunnel).toHaveLength(1);
    expect(calls.openTunnel).toHaveLength(0);
  });

  it("reconnects when the remote now publishes a different port set", async () => {
    const { deps, calls } = fakeDeps({
      remoteJson: async () => upResult([3100, 5432]),
      readTunnelRecord: async () => record(), // only 3100
      tunnelAlive: async () => true,
    });
    await remoteDispatch("up", remote, config, upArgs(), deps);
    expect(calls.reconnectTunnel).toHaveLength(1);
    expect(calls.reconnectTunnel?.[0]?.[3]).toEqual([
      { service: "web", remotePort: 3100, base: 3000 },
      { service: "web", remotePort: 5432, base: 5332 },
    ]);
  });
});

describe("remoteDispatch down", () => {
  it("cleans focus and tunnel by the slot the remote removed, not the argument", async () => {
    // the argument was an alias the local tunnel record never saw
    const { deps, calls } = fakeDeps({
      remoteJson: async () => ({ slot: 7 }),
    });
    await remoteDispatch(
      "down",
      remote,
      config,
      remoteArgs({ slotArg: "login", values: { follow: false, hooks: false, force: false } }),
      deps,
    );
    expect(calls.releaseFocus?.[0]).toEqual([config, 7, "box"]);
    expect(calls.stopTunnel?.[0]).toEqual([config, "box", 7]);
  });
});

describe("remoteDispatch exec", () => {
  it("restores the literal -- so remote container flags are not parsed as slots'", async () => {
    const { deps, calls } = fakeDeps();
    await remoteDispatch(
      "exec",
      remote,
      config,
      remoteArgs({ execTail: ["login", "api", "pnpm", "test", "--watch"] }),
      deps,
    );
    expect(calls.remoteStream?.[0]?.[1]).toEqual([
      "exec",
      "login",
      "api",
      "--",
      "pnpm",
      "test",
      "--watch",
    ]);
  });

  it("remoteExecArgs leaves an incomplete tail to the remote's own error", () => {
    expect(remoteExecArgs(["login"])).toEqual(["login"]);
    expect(remoteExecArgs(["login", "api"])).toEqual(["login", "api", "--"]);
    expect(remoteExecArgs(["api", "ls"])).toEqual(["api", "ls", "--"]);
  });
});

describe("focusRemoteSlot via remoteDispatch", () => {
  it("reconnects when the live tunnel misses a port the slot now publishes", async () => {
    const { deps, calls } = fakeDeps({
      remotePorts: async () => ({
        context: { slot: 2, alias: "login", broughtUp: true, services: [] },
        ports: [
          { service: "web", remotePort: 3100, base: 3000 },
          { service: "db", remotePort: 5432, base: 5400 },
        ],
      }),
      readTunnelRecord: async () => record(), // only web:3100
      tunnelAlive: async () => true,
    });
    await remoteDispatch("focus", remote, config, remoteArgs({ slotArg: "login" }), deps);
    // an old tunnel that lacks db's port cannot serve the focused forwards
    expect(calls.reconnectTunnel).toHaveLength(1);
  });
});

describe("ensureTunnel", () => {
  const ports = [{ service: "web", remotePort: 3100 }];

  it("reports reused / reopened / opened distinctly", async () => {
    let fakes = fakeDeps({
      readTunnelRecord: async () => record(),
      tunnelAlive: async () => true,
    });
    expect((await ensureTunnel(config, remote, 2, "x", ports, fakes.deps)).action).toBe("reused");

    fakes = fakeDeps({
      readTunnelRecord: async () => record(),
      tunnelAlive: async () => false,
    });
    expect((await ensureTunnel(config, remote, 2, "x", ports, fakes.deps)).action).toBe("reopened");

    fakes = fakeDeps({ readTunnelRecord: async () => null });
    expect((await ensureTunnel(config, remote, 2, "x", ports, fakes.deps)).action).toBe("opened");
  });
});

describe("tryRemoteRoute", () => {
  const env = () => ({
    cwd: dir,
    configFile: path.join(dir, "slots.yaml"),
    configFor: () => Promise.resolve(config),
  });
  const seedTunnel = (remoteName: string, slot: number, alias?: string) => {
    mkdirSync(tunnelsDir(config), { recursive: true });
    writeFileSync(
      tunnelFile(config, remoteName, slot),
      JSON.stringify({
        pid: 4_000_000,
        started: null,
        remote: remoteName,
        host: "h",
        slot,
        ...(alias === undefined ? {} : { alias }),
        mappings: [],
      }),
    );
  };

  it("returns null when the alias resolves locally even with a remote match", async () => {
    // slot 1 exists locally with alias 'mytask'; a remote tunnel names the same alias
    mkdirSync(path.join(config.slotsDir, "rct", "1"), { recursive: true });
    writeFileSync(
      path.join(config.slotsDir, "rct", "1", "slot.json"),
      JSON.stringify({ alias: "mytask", repos: {} }),
    );
    seedTunnel("box", 2, "mytask");
    const { deps } = fakeDeps();
    expect(await tryRemoteRoute(env(), "mytask", deps)).toBeNull();
  });

  it("routes an unknown alias to the unique remote tunnel naming it", async () => {
    seedTunnel("box", 2, "remote-task");
    // real listTunnels so the seeded record files drive the route
    const { deps } = fakeDeps({ listTunnels });
    const found = await tryRemoteRoute(env(), "remote-task", deps);
    expect(found?.name).toBe("box");
  });

  it("routes a slot number with no local slot folder to its remote tunnel", async () => {
    seedTunnel("box", 2);
    const { deps } = fakeDeps({ listTunnels });
    expect((await tryRemoteRoute(env(), "2", deps))?.name).toBe("box");
  });

  it("keeps a slot number whose local slot folder exists local", async () => {
    mkdirSync(path.join(config.slotsDir, "rct", "2"), { recursive: true });
    seedTunnel("box", 2);
    const { deps } = fakeDeps({ listTunnels });
    expect(await tryRemoteRoute(env(), "2", deps)).toBeNull();
  });

  it("refuses an argument matching tunnels on two remotes", async () => {
    seedTunnel("box", 2);
    seedTunnel("other", 2);
    const { deps } = fakeDeps({ listTunnels });
    await expect(tryRemoteRoute(env(), "2", deps)).rejects.toThrow(/pass --remote/);
  });

  it("routes to the remote when there is no slots.yaml at all", async () => {
    // a remote-only caller in a folder without a config: resolveTarget fails on
    // the missing file, so the remote tunnels still get their say
    const empty = path.join(dir, "empty");
    mkdirSync(empty);
    seedTunnel("box", 2, "remote-task");
    const { deps } = fakeDeps({ listTunnels });
    const found = await tryRemoteRoute(
      { ...env(), cwd: empty, configFile: undefined },
      "remote-task",
      deps,
    );
    expect(found?.name).toBe("box");
  });

  it("throws ConfigError when an explicit --config file is missing", async () => {
    seedTunnel("box", 2, "remote-task");
    const { deps } = fakeDeps({ listTunnels });
    await expect(
      tryRemoteRoute({ ...env(), configFile: path.join(dir, "missing.yaml") }, "remote-task", deps),
    ).rejects.toThrow(ConfigError);
  });

  it("still reports a broken slots.yaml instead of routing", async () => {
    writeFileSync(path.join(dir, "broken.yaml"), "name: [unclosed\n");
    const { deps } = fakeDeps({ listTunnels });
    await expect(
      tryRemoteRoute({ ...env(), configFile: path.join(dir, "broken.yaml") }, "x", deps),
    ).rejects.toThrow(/invalid YAML/);
  });
});

describe("remoteSlotInfos", () => {
  it("warns about an unreachable remote instead of failing the listing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { deps } = fakeDeps({
        namedRemotes: async () => new Map([["box", { ...remote, source: "file" as const }]]),
        remoteJson: async () => {
          throw new Error("ssh to box.lan failed: timed out");
        },
      });
      expect(await remoteSlotInfos(config, deps)).toEqual([]);
      expect(warn.mock.calls.flat().join(" ")).toContain("remote 'box' is unreachable");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("reconnectCommand", () => {
  it("reconnects a dead tunnel and leaves a live one alone", async () => {
    // a real dead record and a real live one, read through the real listTunnels
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(sleeper);
    const started = await processStartTime(sleeper.pid as number);
    mkdirSync(tunnelsDir(config), { recursive: true });
    writeFileSync(
      tunnelFile(config, "box", 1),
      JSON.stringify({ ...record({ slot: 1 }), pid: sleeper.pid, started }),
    );
    writeFileSync(
      tunnelFile(config, "box", 2),
      JSON.stringify(record({ slot: 2, pid: 4_000_000, started: "gone" })),
    );

    const { deps, calls } = fakeDeps({
      listTunnels,
      remotePorts: async () => ({
        context: { slot: 2, broughtUp: true, services: [] },
        ports: [{ service: "web", remotePort: 3100, base: 3000 }],
      }),
    });
    await reconnectCommand(config, undefined, undefined, false, deps);

    // only the dead tunnel (slot 2) is reconnected; the live one is reported as is
    expect(calls.reconnectTunnel).toHaveLength(1);
    expect((calls.reconnectTunnel![0]![2] as TunnelRecord).slot).toBe(2);
    expect(calls.remotePorts).toHaveLength(1);
  });
});
