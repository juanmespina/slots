import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { isEphemeralPort, type ComposeModel } from "./compose.ts";
import { SlotsError } from "./errors.ts";

// Listening on the port is the same bind Docker will attempt, so it fails for the same reasons.
function bindError(protocol: string, port: number, host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message);
    if (protocol === "udp") {
      const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
      socket.once("error", onError);
      socket.bind(port, host, () => socket.close(() => resolve(null)));
      return;
    }
    const server = createServer();
    server.once("error", onError);
    server.listen(port, host, () => server.close(() => resolve(null)));
  });
}
/**
 * Throws when a published host port of `model` cannot be bound, naming each service.
 * `offset` shifts every published port first, so a slot's ports can be checked on the
 * main compose model before the slot model is built.
 */
export async function assertPortsFree(
  model: ComposeModel,
  only: Set<string> | null = null,
  offset = 0,
): Promise<void> {
  const probes: { name: string; protocol: string; host: string; number: number }[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const port of servicePorts(service)) {
      if (!port.published || isEphemeralPort(port.published)) continue;
      const protocol = typeof port.protocol === "string" ? port.protocol : "tcp";
      if (protocol !== "tcp" && protocol !== "udp") continue;
      const host =
        typeof port.host_ip === "string" && port.host_ip !== "" ? port.host_ip : "0.0.0.0";
      probes.push({ name, protocol, host, number: Number(port.published) + offset });
    }
  }
  const problems = (
    await Promise.all(
      probes.map(async ({ name, protocol, host, number }) => {
        // a wildcard publish binds both families; probing only 0.0.0.0 misses IPv6-only
        // listeners, and a machine without IPv6 answers EADDRNOTAVAIL which is not a conflict
        for (const probe of host === "0.0.0.0" || host === "::" ? [host, "::"] : [host]) {
          const error = await bindError(protocol, number, probe);
          if (error && error !== "EADDRNOTAVAIL") {
            return `${name}: ${host}:${number}/${protocol} (${error})`;
          }
        }
        return null;
      }),
    )
  ).filter((problem): problem is string => problem !== null);
  if (problems.length > 0) {
    throw new SlotsError(
      `host ports are not available (EADDRINUSE: another program uses it; EACCES: reserved by the system):\n  ${problems.join("\n  ")}\nStop that program, or change portStep in slots.yaml`,
      "safety",
    );
  }
}

export function servicePorts(service: ComposeModel["services"][string]): Record<string, unknown>[] {
  return Array.isArray(service.ports) ? (service.ports as Record<string, unknown>[]) : [];
}

/** True when a listed service asks Docker to pick a host port (`published: "0"`). */
export function hasEphemeralPorts(model: ComposeModel, only: Set<string> | null = null): boolean {
  return Object.entries(model.services).some(
    ([name, service]) =>
      (!only || only.has(name)) &&
      servicePorts(service).some((port) => isEphemeralPort(port.published)),
  );
}

// The key `containerPorts` uses for a published binding.
const bindingKey = (port: Record<string, unknown>) =>
  `${typeof port.protocol === "string" ? port.protocol : "tcp"}/${String(port.target)}`;

/** The host port Docker assigned to an ephemeral model port, or undefined when not running. */
export function assignedPort(
  assigned: ReadonlyMap<string, ReadonlyMap<string, number>>,
  service: string,
  port: Record<string, unknown>,
): number | undefined {
  return assigned.get(service)?.get(bindingKey(port));
}

/**
 * One line per published port. An ephemeral port (`published: "0"`) shows the host port
 * Docker assigned (read from the running containers in `assigned`), or that none is
 * assigned yet — never `localhost:0`.
 */
export function describePorts(
  model: ComposeModel,
  only: Set<string> | null = null,
  assigned: Map<string, Map<string, number>> = new Map(),
): string[] {
  const lines: string[] = [];
  for (const [name, service] of Object.entries(model.services)) {
    if (only && !only.has(name)) continue;
    for (const port of servicePorts(service)) {
      if (!port.published) continue;
      if (isEphemeralPort(port.published)) {
        const host = assignedPort(assigned, name, port);
        lines.push(
          host === undefined
            ? `${name}: port ${String(port.target)} waits for a host port (Docker assigns one when the container runs)`
            : `${name}: http://localhost:${host} -> ${String(port.target)}`,
        );
        continue;
      }
      lines.push(`${name}: http://localhost:${String(port.published)} -> ${String(port.target)}`);
    }
  }
  return lines;
}
