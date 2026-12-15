import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { SlotsError } from "../src/errors.ts";
import {
  loadRemotesFile,
  namedRemotes,
  posixQuote,
  probeRemoteBin,
  remoteAdd,
  remoteCommand,
  remoteDir,
  remoteJson,
  remotePayload,
  remoteRemove,
  resolveRemote,
  verifyRemote,
  type Remote,
  type SshRunner,
} from "../src/remotes.ts";

// Every test injects its own SshRunner: no real ssh, no network. The runner records the
// command strings it gets so the tests can check what would have run on the remote.
let dir: string;
let home: string;

const remote = (overrides: Partial<Remote> = {}): Remote => ({
  name: "box",
  host: "user@box.lan",
  path: "~/proj",
  ...overrides,
});

// an ssh that answers the probes remoteAdd/verifyRemote make, in call order
function fakeSsh(replies: Record<string, string> = {}): {
  ssh: SshRunner;
  commands: string[];
} {
  const commands: string[] = [];
  const ssh: SshRunner = async (_remote, command) => {
    commands.push(command);
    for (const [needle, reply] of Object.entries(replies)) {
      if (command.includes(needle)) return reply;
    }
    if (command.includes("-d ") && command.includes("echo ok")) return "ok\n";
    if (command.includes("-f ") && command.includes("echo yes")) return "yes\n";
    if (command.includes("doctor --json")) return JSON.stringify({ ok: true, checks: [] });
    if (command === "true") return "";
    return "";
  };
  return { ssh, commands };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-remotes-"));
  home = mkdtempSync(path.join(tmpdir(), "slots-home-"));
  // config remotes are tested through loadConfig, which needs a compose file and repos
  mkdirSync(path.join(dir, "api"));
  writeFileSync(path.join(dir, "docker-compose.yml"), "services: {}\n");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe("quoting", () => {
  it("posixQuote escapes embedded quotes", () => {
    expect(posixQuote("a'b")).toBe("'a'\\''b'");
    expect(posixQuote("plain")).toBe("'plain'");
  });

  it("remoteDir expands a leading ~ through $HOME and quotes the rest", () => {
    expect(remoteDir("~")).toBe('"$HOME"');
    expect(remoteDir("~/proj")).toBe('"$HOME/proj"');
    expect(remoteDir("~/a$b")).toBe('"$HOME/a\\$b"');
    expect(remoteDir("/opt/proj")).toBe('"/opt/proj"');
  });

  it("remoteCommand cds into the project and single-quotes every argument", () => {
    expect(
      remoteCommand({ host: "h", path: "~/proj", bin: "/home/u/bin/slots" }, ["up", "2"]),
    ).toBe("cd \"$HOME/proj\" && '/home/u/bin/slots' 'up' '2'");
  });
});

describe("remotePayload", () => {
  it("passes an ok:true payload through", () => {
    expect(remotePayload('{"ok":true,"slot":2}', "box")).toEqual({ ok: true, slot: 2 });
  });

  it("turns a remote ok:false into a SlotsError keeping its code", () => {
    try {
      remotePayload('{"ok":false,"code":"safety","message":"would lose work"}', "box");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SlotsError);
      expect((error as SlotsError).code).toBe("safety");
      expect((error as Error).message).toBe("remote 'box': would lose work");
    }
  });

  it("defaults the code to general when the remote sent an unknown one", () => {
    try {
      remotePayload('{"ok":false,"code":"weird","message":"x"}', "box");
      expect.unreachable();
    } catch (error) {
      expect((error as SlotsError).code).toBe("general");
    }
  });

  it("rejects output that is not a slots JSON answer", () => {
    expect(() => remotePayload("bash: slots: command not found", "box")).toThrow(
      /did not print a slots JSON answer/,
    );
    expect(() => remotePayload('{"slots":"yes"}', "box")).toThrow(/unexpected answer/);
  });
});

