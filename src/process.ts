import { execFile, spawn } from "node:child_process";

export class ProcessError extends Error {
  override name = "ProcessError";
  constructor(
    readonly command: string,
    readonly code: number | null,
    readonly stderr: string,
    readonly timedOut = false,
    /** What the process still wrote to stdout before failing (ssh relays remote JSON on it). */
    readonly stdout = "",
  ) {
    super(`${command} failed${code === null ? "" : ` (exit ${code})`}: ${stderr.trim()}`);
  }
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Milliseconds after which the command is killed. */
  timeout?: number;
}

/** Runs a command and returns its stdout. */
export function capture(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { ...options, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const code = typeof error.code === "number" ? error.code : null;
        const timedOut = error.killed === true && options.timeout !== undefined;
        reject(
          new ProcessError(
            `${command} ${args.join(" ")}`,
            code,
            stderr || error.message,
            timedOut,
            stdout,
          ),
        );
      },
    );
  });
}

const STREAM_TAIL = 15;

// where child stdout is forwarded; --json moves it to stderr so stdout stays payload-only
let streamedOut: NodeJS.WriteStream = process.stdout;

/** Routes streamed and hook child stdout to stderr so `--json` output stays machine-readable. */
export function divertStreamedOutput(divert = true): void {
  streamedOut = divert ? process.stderr : process.stdout;
}

/**
 * Runs a command with its output forwarded to the terminal. Blank lines are dropped (Docker
 * Compose redraws progress by clearing lines, which reads as blank runs on a pipe), and the
 * last lines are kept so a failure error carries what the command actually said.
 */
export function stream(command: string, args: string[], options: RunOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["inherit", "pipe", "pipe"] });
    const tail: string[] = [];
    const pending = { out: "", err: "" };
    const forward = (chunk: string, key: "out" | "err", write: (text: string) => void) => {
      const text = pending[key] + chunk;
      const end = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
      pending[key] = end === -1 ? text : text.slice(end + 1);
      for (const line of (end === -1 ? "" : text.slice(0, end + 1)).split(/\r?\n|\r/)) {
        if (line.trim() === "") continue;
        write(`${line}\n`);
        tail.push(line);
        if (tail.length > STREAM_TAIL) tail.shift();
      }
    };
    child.stdout?.on("data", (chunk: Buffer) =>
      forward(chunk.toString("utf8"), "out", (text) => streamedOut.write(text)),
    );
    child.stderr?.on("data", (chunk: Buffer) =>
      forward(chunk.toString("utf8"), "err", (text) => process.stderr.write(text)),
    );
    child.on("error", (error) => reject(new ProcessError(command, null, error.message)));
    child.on("close", (code) => {
      for (const key of ["out", "err"] as const) {
        const line = pending[key];
        pending[key] = "";
        if (line.trim() === "") continue;
        (key === "out" ? streamedOut : process.stderr).write(`${line}\n`);
        tail.push(line);
        if (tail.length > STREAM_TAIL) tail.shift();
      }
      if (code === 0) return resolve();
      // a close with no code after a kill means the timeout fired
      reject(new ProcessError(`${command} ${args.join(" ")}`, code, tail.join("\n"), child.killed));
    });
  });
}

/**
 * Runs a command attached to the terminal: stdin, stdout and stderr pass straight through,
 * so an interactive program (a shell inside `slots exec`) works like a direct call.
 */
export function interactive(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: "inherit" });
    child.on("error", (error) => reject(new ProcessError(command, null, error.message)));
    child.on("close", (code) => {
      if (code === 0) return resolve();
      reject(new ProcessError(`${command} ${args.join(" ")}`, code, ""));
    });
  });
}

/** Runs a shell command line (used for user hooks). */
export function shell(commandLine: string, options: RunOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const diverted = streamedOut !== process.stdout;
    const child = spawn(commandLine, {
      ...options,
      shell: true,
      stdio: diverted ? ["inherit", "pipe", "inherit"] : "inherit",
    });
    if (diverted) {
      child.stdout?.on("data", (chunk: Buffer) => streamedOut.write(chunk));
    }
    child.on("error", (error) => reject(new ProcessError(commandLine, null, error.message)));
    child.on("close", (code) => {
      if (code === 0) return resolve();
      reject(new ProcessError(commandLine, code, ""));
    });
  });
}

/**
 * Quotes a value for the shell that `shell()` uses: cmd.exe on Windows, /bin/sh elsewhere.
 */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    // cmd.exe splits on CR/LF, and a trailing backslash inside quotes escapes the closing
    // quote during argument parsing. '%' still expands %VAR% inside double quotes, and
    // there is no way to stop it, so it is rejected outright.
    if (/[\r\n]/.test(value)) throw new Error("a path cannot contain a newline");
    if (value.includes("%")) {
      throw new Error(`a path containing '%' is not supported on Windows: ${value}`);
    }
    const escaped = value.replaceAll('"', '""').replace(/\\+$/, (slashes) => slashes + slashes);
    return `"${escaped}"`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}
