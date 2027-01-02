---
release:
  hub: patch
---

### Fixed

- The dashboard's Merge pane sometimes never offered **Merge when ready** for a
  pull request that was waiting on its base branch. When the hub's merge answer
  arrived before the page's feed was live, the pane held the switch back and
  did not draw it again once the feed went live. It now shows the switch as
  soon as the feed is live.
