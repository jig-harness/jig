---
release:
  hub: patch
---

### Fixed

- An open dashboard page costs a hub with much history far less. After one pull
  request changes, the hub no longer asks again for the follow-up of every pull
  request it ever merged, and the Work list reads what it needs for its items
  together. The Health figures of delivered changes now give way to other
  requests while they are read, where a hub with thousands of merges stood still
  for their whole length. If a viewer's access ends, work leaves the viewer's
  repositories or measurements are purged during that read, the hub gives no
  figures from it.
  **Consumer action:** none.
