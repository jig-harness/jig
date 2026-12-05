---
release: patch
---

### Fixed

- The hub holds pull requests that exceed its fixed read limits until a new
  mark or sweep, and backs off per pull request when the forge times out.
- The hub keeps host tick receipts for seven days and reuses the space freed
  when they expire.
