---
release:
  harness: patch
---

### Fixed

- A drive's or follow-up's state label change now adds the new label before
  removing the old one, so a refused or missing replacement leaves the pull
  request's current state label in place. Before removing the old label, a
  split edit checks that the head is still the same and the new label is
  still present.
