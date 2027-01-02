---
release:
  harness: patch
---

### Fixed

- The Hub dispatcher refuses pickups for Haiku and Luna runners and warns at startup if they serve repairs. Models without a known tier are reported as not classified and remain eligible. If a pickup runner is refused, remove pickup from its stages or choose another model. **Consumer action:** none.
