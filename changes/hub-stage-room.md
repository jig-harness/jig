---
release:
  harness: minor
  hub: minor
---

### Added

- The Hub offers a pickup, review, repair round or follow-up only to a host
  whose process reports room for that stage. A dispatcher reports its usable
  slots for each stage after its runners' stages, stage caps, account limits and
  memory room. Hosts that report only their total slots keep their previous
  scheduling.

### Fixed

- A host's `no-capacity` decline is lifted only when it can start the declined
  stage again. An attempt ending for another stage no longer clears it.
