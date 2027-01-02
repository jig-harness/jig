---
release:
  hub: patch
---

### Fixed

- A dispatch that a host declined stops waiting when its issue is closed.
  Reopening the issue no longer offers the work again: a person dispatches it
  again, or the issue's pickup label does.
