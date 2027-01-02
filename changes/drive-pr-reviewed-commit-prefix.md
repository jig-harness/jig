---
release:
  harness: patch
---

### Fixed

- Drive PR recognizes an abbreviated reviewed commit when its prefix also matches a blob, tree or tag object.
- Drive PR ends an owned Windows command when the process table omits it and reports that its tree could not be verified.
