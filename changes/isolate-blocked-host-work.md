---
release:
  harness: patch
  hub: patch
---

### Fixed

- A dispatcher can take later offers while an earlier issue is closed or waiting for a fresh read. Waiting offers can still resume.
- A harness can recover after a crash during cleanup. `proposals` names damaged publication records while listing the other results, and `approve` can still approve those results.
