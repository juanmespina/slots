import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type Config } from "../src/config.ts";
import {
  focus,
  focusForwards,
  focusOff,
  focusRemote,
  focusedSlot,
  focusedTarget,
  readFocusRecord,
  releaseFocus,
} from "../src/focus.ts";
import { isProcessAlive, processStartTime } from "../src/lock.ts";
import type { ComposeModel } from "../src/compose.ts";

// The worker is spawned as `node src/focus-worker.ts`, so these tests run the real
// forwarder: no docker needed, the shifted ports are plain local servers.
vi.mock("../src/docker.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/docker.ts")>();
  return { ...actual, serviceStates: () => Promise.resolve(new Map<string, string>()) };
});

let dir: string;
let config: Config;
const children: ChildProcess[] = [];
const servers: (Server | HttpServer)[] = [];

const slotDir = (slot: number) => path.join(config.slotsDir, config.name, String(slot));
const focusFile = () => path.join(config.slotsDir, config.name, "focus.json");

// an OS-assigned port can land in a reserved range (EACCES on bind) or so high that the
// slot shift overflows 65535; probe a random base like commands.test.ts does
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

// the generated compose.json of a slot: published ports already shifted by slot*portStep
function writeSlotModel(slot: number, basePorts: Record<string, number>): void {
  mkdirSync(slotDir(slot), { recursive: true });
  const model: ComposeModel = {
    // what toSlotCompose writes since the x-slots field was added
    "x-slots": { slot, portStep: 100 },
    services: Object.fromEntries(
      Object.entries(basePorts).map(([name, base]) => [
        name,
        {
          image: "app",
          ports: [{ target: 80, published: String(base + slot * 100), protocol: "tcp" }],
        },
      ]),
    ),
  };
  writeFileSync(path.join(slotDir(slot), "compose.json"), JSON.stringify(model));
}

// a port a just-killed forwarder held can take a beat to free on Windows: retry briefly
async function bindServer(server: Server | HttpServer, port: number): Promise<void> {
  for (const deadline = Date.now() + 5_000; ;) {
    const error = await new Promise<Error | null>((resolve) => {
      server.once("error", resolve);
      server.listen(port, "127.0.0.1", () => resolve(null));
    });
    if (error === null) return;
    if (Date.now() >= deadline) throw error;
    await sleep(50);
  }
}

async function listen(port: number): Promise<Server> {
  const server = createServer();
  // a peer that vanishes (the focus worker dying mid-test) must not be an uncaught error
  server.on("connection", (socket) => socket.on("error", () => {}));
  servers.push(server);
  await bindServer(server, port);
  return server;
}

async function httpOn(port: number, body: string): Promise<HttpServer> {
  const server = createHttpServer((_req, res) => res.end(body));
  server.on("clientError", () => {});
  servers.push(server);
  await bindServer(server, port);
  return server;
}

async function fetchText(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  return response.text();
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-focus-"));
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
  writeFileSync(
    path.join(dir, "slots.yaml"),
    `name: focustest
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ./api
`,
  );
  config = loadConfig(path.join(dir, "slots.yaml"));
});

