---
release: patch
---

### Fixed

- When final CI has zero workflow runs after the grace period and a required check is missing, the drive parks with a fresh-push recovery command.
- The grace counts from when the drive began waiting on the head, an unrelated pending check no longer delays the park, and the pull request is checked for the default branch's dispatch hold label first.
- A commit-status read that fails while a required check has no run now says how it failed.
