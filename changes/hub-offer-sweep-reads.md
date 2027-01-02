---
release:
  hub: patch
---

### Fixed

- The Hub uses fewer SQLite reads when looking for work to offer, so a large history of pull requests causes fewer delays for connected machines and viewers.
