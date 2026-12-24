---
release: patch
---

### Fixed

- Tests no longer write Jig's request budget or its other machine state into the real user state directory. The test preload scopes the state directory and the request budget under the per-process temp scope for the test process and the children it starts, unless a test names its own. A guard fails the test run, naming the path, when a test or a child opens a Jig store in the real state directory; the fixture registry the preload keeps there is exempt. **Consumer action:** none.
