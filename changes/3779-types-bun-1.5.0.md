---
release:
  harness: patch
---

### Changed

- The `changelog` skill's missing-`Bun.markdown` error now names Bun 1.5.0 (registered as a toolchain pin site alongside `mise.toml`), and Jig typechecks against `@types/bun` 1.5.0.

### Fixed

- The `design-brief-builder` skill's `handback.ts` merge helper aborts when a signal stops `git merge-file`, including on timeout, so partial output cannot be used as a merge result.
- The M1 reference ratchet fails a counter whose command a signal stopped, so partial output is not counted.
