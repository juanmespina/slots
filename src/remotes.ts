// Named SSH remotes: `~/.slots/remotes.json` holds `{host, path, bin?}` entries and
// `slots.yaml` may declare the same under `remotes:` (which wins on a name clash). A
// remote is a machine that runs slots itself; this module only reaches it over `ssh`
// and speaks the `slots ... --json` contract, so clones, paths and locks stay native
// to the remote OS.

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { remoteNameSchema, remoteSpecSchema, type Config, type RemoteSpec } from "./config.ts";
import { type ErrorCode, SlotsError } from "./errors.ts";
import { capture, interactive, ProcessError } from "./process.ts";
import { writePrivateFile } from "./state.ts";

export type { RemoteSpec } from "./config.ts";
export interface Remote extends RemoteSpec {
  name: string;
}

const remotesSchema = z.record(remoteNameSchema, remoteSpecSchema);

export const remotesFile = (home: string = homedir()): string =>
  path.join(home, ".slots", "remotes.json");

/** The remotes.json map, or empty when the file does not exist. A corrupt file is an error. */
export async function loadRemotesFile(
  home: string = homedir(),
): Promise<Record<string, RemoteSpec>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(remotesFile(home), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new SlotsError(`cannot read ${remotesFile(home)}: ${(error as Error).message}`);
  }
  const parsed = remotesSchema.safeParse(raw);
  if (!parsed.success) {
    throw new SlotsError(
      `${remotesFile(home)} is not valid — entries look like ` +
        `"name": {"host": "...", "path": "...", "bin": "..."}; fix or delete it`,
    );
  }
  return parsed.data;
}

async function saveRemotesFile(remotes: Record<string, RemoteSpec>, home: string): Promise<void> {
  const file = remotesFile(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writePrivateFile(file, JSON.stringify(remotes, null, 2) + "\n");
}

export interface NamedRemote extends RemoteSpec {
  name: string;
  source: "config" | "file";
}

/** All known remotes; a `remotes:` entry in slots.yaml shadows remotes.json on a name clash. */
export async function namedRemotes(
  config?: Config | undefined,
  home: string = homedir(),
): Promise<Map<string, NamedRemote>> {
  const remotes = new Map<string, NamedRemote>();
  for (const [name, spec] of Object.entries(await loadRemotesFile(home))) {
    remotes.set(name, { ...spec, name, source: "file" });
  }
  for (const [name, spec] of Object.entries(config?.remotes ?? {})) {
    remotes.set(name, { ...spec, name, source: "config" });
  }
  return remotes;
}

/** The named remote, or a usage error listing the known ones. */
export async function resolveRemote(
  name: string,
  config?: Config | undefined,
  home: string = homedir(),
): Promise<Remote> {
  const remotes = await namedRemotes(config, home);
  const found = remotes.get(name);
  if (!found) {
    const known = [...remotes.keys()];
    throw new SlotsError(
      `unknown remote '${name}'${known.length > 0 ? ` (remotes: ${known.join(", ")})` : ""} — add one with 'slots remote add'`,
      "usage",
    );
  }
  const { source: _source, ...remote } = found;
  return remote;
}

// OpenSSH client options shared by every call: never prompt (a prompt hangs an agent),
// bound the connect attempt, and accept first-seen host keys so a fresh LAN box works
// without a manual `ssh` first (changed keys are still refused).
const SSH_OPTIONS = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "StrictHostKeyChecking=accept-new",
];

/** POSIX single-quoting for one argument of the remote command string. */
export const posixQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

// A remote path may start with `~`; inside quotes the remote shell would not expand it,
// so the tilde becomes $HOME and the rest is double-quoted against further expansion.
export function remoteDir(p: string): string {
  if (p === "~") return '"$HOME"';
  if (p.startsWith("~/")) return `"$HOME/${p.slice(2).replace(/(["`\\$])/g, "\\$1")}"`;
  return `"${p.replace(/(["`\\$])/g, "\\$1")}"`;
}

/** The command line the remote login shell runs: `cd <path> && <bin> <args...>`. */
export function remoteCommand(spec: RemoteSpec & { bin: string }, args: string[]): string {
  return `cd -- ${remoteDir(spec.path)} && ${posixQuote(spec.bin)} ${args.map(posixQuote).join(" ")}`;
}

