---
release: patch
---

### Fixed

- A driver that keeps its locks while its heartbeat cannot be written no longer has them recovered by a competing driver: a holder whose recorded process identity is confirmed alive stays live past the heartbeat window.
- A repair pass's leftover processes are stopped and witnessed gone before any post-pass `pause` wait, retry or lock release, and a task that cannot be witnessed gone keeps the locks; this now applies to repair passes whether or not their push was held.
- On Windows, what a review or repair pass leaves running is found in the process tree the driver follows from the pass's start. The driver names those processes, never ends them, and keeps its locks until they are gone.
- A process that got the pid of a pass that has ended is never signalled: a process group counts as the pass's only while its number can still be the pass's.
- A stop signal between a pass's end and the check of what it left running no longer releases the locks beside a leftover, and a review pass whose leftovers can be neither recorded nor witnessed gone keeps its driver alive, as a repair pass does.
