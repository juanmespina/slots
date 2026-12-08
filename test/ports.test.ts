import { describe, expect, it } from "vitest";
import { assignedPort, describePorts, hasEphemeralPorts } from "../src/ports.ts";

const model = (ports: Record<string, unknown>[]) => ({ services: { web: { ports } } });

describe("describePorts", () => {
  it("prints the published port of a fixed binding", () => {
    expect(describePorts(model([{ published: "8080", target: 80 }]))).toEqual([
      "web: http://localhost:8080 -> 80",
    ]);
  });

  it("prints the host port Docker assigned to an ephemeral published port", () => {
    const assigned = new Map([["web", new Map([["tcp/80", 49153]])]]);
    expect(describePorts(model([{ published: "0", target: 80 }]), null, assigned)).toEqual([
      "web: http://localhost:49153 -> 80",
    ]);
  });

  it("reports an ephemeral port without a running binding instead of localhost:0", () => {
    for (const assigned of [new Map(), new Map([["web", new Map()]])]) {
      const lines = describePorts(model([{ published: "0", target: 80 }]), null, assigned);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("web:");
      expect(lines[0]).toContain("80");
      expect(lines[0]).not.toContain("localhost");
    }
  });

  it("matches a binding by protocol and target port", () => {
    const assigned = new Map([["web", new Map([["udp/53", 5353]])]]);
    expect(
      describePorts(model([{ published: "0", target: 53, protocol: "udp" }]), null, assigned),
    ).toEqual(["web: http://localhost:5353 -> 53"]);
    expect(
      describePorts(model([{ published: "0", target: 53, protocol: "tcp" }]), null, assigned)[0],
    ).not.toContain("5353");
  });

  it("limits output to the requested services", () => {
    const two = {
      services: {
        a: { ports: [{ published: "8080", target: 80 }] },
        b: { ports: [{ published: "9090", target: 90 }] },
      },
    };
    expect(describePorts(two, new Set(["b"]))).toEqual(["b: http://localhost:9090 -> 90"]);
  });
});

describe("hasEphemeralPorts", () => {
  it("is true for a published 0 of any spelling, false otherwise", () => {
    expect(hasEphemeralPorts(model([{ published: "0", target: 80 }]))).toBe(true);
    expect(hasEphemeralPorts(model([{ published: "00", target: 80 }]))).toBe(true);
    expect(hasEphemeralPorts(model([{ published: "8080", target: 80 }]))).toBe(false);
    expect(hasEphemeralPorts(model([{ target: 80 }]))).toBe(false);
  });

  it("scopes to the requested services", () => {
    const two = {
      services: {
        a: { ports: [{ published: "0", target: 80 }] },
        b: { ports: [{ published: "9090", target: 90 }] },
      },
    };
    expect(hasEphemeralPorts(two, new Set(["b"]))).toBe(false);
    expect(hasEphemeralPorts(two, new Set(["a"]))).toBe(true);
  });
});

describe("assignedPort", () => {
  it("looks up the binding for one service and port", () => {
    const assigned = new Map([
      ["web", new Map([["tcp/80", 49153]])],
      ["db", new Map([["tcp/5432", 55000]])],
    ]);
    expect(assignedPort(assigned, "db", { target: 5432 })).toBe(55000);
    expect(assignedPort(assigned, "db", { target: 5432, protocol: "udp" })).toBeUndefined();
    expect(assignedPort(assigned, "other", { target: 5432 })).toBeUndefined();
  });
});
