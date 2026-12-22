import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config.ts";
import { isProcessAlive, processStartTime } from "../src/lock.ts";
import type { Remote } from "../src/remotes.ts";
import {
  freeLocalPort,
  listTunnels,
  matchTunnel,
  openTunnel,
  readTunnelRecord,
  reconnectTunnel,
  sshTunnelArgs,
  stopTunnel,
  tunnelAlive,
  tunnelFile,
  tunnelsDir,
  type SpawnTunnel,
} from "../src/tunnel.ts";

// No real ssh: the "tunnel process" is a node script that parses the -L arguments and
// binds each local 127.0.0.1 port like `ssh -L` would. Port remapping, the verified-pid
// cleanup and the readiness wait are all exercised against real sockets and processes.
let dir: string;
let config: Config;
const children: ChildProcess[] = [];
const servers: Server[] = [];

const remote: Remote = { name: "box", host: "box.lan", path: "/p" };

// binds every port named in `-L 127.0.0.1:<local>:...` and answers a byte per connection
const FAKE_SSH = `
import { createServer } from "node:net";
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] !== "-L") continue;
  const port = Number(process.argv[++i].split(":")[1]);
  const server = createServer((socket) => socket.end("tunneled\\n"));
  server.on("connection", (socket) => socket.on("error", () => {}));
  server.listen(port, "127.0.0.1");
}
setInterval(() => {}, 1000);
`;

// prints its stderr like a failed ssh and exits, for the early-exit path
const FAILING_SSH = `
process.stderr.write("ssh: connect to host box.lan port 22: Connection refused\\n");
process.exit(255);
`;

let fakeScript: string;
let failingScript: string;

function fakeSpawn(script: string): SpawnTunnel {
  return (args) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    children.push(child);
    return child;
  };
}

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

async function listen(port: number): Promise<Server> {
  const server = createServer();
  server.on("connection", (socket) => socket.on("error", () => {}));
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

async function readSocket(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    socket.setEncoding("utf8");
    socket.once("data", (data) => {
      socket.destroy();
      resolve(String(data));
    });
    socket.once("error", reject);
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-tunnel-"));
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(
    path.join(dir, "slots.yaml"),
    `name: tun
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
`,
  );
  config = loadConfig(path.join(dir, "slots.yaml"));
  fakeScript = path.join(dir, "fake-ssh.mjs");
  writeFileSync(fakeScript, FAKE_SSH);
  failingScript = path.join(dir, "failing-ssh.mjs");
  writeFileSync(failingScript, FAILING_SSH);
});

