# Using slots with coding agents

`slots` is built so an agent can claim, run and verify an isolated copy of the project by
itself: task-name slots, folder detection, a `--json` contract and non-blocking commands.

## Install the skill

```sh
npx skills add juanmespina/slots
```

This installs `skills/slots/SKILL.md` for the agent tools that read the Agent Skills
format (Claude Code, Codex, Cursor, OpenCode, Antigravity). The skill teaches the agent
the workflow below; you can also paste it into a repo's `AGENTS.md`.

## The agent loop

1. `slots up <task> --branch <branch> --json` — picks the lowest free slot, records the
   task name as its alias, prints repo folders and URLs as JSON.
2. `slots context --json` — from inside any slot clone or worktree, finds the slot and
   prints services, states, health and `localhost:` URLs.
3. `slots exec <task> <service> -- <cmd>` — run tests or migrations; `-T` is automatic
   without a terminal.
4. `slots logs <task> [service]` — `--tail 100` by default, so it always returns.
5. Recover with `slots reset <task>` or switch fixed-port logins with `slots focus`.
6. `slots ls --json` — verification receipt: alias, focused flag, project, health, ports,
   live RAM.

Exit codes: `0` ok, `1` general, `2` usage/config, `3` slot busy, `4` safety refused.
`down --force` deletes uncommitted work — agents must ask before running it.

## Recipes

### Claude Code

```sh
npx skills add juanmespina/slots
```

Then in `CLAUDE.md` add one line: `Use the slots skill for running and testing changes.`
Claude Code will run `slots up`, `slots exec` and `slots logs` against the slot and leave
your main checkout alone.

### Codex

Install the skill as above, or add to `AGENTS.md`:

```
Run `slots context` to see how to run and test this checkout. Use `slots exec` for tests
and `slots logs --tail 100` for output; never run `slots down --force` without asking.
```

### Cursor

Add the same `AGENTS.md` line, or a `.cursor/rules/slots.mdc` rule with the skill's
workflow section pasted in.

### Herdr + slots (1 page)

Herdr creates git worktrees for parallel tasks; slots turns them into runnable stacks:

```sh
# Herdr created ../repo-task-a and ../repo-task-b worktrees
slots up task-a --worktree api=../api-task-a --worktree web=../web-task-a
```

Each Herdr task gets its own containers, ports and database; the worktree stays a normal
Herdr folder that `slots down` never deletes. The agent running inside the worktree finds
its slot with a bare `slots context`.
