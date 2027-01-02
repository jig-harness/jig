---
release:
  harness: patch
---

### Fixed

- The shared resource lock (`plugin/shared/resource-lock.ts` and `plugin/shared/host-load.ts`) now records each slot holder's declared `LOCK_RUN_COST` in its `<lock>.holder` metadata before releasing the admission lock, for slot 0 and for `LOCK_SLOTS=1` runs too, and sums fresh holders' own costs when deciding load admission, instead of multiplying the fresh-holder count by the arriving caller's cost. A fresh holder that recorded no valid cost (such as one an earlier version started) falls back conservatively to the greater of the default run cost (`4`) and the arriving caller's `LOCK_RUN_COST`. A run whose `LOCK_TIMEOUT` ends while another run is being admitted now gives up even if slot 0 is free. A holder that cannot write or clean up its metadata no longer leaves the admission lock held. **Consumer action:** none.
