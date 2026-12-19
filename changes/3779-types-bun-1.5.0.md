---
release: patch
---

### Changed

- The `changelog` skill's missing-`Bun.markdown` error now names Bun 1.5.0 (registered as a toolchain pin site alongside `mise.toml`), and Jig typechecks against `@types/bun` 1.5.0.

### Fixed

- The `design-brief-builder` skill's `handback.ts` merge helper now treats a signal-killed or timed-out `git merge-file` (`exitCode === null`) as a failure instead of a clean merge.