describe("remotes.json", () => {
  const remotesFile = () => path.join(home, ".slots", "remotes.json");

  it("treats a missing file as no remotes and a corrupt one as an error", async () => {
    expect(await loadRemotesFile(home)).toEqual({});
    mkdirSync(path.dirname(remotesFile()), { recursive: true });
    writeFileSync(remotesFile(), "not json");
    await expect(loadRemotesFile(home)).rejects.toThrow(/cannot read/);
    writeFileSync(remotesFile(), '{"box":{"host":1}}');
    await expect(loadRemotesFile(home)).rejects.toThrow(/not valid/);
  });

  it("merges file and config remotes, config winning a name clash", async () => {
    await remoteAdd(
      "fileone",
      { host: "filehost", path: "/p", bin: "/b/slots" },
      {
        home,
        ssh: fakeSsh().ssh,
      },
    );
    const clashing = loadConfig(
      (() => {
        const file = path.join(dir, "slots-clash.yaml");
        writeFileSync(
          file,
          `name: rtest
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ${path.join(dir, "api").replaceAll("\\", "/")}
remotes:
  fileone: { host: yamlhost, path: /other }
  yamlonly: { host: yaml2, path: /y, bin: /y/slots }
`,
        );
        return file;
      })(),
    );
    const remotes = await namedRemotes(clashing, home);
    expect(remotes.get("fileone")).toMatchObject({ host: "yamlhost", source: "config" });
    expect(remotes.get("yamlonly")).toMatchObject({ host: "yaml2", source: "config" });
  });

  it("resolveRemote names the known remotes in its error", async () => {
    await remoteAdd("one", { host: "h1", path: "/p", bin: "/b" }, { home, ssh: fakeSsh().ssh });
    await expect(resolveRemote("two", undefined, home)).rejects.toThrow(
      /unknown remote 'two' \(remotes: one\)/,
    );
    await expect(resolveRemote("one", undefined, home)).resolves.toMatchObject({
      name: "one",
      host: "h1",
    });
  });
});

describe("remoteAdd / remoteRemove", () => {
  it.each(["1", "42", "has space", "-lead", ""])("rejects the remote name '%s'", async (name) => {
    await expect(
      remoteAdd(name, { host: "h", path: "/p" }, { home, ssh: fakeSsh().ssh }),
    ).rejects.toThrow(/not a valid remote name/);
  });

  it("verifies, resolves the binary and saves the entry", async () => {
    const { ssh, commands } = fakeSsh({
      "command -v slots": "/home/u/.local/bin/slots\n",
      "doctor --json": JSON.stringify({ ok: true, checks: [{ ok: true, detail: "docker" }] }),
    });
    const added = await remoteAdd("mine", { host: "h", path: "/proj" }, { home, ssh });

    expect(added.bin).toBe("/home/u/.local/bin/slots");
    expect(commands.some((c) => c === "true")).toBe(true);
    expect(commands.some((c) => c.includes("doctor --json"))).toBe(true);
    const saved = JSON.parse(readFileSync(path.join(home, ".slots", "remotes.json"), "utf8"));
    expect(saved.mine).toEqual({ host: "h", path: "/proj", bin: "/home/u/.local/bin/slots" });
  });

  it("refuses to save when the remote doctor reports failures", async () => {
    const { ssh } = fakeSsh({
      "doctor --json": JSON.stringify({
        ok: false,
        checks: [{ ok: false, detail: "docker: not installed" }],
      }),
    });
    await expect(
      remoteAdd("sick", { host: "h", path: "/p", bin: "/b" }, { home, ssh }),
    ).rejects.toThrow(/does not pass 'slots doctor'[\s\S]*docker: not installed/);
    expect(await loadRemotesFile(home)).toEqual({});
  });

  it("fails when the project path is not a directory on the remote", async () => {
    const { ssh } = fakeSsh({ "-d ": "\n" }); // dir probe answers nothing
    await expect(
      remoteAdd("x", { host: "h", path: "/gone", bin: "/b" }, { home, ssh }),
    ).rejects.toThrow(/is not a directory/);
  });

  it("warns but still saves when the remote path has no slots.yaml", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      const { ssh } = fakeSsh({ "-f ": "\n" }); // slots.yaml probe answers nothing
      await remoteAdd("plain", { host: "h", path: "/p", bin: "/b" }, { home, ssh });
    } finally {
      console.warn = original;
    }
    expect(warnings.join(" ")).toContain("has no slots.yaml");
    expect(await resolveRemote("plain", undefined, home)).toMatchObject({ host: "h" });
  });

  it("remoteRemove drops a file entry, refuses a yaml entry, rejects unknown", async () => {
    await remoteAdd("gone", { host: "h", path: "/p", bin: "/b" }, { home, ssh: fakeSsh().ssh });
    await remoteRemove("gone", undefined, home);
    expect(await loadRemotesFile(home)).toEqual({});
    await expect(remoteRemove("gone", undefined, home)).rejects.toThrow(/unknown remote 'gone'/);

    const file = path.join(dir, "slots-remote.yaml");
    writeFileSync(
      file,
      `name: rtest
slotsDir: ${path.join(dir, "slots").replaceAll("\\", "/")}
repos:
  - name: api
    path: ${path.join(dir, "api").replaceAll("\\", "/")}
remotes: { box: { host: h, path: /p } }
`,
    );
    await expect(remoteRemove("box", loadConfig(file), home)).rejects.toThrow(
      /defined in .*slots-remote\.yaml/,
    );
  });
});

