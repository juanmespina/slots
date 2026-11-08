import { execFile, spawn } from "node:child_process";

export class ProcessError extends Error {
  override name = "ProcessError";
  constructor(
    readonly command: string,
    readonly code: number | null,
    readonly stderr: string,
    readonly timedOut = false,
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
          new ProcessError(`${command} ${args.join(" ")}`, code, stderr || error.message, timedOut),
        );
      },
    );
  });
}

/** Runs a command with the terminal attached, so the user sees its output. */
export function stream(command: string, args: string[], options: RunOptions = {}): Promise<void> {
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
    const child = spawn(commandLine, { ...options, shell: true, stdio: "inherit" });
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
  if (platform === "win32") return `"${value.replaceAll('"', '""')}"`;
  return `'${value.replaceAll("'", "'\\''")}'`;
}
