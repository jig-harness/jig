---
release:
  hub: patch
---

### Fixed

- A dashboard snapshot load whose pages shrank after a slow link now asks
  for larger pages again once the link answers well within the page's
  deadline. After a stall, the load returns to full-size pages instead of
  asking for one row per page for the rest of the snapshot. A grown page
  size that misses its deadline lowers the load's ceiling so later pages do
  not keep swinging back to a size that times out.
