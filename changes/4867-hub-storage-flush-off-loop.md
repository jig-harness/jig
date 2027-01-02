---
release:
  hub: patch
---

### Changed

- **The Hub keeps answering while its disk is slow (jig#4867).** On SQLite, a
  decision waited three times for the disk (recovery log, database, run file)
  and held up every other request meanwhile. The Hub now waits for these
  flushes beside its loop. What is safe stays the same: a decision is answered
  only after all three flushes, in the same order, and one of the log or the
  database that fails pauses the Hub. A wait above 100 ms is logged as
  `hub.storage-wait` with the name of the flush, no longer as a loop stall. A
  short request that finds its lane full while the Hub writes waits its turn, up
  to 32 MiB of them per lane, instead of getting `hub-busy`. Long polls and
  sign-in are still refused at once. Deliveries, lease renewals and request
  nonces that wait together share one flush, and a renewal passes waiting
  deliveries. Nothing passes a change of rights that was asked for before it. A
  delivery that arrived whole is kept even if its sender hung up. Folding a full
  log still holds the loop for a moment, and the first page of a long list still
  waits for the write under way. **Consumer action:** none.
