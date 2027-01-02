---
release:
  hub: patch
---

### Fixed

- The hub rejects duplicate repository names differing only in letter case at configuration time, resolves an offered repository name to its unique configured repository ID, and refuses a new claim when the work lacks a matching verified repository binding or any repository-scoped target differs.
