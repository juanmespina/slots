# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Threat model

`slots` isolates the Docker Compose **stacks** of different tasks from each other (containers, networks, volumes, and ports). It is **not** a container sandbox:

- Services run the code inside each clone or worktree on your Docker daemon. Do not run untrusted code in a slot.
- `slots.yaml` is trusted input. `hooks.onUp` and `hooks.onDown` run on the host with your user permissions.
- Remote commands run through your configured SSH client using the remote user's permissions.

See [docs/reference.md](docs/reference.md#security-notes) for the symlink, read-only `.git`, and isolation checks `slots` enforces.

## Reporting a vulnerability

Please do **not** open a public issue for security vulnerabilities.

Instead, report vulnerabilities privately using GitHub Private Vulnerability Reporting:

https://github.com/juanmespina/slots/security/advisories/new

Include:

- the affected `slots` version (`slots --help` / `npm list -g @juanmespina/slots`) and OS,
- steps to reproduce the issue (with secrets removed), and
- what impact you expect.

You should receive an acknowledgment within 5 business days and updates as the issue is triaged and fixed.
