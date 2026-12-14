---
release: minor
---

### Added

- The hub assigns a renewable owner lease to one dispatcher per repository.
  Owner duties pause when the hub cannot confirm permission. Drives and
  pickups continue. `jig hub release-owner --to HOST-ID` drains the lease
  and gives one enrolled host a signed proof for offline ownership until
  its fixed cutoff. An interrupted release can be retried for the same
  host. Undo revokes the proof and waits for every enrolled host.
  **Consumer action:** required at machine. Upgrade enrolled dispatchers
  and let earlier ticks and owner-only passes finish before upgrading the
  hub. Keep one explicit owner until the other candidates verify lease
  support.
  [Repository owners](../plugin/hub/README.md#repository-owners).
