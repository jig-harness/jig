---
release: minor
---

### Added

- The hub assigns a renewable owner lease to one dispatcher per repository.
  Owner duties pause when the hub cannot confirm permission. Drives and
  pickups continue. `jig hub release-owner` drains the lease and transfers
  ownership to a machine file, with an undo that waits for every enrolled host.
  **Consumer action:** required at machine. Upgrade enrolled dispatchers
  and let earlier ticks finish before upgrading the hub.
  [Repository owners](../plugin/hub/README.md#repository-owners).
