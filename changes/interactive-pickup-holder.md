---
release:
  plugin: patch
  harness: patch
---

### Fixed

- Interactive claims and pickup footprints record the agent harness and its
  session or process id when available, with digests for the host and
  workspace. With claim markers disabled, a successful claim also tries to
  post a holder comment; that write is best effort, so a successful claim can
  have no holder record. **Consumer action:** none.
