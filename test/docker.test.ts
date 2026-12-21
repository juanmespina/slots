import { describe, expect, it } from "vitest";
import type { ComposeModel } from "../src/compose.ts";
import { composePullNeedsSshWorkaround, pullModelImages } from "../src/docker.ts";

describe("composePullNeedsSshWorkaround", () => {
  it("is only needed on a Windows host inside an ssh session", () => {
    expect(composePullNeedsSshWorkaround("win32", { SSH_CONNECTION: "a 22 b 22" })).toBe(true);
    expect(composePullNeedsSshWorkaround("win32", {})).toBe(false);
    expect(composePullNeedsSshWorkaround("linux", { SSH_CONNECTION: "a 22 b 22" })).toBe(false);
    expect(composePullNeedsSshWorkaround("darwin", {})).toBe(false);
  });
});

describe("pullModelImages", () => {
  const model = (services: Record<string, unknown>): ComposeModel =>
    ({ name: "App", services }) as ComposeModel;

  it("pulls the image of every non-buildable service in scope", async () => {
    const pulled: string[] = [];
    await pullModelImages(
      model({
        api: { image: "node:24-alpine" },
        db: { image: "postgres:17-alpine" },
        built: { image: "app:local", build: { context: "." } },
        noImage: { build: "./dir" },
      }),
      null,
      async (image) => {
        pulled.push(image);
      },
    );
    expect(pulled).toEqual(["node:24-alpine", "postgres:17-alpine"]);
  });

  it("pulls only the services in the set when one is given", async () => {
    const pulled: string[] = [];
    await pullModelImages(
      model({ api: { image: "node:24-alpine" }, db: { image: "postgres:17-alpine" } }),
      new Set(["db"]),
      async (image) => {
        pulled.push(image);
      },
    );
    expect(pulled).toEqual(["postgres:17-alpine"]);
  });

  it("warns and continues when a pull fails", async () => {
    const pulled: string[] = [];
    await pullModelImages(
      model({ bad: { image: "no/such:tag" }, ok: { image: "node:24-alpine" } }),
      null,
      async (image) => {
        pulled.push(image);
        if (image === "no/such:tag") throw new Error("denied");
      },
    );
    expect(pulled).toEqual(["no/such:tag", "node:24-alpine"]);
  });
});
