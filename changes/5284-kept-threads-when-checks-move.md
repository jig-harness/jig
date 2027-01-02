---
release:
  hub: patch
---

### Fixed

- When a check of a large pull request ends just before the Hub is done
  reading it, the Hub keeps the review threads it already has and reads only
  the checks again. Before, it read every thread again from the start.