export type SshRunner = (
  remote: Remote,
  command: string,
  options?: { timeout?: number },
) => Promise<string>;

function sshFailure(host: string, error: unknown): SlotsError {
  if (error instanceof ProcessError) {
    if (error.code === null) {
      return new SlotsError(
        error.timedOut
          ? `ssh to ${host} timed out`
          : "ssh is not on PATH — install an OpenSSH client",
      );
    }
    return new SlotsError(`ssh to ${host} failed: ${error.stderr.trim() || `exit ${error.code}`}`);
  }
  return new SlotsError(`ssh to ${host} failed: ${(error as Error).message}`);
}

/** `ssh <host> <command>` returning stdout; ssh failures become a readable SlotsError. */
export const sshCapture: SshRunner = async (remote, command, options = {}) => {
  try {
    return await capture("ssh", [...SSH_OPTIONS, "--", remote.host, command], options);
  } catch (error) {
    // a remote `slots --json` answer travels on stdout even when it exits non-zero
    // ({ok:false,code,...} keeps its code remotely) — only empty stdout or a timeout is an ssh failure
    if (error instanceof ProcessError && !error.timedOut && error.stdout.trim() !== "") {
      return error.stdout;
    }
    throw sshFailure(remote.host, error);
  }
};

// `ssh host cmd` gets a non-login shell whose PATH misses ~/.local installs, so the
// profile file and the usual install locations are probed after `command -v`. The probe
// runs under `sh -c` so a non-POSIX login shell (fish, tcsh) still parses it, and ends
// in `|| true` so "not found" answers on stdout instead of a non-zero exit.
const BIN_PROBE_SCRIPT = [
  "command -v slots 2>/dev/null",
  '{ . "$HOME/.profile" >/dev/null 2>&1; command -v slots 2>/dev/null; }',
  'for p in "$HOME/.local/bin/slots" "$HOME/bin/slots" "$HOME/.local/share/pnpm/slots" "$HOME/.npm-global/bin/slots" /usr/local/bin/slots; do [ -x "$p" ] && { printf \'%s\\n\' "$p"; break; }; done',
].join(" || ");
const BIN_PROBE = `sh -c ${posixQuote(`${BIN_PROBE_SCRIPT} || true`)}`;

const binFromProbeOutput = (out: string): string | undefined =>
  out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /(^|\/)slots$/.test(line))
    .at(-1);

/** The slots binary on the remote: `bin` when configured, else probed over ssh. */
export async function probeRemoteBin(
  remote: Remote,
  ssh: SshRunner = sshCapture,
  options: { timeout?: number } = {},
): Promise<string> {
  if (remote.bin !== undefined) return remote.bin;
  const found = binFromProbeOutput(await ssh(remote, BIN_PROBE, options));
  if (found === undefined) {
    throw new SlotsError(
      `slots is not installed on '${remote.host}' (or not on its ssh PATH) — install it there or add it with 'slots remote add ${remote.name} ${remote.host} ${remote.path} --bin <path>'`,
    );
  }
  return found;
}

// Probing the same host on every call costs one ssh round trip per command.
const resolvedBin = new Map<string, string>();

/** Drops the cached binary lookups (tests, or after a remote reinstall). */
export function clearRemoteBinCache(): void {
  resolvedBin.clear();
}

export async function remoteBin(
  remote: Remote,
  ssh: SshRunner = sshCapture,
  options: { timeout?: number } = {},
): Promise<string> {
  if (remote.bin !== undefined) return remote.bin;
  const cached = resolvedBin.get(remote.host);
  if (cached !== undefined) return cached;
  const bin = await probeRemoteBin(remote, ssh, options);
  resolvedBin.set(remote.host, bin);
  return bin;
}

const ERROR_CODES: ReadonlySet<string> = new Set(["general", "usage", "config", "busy", "safety"]);

/** Parses remote `--json` stdout; a remote `{ok:false,code,message}` becomes a SlotsError. */
export function remotePayload(stdout: string, name: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new SlotsError(
      `remote '${name}' did not print a slots JSON answer (is slots installed and current there?): ${stdout.trim().slice(0, 160)}`,
    );
  }
  if (parsed === null || typeof parsed !== "object") {
    throw new SlotsError(
      `remote '${name}' printed an unexpected answer: ${stdout.trim().slice(0, 160)}`,
    );
  }
  const payload = parsed as { ok?: unknown; code?: unknown; message?: unknown };
  if (payload.ok === false) {
    const code: ErrorCode =
      typeof payload.code === "string" && ERROR_CODES.has(payload.code)
        ? (payload.code as ErrorCode)
        : "general";
    const message = typeof payload.message === "string" ? payload.message : "command failed";
    throw new SlotsError(`remote '${name}': ${message}`, code);
  }
  if (payload.ok !== true) {
    throw new SlotsError(`remote '${name}' printed an unexpected answer`);
  }
  return payload as Record<string, unknown>;
}

