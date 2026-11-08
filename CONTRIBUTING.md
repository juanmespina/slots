# Contributing

## Setup

```sh
corepack enable
pnpm install
```

Node 24 or newer is required.

## Checks

```sh
pnpm lint
pnpm format:check    # `pnpm format` fixes it
pnpm typecheck
pnpm test            # unit tests
pnpm test:e2e        # needs Docker running and network access
```

The repo has a [prek](https://github.com/j178/prek) (or pre-commit) config that runs format, lint, typecheck and the unit tests before each commit. Install the hook with `prek install`.

## Commits and pull requests

- Commit subjects use `type: subject` in the imperative, for example `fix: refuse a link at a bind-mount path`. Types in use: `feat`, `fix`, `docs`, `test`, `ci`, `chore`.
- One logical change per commit and per pull request. Small pull requests get reviewed faster.
- Add or update tests with the change, and update the README when behavior changes.
