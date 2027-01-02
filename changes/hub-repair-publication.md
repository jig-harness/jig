---
release:
  harness: patch
---

### Fixed

- Hub repair rounds resolve the threads they fixed after publication when the
  repository opts in.
- Review replies describe fixes as published because the Hub posts them after
  the push.
- Agents in the Hub sandbox get explicit instructions to run bounded local
  checks and targeted tests and leave full gates to CI.
