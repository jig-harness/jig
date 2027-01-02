---
release:
  hub: patch
---

### Fixed

- When the Hub runs out of GitHub reads, Relay can dispatch work using the
  configured base branch and commit from a recent Linear pickup for the same
  repository.