/**
 * Runs `slots <args> --json` on the remote and returns the parsed payload. Remote
 * SlotsErrors keep their code, so a remote "safety" still exits 4 locally.
 */
export async function remoteJson(
  remote: Remote,
  args: string[],
  options: { timeout?: number; ssh?: SshRunner } = {},
): Promise<Record<string, unknown>> {
  const ssh = options.ssh ?? sshCapture;
  const bin = await remoteBin(
    remote,
    ssh,
    options.timeout === undefined ? {} : { timeout: options.timeout },
  );
  const out = await ssh(remote, remoteCommand({ ...remote, bin }, [...args, "--json"]), options);
  return remotePayload(out, remote.name);
}

// ssh propagates the remote exit status, so a remote slots error keeps its code.
const exitToCode = (code: number | null): ErrorCode =>
  code === 2 ? "usage" : code === 3 ? "busy" : code === 4 ? "safety" : "general";

/**
 * Runs `slots <args>` on the remote with stdio attached (progress and errors pass
 * through). `tty` adds ssh -t so an interactive `exec` gets a terminal.
 */
export async function remoteStream(
  remote: Remote,
  args: string[],
  options: { tty?: boolean } = {},
): Promise<void> {
  const bin = await remoteBin(remote);
  const command = remoteCommand({ ...remote, bin }, args);
  try {
    await interactive("ssh", [
      ...SSH_OPTIONS,
      ...(options.tty === true ? ["-t"] : []),
      "--",
      remote.host,
      command,
    ]);
  } catch (error) {
    if (error instanceof ProcessError) {
      if (error.code === null) {
        throw new SlotsError("ssh is not on PATH — install an OpenSSH client");
      }
      throw new SlotsError(
        `remote '${remote.name}': the command failed (exit ${error.code})`,
        exitToCode(error.code),
      );
    }
    throw error;
  }
}

/** What a remote `context --json` reports per service port. */
export interface RemoteServicePort {
  host: string;
  hostPort?: number | undefined;
  /** The unshifted port the slot's publish replaces, when the remote slots reports it. */
  base?: number | undefined;
  /** Missing on answers from a remote slots that predates the field; treated as tcp. */
  protocol?: string | undefined;
  target: number;
}

export interface RemoteContext {
  slot: number;
  alias?: string | undefined;
  broughtUp: boolean;
  services: { name: string; state: string; ports: RemoteServicePort[] }[];
}

/** `slots context <slot|alias> --json` on the remote. */
export async function remoteContext(
  remote: Remote,
  slotArg: string,
  options: { ssh?: SshRunner } = {},
): Promise<RemoteContext> {
  return (await remoteJson(remote, ["context", slotArg], options)) as unknown as RemoteContext;
}

/**
 * Published ports of a remote slot, for building a tunnel: service, base and remote
 * port. Only running services' TCP ports qualify — a stopped service has nothing to
 * forward to and ssh -L cannot carry UDP anyway.
 */
export async function remotePorts(
  remote: Remote,
  slotArg: string,
  options: { ssh?: SshRunner } = {},
): Promise<{
  context: RemoteContext;
  ports: { service: string; base?: number; remotePort: number }[];
}> {
  const context = await remoteContext(remote, slotArg, options);
  if (!context.broughtUp) {
    throw new SlotsError(`slot '${slotArg}' is not brought up on '${remote.name}'`, "usage");
  }
  const ports = context.services
    .filter((service) => service.state === "running")
    .flatMap((service) =>
      service.ports
        .filter((port) => port.hostPort !== undefined && (port.protocol ?? "tcp") === "tcp")
        .map((port) => ({
          service: service.name,
          remotePort: port.hostPort as number,
          ...(port.base === undefined ? {} : { base: port.base }),
        })),
    );
  return { context, ports };
}

