---
release:
  harness: patch
  hub: patch
---

### Fixed

- A dispatcher restart resumes an approved draft pull request from the original
  attempt when its pushed branch still points to the approved commit. If the
  forge already accepted the draft, recovery finds it by its publication mark.
  Work shows when a missing or changed branch blocks publication.
