---
release:
  plugin: patch
---

### Fixed

- The `drive-pr` [README](../plugin/skills/drive-pr/README.md) now names the
  pull request's round ceiling (`drive.max_total_rounds`, 8 by default) beside
  `drive.max_rounds` (10 by default) in both the timeout section and the
  `--max-rounds` flag summary, so readers see the effective default bound.
  **Consumer action:** none.
