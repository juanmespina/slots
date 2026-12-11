import { statfs } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Config } from "./config.ts";
import { SlotsError } from "./errors.ts";
import { capture, ProcessError } from "./process.ts";

const MIN_NODE_MAJOR = 24;
// generous: a loaded Docker daemon answers these probes slowly, and a false "not found"
// blocks every command
const PROBE_TIMEOUT = 30_000;

// Resource thresholds for the preflight checks and the headroom doctor reports.
export const DISK_FLOOR_BYTES = 2 * 1024 ** 3; // below this an `up` is refused
export const DISK_WARN_BYTES = 10 * 1024 ** 3; // below this `up` warns
export const MEM_HEADROOM_FRACTION = 0.2; // warn when free daemon RAM drops below 20%

export interface PrerequisiteStatus {
  ok: boolean;
  detail: string;
}

function nodeStatus(): PrerequisiteStatus {
  const major = Number(process.versions.node.split(".")[0]);
  return {
    ok: major >= MIN_NODE_MAJOR,
    detail: `node ${process.version}${major >= MIN_NODE_MAJOR ? "" : ` — slots needs Node >=${MIN_NODE_MAJOR}`}`,
  };
}

async function dockerStatus(): Promise<PrerequisiteStatus> {
  try {
    const server = (
      await capture("docker", ["version", "--format", "{{.Server.Version}}"], {
        timeout: PROBE_TIMEOUT,
      })
    ).trim();
    return { ok: true, detail: `docker ${server}` };
  } catch (error) {
    // a spawn failure is code null; a killed probe (timeout) is code null too, so the
    // timeout flag is what separates "not installed" from "installed but not responding"
    const detail =
      error instanceof ProcessError && error.code === null && !error.timedOut
        ? "docker is not on PATH — install Docker"
        : "docker daemon is not reachable — start Docker Desktop";
    return { ok: false, detail };
  }
}

async function composeStatus(): Promise<PrerequisiteStatus> {
  try {
    const version = (
      await capture("docker", ["compose", "version", "--short"], { timeout: PROBE_TIMEOUT })
    )
      .trim()
      // some builds print a leading v ('v2.29.1')
      .replace(/^v/i, "");
    const major = Number.parseInt(version, 10);
    return {
      ok: Number.isFinite(major) && major >= 2,
      detail: `docker compose ${version}${Number.isFinite(major) && major >= 2 ? "" : " — v2 or later required"}`,
    };
  } catch {
    return { ok: false, detail: "docker compose v2 not found — install the Docker Compose plugin" };
  }
}

async function gitStatus(): Promise<PrerequisiteStatus> {
  try {
    const version = (await capture("git", ["--version"], { timeout: PROBE_TIMEOUT })).trim();
    return { ok: true, detail: version };
  } catch {
    return { ok: false, detail: "git is not on PATH — install Git" };
  }
}

export async function checkPrerequisites(): Promise<PrerequisiteStatus[]> {
  return Promise.all([dockerStatus(), composeStatus(), gitStatus()]).then((checks) => [
    nodeStatus(),
    ...checks,
  ]);
}

/** Fails fast with a readable message when a prerequisite is missing. */
export async function ensurePrerequisites(): Promise<void> {
  const failed = (await checkPrerequisites()).filter((status) => !status.ok);
  if (failed.length > 0) {
    throw new Error(failed.map((status) => status.detail).join("; "));
  }
}

/** Prints the status of every prerequisite; returns true when all are met. */
export async function doctor(): Promise<boolean> {
  const report = await collectDoctor();
  for (const status of report.checks) {
    console.log(`${status.ok ? "ok" : "FAIL"}  ${status.detail}`);
  }
  if (report.memory) {
    console.log(
      `info  daemon memory: ${formatBytes(report.memory.totalBytes)}` +
        ` (${formatBytes(report.memory.freeBytes)} free of live usage)`,
    );
  }
  if (report.disk) {
    console.log(`info  free disk on ${report.disk.dir}: ${formatBytes(report.disk.freeBytes)}`);
  }
  return report.checks.every((status) => status.ok);
}

