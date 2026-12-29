## Summary

What changed and why (a short diff sketch, diagram, or bullet list works well).

## Verification

- [ ] `pnpm lint`
- [ ] `pnpm format:check`
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm test:e2e` (when touching Docker, Compose, snapshots, focus, or lifecycle)

Describe what you tested against the real CLI / Docker / SSH if applicable.

## Checklist

- [ ] One logical change per PR
- [ ] Tests added or updated for behavior changes
- [ ] Docs updated if CLI flags, `slots.yaml`, or behavior changed
- [ ] No secrets or private project details included
