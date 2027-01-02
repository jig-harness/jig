---
release:
  hub: patch
---

### Fixed

- Relay keeps the ready-to-merge count on browser tab titles and the app icon
  badge in sync across open windows instead of letting a slower window's
  repaint overwrite both windows back to its older count.
