---
release:
  harness: patch
---

### Fixed

- Closing an epic through the waiver sweep (`epic-sweep --accept`) now re-checks
  the epic's acceptance verdicts after posting the waiver comment and before
  moving the epic to done. Previously, a verdict posted while the waiver comment
  was being written could be missed and the epic still transitioned to done.