afterEach(async () => {
  // a leftover forwarder of an earlier test would hold the next test's ports
  await focusOff({ config }).catch(() => {});
  for (const server of servers) server.close();
  for (const child of children) child.kill("SIGKILL");
  servers.length = 0;
  children.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

describe("focus", () => {
  it("forwards the slot's original port to the shifted one (live HTTP)", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    await httpOn(base + 100, "slot one\n");

    await focus({ config }, 1);

    expect(await fetchText(base)).toBe("slot one\n");
    expect(await focusedSlot(config)).toBe(1);
    const record = JSON.parse(readFileSync(focusFile(), "utf8")) as {
      pid: number;
      started: string;
    };
    expect(isProcessAlive(record.pid)).toBe(true);
    expect(record.started).toBe(await processStartTime(record.pid));
  });

  it("keeps the worker's binds in the record so stopping waits for the ports", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    await focus({ config }, 1);

    // readFocusRecord is what stopFocus uses: dropping `binds` there used to skip the
    // wait-for-free-ports step entirely
    const record = await readFocusRecord(focusFile());
    expect(record?.binds).toEqual([{ host: "127.0.0.1", port: base }]);
  });

  it("records ipv6Only on a '::' bind so the release probe matches the worker's", async () => {
    const base = await freePort();
    mkdirSync(slotDir(1), { recursive: true });
    writeFileSync(
      path.join(slotDir(1), "compose.json"),
      JSON.stringify({
        "x-slots": { slot: 1, portStep: 100 },
        services: {
          web: {
            image: "app",
            ports: [{ target: 80, published: String(base + 100), protocol: "tcp", host_ip: "::" }],
          },
        },
      }),
    );
    await focus({ config }, 1);
    const record = await readFocusRecord(focusFile());
    // a dropped flag would make the wait probe dual-stack and misread an IPv4 holder
    expect(record?.binds).toEqual([{ host: "::", port: base, ipv6Only: true }]);
  });

  it("warns when the model predates x-slots and falls back to slots.yaml's portStep", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    const modelPath = path.join(slotDir(1), "compose.json");
    const model = JSON.parse(readFileSync(modelPath, "utf8")) as Record<string, unknown>;
    delete model["x-slots"];
    writeFileSync(modelPath, JSON.stringify(model));
    const stderr = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await focus({ config }, 1);
      expect(stderr.mock.calls.flat().join(" ")).toContain("no recorded x-slots");
    } finally {
      stderr.mockRestore();
    }
  });

  it("recovers the base port with the portStep the model recorded, not today's config", async () => {
    const base = await freePort();
    // the model was written with portStep 100 (published = base + 100), and x-slots
    // records that; slots.yaml now says portStep 50 — binding base + 50 would answer
    // nobody
    writeSlotModel(1, { web: base });
    const changed = path.join(dir, "slots-50.yaml");
    writeFileSync(changed, readFileSync(path.join(dir, "slots.yaml"), "utf8") + "portStep: 50\n");
    const changedConfig = loadConfig(changed);

    await httpOn(base + 100, "slot one\n");
    await focus({ config: changedConfig }, 1);
    expect(await fetchText(base)).toBe("slot one\n");
  });

  it("switches focus between slots on the same port without touching the upstreams", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    writeSlotModel(2, { web: base });
    await httpOn(base + 100, "slot one\n");
    await httpOn(base + 200, "slot two\n");

    await focus({ config }, 1);
    expect(await fetchText(base)).toBe("slot one\n");

    const start = Date.now();
    await focus({ config }, 2);
    const elapsed = Date.now() - start;
    expect(await fetchText(base)).toBe("slot two\n");
    // the spec asks for a fast switch; process spawn is the bulk of it — assert the
    // mechanism stayed cheap rather than a fixed wall time under a loaded test host
    expect(elapsed).toBeLessThan(5_000);
    expect(await focusedSlot(config)).toBe(2);
  });

  it("focus --off releases the port and clears the record", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    await focus({ config }, 1);
    const pid = (JSON.parse(readFileSync(focusFile(), "utf8")) as { pid: number }).pid;

    await focusOff({ config });

    expect(isProcessAlive(pid)).toBe(false);
    expect(await focusedSlot(config)).toBeNull();
    await expect(fetchText(base)).rejects.toThrow();
    // the port is bindable again right away
    await listen(base);
  });

  it("fails when the slot was never brought up", async () => {
    await expect(focus({ config }, 2)).rejects.toThrow(/not brought up/);
  });

  it("fails cleanly when the canonical port is held by another program", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    await listen(base); // like the main stack still running on the base port

    await expect(focus({ config }, 1)).rejects.toThrow(
      new RegExp(`already in use[\\s\\S]*:${base}`),
    );
  });

  it("replaces a stale record whose process is gone", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    mkdirSync(path.dirname(focusFile()), { recursive: true });
    writeFileSync(focusFile(), JSON.stringify({ pid: 4_000_000, started: "gone", slot: 1 }));

    await focus({ config }, 1);
    expect(await focusedSlot(config)).toBe(1);
  });

  it("never kills a live pid whose start time does not match the record", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    // an unrelated live process holding the recorded pid, as after a pid reuse
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    children.push(child);
    mkdirSync(path.dirname(focusFile()), { recursive: true });
    writeFileSync(
      focusFile(),
      JSON.stringify({ pid: child.pid, started: "not-its-start-time", slot: 1 }),
    );

    await focus({ config }, 1);

    expect(isProcessAlive(child.pid as number)).toBe(true);
    expect(await focusedSlot(config)).toBe(1);
  });

  it("releaseFocus frees the ports only when the slot being removed is focused", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    writeSlotModel(2, { web: base });
    await httpOn(base + 100, "slot one\n");
    await focus({ config }, 1);

    await releaseFocus(config, 2); // a different slot: focus stays
    expect(await fetchText(base)).toBe("slot one\n");

    await releaseFocus(config, 1);
    expect(await focusedSlot(config)).toBeNull();
    await listen(base); // bindable again
  });

  it("echoes raw TCP bytes, not only HTTP", async () => {
    const base = await freePort();
    writeSlotModel(1, { web: base });
    const echo = createServer((socket) => {
      socket.on("error", () => {});
      socket.pipe(socket);
    });
    servers.push(echo);
    await bindServer(echo, base + 100);

    await focus({ config }, 1);

    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(base, "127.0.0.1");
      socket.setEncoding("utf8");
      socket.on("data", (data) => {
        socket.destroy();
        resolve(String(data));
      });
      socket.on("error", reject);
      socket.write("ping-through-focus");
    });
    expect(reply).toBe("ping-through-focus");
  });
});

