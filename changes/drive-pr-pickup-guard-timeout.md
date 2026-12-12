---
release: patch
---

### Fixed

- Make the pull request pickup-guard test more reliable on a loaded machine:
  the probe that answers a park from a pull request comment now finishes its
  complete driver rounds within the test's own budget. Only internal tests
  change. **Consumer action:** none.
