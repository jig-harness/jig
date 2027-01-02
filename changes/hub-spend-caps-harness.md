---
release:
  harness: minor
---

### Added

- Setting `"metered": true` on a dispatcher runner keeps it from starting
  until the Hub has a spend cap configured for its account
  ([packages/hub/README.md](../packages/hub/README.md#spend-caps-for-metered-accounts)).

### Fixed

- A dispatcher now sees how long the Hub asks it to wait after a refusal. The
  Hub sent the time where the dispatcher did not look.
