# Single-repo example

A tiny one-repo stack: a Node HTTP API (no dependencies, `node:24-alpine`, serves
`app/message.txt` and echoes `API_URL`) and Postgres.

To try it:

```sh
cp -r examples/single-repo /tmp/single-repo && cd /tmp/single-repo
git init -b main && git add . && git commit -m start
cp .env.example .env
slots init
slots up 1 --branch feature/x
```

`slots init` writes `slots.yaml` naming this folder as the repo (discovered through the
bind mounts), copies the untracked `.env` into each clone and sets `API_URL` to
`http://localhost:{port:3000}` — the app reads `.env` through its bind mount, so slot 1
answers on 3100, slot 2 on 3200.
