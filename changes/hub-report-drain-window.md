---
release: patch
---

### Fixed

- An enrolled host's hub report no longer marks the hub unreachable when its
  drain runs out of the tick's send window. A report page is sent only with
  its full call deadline; a drain the window, the hub's busy answers or the
  tick's page cap cut short is recorded as `hubReport.deferred` on the tick
  receipt and goes on next tick. A failed report, and a failure staging the
  tick's observations, is recorded as `hubReportFailure`: both leave the
  tick's hub status alone and no longer hold the hub off the next ticks'
  reads, which only a failed hello or read does.
- The host's hub outbox (`hub-report.sqlite`) is bounded in bytes as well as
  in age: over 256 MiB of live pages, it drops the oldest receipts,
  acknowledged ones before waiting ones, and counts the receipts dropped
  unsent as `hubReport.dropped` — a count a drain stopped before its receipt
  keeps in the outbox, naming the run whose receipt was handed it, and the
  next report clears it only once that run's receipt file is written, so a
  tick stopped before the write leaves the loss to a later receipt. The
  bound is on receipts: current-state records are kept, so a host whose
  current-state records and database overhead alone exceed it stays above
  the bound, which the tick warns about and records as
  `hubReport.overbound`. A dropped or oversized receipt is remembered per
  repository and run, so a file whose one repository's row was dropped
  still takes an amendment to its surviving rows and, once the hub lost its
  state, replays the dropped row from its file.
