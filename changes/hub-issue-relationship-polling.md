---
release:
  hub: patch
---

### Fixed

- The hub's GitHub and Linear issue polls detect parent and blocker edits even
  when the source sends no webhook and leaves the issue's update time unchanged.
