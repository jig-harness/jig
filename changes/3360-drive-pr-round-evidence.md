### Fixed

- `drive-pr` now populates `roundEvidence.newComments` from the round's open
  review comments (excluding the drive's own replies and transparent
  follow-ups, and keeping unread or truncated rounds `null`), keeps the first
  recorded observation when a round is evaluated again, and rejects
  unexpected fields such as `round` in `record-paths --stdin-json`
  `roundEvidence` input.
