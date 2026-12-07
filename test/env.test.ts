import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EnvError,
  copyEnvFiles,
  findPortReferences,
  renderTemplate,
  setEnvValues,
  type TemplateContext,
} from "../src/env.ts";

let root: string;
let source: string;
let dest: string;

const context: TemplateContext = { slot: 2, portStep: 100, dirs: { api: "/slots/2/api" } };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "slots-env-"));
  source = path.join(root, "main");
  dest = path.join(root, "slot");
  mkdirSync(source);
  mkdirSync(dest);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("renderTemplate", () => {
  it("replaces slot, port and dir placeholders", () => {
    expect(renderTemplate("n={slot} u=http://localhost:{port:3000} d={dir:api}", context)).toBe(
      "n=2 u=http://localhost:3200 d=/slots/2/api",
    );
  });

  it("leaves other braces untouched", () => {
    expect(renderTemplate("awk '{print $1}' {unknown} {port:abc}", context)).toBe(
      "awk '{print $1}' {unknown} {port:abc}",
    );
  });

  it("fails on a dir placeholder for an unknown repo", () => {
    expect(() => renderTemplate("{dir:web}", context)).toThrow(/unknown repo 'web'/);
  });
});

describe("copyEnvFiles", () => {
  it("copies listed files, creating folders", async () => {
    mkdirSync(path.join(source, "config"));
    writeFileSync(path.join(source, ".env"), "A=1\n");
    writeFileSync(path.join(source, "config", "local.env"), "B=2\n");

    await copyEnvFiles(source, dest, [".env", "config/local.env"]);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\n");
    expect(readFileSync(path.join(dest, "config", "local.env"), "utf8")).toBe("B=2\n");
  });

  it("fails when a listed file does not exist in the main checkout", async () => {
    await expect(copyEnvFiles(source, dest, [".env"])).rejects.toThrow(/env file not found/);
  });

  it("rejects paths that leave the repo", async () => {
    await expect(copyEnvFiles(source, dest, ["../secret"])).rejects.toThrow(EnvError);
    await expect(copyEnvFiles(source, dest, [path.resolve(root, "x")])).rejects.toThrow(EnvError);
    await expect(copyEnvFiles(source, dest, ["."])).rejects.toThrow(EnvError);
  });
});

