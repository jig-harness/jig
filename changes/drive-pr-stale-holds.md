---
release:
  plugin: patch
  harness: patch
---

### Fixed

- `drive-pr`'s gate reports thread holds recorded in an earlier round —
  including unconfirmed holds at round `-1` — in its JSON `staleHolds` list,
  and a pass re-confirms them before triage instead of meeting
  `claim-held --kind thread`'s refusal in `finish-round.ts` after its push has
  landed.
