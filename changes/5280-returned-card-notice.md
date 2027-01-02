---
release:
  hub: patch
---

### Fixed

- The Hub sends a push notice for a card that comes back after a person pressed
  **One more round** and Jig still could not read enough of the pull request.
  Before, only the first card sent one. The first Hub with this change may send
  one more notice for a card that already waits.
