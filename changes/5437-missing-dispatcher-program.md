---
release: patch
---

### Fixed

- A dispatcher whose installed program is missing or empty no longer starts
  again every five seconds without end. One start of its systemd unit waits for
  the program, names the path every five minutes, and goes on by itself once the
  program is there. After every other end that nobody asked for, also one with
  success, systemd starts the dispatcher again. To end it, use
  `systemctl --user stop`, not `kill`. A dispatcher in an older unit writes
  `unit-outdated` to its journal
  ([the unit](../packages/hub/README.md#run-work-on-a-host)).
  **Consumer action:** advised at machine. Print and install the dispatcher's
  unit again, run `systemctl --user daemon-reload`, and restart the dispatcher.
