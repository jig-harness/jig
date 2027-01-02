---
release:
  hub: minor
---

### Added

- The [design for rolling upgrades](../design/hub-rolling-upgrades.md) of a
  running Hub, and the signed files it rests on: a release manifest that covers
  every package, a transition that lists each tested combination between two
  releases, and revocations with a statement that the list is complete. Only a
  Hub that names a release key reads them.
