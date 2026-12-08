# Packaging

Drafts for installing `slots` with Homebrew (macOS, Linux) and Scoop (Windows). Both install the tarball from `pnpm pack` that the release workflow attaches to each GitHub Release, and both need Node. The package is not on npm.

## Release

1. Set `version` in `package.json`, merge it, then push the tag: `git tag v<version> && git push origin v<version>`.
2. `.github/workflows/release.yml` checks, builds, packs and creates the release with `slots-<version>.tgz` and `SHA256SUMS`.
3. Copy the sha256 of the tarball from `SHA256SUMS`.

## Homebrew

1. Once: create the repository `juanmespina/homebrew-slots` and copy `homebrew/slots.rb` to `Formula/slots.rb`.
2. Fill in `sha256` and bump `version` (and the version inside `url`) after each release.
3. Test: `brew install --build-from-source ./Formula/slots.rb` and `brew test slots`.
4. Users: `brew install juanmespina/slots/slots`.

## Scoop

1. Once: create a bucket repository (for example `juanmespina/scoop-slots`) and copy `scoop/slots.json` to `bucket/slots.json`.
2. Fill in `hash` and bump `version` (and the version inside `url`) after each release.
3. Test: `scoop install ./bucket/slots.json`, then `slots --help`.
4. Users: `scoop bucket add slots https://github.com/juanmespina/scoop-slots` and `scoop install slots`.

The Scoop manifest unpacks the `.tgz` itself (`extract_dir` is `package`), installs the production dependencies with npm and writes a `slots.cmd` shim that runs `node dist\cli.js`. It was not run on a machine with Scoop yet.
