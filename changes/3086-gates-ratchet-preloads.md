---
release: patch
---

Faster gate runs, quality ratchets, and test preloads.

### Changed

- `scripts/gates.ts` and `scripts/gates-runner.ts`: independent non-test
  stages run with bounded concurrency under one memoized `repoFiles()`
  snapshot, and a stage that exceeds its command deadline is ended with its
  descendants. One handle owns each stage's tree from its start to its end,
  so the deadline is validated before the stage runs, a signal to the gate
  ends the tree too, and its output is read no longer than a short grace
  after it ends: a descendant that detached itself, outside the tree,
  cannot hold the gate, and a stage whose output was cut off at the grace
  could not decide rather than pass. Test stages keep running alone with
  inherited stdio, and outcomes, output and verdicts keep their
  declaration order. The `review-risk.ts --check` stage stays explicitly
  wired, and a test also holds its catalog binding. **Consumer action:**
  none.
- [M1 quality ratchet](../modules/M1-gates-enforcement-ladder/reference/ratchet/README.md):
  subprocess counters run concurrently with a bounded pool, a shared listing
  and file-text cache, and a per-command deadline, and each command's
  output is read no longer than a short grace after it ends, so a command
  whose output was cut off is a failure rather than counts; a fatal counter
  stops scheduling and settles every active worker before the temporary
  worktree is removed.
- [M2 generated-artifact runner](../modules/M2-generated-artifact-freshness/reference/inventory/README.md)
  and [M3 catalog schema](../modules/M3-change-area-catalog/reference/catalog/README.md):
  a check runs concurrently only when every entry declaring it sets
  `parallel: true`; every other check keeps the serial declaration order and
  live output, a buffered output that lost its early bytes says so, a check
  whose output was cut off before it ended could not decide, and the
  canonical schema names the field. The
  [M2 prose-facts check](../modules/M2-generated-artifact-freshness/reference/prose-facts/README.md)
  takes a command's count only from output read to its end: a count whose
  output was cut off at the grace could not be checked.
- `scripts/test.ts`: `--timings` / `--update-timings` follow
  `JIG_TEST_TIMINGS` / `JIG_TEST_UPDATE_TIMINGS`, option values are never
  read as flags, and a sharded run refuses the shared in-place update, on the
  command line as well as from the environment.
- Test preloads: a worker that spawns no child skips process-table polling,
  a created worker thread keeps polling until it exits and one capture
  interval past, so the processes it starts later, even just before it
  exits, are captured by identity, the teardown reap still runs once for an
  unrecorded launch, and applying a Bun shell template no longer starts it.
- `.config/change-areas.yaml`: narrower `ownTests` areas, pruned
  `site-sources` entries, and an edge from the steward skill to the
  dispatcher, whose steward runtime installs a copy of the steward script.
