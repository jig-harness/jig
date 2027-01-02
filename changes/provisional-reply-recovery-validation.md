---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `drive-pr`'s `drive-state.ts record-decision` now verifies that any outcome supplied during provisional-reply recovery (`recovered: true`) matches the posted provisional reply on GitHub, persists that verified outcome when `outcome` is omitted, and records recovered provisional replies idempotently—reconciling any mismatched stored outcome while preserving reversal state instead of appending duplicates or keeping stale outcomes on retry (including retries through `provisional-reply.ts`).
- Clarified `drive-pr`'s round-validation reference ([round-validate.md](../plugin/skills/drive-pr/references/round-validate.md)). When `provisional-reply.ts` records or reconciles an existing trusted provisional reply, recovery works even if the reply no longer stands.
