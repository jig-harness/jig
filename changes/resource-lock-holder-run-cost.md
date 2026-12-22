---
release: patch
---

### Fixed

- The shared resource lock (`plugin/shared/resource-lock.ts` and `plugin/shared/host-load.ts`) now records each slot holder's declared `LOCK_RUN_COST` in its `<lock>.holder` metadata before releasing the admission lock and sums fresh holders' own costs when deciding load admission, instead of multiplying the fresh-holder count by the arriving caller's cost. A fresh holder that recorded no valid cost (such as an earlier version) falls back conservatively to the greater of the default run cost (`4`) and the arriving caller's `LOCK_RUN_COST`. **Consumer action:** none.
