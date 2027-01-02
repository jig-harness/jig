---
release:
  harness: patch
  hub: patch
---

### Changed

- Finished pickups, repair rounds (review, check and conflict rounds) and follow-ups on the hosted Hub publish at once, with no approval step: the pull request is where the change is checked and reviewed. A result waits for the host's owner only when it changes a protected path (or a symbolic link or submodule), read from `.config/jig.yaml` on the pull request's merge target and checked again right before each write; a missing or unreadable policy protects every file. Work's step bar shows the Approval step only while a result waits for approval.
