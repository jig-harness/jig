---
release: patch
---

### Fixed

- Process-runtime dispatch ticks can use their full workspace-open budget for launches when notifications go through webhooks. Orca ticks keep a slot for the notices card.
- The process runtime measures worktree preparation from the current create-hook attempt. Its carrier probes share the process scan's deadline and keep holders counted when the deadline expires.
