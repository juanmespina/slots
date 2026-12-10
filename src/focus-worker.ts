// Raw TCP forwarder behind `slots focus`: binds the canonical published ports of the
// focused slot and pipes every connection to the slot's shifted ports. Running this
// file standalone is the worker process; the parent (focus.ts) passes one JSON spec on
// argv[2] and waits for it to write the ready file before reporting success.
//
// Keep this file dependency-free and on erasable TypeScript syntax only: tests run it
// through `node <file>.ts` (type stripping), which rejects param properties and enums.

import { writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

interface Bind {
  host: string;
  port: number;
  /** A bind that may fail without failing the whole forwarder (the ::1 fallback). */
  optional?: boolean;
  /** Keep a `::` publish IPv6-only like Docker's; Node would otherwise go dual-stack. */
  ipv6Only?: boolean;
}

interface Spec {
  /** File the worker writes `{ ok: true }` or `{ error }` to once binds are resolved. */
  ready: string;
  forwards: { binds: Bind[]; targetHost: string; targetPort: number }[];
}

const BIND_ATTEMPTS = 10;
const BIND_DELAY_MS = 150;

function describe(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code ?? String(error);
}

function pipe(client: Socket, targetHost: string, targetPort: number): void {
  const upstream = connect(targetPort, targetHost);
  client.pipe(upstream);
  upstream.pipe(client);
  // a half-open socket pair must not hang the other side: a dead leg destroys both
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
}

async function bindAll(spec: Spec): Promise<Server[]> {
  const servers: Server[] = [];
  const failures: string[] = [];
  for (const forward of spec.forwards) {
    for (const bind of forward.binds) {
      const server = createServer((client) => pipe(client, forward.targetHost, forward.targetPort));
      let error: unknown;
      // the previous focus process may still be draining when the new one starts
      for (let attempt = 1; ; attempt++) {
        error = await new Promise((resolve) => {
          server.once("error", resolve);
          server.listen(
            { host: bind.host, port: bind.port, ipv6Only: bind.ipv6Only === true },
            () => resolve(null),
          );
        });
        if (error === null) break;
        if (attempt >= BIND_ATTEMPTS) break;
        await sleep(BIND_DELAY_MS);
      }
      if (error === null) {
        servers.push(server);
      } else if (bind.optional) {
        server.close();
      } else {
        failures.push(`${bind.host}:${bind.port} (${describe(error)})`);
        server.close();
        break;
      }
    }
  }
  if (failures.length > 0) {
    for (const server of servers) server.close();
    throw new Error(`could not bind ${failures.join(", ")}`);
  }
  return servers;
}

async function run(): Promise<void> {
  const spec = JSON.parse(process.argv[2] as string) as Spec;
  try {
    await bindAll(spec);
    writeFileSync(spec.ready, JSON.stringify({ ok: true }));
  } catch (error) {
    writeFileSync(spec.ready, JSON.stringify({ error: String((error as Error).message ?? error) }));
    process.exitCode = 1;
  }
}

// only run when invoked as a script, never on import
const invokedAs = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedAs === fileURLToPath(import.meta.url)) {
  run().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
