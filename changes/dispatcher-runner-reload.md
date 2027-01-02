---
release:
  harness: minor
  hub: minor
---

### Added

- Reload a running dispatcher's runner stages, tiers, stage caps, reserves and
  weights with a signal. New offers use the reloaded settings while existing
  attempts continue with the settings they started with.
