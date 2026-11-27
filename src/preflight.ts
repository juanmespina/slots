import { capture, ProcessError } from "./process.ts";

const MIN_NODE_MAJOR = 24;
const PROBE_TIMEOUT = 10_000;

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
  const checks = await checkPrerequisites();
  for (const status of checks) console.log(`${status.ok ? "ok" : "FAIL"}  ${status.detail}`);
  return checks.every((status) => status.ok);
}
