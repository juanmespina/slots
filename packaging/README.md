# Packaging

Templates and tooling for installing `slots` with Homebrew (macOS, Linux) and Scoop (Windows). Both install the `slots-<version>.tgz` tarball that the release workflow attaches to each GitHub Release, and both need Node.js 24 or newer.

## Release

1. Set `version` in `package.json`, merge it, then push the tag: `git tag v<version> && git push origin v<version>`.
2. `.github/workflows/release.yml` checks, builds, packs, smoke-tests the tarball through the installed `slots` bin shim, then creates the release with `slots-<version>.tgz`, `SHA256SUMS`, and the populated `slots.rb` and `slots.json` manifests (rendered from the templates here by `render-manifests.mjs` with the real version and sha256).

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
