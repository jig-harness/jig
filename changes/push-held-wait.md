---
release:
  plugin: patch
  harness: patch
---

### Fixed

- A drive whose round's push is refused by a `hold-push` mailbox directive no longer ends as a failed pass. `finish-round.ts` reports the refusal as `PUSH_HELD` (exit 17), and the driver waits for the hold's `resume --target hold-push` (the same `DRIVE_PR_PAUSE_MAX_SEC` bound a mailbox pause gets) and re-runs the round; a wait that outlasts the bound ends the drive with `PUSH_HOLD_TIMEOUT` (exit 27).
