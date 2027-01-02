---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A driver that keeps its locks while its heartbeat cannot be written no longer has them recovered by a competing driver: a holder whose recorded process identity is confirmed alive stays live past the heartbeat window.
- A repair pass's leftover processes are stopped and witnessed gone before any post-pass `pause` wait, retry or lock release, and a task that cannot be witnessed gone keeps the locks; this now applies to repair passes whether or not their push was held.
- On Windows, what a review or repair pass leaves running is found in the process tree the driver follows from the pass's start. The driver names those processes, never ends them, and keeps its locks until they are gone. If that driver is ended first, its locks stay until the host has restarted.
- A review pass that failed or ran out of time gets the same check as a completed one: what it left running is stopped before the drive waits, retries or exits, and a pass that cannot be witnessed gone is recorded, so the next driver rechecks it instead of taking its locks.
- A process that got the pid or process group number of a pass that has ended is never signalled. On macOS, where nothing shows whose a leftover is, the driver ends none and keeps its locks until the pass's process group is empty.
- A stop signal between a pass's end and the check of what it left running no longer releases the locks beside a leftover, and a review pass whose leftovers can be neither recorded nor witnessed gone keeps its driver alive, as a repair pass does.
