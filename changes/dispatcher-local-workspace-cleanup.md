---
release:
  harness: patch
  hub: patch
---

### Fixed

- A dispatcher retries local cleanup when releasing an attempt leaves its
  workspace behind. The Hub advises the machine that claimed the work, and
  the dispatcher keeps workspaces with local changes, pending results, or
  uncertain ownership or exit.
