---
release:
  harness: minor
---

### Added

- `jig hub export` copies what the Hub has and the token may read, as JSON
  Lines: work, attempts, results, usage, health, settings and teams, or the
  collections named with `--collections`. The first line names what is left
  out, and a copy without the closing line is incomplete.
