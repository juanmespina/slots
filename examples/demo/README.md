# Demo project

A tiny stack (nginx and postgres) used by `test/e2e.test.ts`. The `web` and `api` repos are not
committed here: the test creates them as real git repos in a temporary folder.

To try it by hand, create two git repos named `web` (with `site/index.html` and a gitignored `.env`) and `api`
next to these files, then run `slots up 1 --branch feature/x` from this folder.