describe("focusRemote", () => {
  // a "tunnel" here is just a local TCP server on the port the ssh forward would bind;
  // the worker cannot tell the difference
  const forwards = (base: number, target: number) => [
    { service: "web", protocol: "tcp", hostIp: null, base, remotePort: 3100, target },
  ];

  it("forwards the canonical port to the tunnel's local port and records the remote", async () => {
    const base = await freePort();
    const tunnel = await freePort();
    await httpOn(tunnel, "remote slot\n");

    await focusRemote({ config }, "box", 3, forwards(base, tunnel));

    expect(await fetchText(base)).toBe("remote slot\n");
    expect(await focusedTarget(config)).toEqual({ slot: 3, remote: "box" });
    // a remote focus must not pose as a local one in `slots ls`
    expect(await focusedSlot(config)).toBeNull();
    const record = await readFocusRecord(focusFile());
    expect(record?.remote).toBe("box");
  });

  it("releaseFocus only releases a remote focus for the matching remote", async () => {
    const base = await freePort();
    const tunnel = await freePort();
    await httpOn(tunnel, "remote slot\n");
    await focusRemote({ config }, "box", 3, forwards(base, tunnel));

    await releaseFocus(config, 3); // a local down must not kill the remote focus
    expect(await fetchText(base)).toBe("remote slot\n");
    await releaseFocus(config, 3, "otherbox"); // a different remote's down neither
    expect(await fetchText(base)).toBe("remote slot\n");

    await releaseFocus(config, 3, "box");
    expect(await focusedTarget(config)).toBeNull();
    await listen(base); // bindable again
  });

  it("switching between a local slot and a remote slot replaces the worker", async () => {
    const base = await freePort();
    const tunnel = await freePort();
    writeSlotModel(1, { web: base });
    await httpOn(base + 100, "local slot\n");
    await httpOn(tunnel, "remote slot\n");

    await focus({ config }, 1);
    expect(await fetchText(base)).toBe("local slot\n");
    expect(await focusedTarget(config)).toEqual({ slot: 1 });

    await focusRemote({ config }, "box", 3, forwards(base, tunnel));
    expect(await fetchText(base)).toBe("remote slot\n");
    expect(await focusedTarget(config)).toEqual({ slot: 3, remote: "box" });
  });

  it("rejects a remote slot with no canonical port to focus", async () => {
    await expect(focusRemote({ config }, "box", 3, [])).rejects.toThrow(/no canonical port/);
  });
});

describe("focusForwards", () => {
  it("maps shifted published ports back to the base port", () => {
    const model: ComposeModel = {
      services: {
        web: {
          ports: [
            { target: 80, published: "3100", protocol: "tcp" },
            { target: 53, published: "5053", protocol: "udp" },
            { target: 9000, published: "0", protocol: "tcp" },
          ],
        },
      },
    };
    // slot 1 at portStep 100: only the fixed TCP port gets a forward
    expect(focusForwards(model, 1, 100)).toEqual([
      { service: "web", protocol: "tcp", hostIp: null, base: 3000, target: 3100 },
    ]);
  });

  it("skips services that are not running", () => {
    const model: ComposeModel = {
      services: {
        web: { ports: [{ target: 80, published: "3100" }] },
        admin: { ports: [{ target: 80, published: "9100" }] },
      },
    };
    // after a partial up, admin's base port may be held by the main stack: it must not
    // block focusing the services that did start
    expect(focusForwards(model, 1, 100, new Set(["web"]))).toEqual([
      { service: "web", protocol: "tcp", hostIp: null, base: 3000, target: 3100 },
    ]);
  });
});
