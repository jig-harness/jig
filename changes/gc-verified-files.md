---
release: minor
---

### Added

- Worktree garbage collection can [verify the contents of individual ignored files](../plugin/gc/README.md#content-verifiers) before considering them regenerable. A verifier must resolve beneath an installation root the machine trusts, and beneath no worktree root; reports show the check's outcome; and verified content is preserved rather than removed until a removal can exclude writers, since a write landing after the last check would be lost.
