---
unreleased: "internal test-suite state isolation, no user-facing behavior changed"
---

### Fixed

- Tests no longer write Jig's request budget or its other machine state into the real user state directory. The test preload scopes the state directory and the request budget under the per-process temp scope for the test process and the children it starts, unless the run was launched with its own or a test names its own home. The Orca guard, the gc locks and the host id file stay under the home, where the Orca plugin, the fixture registry and every other process meet. A guard fails the test run, naming the path, when a test or a child opens a Jig store in the real state directory, also through a symbolic link; the fixture registry the preload keeps there is exempt. **Consumer action:** none.
