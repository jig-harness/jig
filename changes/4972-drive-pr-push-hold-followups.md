---
release:
  harness: patch
---

### Fixed

- A pass whose push a `hold-push` mailbox directive refused now waits and retries in the conflict-resolution and CI-repair pass paths too, without spending their repair allowance, and a held review round gets its counted attempt back so it still re-runs on the last allowed attempt. The driver now reads that refusal only from the pass's launch- and round-bound `PUSH_HELD` finish record, so an arbitrary pass command exiting 17 without one is reported as an ordinary failed pass. A held review pass that later exits 5, hits a provider wall or asks for a permission reports that outcome instead of retrying; a held round no longer counts toward the stall streak; and a refund that cannot be written stops the drive. The driver verifies that a held repair pass's background processes are gone before retrying. If it cannot, it stops even if the pass exited successfully, and a later driver must verify that the processes are gone before recovering the locks. If it cannot record what that later driver must check either, it stays alive and keeps the locks until the record is written or the processes are gone. The driver also stops if it cannot settle the worktree after a conflict-resolution pass.
