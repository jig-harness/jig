---
release:
  harness: minor
  hub: minor
---

### Added

- The source-binding registry service can verify several subjects in one call through `verifyMany`. It reads and verifies the registry's protection, branch head and checkpoint once, reads the subjects' own histories a few at a time, and returns each result or refusal in the input's order, so checking every bound repository before a Hub starts no longer waits for each repository one after another.
