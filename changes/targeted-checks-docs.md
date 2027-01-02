---
release:
  plugin: patch
---

### Fixed

- [The configuration reference](../plugin/CONFIGURATION.md) now says a person
  can set `JIG_TARGETED_CHECKS=1` in their own shell and take the targeted
  local checks: the gate command reads the value from the process environment
  and cannot tell a hand-set `1` from a drive's.
