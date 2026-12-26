---
release: patch
---

### Fixed

- `drive-pr`'s gate reports held items recorded in an earlier round — including
  unconfirmed holds at round `-1` — in its JSON `staleHolds` list, and a pass
  re-confirms them before triage instead of meeting `claim-held`'s refusal in
  `finish-round.ts` after its push has landed.
