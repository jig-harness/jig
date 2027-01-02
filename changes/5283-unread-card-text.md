---
release:
  hub: patch
---

### Fixed

- The Inbox card of a pull request that Jig could not read enough of from GitHub no longer says that the repair rounds stopped for that reason and not because a repair failed. The rounds may have stopped before, after repairs that failed. The card now says only that Jig cannot tell whether a repair is needed until it reads the pull request again.
