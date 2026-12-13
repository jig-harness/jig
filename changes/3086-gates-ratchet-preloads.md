---
release: patch
---

Faster gate runs, quality ratchets, and test fixture lock handling.

### Changed

- `plugin/shared/gc-lock.ts` and `plugin/shared/test-fixture-registry.ts`:
  writer-lock checks now stat the writer token directly instead of listing
  the lock directory, lock-directory setup is cached per path, and fixture
  publication skips unlinking the temporary staging file after a successful
  rename. **Consumer action:** none.
- [M1 quality ratchet](../modules/M1-gates-enforcement-ladder/reference/ratchet/README.md)
  and [M2 generated-artifact runner](../modules/M2-generated-artifact-freshness/reference/inventory/README.md):
  `ratchet.ts` now short-circuits base-worktree checkout on a clean tree at
  `merge-base`, skips `measureOwn` when no counter configuration or support
  file changed, omits `grep` and `file-lines` counters from `measureOwn`,
  runs subprocess counters concurrently with optional HEAD-count reuse, and
  `run-generated-checks.ts` runs independent generated-file checks in
  parallel while preserving deterministic output order.
