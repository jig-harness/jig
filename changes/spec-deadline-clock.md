---
release: patch
---

### Fixed

- The spec resolver's deadline test checks the wait its timer was given instead of a measured time, so a pause of the machine can neither satisfy the check nor fail it.