/** Verifies a remote (ssh reachability, project folder, slots binary, doctor); used by add/check. */
export async function verifyRemote(
  remote: Remote,
  ssh: SshRunner = sshCapture,
): Promise<{ bin: string; checks: { ok: boolean; detail: string }[] }> {
  await ssh(remote, "true", { timeout: 20_000 });
  // `|| echo no` keeps a missing directory a stdout answer instead of exit 1
  const dirProbe = await ssh(remote, `[ -d ${remoteDir(remote.path)} ] && echo ok || echo no`);
  if (!dirProbe.includes("ok")) {
    throw new SlotsError(
      `remote '${remote.name}': ${remote.path} is not a directory on ${remote.host}`,
    );
  }
  const bin = await probeRemoteBin(remote, ssh);
  // doctor emits {ok:false, checks:[...]} when a check fails — the strict remotePayload
  // gate would throw and hide which check it was, so the payload is parsed tolerantly.
  // remoteCommand's `cd -- <path> &&` prefix also keeps Windows OpenSSH from tokenizing
  // the call: a "simple" command loses the quotes around a bin path containing spaces.
  const out = await ssh(remote, remoteCommand({ ...remote, bin }, ["doctor", "--json"]));
  let payload: { ok?: unknown; message?: unknown; checks?: unknown };
  try {
    payload = JSON.parse(out.trim());
  } catch {
    throw new SlotsError(
      `remote '${remote.name}' did not print a slots JSON answer (is slots installed and current there?): ${out.trim().slice(0, 160)}`,
    );
  }
  const checks = Array.isArray(payload?.checks)
    ? (payload.checks as { ok: boolean; detail: string }[])
    : [];
  if (payload?.ok === false && checks.length === 0) {
    throw new SlotsError(
      `remote '${remote.name}': ${typeof payload.message === "string" ? payload.message : "command failed"}`,
    );
  }
  return { bin, checks };
}

function checkRemoteArgs(name: string, spec: RemoteSpec): void {
  if (!remoteNameSchema.safeParse(name).success) {
    throw new SlotsError(
      `'${name}' is not a valid remote name (use letters, digits, '.', '_' or '-')`,
      "usage",
    );
  }
  const parsedSpec = remoteSpecSchema.safeParse(spec);
  if (!parsedSpec.success) {
    const issue = parsedSpec.error.issues[0];
    const field = issue?.path.map(String).join(".") || "remote";
    throw new SlotsError(`invalid ${field}: ${issue?.message ?? "invalid remote spec"}`, "usage");
  }
}

/** `slots remote add <name> <ssh-host> <remote-path>`: verify, then save with the resolved bin. */
export async function remoteAdd(
  name: string,
  spec: RemoteSpec,
  options: { home?: string; ssh?: SshRunner } = {},
): Promise<Remote & { bin: string }> {
  checkRemoteArgs(name, spec);
  const home = options.home ?? homedir();
  const ssh = options.ssh ?? sshCapture;
  const remote: Remote = { name, ...spec };
  const { bin, checks } = await verifyRemote(remote, ssh);
  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    throw new SlotsError(
      `remote '${name}' does not pass 'slots doctor':\n  ${failed.map((check) => check.detail).join("\n  ")}\n` +
        `fix this on ${spec.host}, then run 'slots remote add' again`,
    );
  }
  const yamlProbe = await ssh(
    remote,
    `[ -f ${remoteDir(`${remote.path}/slots.yaml`)} ] && echo yes || echo no`,
  );
  if (!yamlProbe.includes("yes")) {
    console.warn(
      `remote '${name}': ${remote.path} has no slots.yaml — create it on ${spec.host} (for example with 'slots init' there)`,
    );
  }
  const remotes = await loadRemotesFile(home);
  remotes[name] = { ...spec, bin };
  await saveRemotesFile(remotes, home);
  return { ...remote, bin };
}

/** `slots remote rm <name>`: drops a remotes.json entry; a slots.yaml entry is refused. */
export async function remoteRemove(
  name: string,
  config?: Config | undefined,
  home: string = homedir(),
): Promise<void> {
  const remotes = await loadRemotesFile(home);
  if (remotes[name] !== undefined) {
    delete remotes[name];
    await saveRemotesFile(remotes, home);
    return;
  }
  if (config?.remotes[name] !== undefined) {
    throw new SlotsError(`remote '${name}' is defined in ${config.file}; remove it there`, "usage");
  }
  throw new SlotsError(`unknown remote '${name}'`, "usage");
}

