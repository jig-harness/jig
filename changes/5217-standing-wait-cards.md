---
release:
  hub: patch
---

### Fixed

- The Inbox card of a check that is also red on the base branch no longer says "Attempts spent" and names no Retry button that is not there. It names the check and the branch, says that nothing is wrong with the pull request itself as far as Jig knows, and says what ends the wait. The cards of a check outside the pull request's change and of a commit or base that a machine found moved say the same of their waits.