afterEach(async () => {
  // no tunnel may outlive its test
  for (const status of await listTunnels(config)) {
    await stopTunnel(config, status.record.remote, status.record.slot);
  }
  for (const server of servers) server.close();
  for (const child of children) child.kill("SIGKILL");
  servers.length = 0;
  children.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("freeLocalPort", () => {
  it("prefers the recorded port, then the remote port's own number, then a scan upward", async () => {
    const taken = new Set<number>();
    const preferred = await freePort();
    expect(await freeLocalPort(preferred, 3100, taken)).toBe(preferred);

    const busy = await freePort();
    const own = await freePort();
    await listen(busy);
    expect(await freeLocalPort(busy, own, taken)).toBe(own);

    const blocked = await freePort();
    await listen(blocked);
    const remapped = await freeLocalPort(undefined, blocked, taken);
    expect(remapped).toBeGreaterThan(blocked);
    // nothing may reuse a port this tunnel already claimed
    expect(await freeLocalPort(remapped, remapped, taken)).not.toBe(remapped);
  });
});

describe("openTunnel", () => {
  it("forwards each remote port on its own local port and records the verified pid", async () => {
    const port = await freePort();
    const record = await openTunnel(config, {
      remote,
      slot: 2,
      alias: "login",
      ports: [{ service: "web", base: 3000, remotePort: port }],
      spawnTunnel: fakeSpawn(fakeScript),
    });

    expect(record.mappings).toEqual([
      { service: "web", base: 3000, remotePort: port, localPort: port },
    ]);
    // readiness means real TCP answers through the local port
    expect(await readSocket(port)).toBe("tunneled\n");
    const saved = JSON.parse(readFileSync(tunnelFile(config, "box", 2), "utf8"));
    expect(saved).toMatchObject({ pid: record.pid, remote: "box", slot: 2, alias: "login" });
    expect(await tunnelAlive(record)).toBe(true);
    expect(await processStartTime(record.pid)).toBe(record.started);
  });

  it("remaps a busy local port upward instead of failing", async () => {
    const remotePort = await freePort();
    await listen(remotePort); // something local already holds the remote port's number
    const record = await openTunnel(config, {
      remote,
      slot: 1,
      ports: [{ service: "web", remotePort }],
      spawnTunnel: fakeSpawn(fakeScript),
    });

    const localPort = record.mappings[0]?.localPort as number;
    expect(localPort).toBeGreaterThan(remotePort);
    expect(await readSocket(localPort)).toBe("tunneled\n");
  });

  it("surfaces the tunnel process's stderr when it exits during setup", async () => {
    await expect(
      openTunnel(config, {
        remote,
        slot: 1,
        ports: [{ service: "web", remotePort: await freePort() }],
        spawnTunnel: fakeSpawn(failingScript),
      }),
    ).rejects.toThrow(/Connection refused/);
    // nothing is recorded and no process is left behind
    expect(await listTunnels(config)).toEqual([]);
  });

  it("refuses a slot with no ports to forward", async () => {
    await expect(
      openTunnel(config, { remote, slot: 1, ports: [], spawnTunnel: fakeSpawn(fakeScript) }),
    ).rejects.toThrow(/publishes no ports/);
  });

  it("rejects cleanly when ssh is missing from PATH (ENOENT)", async () => {
    const missingSpawn: SpawnTunnel = (args) =>
      spawn("slots-nonexistent-ssh-binary-xyz", args, {
        stdio: ["ignore", "ignore", "pipe"],
      });
    await expect(
      openTunnel(config, {
        remote,
        slot: 1,
        ports: [{ service: "web", remotePort: await freePort() }],
        spawnTunnel: missingSpawn,
      }),
    ).rejects.toThrow(/ssh is not on PATH/);
    expect(await listTunnels(config)).toEqual([]);
  });
});

describe("stopTunnel", () => {
  const seedRecord = async (record: object) => {
    mkdirSync(tunnelsDir(config), { recursive: true });
    writeFileSync(tunnelFile(config, "box", 1), JSON.stringify(record));
  };

  it("kills the verified process, waits for local ports to be free, and removes the record", async () => {
    const port = await freePort();
    const record = await openTunnel(config, {
      remote,
      slot: 1,
      ports: [{ service: "web", remotePort: port }],
      spawnTunnel: fakeSpawn(fakeScript),
    });

    expect(await stopTunnel(config, "box", 1)).toBe("stopped");
    expect(isProcessAlive(record.pid)).toBe(false);
    expect(await readTunnelRecord(tunnelFile(config, "box", 1))).toBeNull();
    // the local port is bindable immediately after stopTunnel returns
    const localPort = record.mappings[0]?.localPort as number;
    await listen(localPort);
  });

  it("keeps the record and returns unverified when process.kill fails with EPERM", async () => {
    const record = await openTunnel(config, {
      remote,
      slot: 1,
      ports: [{ service: "web", remotePort: await freePort() }],
      spawnTunnel: fakeSpawn(fakeScript),
    });

    const realKill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid === record.pid && signal !== 0) {
        const error = new Error("operation not permitted") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      return realKill(pid, signal);
    });
    try {
      expect(await stopTunnel(config, "box", 1)).toBe("unverified");
      expect(isProcessAlive(record.pid)).toBe(true);
      expect(await readTunnelRecord(tunnelFile(config, "box", 1))).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("never kills a live pid whose start time does not match the record", async () => {
    const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(foreign);
    await seedRecord({
      pid: foreign.pid,
      started: "not-its-start-time",
      remote: "box",
      host: "box.lan",
      slot: 1,
      mappings: [],
    });

    // the recorded process is gone and the pid was reused: the record is dropped
    // without touching the process that now holds that pid
    expect(await stopTunnel(config, "box", 1)).toBe("stopped");
    expect(isProcessAlive(foreign.pid as number)).toBe(true);
  });

  it("reports unverified when a live pid's start time was never recorded", async () => {
    const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(foreign);
    await seedRecord({
      pid: foreign.pid,
      started: null,
      remote: "box",
      host: "box.lan",
      slot: 1,
      mappings: [],
    });

    expect(await stopTunnel(config, "box", 1)).toBe("unverified");
    expect(isProcessAlive(foreign.pid as number)).toBe(true);
    // the record stays so a later attempt can re-verify
    expect(await readTunnelRecord(tunnelFile(config, "box", 1))).not.toBeNull();
  });

  it("cleans up a dead record and reports none", async () => {
    await seedRecord({
      pid: 4_000_000,
      started: "gone",
      remote: "box",
      host: "box.lan",
      slot: 1,
      mappings: [],
    });
    expect(await stopTunnel(config, "box", 1)).toBe("none");
  });
});

describe("reconnectTunnel", () => {
  it("reopens a dead tunnel keeping each mapping's previous local port", async () => {
    const remotePort = await freePort();
    const first = await openTunnel(config, {
      remote,
      slot: 1,
      alias: "api-work",
      ports: [{ service: "web", base: 3000, remotePort }],
      spawnTunnel: fakeSpawn(fakeScript),
    });
    children.at(-1)?.kill("SIGKILL"); // the tunnel dropped, as after a laptop sleep
    await new Promise((resolve) => children.at(-1)?.once("exit", resolve));

    const second = await reconnectTunnel(
      config,
      remote,
      first,
      [{ service: "web", base: 3000, remotePort }],
      fakeSpawn(fakeScript),
    );
    expect(second.mappings).toEqual(first.mappings);
    expect(second.pid).not.toBe(first.pid);
    expect(await readSocket(remotePort)).toBe("tunneled\n");
    expect(await tunnelAlive(second)).toBe(true);
  });
});

describe("listing and matching", () => {
  it("listTunnels reports a live tunnel connected and a dead one disconnected", async () => {
    const record = await openTunnel(config, {
      remote,
      slot: 1,
      ports: [{ service: "web", remotePort: await freePort() }],
      spawnTunnel: fakeSpawn(fakeScript),
    });
    mkdirSync(tunnelsDir(config), { recursive: true });
    writeFileSync(
      tunnelFile(config, "box", 2),
      JSON.stringify({
        pid: 4_000_000,
        started: "gone",
        remote: "box",
        host: "b",
        slot: 2,
        mappings: [],
      }),
    );
    writeFileSync(path.join(tunnelsDir(config), "broken.json"), "{ nope");

    const statuses = await listTunnels(config);
    const live = statuses.find((s) => s.record.slot === 1);
    const dead = statuses.find((s) => s.record.slot === 2);
    expect(live?.connected).toBe(true);
    expect(live?.record.pid).toBe(record.pid);
    expect(dead?.connected).toBe(false);
    expect(statuses.find((s) => s.file.endsWith("broken.json"))).toBeUndefined();
  });

  it("matchTunnel finds a tunnel by alias or slot number", () => {
    const status = (remote: string, slot: number, alias?: string) => ({
      file: "",
      connected: true,
      record: {
        pid: 1,
        started: null,
        remote,
        host: "h",
        slot,
        ...(alias === undefined ? {} : { alias }),
        mappings: [],
      },
    });
    const all = [status("a", 1, "login"), status("b", 1), status("a", 2)];
    expect(matchTunnel(all, "login")).toEqual([all[0]]);
    expect(matchTunnel(all, "1")).toEqual([all[0], all[1]]);
    expect(matchTunnel(all, "9")).toEqual([]);
  });
});

describe("sshTunnelArgs", () => {
  it("builds an unattended -N -L command with keepalives", () => {
    const args = sshTunnelArgs("box.lan", [
      { remotePort: 3100, localPort: 3100 },
      { remotePort: 5053, localPort: 5099 },
    ]);
    expect(args).toContain("-N");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toEqual(
      expect.arrayContaining([
        "-L",
        "127.0.0.1:3100:127.0.0.1:3100",
        "-L",
        "127.0.0.1:5099:127.0.0.1:5053",
      ]),
    );
    expect(args.slice(-2)).toEqual(["--", "box.lan"]);
  });
});
