---
release: patch
---

### Fixed

- The spec resolver's deadline test holds the deadline's timer and ends it by hand instead of measuring time, so a pause of the machine can neither satisfy the check nor fail it.
