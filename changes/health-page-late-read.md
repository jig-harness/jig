---
release:
  hub: patch
---

### Fixed

- Leaving the Health page no longer lets a read that finishes afterwards
  repaint the page or arm its refresh timer again, so a removed page stays
  silent.