/** `scp` of one local file to a remote path; injected into bootstrap like `SshRunner`. */
export type ScpRunner = (remote: Remote, localPath: string, remotePath: string) => Promise<void>;

/** `scp <localPath> <host>:<remotePath>` with the same client options as the ssh calls. */
export const scpUpload: ScpRunner = async (remote, localPath, remotePath) => {
  try {
    await capture("scp", [...SSH_OPTIONS, "--", localPath, `${remote.host}:${remotePath}`]);
  } catch (error) {
    throw sshFailure(remote.host, error);
  }
};

// bootstrap needs Node >= 24 and npm on the remote; the script answers on stdout with
// `npm:yes` or `npm:no` so a missing tool is data, not a non-zero exit
const NODE_PROBE = `sh -c ${posixQuote(
  "v=$(node -v 2>/dev/null || true); printf 'node:%s\\n' \"$v\"; command -v npm >/dev/null 2>&1 && echo npm:yes || echo npm:no",
)}`;

const MARK_OK = "__SLOTS_OK__";
const MARK_FAIL = "__SLOTS_FAIL__";

const lastLine = (out: string): string => (out.trimEnd().split("\n").at(-1) ?? "").trim();

// sshCapture hands back stdout even when the remote command failed (that is how remote
// --json error payloads arrive), so an `npm install` that fails after printing would
// look successful. Commands whose exit status matters merge stderr into stdout and
// append an explicit marker line.
async function markedRun(
  remote: Remote,
  ssh: SshRunner,
  script: string,
): Promise<{ ok: boolean; output: string; code?: number | undefined }> {
  const marked = `{ ${script}; } 2>&1 && printf '\\n${MARK_OK}\\n' || printf '\\n${MARK_FAIL}:%s\\n' "$?"`;
  const out = await ssh(remote, `sh -c ${posixQuote(marked)}`);
  const lines = out.trimEnd().split("\n");
  const last = (lines.at(-1) ?? "").trim();
  const fail = /^__SLOTS_FAIL__:(\d+)$/.exec(last);
  const ok = last === MARK_OK;
  const output = ok || fail !== null ? lines.slice(0, -1).join("\n") : out;
  return {
    ok,
    output,
    ...(fail === null ? {} : { code: Number(fail[1]) }),
  };
}

// the tail of a failed marked run (marker line already stripped) for error messages
const markedDetail = (out: string): string =>
  out
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-5)
    .join("\n");

/**
 * `slots remote bootstrap <name> <ssh-host> <remote-path>`: prepare a machine that has
 * ssh, Node 24+ and npm but maybe no slots — install @juanmespina/slots there (a
 * --tarball .tgz uploaded with scp, or the npm package; a ~/.local prefix fallback
 * means no sudo), optionally run `slots init` when the project has no slots.yaml,
 * then verify with `slots doctor` and save like `remote add`.
 */