describe("probing and invoking", () => {
  it("probeRemoteBin takes the slots path from the probe output", async () => {
    const { ssh } = fakeSsh({ "command -v slots": "garbage\n/usr/local/bin/slots\n" });
    expect(await probeRemoteBin(remote({ name: "p1", host: "h-p1" }), ssh)).toBe(
      "/usr/local/bin/slots",
    );
  });

  it("probeRemoteBin errors with a fix hint when no slots binary is found", async () => {
    const { ssh } = fakeSsh({ "command -v slots": "\n" });
    await expect(probeRemoteBin(remote({ name: "p2", host: "h-p2" }), ssh)).rejects.toThrow(
      /not installed on 'h-p2'.*--bin/,
    );
  });

  it("remoteJson sends 'cd <path> && <bin> <args> --json' and parses the answer", async () => {
    const commands: string[] = [];
    const ssh: SshRunner = async (_r, command) => {
      commands.push(command);
      if (command.includes("command -v slots")) return "/r/bin/slots\n";
      return '{"ok":true,"slots":[{"slot":1}]}';
    };
    const payload = await remoteJson(
      remote({ name: "j1", host: "h-j1", path: "/srv/app" }),
      ["ls"],
      { ssh },
    );
    expect(payload.slots).toEqual([{ slot: 1 }]);
    expect(commands.at(-1)).toBe(`cd "/srv/app" && '/r/bin/slots' 'ls' '--json'`);
  });

  it("a remote SlotsError keeps its code through remoteJson", async () => {
    const ssh: SshRunner = async () => '{"ok":false,"code":"busy","message":"slot is locked"}';
    try {
      await remoteJson(remote({ name: "j2", host: "h-j2", bin: "/b" }), ["down", "1"], { ssh });
      expect.unreachable();
    } catch (error) {
      expect((error as SlotsError).code).toBe("busy");
      expect((error as Error).message).toContain("slot is locked");
    }
  });

  it("verifyRemote runs the dir probe, bin probe and remote doctor in order", async () => {
    const { ssh, commands } = fakeSsh({
      "command -v slots": "/opt/slots\n",
      "doctor --json": JSON.stringify({ ok: true, checks: [{ ok: true, detail: "git" }] }),
    });
    const result = await verifyRemote(remote({ name: "v1", host: "h-v1", path: "/p" }), ssh);
    expect(result.bin).toBe("/opt/slots");
    expect(result.checks).toEqual([{ ok: true, detail: "git" }]);
    const order = commands.map((c) =>
      c === "true"
        ? "connect"
        : c.includes("-d ")
          ? "dir"
          : c.includes("command -v")
            ? "bin"
            : "doctor",
    );
    expect(order).toEqual(["connect", "dir", "bin", "doctor"]);
  });
});
