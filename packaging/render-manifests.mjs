// Renders the Homebrew and Scoop manifests for a release: fills __VERSION__ and
// __SHA256__ in the checked-in templates and fails when a placeholder survives.
// Usage: node packaging/render-manifests.mjs --version 0.2.0 --sums SHA256SUMS [--out dir]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = {};
for (let i = 2; i < process.argv.length; i += 2) {
  if (process.argv[i]?.startsWith("--")) args[process.argv[i].slice(2)] = process.argv[i + 1];
}
const { version, sums, out = "manifests" } = args;
if (!version || !sums) {
  console.error("usage: render-manifests.mjs --version <version> --sums <SHA256SUMS> [--out dir]");
  process.exit(1);
}

const tgz = `slots-${version}.tgz`;
const line = readFileSync(sums, "utf8")
  .split("\n")
  .find((l) => l.trimEnd().endsWith(tgz));
const sha256 = line?.trim().split(/\s+/)[0];
if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
  console.error(`no sha256 for ${tgz} in ${sums}`);
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
mkdirSync(out, { recursive: true });
for (const [template, target] of [
  ["homebrew/slots.rb", "slots.rb"],
  ["scoop/slots.json", "slots.json"],
]) {
  const rendered = readFileSync(path.join(here, template), "utf8")
    .replaceAll("__VERSION__", version)
    .replaceAll("__SHA256__", sha256);
  if (rendered.includes("__")) {
    console.error(`a placeholder survived in ${template}`);
    process.exit(1);
  }
  writeFileSync(path.join(out, target), rendered);
}
console.log(`wrote ${out}/slots.rb and ${out}/slots.json for v${version}`);