export async function remoteBootstrap(
  name: string,
  spec: RemoteSpec,
  options: {
    home?: string | undefined;
    ssh?: SshRunner | undefined;
    scp?: ScpRunner | undefined;
    /** Local .tgz to upload and install instead of the npm registry package. */
    tarball?: string | undefined;
    /** Run `slots init` on the remote when the project has no slots.yaml. */
    init?: boolean | undefined;
  } = {},
): Promise<Remote & { bin: string; installed: boolean }> {
  checkRemoteArgs(name, spec);
  if (options.tarball !== undefined) {
    let isFile = false;
    try {
      isFile = statSync(options.tarball).isFile();
    } catch {
      // reported below as a usage error
    }
    if (!isFile) {
      throw new SlotsError(`--tarball: file not found: ${options.tarball}`, "usage");
    }
  }
  const ssh = options.ssh ?? sshCapture;
  const remote: Remote = { name, ...spec };
  const marked = (script: string) => markedRun(remote, ssh, script);

  await ssh(remote, "true", { timeout: 20_000 });
  const dirProbe = await ssh(remote, `[ -d ${remoteDir(spec.path)} ] && echo ok || echo no`);
  if (lastLine(dirProbe) !== "ok") {
    throw new SlotsError(`remote '${name}': ${spec.path} is not a directory on ${spec.host}`);
  }
  const tools = await ssh(remote, NODE_PROBE);
  const lines = tools.split("\n").map((line) => line.trim());
  const nodeVersion = lines.find((line) => line.startsWith("node:"))?.slice(5) ?? "";
  if (nodeVersion === "") {
    throw new SlotsError(
      `node is not on the ssh PATH of ${spec.host} — bootstrap needs Node 24 or newer there`,
    );
  }
  const nodeMajor = Number(/^v?(\d+)/.exec(nodeVersion)?.[1]);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 24) {
    throw new SlotsError(`node on ${spec.host} is ${nodeVersion} — slots needs Node 24 or newer`);
  }
  if (!lines.includes("npm:yes")) {
    throw new SlotsError(
      `npm is not on the ssh PATH of ${spec.host} — bootstrap installs slots with npm`,
    );
  }

  // npm install -g as a plain user: a permission failure on the global prefix retries
  // under ~/.local, which the bin probe already searches — no sudo anywhere
  const install = async (what: string): Promise<boolean> => {
    let result = await marked(`npm install -g ${what}`);
    let usedLocalPrefix = false;
    if (!result.ok && /EACCES|EPERM|EROFS|permission denied/i.test(result.output)) {
      usedLocalPrefix = true;
      result = await marked(`npm install -g --prefix "$HOME/.local" ${what}`);
    }
    if (!result.ok) {
      const detail = markedDetail(result.output);
      throw new SlotsError(
        `remote '${name}': installing slots failed (exit ${result.code ?? "?"})` +
          (detail === "" ? "" : `:\n${detail}`),
      );
    }
    return usedLocalPrefix;
  };

  let installed = false;
  let usedLocalPrefix = false;
  let bin =
    options.tarball === undefined
      ? (remote.bin ?? binFromProbeOutput(await ssh(remote, BIN_PROBE)))
      : undefined;
  if (bin === undefined) {
    if (options.tarball === undefined) {
      usedLocalPrefix = await install("@juanmespina/slots");
    } else {
      // Home-relative name: matches scp's default directory and $HOME on both POSIX
      // and Windows Git Bash OpenSSH (where scp writes /tmp to C:\tmp, not Git Bash's /tmp).
      const remoteTmpName = `slots-bootstrap-${process.pid}-${randomBytes(6).toString("hex")}.tgz`;
      const remoteTmpShell = remoteDir(`~/${remoteTmpName}`);
      try {
        await (options.scp ?? scpUpload)(remote, options.tarball, remoteTmpName);
        usedLocalPrefix = await install(remoteTmpShell);
      } finally {
        await ssh(remote, `rm -f ${remoteTmpShell} || true`, { timeout: 20_000 }).catch(
          (error: unknown) => {
            console.warn(
              `remote '${name}': could not remove ${remoteTmpName}: ${(error as Error).message}`,
            );
          },
        );
      }
    }
    installed = true;
    clearRemoteBinCache();
    // prefer the ~/.local copy after a --prefix fallback so a stale /usr/local/bin/slots is not saved
    if (usedLocalPrefix) {
      const localProbe = await ssh(
        remote,
        `sh -c ${posixQuote('[ -x "$HOME/.local/bin/slots" ] && printf \'%s\\n\' "$HOME/.local/bin/slots" || true')}`,
      );
      bin = binFromProbeOutput(localProbe);
    }
    bin ??= await probeRemoteBin({ name, host: spec.host, path: spec.path }, ssh);
  }

  if (options.init === true) {
    const yamlProbe = await ssh(
      remote,
      `[ -f ${remoteDir(`${spec.path}/slots.yaml`)} ] && echo yes || echo no`,
    );
    if (lastLine(yamlProbe) !== "yes") {
      const result = await marked(remoteCommand({ ...spec, bin }, ["init"]));
      if (!result.ok) {
        const detail = markedDetail(result.output);
        throw new SlotsError(
          `remote '${name}': 'slots init' failed (exit ${result.code ?? "?"})` +
            (detail === "" ? "" : `:\n${detail}`),
        );
      }
    }
  }

  // remoteAdd re-runs reachability and `slots doctor --json` with the resolved bin,
  // then saves {host, path, bin} atomically
  const saved = await remoteAdd(name, { ...spec, bin }, { home: options.home ?? homedir(), ssh });
  return { ...saved, installed };
}
