---
release: patch
---

### Fixed

- Drive lock recovery tests keep their pass and quota fixtures active while waiting for takeover, so a delayed CI runner can still observe the transition.