export interface DoctorReport {
  checks: PrerequisiteStatus[];
  memory?: { totalBytes: number; usedBytes: number; freeBytes: number } | undefined;
  disk?: { dir: string; freeBytes: number } | undefined;
}

/** The checks `doctor` prints, plus live RAM headroom and free disk when Docker answers. */
export async function collectDoctor(): Promise<DoctorReport> {
  const checks = await checkPrerequisites();
  const report: DoctorReport = { checks };
  if (checks.every((status) => status.ok)) {
    const totalBytes = await daemonMemoryBytes().catch(() => undefined);
    if (totalBytes !== undefined) {
      const usedBytes = await allContainersMemoryBytes().catch(() => undefined);
      report.memory = {
        totalBytes,
        usedBytes: usedBytes ?? 0,
        freeBytes: Math.max(0, totalBytes - (usedBytes ?? 0)),
      };
    }
    const dir = path.join(homedir(), ".slots");
    const freeBytes = await freeDiskBytes(dir).catch(() => undefined);
    if (freeBytes !== undefined) report.disk = { dir, freeBytes };
  }
  return report;
}

/** "1.5 GiB"-style formatting for diagnostics, never printed inside --json payloads. */
export function formatBytes(bytes: number): string {
  const units: [number, string][] = [
    [1024 ** 4, "TiB"],
    [1024 ** 3, "GiB"],
    [1024 ** 2, "MiB"],
    [1024, "KiB"],
  ];
  for (const [size, unit] of units) {
    if (bytes >= size) return `${(bytes / size).toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

/** A slots.yaml memory value ("512m", "2g") in bytes; Docker uses binary units. */
export function parseMemoryBytes(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)([kmgt]?)b?$/i.exec(value.trim());
  if (!match) return null;
  const multiplier = { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[
    (match[2] ?? "").toLowerCase() as "" | "k" | "m" | "g" | "t"
  ];
  return Math.round(Number(match[1]) * multiplier);
}

// `docker stats` prints "12.3MiB / 1.9GiB": binary units with an i, decimal without.
export function parseDockerSize(text: string): number | null {
  const match = /([\d.]+)\s*(B|[KMGT]i?B)/i.exec(text.trim());
  if (!match) return null;
  const binary = match[2]!.includes("i") || match[2] === "B";
  const base = binary ? 1024 : 1000;
  const power = { b: 0, k: 1, m: 2, g: 3, t: 4 }[
    match[2]![0]!.toLowerCase() as "b" | "k" | "m" | "g" | "t"
  ];
  return Math.round(Number(match[1]) * base ** power);
}

/** The daemon's total RAM from `docker info`, or undefined when Docker cannot say. */
export async function daemonMemoryBytes(): Promise<number | undefined> {
  const out = await capture("docker", ["info", "--format", "{{.MemTotal}}"], {
    timeout: PROBE_TIMEOUT,
  });
  const bytes = Number(out.trim());
  return Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

/** Free bytes of the filesystem that holds `dir`. */
export async function freeDiskBytes(dir: string): Promise<number | undefined> {
  try {
    const stats = await statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return undefined;
  }
}

// the memory `docker stats --no-stream` reports for the containers named by `ids`
async function containersMemoryBytes(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const out = await capture("docker", ["stats", "--no-stream", "--format", "{{json .}}", ...ids]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const row = JSON.parse(line) as { MemUsage?: string };
      return parseDockerSize(row.MemUsage?.split("/")[0] ?? "") ?? 0;
    })
    .reduce((sum, bytes) => sum + bytes, 0);
}

/** Live RAM of a slot's running containers, summed from `docker stats`. */
export async function slotMemoryBytes(project: string): Promise<number> {
  const out = await capture("docker", [
    "ps",
    "-q",
    "--filter",
    `label=com.docker.compose.project=${project}`,
  ]);
  return containersMemoryBytes(out.split("\n").filter(Boolean));
}

// every container on the daemon, for the doctor headroom line
async function allContainersMemoryBytes(): Promise<number> {
  const out = await capture("docker", ["ps", "-q"]);
  return containersMemoryBytes(out.split("\n").filter(Boolean));
}

export interface ResourceInput {
  /** Largest single declared memory limit (slots.yaml `memory`/`services.*.memory`). */
  declaredLimitBytes?: number | undefined;
  daemonMemBytes?: number | undefined;
  liveUsedBytes?: number | undefined;
  freeDiskBytes?: number | undefined;
}

export interface ResourceVerdict {
  blockers: string[];
  warnings: string[];
}

/**
 * The hard rules an `up` applies to host resources, kept pure for tests: only a real
 * impossibility blocks — free disk under DISK_FLOOR_BYTES, or a declared memory limit
 * larger than the daemon's RAM. Tightness warns.
 */
export function evaluateResources(input: ResourceInput): ResourceVerdict {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const { freeDiskBytes, daemonMemBytes, declaredLimitBytes, liveUsedBytes } = input;
  if (freeDiskBytes !== undefined) {
    if (freeDiskBytes < DISK_FLOOR_BYTES) {
      blockers.push(
        `free disk is ${formatBytes(freeDiskBytes)}, below the ${formatBytes(DISK_FLOOR_BYTES)} floor`,
      );
    } else if (freeDiskBytes < DISK_WARN_BYTES) {
      warnings.push(`free disk is low: ${formatBytes(freeDiskBytes)}`);
    }
  }
  if (declaredLimitBytes !== undefined && daemonMemBytes !== undefined) {
    if (declaredLimitBytes > daemonMemBytes) {
      blockers.push(
        `a declared memory limit (${formatBytes(declaredLimitBytes)}) exceeds the daemon's RAM (${formatBytes(daemonMemBytes)})`,
      );
    }
  }
  if (daemonMemBytes !== undefined && liveUsedBytes !== undefined && daemonMemBytes > 0) {
    const free = daemonMemBytes - liveUsedBytes;
    if (free / daemonMemBytes < MEM_HEADROOM_FRACTION) {
      warnings.push(
        `docker RAM headroom is tight: ${formatBytes(free)} free of ${formatBytes(daemonMemBytes)}`,
      );
    }
  }
  return { blockers, warnings };
}