describe("setEnvValues", () => {
  it("updates matching keys in copied files without adding unrelated keys", async () => {
    writeFileSync(path.join(dest, ".env.local"), "PORT=old\r\nPORT=older\r\nKEEP=yes\r\n");
    writeFileSync(path.join(dest, ".env.production"), "OTHER=yes\n");
    await setEnvValues(dest, { PORT: "{port:3000}", NEW: "value" }, context, [
      ".env",
      ".env.local",
      ".env.production",
    ]);
    expect(readFileSync(path.join(dest, ".env.local"), "utf8")).toBe("PORT=3200\r\nKEEP=yes\r\n");
    expect(readFileSync(path.join(dest, ".env.production"), "utf8")).toBe("OTHER=yes\n");
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("PORT=3200\nNEW=value\n");
  });
  it("replaces existing keys, appends new ones and renders templates", async () => {
    writeFileSync(path.join(dest, ".env"), "KEEP=1\nCORS=old\n");

    await setEnvValues(dest, { CORS: "http://localhost:{port:3000}", SLOT: "{slot}" }, context);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe(
      "KEEP=1\nCORS=http://localhost:3200\nSLOT=2\n",
    );
  });

  it("does not match keys that only share a prefix", async () => {
    writeFileSync(path.join(dest, ".env"), "CORS_ORIGIN=x\n");
    await setEnvValues(dest, { CORS: "y" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("CORS_ORIGIN=x\nCORS=y\n");
  });

  // dotenv loaders take the last value of a repeated key, so a later duplicate wins
  it("removes repeated keys instead of leaving a later value to win", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\nCORS=old\nKEEP=1\nCORS=older\n");

    await setEnvValues(dest, { CORS: "new" }, context);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\nCORS=new\nKEEP=1\n");
  });

  it("creates the file when it does not exist", async () => {
    await setEnvValues(dest, { A: "1" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\n");
  });

  it("keeps CRLF line endings", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\r\nB=2\r\n");
    await setEnvValues(dest, { B: "3" }, context);
    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("A=1\r\nB=3\r\n");
  });

  it("does nothing when there is nothing to set", async () => {
    await setEnvValues(dest, {}, context);
    expect(() => readFileSync(path.join(dest, ".env"))).toThrow();
  });
});

describe("copyEnvFiles with existing files", () => {
  it("keeps files that already exist in the clone and fills in the missing ones", async () => {
    writeFileSync(path.join(source, ".env"), "FROM_MAIN=1\n");
    writeFileSync(path.join(source, ".env.local"), "LOCAL=1\n");
    writeFileSync(path.join(dest, ".env"), "EDITED_IN_SLOT=1\n");

    await copyEnvFiles(source, dest, [".env", ".env.local"]);

    expect(readFileSync(path.join(dest, ".env"), "utf8")).toBe("EDITED_IN_SLOT=1\n");
    expect(readFileSync(path.join(dest, ".env.local"), "utf8")).toBe("LOCAL=1\n");
  });
});

describe("renderTemplate quoting", () => {
  it("passes folder values through the quote function and leaves other values alone", () => {
    const quote = (value: string) => `<${value}>`;
    expect(renderTemplate("cd {dir:api} && echo {slot} {port:3000}", context, quote)).toBe(
      "cd </slots/2/api> && echo 2 3200",
    );
  });
});

describe("links planted in the clone", () => {
  const linkDir = (target: string, link: string) =>
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

  it("copyEnvFiles refuses a linked folder and writes nothing outside the clone", async () => {
    const outside = path.join(root, "outside");
    mkdirSync(outside);
    mkdirSync(path.join(source, "config"));
    writeFileSync(path.join(source, "config", "app.env"), "A=1\n");
    linkDir(outside, path.join(dest, "config"));

    await expect(copyEnvFiles(source, dest, ["config/app.env"])).rejects.toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "setEnvValues refuses a linked .env and leaves the target unchanged",
    async () => {
      const target = path.join(root, "outside.env");
      writeFileSync(target, "SECRET=1\n");
      symlinkSync(target, path.join(dest, ".env"), "file");

      await expect(setEnvValues(dest, { A: "1" }, context)).rejects.toThrow(/symlink/);
      expect(readFileSync(target, "utf8")).toBe("SECRET=1\n");
    },
  );
});

describe("findPortReferences", () => {
  const ports = new Set([3000, 5432]);
  const find = (text: string, skip: string[] = []) =>
    findPortReferences(text, ports, new Set(skip));

  it.each([
    ["API_URL=http://localhost:3000/api", "API_URL", 3000],
    ["DB=postgres://u@127.0.0.1:5432/app", "DB", 5432],
    ['QUOTED="localhost:3000"', "QUOTED", 3000],
    ["BIND=0.0.0.0:3000", "BIND", 3000],
    ["INTERNAL=host.docker.internal:5432", "INTERNAL", 5432],
  ])("finds %s", (line, key, port) => {
    expect(find(line)).toEqual([{ key, port }]);
  });

  // a port on a container-internal name or address keeps its meaning inside a slot:
  // only host-facing addresses need the shifted port
  it.each([
    "PORT=3000",
    "DB=postgres://u@db:5432/app",
    "REDIS=redis://cache:3000",
    "export EXPORTED=3000",
    "  SPACED = 3000",
    "LONGER=localhost:30001",
    "WORD=localhost:a3000",
    "VERSION=1.3000",
    "# COMMENTED=localhost:3000",
    "NOT_A_PORT=localhost:2999",
    "NO_VALUE=",
    "no equals sign localhost:3000",
    "=localhost:3000",
  ])("ignores %s", (line) => {
    expect(find(line)).toEqual([]);
  });

  it("skips keys that env.set sets", () => {
    expect(find("A=localhost:3000\nB=localhost:3000", ["A"])).toEqual([{ key: "B", port: 3000 }]);
  });

  it("reports a key and port once, and each port of one value", () => {
    expect(find("A=localhost:3000,localhost:3000\nA=localhost:3000")).toEqual([
      { key: "A", port: 3000 },
    ]);
    expect(find("A=localhost:3000,127.0.0.1:5432")).toEqual([
      { key: "A", port: 3000 },
      { key: "A", port: 5432 },
    ]);
  });

  it("handles CRLF files", () => {
    expect(find("A=1\r\nB=localhost:3000\r\n")).toEqual([{ key: "B", port: 3000 }]);
  });

  it("returns nothing for an empty file", () => {
    expect(find("")).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("env file permissions", () => {
  const mode = (file: string) => statSync(file).mode & 0o777;

  it("keeps the mode of a file it rewrites, so a container user can still read it", async () => {
    writeFileSync(path.join(dest, ".env"), "A=1\n");
    chmodSync(path.join(dest, ".env"), 0o644);
    await setEnvValues(dest, { A: "2" }, context);
    expect(mode(path.join(dest, ".env"))).toBe(0o644);
  });

  it("creates a new env file private", async () => {
    await setEnvValues(dest, { A: "1" }, context);
    expect(mode(path.join(dest, ".env"))).toBe(0o600);
  });

  it("keeps the source mode when the source is as reachable as the copy", async () => {
    chmodSync(root, 0o755);
    writeFileSync(path.join(source, ".env"), "A=1\n");
    chmodSync(path.join(source, ".env"), 0o644);
    await copyEnvFiles(source, dest, [".env"]);
    expect(mode(path.join(dest, ".env"))).toBe(0o644);
  });

  it("does not expose a copy that the source's folders hid from other users", async (ctx) => {
    // on macOS the temp folder is private to the user, so no copy there is reachable anyway
    for (let dir = path.dirname(root); ; dir = path.dirname(dir)) {
      if (!(statSync(dir).mode & 0o001)) ctx.skip();
      if (path.dirname(dir) === dir) break;
    }
    chmodSync(root, 0o755);
    chmodSync(source, 0o700);
    chmodSync(dest, 0o755);
    writeFileSync(path.join(source, ".env"), "SECRET=1\n");
    chmodSync(path.join(source, ".env"), 0o644);
    await copyEnvFiles(source, dest, [".env"]);
    expect(mode(path.join(dest, ".env"))).toBe(0o600);
  });
});
