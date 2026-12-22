---
release: patch
---

### Fixed

- `drive-pr`'s `drive-state.ts record-decision` now verifies that any outcome supplied during provisional-reply recovery (`recovered: true`) matches the posted provisional reply on GitHub, persists that verified outcome when `outcome` is omitted, and records recovered provisional replies idempotently instead of appending duplicate entries on retry.
- Clarified `drive-pr`'s round-validation reference ([round-validate.md](../plugin/skills/drive-pr/references/round-validate.md)) so provisional-reply recovery guidance applies only to existing `provisional-reply` thread replies and accurately reflects that `provisional-reply.ts` passes `recovered: true` for any existing trusted provisional reply on the thread, whether or not it still stands.
