---
release: patch
---

### Fixed

- On a repository whose tracker is Linear, the dispatcher's assigned lane
  (`dispatch.identity`) no longer reads every assigned item's assignment
  history on every tick. Who made an assignment is now kept by the item's
  update time, and whether that person may start work (a non-guest member of
  the team) for a quarter of an hour, as on GitHub, so an unchanged item
  costs Linear no assignment-history request (the queue itself is still
  re-read each quarter hour, and each distinct assigner is looked up once per
  window). The read just before a launch still asks Linear again.
