---
release: patch
---

### Fixed

- A dispatcher whose installed program is missing no longer starts again every
  five seconds without end. Its systemd unit waits up to a minute for the
  program, then ends as failed and names the missing path. After a crash the
  dispatcher still starts again, however often it crashes. A dispatcher in an
  older unit writes `unit-outdated` to its journal
  ([the unit](../packages/hub/README.md#run-work-on-a-host)).
  **Consumer action:** advised at machine. Print and install the dispatcher's
  unit again, run `systemctl --user daemon-reload`, and restart the dispatcher.
