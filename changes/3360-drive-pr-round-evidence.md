---
release:
  harness: patch
---

### Fixed

- `drive-pr` now populates `roundEvidence.newComments` from the companion
  `evidence` observation's delta of open review comments (excluding the drive's
  own replies and transparent follow-ups, and storing `null` when unread,
  truncated, missing a predecessor mark, or recorded without `evidence`), keeps
  the first recorded observation when a round is evaluated again, and rejects
  unexpected fields such as `round` in `record-paths --stdin-json`
  `roundEvidence` input.
