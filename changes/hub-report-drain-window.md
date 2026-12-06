---
release: patch
---

### Fixed

- An enrolled host's hub report no longer marks the hub unreachable when its
  drain runs out of the tick's send window. A report page is sent only with
  its full call deadline; a drain the window, the hub's busy answers or the
  tick's page cap cut short is recorded as `hubReport.deferred` on the tick
  receipt and goes on next tick. A failed report page is recorded as
  `hubReport.failure`: it leaves the tick's hub status alone and no longer
  holds the hub off the next ticks' reads, which only a failed hello or read
  does.
- The host's hub outbox (`hub-report.sqlite`) is bounded in bytes as well as
  in age: over 256 MiB of record bodies, it drops the oldest receipts first,
  acknowledged ones before waiting ones, and current-state records last, and
  counts the records dropped unsent as `hubReport.dropped`.
