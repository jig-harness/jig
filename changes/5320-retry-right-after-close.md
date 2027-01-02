---
release:
  hub: patch
---

### Fixed

- **Retry** works right after a pull request was closed without a merge. On a
  slow disk the hub could refuse it for about a second although Work already
  showed the close. The hub now finishes recording the close and decides again,
  and a dispatch after a granted retry does the same. If that takes longer than
  three seconds, the answer says to press again in a moment.
