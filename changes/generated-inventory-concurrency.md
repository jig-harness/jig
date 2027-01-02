---
unreleased: "repository documentation and internal tooling (lib, modules, scripts)"
---

### Fixed

- The generated-file inventory runner requires a finite `maxConcurrency` of
  at least 1 and rounds fractions down. It reports a refused concurrency slot
  as a check that could not start, reports the completed checks, and runs the
  later ones. Serial checks report process-tree cleanup failures on stderr.
- On Windows, rooted commands wait for bounded process-tree cleanup before
  starting their output drain grace, retain the helper's diagnostics, and let
  shutdown signals finish asynchronous cleanup before re-raising. A command
  that times out reuses an in-flight cleanup while still allowing a later
  termination attempt if an earlier cleanup left the root alive.
