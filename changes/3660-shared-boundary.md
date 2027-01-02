---
release:
  plugin: patch
  harness: patch
---

### Changed

- The standalone harness builds its local skill libraries and worker helpers
  from its own source tree. The marketplace plugin carries the skill text,
  agent hooks, the launcher and the libraries those entry points use.
- The gates check the module imports in both installed artifacts. Shared
  source is bundled into the harness during its build.
