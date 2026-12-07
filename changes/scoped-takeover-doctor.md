---
release: patch
---

### Fixed

- A drive takeover diagnoses and recovers ledgers only for its own pull
  request. This avoids spending the helper deadline on unrelated diagnoses.
  A failed doctor read reports the helper's exit code, deadline status and
  first lines of standard error.
