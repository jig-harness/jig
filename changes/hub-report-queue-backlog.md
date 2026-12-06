---
release: patch
---

### Fixed

- An enrolled host's report queue to the hub no longer falls behind on tick
  receipts. A receipt now waits unnumbered and is sent only after the line,
  launches, outcomes and the other current records, the newest receipts
  first, so the hub's view of the host stays current while receipts wait. A
  receipt older than the hub keeps receipts (7 days) is neither sent nor
  kept, a record too large for any report page no longer stops the queue
  behind it, and the outbox file (`hub-report.sqlite` in the dispatch state
  directory) gives the space it frees back to the disk. On a host with a
  large backlog, the first tick after the upgrade drops the expired receipts
  and rebuilds the file once, which can take a minute or more.

### Added

- Each tick receipt carries `hubReport`: the records and bytes the tick
  staged for the hub and those the hub acknowledged, the receipts dropped as
  expired, and the revisions and records still waiting afterwards.
- `jig doctor` checks the report queue (`dispatch:hub-report`): it fails when
  the oldest record waiting for the hub is more than a day old or more than
  5,000 records wait, naming the staged and acknowledged revisions, the
  records waiting and the age of the oldest.
