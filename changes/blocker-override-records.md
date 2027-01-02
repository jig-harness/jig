---
release:
  plugin: minor
  harness: minor
---

### Security

- Blocker override comments display supplied text literally. Recovery checks a
  final attempt marker and uses the same local lock as the initial write.
  Reason files must be regular files of at most 8192 bytes.
  **Consumer action:** none.

### Changed

- **Breaking:** [`comment-markers.md`](../plugin/protocol/comment-markers.md)
  now publishes the claim marker's override fields and validates
  `preflight` as `"blockers"` when present. Existing records written in this
  form continue to validate.
  **Consumer action:** required at instructions. Update references to the
  published schema URLs from version 6 to version 7. Keep a local copy of the
  version 6 schema if you validate data that relied on its unrestricted field.
