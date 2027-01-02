---
release:
  hub: patch
---

### Fixed

- When an issue closes, or the connection comes back, Epic progress says that it
  loads recently closed work until its count holds what closed. Before, the
  count could be too low and said that it was complete.
- The search for an epic by the ID of an issue in it names that issue also where
  the epic's own title holds the same number.
