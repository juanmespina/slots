# Packaging

Templates and tooling for installing `slots` with Homebrew (macOS, Linux) and Scoop (Windows). Both install the `slots-<version>.tgz` tarball that the release workflow attaches to each GitHub Release, and both need Node.js 24 or newer.

## Release

1. Set `version` in `package.json`, merge it, then push the tag: `git tag v<version> && git push origin v<version>`.
2. `.github/workflows/release.yml` checks, builds, packs, and smoke-tests the tarball through the installed `slots` bin shim.
3. It publishes the same tarball to npm (`npm publish --provenance`) and creates the GitHub Release with `slots-<version>.tgz`, `SHA256SUMS`, and the populated `slots.rb` and `slots.json` manifests (rendered from the templates here by `render-manifests.mjs` with the real version and sha256).

## npm

The workflow publishes `@juanmespina/slots` with `npm publish --provenance`. Two authentication setups are supported; prefer the first.

### Trusted publishing (preferred, no secrets)

The job has `id-token: write`, so npm's OIDC trusted publishing works without any stored secret (requires the npm CLI bundled with Node 24, which is newer than the 11.5.1 minimum).

1. Once, before the first release: create the npm account and publish the package once by hand, since a trusted publisher can only be attached to an existing package:
   - `npm login` with the `juanmespina` account, then from a clean checkout at the release commit run `pnpm install --frozen-lockfile && pnpm build && npm publish` (or publish the first tag with the `NPM_TOKEN` secret below).
2. On npmjs.com open the package → Settings → Publishing access → Trusted publisher → GitHub Actions and enter:
   - Organization/user: `juanmespina`
   - Repository: `slots`
   - Workflow filename: `release.yml`
   - Environment: leave empty (the workflow does not use one)
3. Done — every `v*` tag publishes with a provenance attestation. Do **not** set `NPM_TOKEN`; when it is absent npm uses the OIDC exchange automatically.

### `NPM_TOKEN` secret (fallback)

1. On npmjs.com create a granular access token for the `juanmespina` account scoped to `@juanmespina/slots` with Read and write permission, bypassing 2FA for automation.
2. In the GitHub repository → Settings → Secrets and variables → Actions, add `NPM_TOKEN` with that value.
3. The publish step writes the token to `~/.npmrc` only when the secret is set, so an absent secret falls back to OIDC instead of shadowing it with an empty token. `--provenance` works either way because `id-token: write` is granted.

## Homebrew

1. Once: create the repository `juanmespina/homebrew-slots` and copy the release's `slots.rb` to `Formula/slots.rb`.
2. After each release, copy the newly generated `slots.rb` (version, url and sha256 are already filled in).
3. Test: `brew install --build-from-source ./Formula/slots.rb` and `brew test slots`.
4. Users: `brew install juanmespina/slots/slots`. The formula depends on `node` (Node.js >= 24 required).

## Scoop

1. Once: create a bucket repository (for example `juanmespina/scoop-slots`) and copy the release's `slots.json` to `bucket/slots.json`.
2. After each release, copy the newly generated `slots.json` (version, url and hash are already filled in).
3. Test: `scoop install ./bucket/slots.json`, then `slots --help`.
4. Users: `scoop bucket add slots https://github.com/juanmespina/scoop-slots` and `scoop install slots`.

The Scoop manifest unpacks the `.tgz` itself (`extract_dir` is `package`), installs the production dependencies with npm and writes a `slots.cmd` shim that runs `node dist\cli.js`. It requires Node.js 24 or newer (`depends: nodejs-lts`). It was not run on a machine with Scoop yet.
