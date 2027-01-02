---
release:
  harness: patch
---

### Fixed

- The pull request state labels now match a label whose name differs from the
  configured one only in casing (`Jig:Stale` for `jig:stale`), as GitHub
  does. A drive or follow-up no longer adds a second copy of such a label or
  leaves it in place when its state moves on, a removal names the label as the
  pull request carries it, and a `hold` or `held` label in any casing stands
  the drive and the blocked-state move down.
