# Project Audit: `slots`

**Date:** 2026-11-27  
**Branch:** `fix/trial-issues-2` (5 commits ahead of `origin/fix/trial-issues-2`)

**Status:** all findings addressed on `fix/trial-issues-2` (`0b64767`..`31e18db`), verified by 281 unit tests and 31 e2e tests on Windows with Docker. Two items keep a note instead of a fix: T6 (e2e `it()` coupling — works today, refactor only if it flakes) and T7 (coverage added where fixes touched, not wholesale).

## Executive Summary

Static checks pass cleanly (`oxlint --deny-warnings`: 0 warnings, 0 errors; `oxfmt --check`: all 40 files formatted; `tsc --noEmit`: 0 errors). The core design is clean and well-documented in [decision-log.md](decision-log.md), with strong pure-function separation in [src/compose.ts](../src/compose.ts) and [src/env.ts](../src/env.ts).

The audit found **5 High**, **20 Medium**, and **31 Low** severity issues across architecture, security, correctness, code quality, tests, CI/release, packaging, and performance.

The **5 High-severity findings** are:

1. **Partial-failure state corruption in `upUnlocked`** ([src/commands.ts](../src/commands.ts#L354-L378)): deletes switched clones before all repos are validated and writes `slot.json` before port checks and branch checkouts succeed.
2. **Non-English Git locale crash in `cloneRepo`** ([src/repos.ts](../src/repos.ts#L88-L98)): matches English-only error text (`couldn't find remote ref`) to ignore missing remote branches.
3. **Unit tests require a live Linux Docker daemon** ([test/commands.test.ts](../test/commands.test.ts#L65-L141), [test/cli.test.ts](../test/cli.test.ts#L50-L115)): runs real `busybox` containers and Docker CLI calls inside `pnpm test`, blocking pre-commit hooks and failing when Docker is stopped.
4. **CI `check` job runs Docker-dependent `pnpm test` on macOS and Windows** ([.github/workflows/ci.yml](../.github/workflows/ci.yml#L16-L36)): GitHub-hosted macOS and Windows runners do not run Linux Docker containers by default.
5. **Broken Homebrew formula URL** ([packaging/homebrew/slots.rb](../packaging/homebrew/slots.rb#L4-L5)): interpolates `#{version}` in `url` one line before `version "0.1.0"` is defined, producing `.../v/slots-.tgz`.

> [!NOTE]
> `pnpm test` was run inside the local sandbox, where 203 passed, 2 were skipped, and 69 failed due to sandbox restrictions on Windows (`EPERM` on directory junction creation, local `git push` in `%TEMP%`, and no Docker daemon access). Unit test pass status outside the sandbox was not verified in this session. `git fetch origin` was not run because the sandbox has no network access.

---

## 1. Architecture

### [High] A1. Partial-failure state mutation order in `upUnlocked` _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L354-L378) | **Confidence:** High
- **Problem:**
  1. When switching multiple repos from clone to worktree, `removeClone(dir)` (line 371) runs inside the same loop that checks the next repo for uncommitted/unpushed work. If repo 2 fails validation, repo 1's clone is already deleted while `slot.json` still lists it as a clone.
  2. `slot.json` is written at line 378 _before_ `copyEnvFiles`, `toSlotCompose`, `assertPortsFree`, and `checkoutBranch`. If any of those fail on an existing slot (for example, an occupied port), `slot.json` records the new branch even though the clone never switched.
- **Fix:** Validate all switching repos before calling `removeClone` on any of them; run compose/port validation before destructive edits where possible; write `slot.json` after clones and branch checkouts succeed.

### [Medium] A2. God module in `src/commands.ts` (1,232 lines) _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L1-L1232) | **Confidence:** High
- **Problem:** Holds over half of `src/` and mixes 8 distinct concerns: `slot.json` persistence, PID lockfiles, TCP/UDP port probing, Docker Compose CLI wrappers, `watch` process-tree management, folder-to-slot lookup, worktree validation, and all 8 CLI commands. `upUnlocked` alone is 175 lines ([src/commands.ts](../src/commands.ts#L313-L487)).
- **Options:**

| Option                                                                         | Speed to ship   | Runtime cost | Correctness risk                 | Code cleanliness                         |
| ------------------------------------------------------------------------------ | --------------- | ------------ | -------------------------------- | ---------------------------------------- |
| Keep single file, only extract small helpers                                   | Fastest         | None         | Low                              | Still mixes 8 domains in 1,200+ lines    |
| Split into 4 cohesive modules (`lock.ts`, `state.ts`, `docker.ts`, `ports.ts`) | Fast (half-day) | None         | Low (pure move + existing tests) | High; each module has one clear boundary |
| Full command-per-file refactor (`commands/up.ts`, etc.)                        | Medium          | None         | Low                              | Over-fragmented for a small CLI          |

**Recommendation:** Split into `lock.ts`, `state.ts`, `docker.ts`, and `ports.ts`, keeping `commands.ts` as thin command orchestration.

### [Low] A3. `toSlotCompose` vs `findSharedResources` external-network mismatch _(fixed)_

- **Location:** [src/compose.ts](../src/compose.ts#L283-L300), [src/compose.ts](../src/compose.ts#L466-L477) | **Confidence:** High
- **Problem:** `findSharedResources` rejects both external volumes and external networks, while `stripSharedNames` inside `toSlotCompose` throws for external volumes (lines 291–295) but silently skips external networks (line 296).
- **Fix:** Throw `ComposeError` for external networks in `stripSharedNames` as well so `toSlotCompose` enforces the same rule.

---

## 2. Security & Safety

_(Note: Accepted limits documented in [decision-log.md](decision-log.md#L3-L5) and [README.md](../README.md#L10-L16) — "mistakes, not malice", trusted `slots.yaml`, and the symlink check-to-use window while containers run — are not re-flagged below.)_

### [Medium] S1. `shellQuote` on Windows (`cmd.exe`) is unsafe for trailing `\`, `%VAR%`, and newlines _(fixed)_

- **Location:** [src/process.ts](../src/process.ts#L105-L108) | **Confidence:** High
- **Problem:** Double-quoting alone in `cmd.exe` does not stop `%VAR%` environment variable expansion, `\r`/`\n` command splitting, or a trailing backslash (`"C:\dir\"`) escaping the closing quote in Windows argument parsing. `{dir:repo}` can come from `--worktree <repo>=<path>`.
- **Fix:** Reject `\r`/`\n` in `shellQuote`, strip or double trailing backslashes before the closing quote, and document `%` in paths as unsupported under `cmd.exe`.

### [Medium] S2. `.git` read-only mount check is case-sensitive on Windows _(fixed)_

- **Location:** [src/compose.ts](../src/compose.ts#L153-L157) | **Confidence:** High
- **Problem:** `relativeInside` preserves original path casing, so `inside?.[0] === ".git"` misses `C:\repo\.GIT` or `C:\repo\.Git\hooks` on Windows, leaving the mount writable instead of read-only.
- **Fix:** Compare case-insensitively when `flavorOf(repo.slotPath) === path.win32`.

### [Medium] S3. `stopWatch` does not validate PID is positive + stale `watch.pid` on `Ctrl+C` _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L928-L965) | **Confidence:** High
- **Problem:**
  1. `stopWatch` checks `if (pid && isProcessAlive(pid))` without checking `Number.isInteger(pid) && pid > 0`. On Linux/macOS, `process.kill(-1, "SIGTERM")` signals every process owned by the current user.
  2. `watch` has no `SIGINT` handler, so pressing `Ctrl+C` exits before `finally` removes `watch.pid`. A later `slots down` can force-kill an unrelated process if the operating system reused that process ID.
- **Fix:** Require `Number.isInteger(pid) && pid > 0 && pid !== process.pid`, and add a `SIGINT`/`SIGTERM` handler in `watch` that removes `watch.pid` and forwards termination to the child.

### [Medium] S4. `withSlotLock` race on newly created empty lock file + unconditional unlink _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L173-L193) | **Confidence:** High
- **Problem:**
  1. Between `open(file, "wx")` (line 175) and `handle.writeFile(pid)` (line 176), the lock file is 0 bytes. A concurrent command reads `""`, treats it as stale, deletes it, and enters the critical section at the same time.
  2. `finally` (line 192) deletes `file` without checking `lockOwner(file) === process.pid`, so a displaced process can delete the active owner's lock.
- **Fix:** Write the PID to a temp file and `link` it to `<slot>.lock` atomically (so the file is never empty when visible), and only remove the lock in `finally` if `lockOwner(file) === process.pid`.

### [Medium] S5. `setEnvFile` resets `.env` file permissions to default umask on Linux/macOS _(fixed)_

- **Location:** [src/env.ts](../src/env.ts#L169-L172) | **Confidence:** High
- **Problem:** `writeFile(temporary, content, { flag: "wx" })` sets no `mode`. With a typical `0022` umask, a `0600` `.env` file containing secrets becomes `0644` (readable by other local users) after `rename`.
- **Fix:** Pass `mode: 0o600` (or preserve the existing file's mode when stricter).

### [Low] S6. `warnShiftedPorts` reads env files without calling `assertNoSymlinks` _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L299-L302) | **Confidence:** High
- **Problem:** Calls `readFileSync` directly, relying on the caller having run `copyEnvFiles` first instead of enforcing the symlink check itself.
- **Fix:** Call `assertNoSymlinks(repoDirs[repo.name], target)` before reading.

### [Low] S7. `relativeInside` fails when `parent` is POSIX root `/` _(fixed)_

- **Location:** [src/compose.ts](../src/compose.ts#L56-L72), [src/compose.ts](../src/compose.ts#L163) | **Confidence:** High
- **Problem:** `parentKey + flavor.sep` becomes `"//"`, so `relativeInside("/", "/home/user/repo")` returns `null` and skips the read-only `.git` overlay if a service bind-mounts `/`.
- **Fix:** Use `const prefix = parentKey.endsWith(flavor.sep) ? parentKey : parentKey + flavor.sep`.

---

## 3. Correctness & Edge Cases

### [High] C1. `cloneRepo` uses an English-only regex to ignore missing remote refs _(fixed)_

- **Location:** [src/repos.ts](../src/repos.ts#L88-L98) | **Confidence:** High
- **Problem:** `!/couldn't find remote ref/.test(error.message)` breaks on any system with a non-English Git locale (`LANG`/`LC_ALL`), crashing `slots up` whenever cloning a new branch not yet on `origin`.
- **Fix:** Check `await refExists(source, ref)` before calling `git fetch`, and set `LC_ALL: "C"` in `hostGit`.

### [Medium] C2. `assertNoSymlinks` and `insideRepo` reject legitimate names starting with `..` _(fixed)_

- **Location:** [src/safefs.ts](../src/safefs.ts#L15), [src/env.ts](../src/env.ts#L50) | **Confidence:** High
- **Problem:** Both check `relative.startsWith("..")` instead of `relative === ".." || relative.startsWith(\`..\${path.sep}\`)`, falsely rejecting files like `..env` inside a repo (`isInside` in [src/commands.ts](../src/commands.ts#L1102) already does this correctly).
- **Fix:** Use `relative === ".." || relative.startsWith(\`..\${path.sep}\`)` in both functions.

### [Medium] C3. `composeStatus` fails if `docker compose version --short` outputs a leading `v` _(fixed)_

- **Location:** [src/preflight.ts](../src/preflight.ts#L38-L47) | **Confidence:** High
- **Problem:** `Number.parseInt("v2.29.1", 10)` returns `NaN`, rejecting valid Compose v2 builds that include a `v` prefix.
- **Fix:** Strip leading `v` before parsing: `version.replace(/^v/i, "")`.

### [Medium] C4. `seedVolumes` omits the `com.docker.compose.volume` label _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L530-L536) | **Confidence:** High
- **Problem:** `docker volume create` only adds `com.docker.compose.project=${project}` and omits `com.docker.compose.volume=${name}`, which Docker Compose v2 expects on project-managed volumes.
- **Fix:** Add `--label com.docker.compose.volume=${name}`.

### [Medium] C5. `checkoutBranch` fails when reusing an existing clone with a new branch or commit in `source` _(fixed)_

- **Location:** [src/repos.ts](../src/repos.ts#L121-L141) | **Confidence:** High
- **Problem:** `mainBranchHead(source, branch)` returns a commit hash from the main checkout that may not exist in an older clone's object database, causing `git checkout -b <branch> --no-track <sha>` to fail with `fatal: invalid reference`.
- **Fix:** Check `git cat-file -e <sha>^{commit}` in `dir` and fetch from `source` if missing.

### [Medium] C6. `down` skips dirty/unpushed checks for repos removed from `slots.yaml` and crashes on corrupt `.git` _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L733-L751), [src/commands.ts](../src/commands.ts#L851) | **Confidence:** High
- **Problem:** `blockers` only inspects `config.repos`, so a clone for a repo later removed from `slots.yaml` is deleted without checking for uncommitted/unpushed work. Also, an empty or corrupt `.git` folder causes `isDirty` to throw an uncaught `ProcessError`.
- **Fix:** Also scan subdirectories of the slot folder (or keys in `state.repos`), and verify `rev-parse --git-dir` before calling `isDirty`/`unpushedCommits`.

### [Low] C7–C23. Additional Edge Cases _(fixed)_

| #   | Location                                          | Confidence | Issue                                                                                                        | Suggested Fix                                                                        |
| --- | ------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| C7  | [src/compose.ts](../src/compose.ts#L165-L185)     | High       | `readOnlyGitMounts` appends a duplicate mount if the service already mounts `<target>/.git`                  | Skip overlay if `service.volumes` already targets that path                          |
| C8  | [src/commands.ts](../src/commands.ts#L441-L444)   | High       | `up` skips `assertPortsFree` if _any_ container is running (e.g. partial-stack `up 1 db` then `up 1 web`)    | Exclude only `running`/`paused` services (like `startUnlocked:995-1000`)             |
| C9  | [src/commands.ts](../src/commands.ts#L834-L841)   | High       | `down` throws `ENOENT` when `hooks.onDown` is set and the slot folder does not exist                         | Skip `onDown` hooks when `!existsSync(slotPaths.root)`                               |
| C10 | [src/commands.ts](../src/commands.ts#L1089-L1090) | High       | `ls` crashes on a corrupt `compose.json` instead of reporting that slot and continuing                       | Use `readSlotModel` inside `try/catch`                                               |
| C11 | [src/commands.ts](../src/commands.ts#L1041-L1047) | High       | `push` prints a misleading "detached HEAD" warning when a clone folder is missing                            | Check `existsSync(dir)` before `readHeadBranch(dir)`                                 |
| C12 | [src/commands.ts](../src/commands.ts#L1023-L1028) | High       | `branchLabel` reports corrupt `.git` repos as `(detached)` instead of `unknown`                              | Distinguish detached HEAD (`rev-parse --verify HEAD`) from corrupt repo              |
| C13 | [src/compose.ts](../src/compose.ts#L227-L236)     | Medium     | Ephemeral port `"0"` is shifted into `"100"`, `"200"`, etc., and flagged as colliding at slot 0              | Treat published port `"0"` as ephemeral (skip shift/collision)                       |
| C14 | [src/commands.ts](../src/commands.ts#L637-L691)   | Medium     | `bindError` probes only `0.0.0.0`, missing IPv6-only (`[::1]`/`[::]`) listeners on Windows/macOS             | Probe `::` as well when IPv6 is available, or document limit                         |
| C15 | [src/repos.ts](../src/repos.ts#L62-L66)           | High       | `cloneRepo` fails on empty Git repos (unborn `HEAD`)                                                         | Guard `read-tree`/`checkout` with `refExists(partial, "HEAD")`                       |
| C16 | [src/repos.ts](../src/repos.ts#L156-L159)         | High       | `unpushedCommits` misses commits made on a detached `HEAD`                                                   | Include `HEAD` in `git log --branches HEAD --not --remotes` when `HEAD` exists       |
| C17 | [src/cli.ts](../src/cli.ts#L62-L74)               | High       | Stray positional args on `ls`/`doctor` and unused flags (e.g. `up 1 --force`) are silently ignored           | Reject unexpected positional args and per-command invalid flags                      |
| C18 | [src/preflight.ts](../src/preflight.ts#L53-L55)   | High       | `doctor`/`ensurePrerequisites` never check for `git` despite `README.md:22` requiring it                     | Add `git --version` check to `checkPrerequisites()`                                  |
| C19 | [src/config.ts](../src/config.ts#L45-L56)         | High       | Typos in `slots.yaml` `services:` keys are silently ignored                                                  | Validate `config.services` keys against `model.services` in `upUnlocked`             |
| C20 | [src/env.ts](../src/env.ts#L122-L172)             | High       | `"./.env"` processed twice; `export KEY=` appended instead of replaced; `.tmp` left behind if `rename` fails | Normalize path vs `.env`; match optional `export `; unlink temp file on rename error |
| C21 | [src/config.ts](../src/config.ts#L122-L127)       | High       | All `readFileSync` errors (including `EACCES`/`EISDIR`) reported as `"config file not found"`                | Check `error.code === "ENOENT"` and show real message otherwise                      |
| C22 | [src/compose.ts](../src/compose.ts#L209)          | Medium     | `addRepoEnvironment` drops array-form `service.environment` if passed directly                               | Support array-form entries or assert object form                                     |
| C23 | [src/compose.ts](../src/compose.ts#L406-L409)     | High       | `clonePaths` uses `repos.find` instead of deepest-prefix match (unlike `findRepo`)                           | Pick the repo with the longest matching `slotPath`                                   |

---

## 4. Code Quality & Tooling

### [Medium] Q1. `pnpm build` does not clean `dist/` before compiling _(fixed)_

- **Location:** [package.json](../package.json#L15), [tsconfig.build.json](../tsconfig.build.json#L3) | **Confidence:** High
- **Problem:** Renamed or deleted files in `src/` leave stale `.js`/`.js.map` artifacts in `dist/` that get packaged into `pnpm pack`.
- **Fix:** Remove `dist/` before running `tsc -p tsconfig.build.json`.

### [Medium] Q2. `.gitignore` is missing `.claude/`, `*.tgz`, and `SHA256SUMS` _(fixed)_

- **Location:** [.gitignore](../.gitignore#L1-L4) | **Confidence:** High
- **Problem:** Local `.claude/` files and release tarballs/checksums generated locally are untracked and easy to commit by mistake.
- **Fix:** Add `.claude/`, `*.tgz`, and `SHA256SUMS` to `.gitignore`.

### [Medium] Q3. `.trash/` holds 7 full worktree copies with `node_modules` inside OneDrive _(fixed)_

- **Location:** `.trash/` | **Confidence:** High
- **Problem:** Causes heavy disk usage and OneDrive sync contention (which [test/repos.test.ts](../test/repos.test.ts#L23) notes already slows git tests down).
- **Fix:** Clear `.trash/` periodically.

### [Low] Q4–Q12. Minor Code Quality & Config Cleanups _(fixed)_

- **Dead block & stale comment in `warnUnhealthy`** ([src/commands.ts](../src/commands.ts#L596-L624), Confidence: High): remove leftover bare `{ ... }` block and update comment.
- **Misplaced comment & duplicated memory regex** ([src/config.ts](../src/config.ts#L28-L33), [src/config.ts](../src/config.ts#L50-L53), Confidence: High): extract shared `memoryLimit` Zod schema and fix comment.
- **Misleading error text for `pid: host` / `ipc: host`** ([src/compose.ts](../src/compose.ts#L450-L454), Confidence: High): says `(ports cannot be shifted)` even for `pid`/`ipc`.
- **Unpinned `busybox:1.37` tag in `seedVolumes`** ([src/commands.ts](../src/commands.ts#L544), Confidence: High): pin by digest or make configurable.
- **`stream` accepts `timeout` without setting `ProcessError.timedOut`** ([src/process.ts](../src/process.ts#L52-L88), Confidence: High).
- **Repeated `as string` / `as ComposeModel` casts** ([src/commands.ts](../src/commands.ts#L126), [src/commands.ts](../src/commands.ts#L300), [src/commands.ts](../src/commands.ts#L1090), Confidence: High): add a `repoDir()` helper and validate `model.services` in `readSlotModel`.
- **Dangling `.js.map` files in tarball** ([tsconfig.build.json](../tsconfig.build.json#L3), [package.json](../package.json#L10-L12), Confidence: High): `sourceMap: true` references `../src/`, which is excluded from `files`.
- **Missing `repository` / `homepage` / `bugs` in `package.json`** ([package.json](../package.json#L1-L38), Confidence: High).
- **Empty `.oxfmtrc.json` and minor `README.md` drift** ([.oxfmtrc.json](../.oxfmtrc.json#L1), [README.md](../README.md#L108-L119), [README.md](../README.md#L200), Confidence: High): blank line at line 116 splits the Commands table, `slots doctor` is undocumented, and line 200 says CI only runs on Ubuntu.

---

## 5. Tests, CI & Packaging

### [High] T1. Unit tests (`pnpm test`) require a live Docker daemon and spin up real containers _(fixed)_

- **Location:** [test/commands.test.ts](../test/commands.test.ts#L65-L141), [test/commands.test.ts](../test/commands.test.ts#L286-L349), [test/cli.test.ts](../test/cli.test.ts#L50-L115) | **Confidence:** High
- **Problem:** `commands.test.ts` runs real `busybox` containers and inspects hardcoded container name `unit-slot1-app-1`, and `cli.test.ts` triggers `ensurePrerequisites()` before argument validation. This breaks local pre-commit hooks ([.pre-commit-config.yaml](../.pre-commit-config.yaml#L19-L23)) whenever Docker Desktop is not running.
- **Options:**

| Option                                                                                                                                | Speed to ship | Runtime cost                                    | Correctness risk                          | Code cleanliness                 |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------- | ----------------------------------------- | -------------------------------- |
| Skip Docker tests in `pnpm test` when Docker is absent                                                                                | Fastest       | Same when Docker runs                           | Medium (silently skips regressions in CI) | Low                              |
| Move real-container tests to `e2e.test.ts`, mock `process.ts` in `commands.test.ts`, validate CLI args before `ensurePrerequisites()` | Fast          | Cuts unit test time & removes Docker dependency | Low (e2e still exercises real Docker)     | High (matches `context.test.ts`) |

**Recommendation:** Move the real-container tests to `e2e.test.ts`, mock Docker calls in `commands.test.ts`, and run CLI argument validation before `ensurePrerequisites()`.

### [High] T2. CI `check` job runs Docker-dependent `pnpm test` on `macos-latest` and `windows-latest` _(fixed)_

- **Location:** [.github/workflows/ci.yml](../.github/workflows/ci.yml#L16-L36) | **Confidence:** High
- **Problem:** GitHub-hosted macOS and Windows runners do not run Linux Docker containers by default, so the 3-OS matrix fails until T1 is fixed.

### [High] T3. Homebrew formula interpolates `#{version}` before `version` is defined _(fixed)_

- **Location:** [packaging/homebrew/slots.rb](../packaging/homebrew/slots.rb#L4-L5) | **Confidence:** High
- **Problem:** Line 4 evaluates `#{version}` while `version` is still `nil`, generating `.../v/slots-.tgz`.
- **Fix:** Inline `0.1.0` directly in `url` and remove the redundant `version` line.

### [Medium] T4. `cli.test.ts` assertion does not prove repeated `--worktree` parsing _(fixed)_

- **Location:** [test/cli.test.ts](../test/cli.test.ts#L81-L86) | **Confidence:** High
- **Problem:** `up 1 --worktree api=x --worktree api=y` fails on the first path (`folder not found`) before checking the second, so the test passes even if `multiple: true` is removed from `parseArgs`.
- **Fix:** Use a real temporary checkout for the first path and assert `repo 'api' is given more than once`.

### [Medium] T5. Hardcoded `"main"` project name in `e2e.test.ts` volume seeding test _(fixed)_

- **Location:** [test/e2e.test.ts](../test/e2e.test.ts#L555-L587) | **Confidence:** High
- **Problem:** Uses `-p main` and runs `docker compose -p main ... down -v` in `afterEach`, which can collide with and wipe a developer's own `main` Compose project.
- **Fix:** Use `${id}-main`.

### [Medium] T6. Sequential state coupling across `it()` blocks in `e2e.test.ts` _(deferred — refactor only if it flakes)_

- **Location:** [test/e2e.test.ts](../test/e2e.test.ts#L242-L510), [test/e2e.test.ts](../test/e2e.test.ts#L716-L788) | **Confidence:** High
- **Problem:** Tests mutate shared slots across separate `it()` blocks, breaking `it.only` and causing cascading failures.
- **Fix:** Group dependent steps or use `describe.sequential` with explicit suite setup.

### [Medium] T7. Key test coverage gaps _(done where fixes touched)_

- **Location:** `test/` vs `src/` | **Confidence:** High
- **Untested paths:** `stopWatch` (`watch.pid` cleanup on Windows/POSIX), `watch` (`--no-up`, `BAKE_ENTITLEMENTS_OFF`, `created.length === 0`), `seedVolumes` error/warning branches, `hooks.onUp`, `hooks.onDown` with `--force`, `push` on cloned repos, `cli.ts` (`--help`, `doctor` exit codes, `context` dispatch), `build.additional_contexts`, IPv6 `::` port collisions and `[::1]:port` env warnings, `config.ts` bounds (`maxSlots`, `portStep`, invalid `services.<name>.memory`), `stream()` output/truncation/error paths, and `preflight.ts` Node `< 24` branch.

### [Medium] T8. CI `check` job never runs `pnpm build` _(fixed)_

- **Location:** [.github/workflows/ci.yml](../.github/workflows/ci.yml#L33-L36), [.pre-commit-config.yaml](../.pre-commit-config.yaml#L1-L23) | **Confidence:** High
- **Problem:** Only `tsc --noEmit` runs in `check`, not `tsc -p tsconfig.build.json`. Emit errors only show up during `e2e` or release.
- **Fix:** Add `pnpm build` to the `check` job.

### [Medium] T9. Release workflow never smoke-tests the packed tarball _(fixed)_

- **Location:** [.github/workflows/release.yml](../.github/workflows/release.yml#L30-L42) | **Confidence:** High
- **Problem:** Publishes `slots-*.tgz` without verifying that extracting it, running `npm install --omit=dev --ignore-scripts`, and executing `dist/cli.js --help` works.
- **Fix:** Add a tarball install + `--help` smoke test before `gh release create`.

### [Medium] T10. Homebrew and Scoop install unpinned runtime dependencies _(fixed)_

- **Location:** [packaging/homebrew/slots.rb](../packaging/homebrew/slots.rb#L12), [packaging/scoop/slots.json](../packaging/scoop/slots.json#L12), [package.json](../package.json#L23-L26) | **Confidence:** High
- **Problem:** `yaml` (`^2.9.1`) and `zod` (`^4.6.7`) resolve live from npm on every user install with no lockfile, making installs non-reproducible.
- **Fix:** Pin exact versions in `package.json` (and consider bundling or shipping `npm-shrinkwrap.json`).

### [Low] T11–T17. Minor Test, CI & Packaging Findings _(fixed)_

- **Unconditional Windows skip for file-symlink tests** ([test/env.test.ts](../test/env.test.ts#L173-L183), [test/safefs.test.ts](../test/safefs.test.ts#L41-L46), [test/e2e.test.ts](../test/e2e.test.ts#L737-L753), Confidence: High): probe for `EPERM` instead of skipping all Windows machines.
- **`e2e.test.ts` `beforeAll` hides `pnpm build` errors (`stdio: "ignore"`) and `afterAll` crashes if `beforeAll` failed early** ([test/e2e.test.ts](../test/e2e.test.ts#L183-L240), Confidence: High).
- **`preflight.test.ts` missing `try/finally` / `afterEach` mock restore** ([test/preflight.test.ts](../test/preflight.test.ts#L102-L112), Confidence: High).
- **No `pnpm audit` in CI and no integrity hash on `packageManager`** ([.github/workflows/ci.yml](../.github/workflows/ci.yml#L31), [package.json](../package.json#L37), Confidence: Medium).
- **`release.yml` uses `slots-*.tgz` glob instead of `slots-${TAG#v}.tgz`** ([.github/workflows/release.yml](../.github/workflows/release.yml#L35-L42), Confidence: Medium).
- **`vitest.config.ts` includes `e2e.test.ts` by default** ([vitest.config.ts](../vitest.config.ts#L4), Confidence: High): running `pnpm exec vitest` directly triggers the 15-minute Docker suite.
- **Stale `packaging/README.md` instructions** ([packaging/README.md](../packaging/README.md#L14-L21), Confidence: High): still says to fill in `license`, which is already filled in.

---

## 6. Performance

### [Medium] P1. `cloneRepo` spawns one `git update-ref -d` process per remote ref _(fixed)_

- **Location:** [src/repos.ts](../src/repos.ts#L81-L86) | **Confidence:** High
- **Problem:** Loops sequentially over every ref in `refs/remotes/origin/*` and spawns a new `git` process for each. On Windows, a repo with 100–300 branches adds 3–20+ seconds per clone.
- **Fix:** Replace the loop with `git remote remove origin` followed by `git remote add origin <url>` (2 calls total).

### [Low] P2. `ensurePrerequisites` runs 2 Docker subprocesses before CLI/config validation _(fixed)_

- **Location:** [src/cli.ts](../src/cli.ts#L79), [src/preflight.ts](../src/preflight.ts#L53-L55) | **Confidence:** High
- **Problem:** Adds ~200–500 ms latency on Windows even when arguments are invalid or `slots.yaml` is missing.
- **Fix:** Validate CLI args and load config first.

### [Low] P3. Serial I/O across repos and slots in `ls`, `up`, and `assertPortsFree` _(fixed)_

- **Location:** [src/commands.ts](../src/commands.ts#L381-L408), [src/commands.ts](../src/commands.ts#L682-L694), [src/commands.ts](../src/commands.ts#L1071-L1095) | **Confidence:** High
- **Problem:** Port probes and `ls` status/branch queries run sequentially per slot and repo.
- **Fix:** Parallelize read-only checks with `Promise.all`.

---

## Sources

### Files Read

- [package.json](../package.json#L1-L38)
- [README.md](../README.md#L1-L236)
- [docs/decision-log.md](decision-log.md#L1-L154)
- [src/cli.ts](../src/cli.ts#L1-L124)
- [src/commands.ts](../src/commands.ts#L1-L1232)
- [src/compose.ts](../src/compose.ts#L1-L479)
- [src/config.ts](../src/config.ts#L1-L173)
- [src/env.ts](../src/env.ts#L1-L173)
- [src/preflight.ts](../src/preflight.ts#L1-L70)
- [src/process.ts](../src/process.ts#L1-L108)
- [src/repos.ts](../src/repos.ts#L1-L163)
- [src/safefs.ts](../src/safefs.ts#L1-L34)
- [test/setup.ts](../test/setup.ts#L1-L6), [test/cli.test.ts](../test/cli.test.ts#L1-L115), [test/commands.test.ts](../test/commands.test.ts#L1-L884), [test/compose.test.ts](../test/compose.test.ts#L1-L718), [test/config.test.ts](../test/config.test.ts#L1-L202), [test/context.test.ts](../test/context.test.ts#L1-L207), [test/e2e.test.ts](../test/e2e.test.ts#L1-L788), [test/env.test.ts](../test/env.test.ts#L1-L242), [test/preflight.test.ts](../test/preflight.test.ts#L1-L113), [test/process.test.ts](../test/process.test.ts#L1-L73), [test/repos.test.ts](../test/repos.test.ts#L1-L323), [test/safefs.test.ts](../test/safefs.test.ts#L1-L57)
- [.github/workflows/ci.yml](../.github/workflows/ci.yml#L1-L51), [.github/workflows/release.yml](../.github/workflows/release.yml#L1-L42)
- [packaging/README.md](../packaging/README.md#L1-L25), [packaging/homebrew/slots.rb](../packaging/homebrew/slots.rb#L1-L19), [packaging/scoop/slots.json](../packaging/scoop/slots.json#L1-L17)
- [tsconfig.json](../tsconfig.json#L1-L19), [tsconfig.build.json](../tsconfig.build.json#L1-L5), [vitest.config.ts](../vitest.config.ts#L1-L5), [.pre-commit-config.yaml](../.pre-commit-config.yaml#L1-L23), [.oxfmtrc.json](../.oxfmtrc.json#L1), [.gitignore](../.gitignore#L1-L4), [.gitattributes](../.gitattributes#L1)

### Commands Run

- `git status -sb; git remote -v; Get-ChildItem -Force -Name`
- `Get-ChildItem -Recurse -File -Path .claude,docs,src,test,.github,packaging`
- `pnpm lint; pnpm format:check; pnpm typecheck; pnpm test` (in sandbox: lint, format, and typecheck passed; `pnpm test` hit sandbox restrictions on Windows junctions, local git push in `%TEMP%`, and Docker daemon access)
