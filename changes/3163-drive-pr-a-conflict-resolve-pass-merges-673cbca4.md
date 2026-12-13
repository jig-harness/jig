---
release: patch
---

### Fixed

- A conflict repair pass in `/jig:drive-pr` could end without trying to merge
  because the working tree was clean. It now attempts the merge whenever it
  successfully fetches an advanced base, even if the round has no other edits.