/**
 * Largest effective memory limit (in bytes) among `services`, with per-service
 * `services.<name>.memory` overriding the default `config.memory` just as toSlotCompose does.
 */
export function effectiveMemoryLimitBytes(
  config: {
    memory?: string | undefined;
    services: Record<string, { memory?: string | undefined }>;
  },
  services: Iterable<string>,
): number | undefined {
  let max: number | undefined;
  for (const name of services) {
    const raw = config.services[name]?.memory ?? config.memory;
    if (raw === undefined) continue;
    const bytes = parseMemoryBytes(raw);
    if (bytes !== null && (max === undefined || bytes > max)) max = bytes;
  }
  return max;
}

/**
 * The resource check `up` runs before cloning: blockers stop the up as a safety error,
 * unless `force`; warnings are printed either way. Docker probes that fail are ignored —
 * the check only refuses on numbers it actually got.
 */
export async function assertResources(
  config: Config,
  force: boolean,
  activeServices: Iterable<string>,
): Promise<ResourceVerdict> {
  const [daemonMemBytes, freeDisk, liveUsedBytes] = await Promise.all([
    daemonMemoryBytes().catch(() => undefined),
    freeDiskBytes(config.slotsDir),
    allContainersMemoryBytes().catch(() => undefined),
  ]);
  const verdict = evaluateResources({
    declaredLimitBytes: effectiveMemoryLimitBytes(config, activeServices),
    daemonMemBytes,
    liveUsedBytes,
    freeDiskBytes: freeDisk,
  });
  for (const warning of verdict.warnings) console.warn(`resources: ${warning}`);
  if (verdict.blockers.length > 0) {
    const message = `resources: ${verdict.blockers.join("; ")}`;
    if (!force) throw new SlotsError(`${message} (use --force to run anyway)`, "safety");
    console.warn(`${message}; continuing because --force was given`);
  }
  return verdict;
}
