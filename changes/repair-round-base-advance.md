---
release:
  harness: patch
  hub: patch
---

### Fixed

- A Hub review or checks repair can publish after its pull request's base branch advances.
  The publisher checks the current protected paths before pushing. If the base
  newly protects a changed file, the owner can approve the same work with
  `approve` on the dispatcher.
- A Hub repair round answers its review threads after its own push, also when
  GitHub shows the push on the pull request late or fails to answer once.
