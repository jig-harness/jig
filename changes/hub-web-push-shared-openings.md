---
release:
  hub: patch
---

### Fixed

- The Hub shares one pull-opening lookup per repository across a batch of Web Push changes. It waits for the feed to cover the work it inspected before recording a transition, so a device subscribed before that transition can receive it.
