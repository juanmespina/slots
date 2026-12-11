import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { capture, ProcessError, shell, shellQuote, stream } from "../src/process.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slots-process-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("shellQuote", () => {
  it("uses single quotes for POSIX shells and escapes embedded quotes", () => {
    expect(shellQuote("/a b/c", "linux")).toBe("'/a b/c'");
    expect(shellQuote("it's", "darwin")).toBe(String.raw`'it'\''s'`);
  });

  it("uses double quotes for cmd.exe", () => {
    expect(shellQuote(String.raw`C:\a b\c`, "win32")).toBe(String.raw`"C:\a b\c"`);
    expect(shellQuote('say "hi"', "win32")).toBe('"say ""hi"""');
  });

  it("rejects cmd.exe values that cannot be quoted safely", () => {
    expect(() => shellQuote("a\nb", "win32")).toThrow(/newline/);
    expect(() => shellQuote("a%PATH%b", "win32")).toThrow(/%/);
  });

  it("doubles a trailing backslash so it cannot escape the closing quote", () => {
    expect(shellQuote("C:\\dir\\", "win32")).toBe('"C:\\dir\\\\"');
    expect(shellQuote("C:\\dir\\sub", "win32")).toBe('"C:\\dir\\sub"');
  });
});

describe("shell", () => {
  it("receives a folder with spaces and quotes as one argument when quoted", async () => {
    const folder = path.join(dir, "it's a folder");
    mkdirSync(folder);
    const script = path.join(dir, "write-arg.mjs");
    const out = path.join(dir, "arg.txt");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[3], process.argv[2]);\n`,
    );
    const node = shellQuote(process.execPath);

    await shell(`${node} ${shellQuote(script)} ${shellQuote(folder)} ${shellQuote(out)}`);

    expect(readFileSync(out, "utf8")).toBe(folder);
  });

  it("rejects with the exit code when the command fails", async () => {
    await expect(shell("exit 3")).rejects.toThrow(ProcessError);
    await expect(shell("exit 3")).rejects.toThrow(/exit 3/);
  });

  it("sends hook stdout to stderr when output is diverted for --json", async () => {
    const run = (body: string) =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [
            "--experimental-transform-types",
            "--disable-warning=ExperimentalWarning",
            "--input-type=module",
            "-e",
            body,
          ],
          { cwd: path.resolve(import.meta.dirname, "..") },
          (error, stdout, stderr) => {
            resolve({
              code: typeof error?.code === "number" ? error.code : 0,
              stdout,
              stderr,
            });
          },
        );
      });

    const ok = await run(`
      import { divertStreamedOutput, shell } from "./src/process.ts";
      divertStreamedOutput();
      await shell("echo hook-ran-ok");
      process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
    `);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ ok: true });
    expect(ok.stderr).toContain("hook-ran-ok");

    const fail = await run(`
      import { divertStreamedOutput, shell } from "./src/process.ts";
      divertStreamedOutput();
      try {
        await shell("echo hook-before-fail && exit 2");
      } catch {
        process.stdout.write(JSON.stringify({ ok: false }) + "\\n");
        process.exitCode = 1;
      }
    `);
    expect(fail.code).toBe(1);
    expect(JSON.parse(fail.stdout)).toEqual({ ok: false });
    expect(fail.stderr).toContain("hook-before-fail");
  });
});

describe("interactive", () => {
  it("preserves binary bytes and blank lines verbatim when stdout is piped", async () => {
    const payload = Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x0a, 0x61, 0x0d, 0x0a, 0x0a, 0x62]);
    const out = await new Promise<Buffer>((resolve, reject) => {
      execFile(
        process.execPath,
        [
          "--experimental-transform-types",
          "--disable-warning=ExperimentalWarning",
          "--input-type=module",
          "-e",
          `import { interactive } from "./src/process.ts";
           await interactive(process.execPath, [
             "-e",
             "process.stdout.write(Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x0a, 0x61, 0x0d, 0x0a, 0x0a, 0x62]))",
           ]);`,
        ],
        { cwd: path.resolve(import.meta.dirname, ".."), encoding: "buffer" },
        (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout);
        },
      );
    });
    expect(out.equals(payload)).toBe(true);
  });
});

describe("stream failures", () => {
  it("retains stderr including a final line without a newline", async () => {
    await expect(
      stream(process.execPath, [
        "-e",
        "process.stderr.write('engine failed'); process.exitCode = 3",
      ]),
    ).rejects.toThrow(/exit 3.*engine failed/s);
  });
});

describe("capture timeout", () => {
  it("kills a command that runs too long and marks the error as timed out", async () => {
    const slow = capture(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { timeout: 300 });
    await expect(slow).rejects.toMatchObject({ timedOut: true });
  });

  it("does not mark an ordinary failure as timed out", async () => {
    const failing = capture(process.execPath, ["-e", "process.exit(2)"], { timeout: 30000 });
    await expect(failing).rejects.toMatchObject({ timedOut: false, code: 2 });
  });
});
