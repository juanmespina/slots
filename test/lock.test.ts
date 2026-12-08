import { describe, expect, it } from "vitest";
import { procStatStartTime, processStartTime } from "../src/lock.ts";

// fields 3..21 (19 items), then starttime at index 19; fields after it do not matter
const statLine = (starttime: string, comm = "node") =>
  `1234 (${comm}) S 1 1234 1234 0 -1 4194304 100 0 0 0 10 5 0 0 20 0 1 0 ${starttime} 12345 18446744073709551615 1 2 0 0 0 0`;

describe("procStatStartTime", () => {
  it("reads the starttime field of a /proc/<pid>/stat line", () => {
    expect(procStatStartTime(statLine("987654"))).toBe("987654");
  });

  it("counts fields from the last ')', so comm may hold spaces and parens", () => {
    expect(procStatStartTime(statLine("555", "my weird) (cmd"))).toBe("555");
  });

  it.each(["", "no parens at all", "1234 (unterminated"])(
    "returns null for a malformed line '%s'",
    (text) => {
      expect(procStatStartTime(text)).toBeNull();
    },
  );

  it("returns null when the line ends before the starttime field", () => {
    expect(procStatStartTime("1234 (node) S 1 1234")).toBeNull();
  });

  it("returns null for a non-numeric starttime", () => {
    expect(procStatStartTime(statLine("soon"))).toBeNull();
  });
});

describe("processStartTime", () => {
  it("returns a stable token for a live process", async () => {
    const token = await processStartTime(process.pid);
    expect(token).not.toBeNull();
    expect(await processStartTime(process.pid)).toBe(token);
  });

  it.each([0, -1, 2.5])("returns null for pid %s", async (pid) => {
    expect(await processStartTime(pid)).toBeNull();
  });

  it("returns null for a pid no process has", async () => {
    expect(await processStartTime(999_999_99)).toBeNull();
  });
});
