---
release:
  hub: patch
---

### Fixed

- The Hub no longer stops for up to a second after each decision when it
  holds many pull request reads. The Web Push pass and the dashboard now look
  up the newest read of each open pull request instead of every read ever kept.
  Without a subscribed device the pass doesn't read the changed work at all.
