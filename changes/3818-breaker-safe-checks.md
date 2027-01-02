---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub's configuration file can declare, per breaker key, whether its
  dependency has a safe recovery check (`sources.breakers`). A key held for an
  operator becomes due for its check's probe at the next start whose
  configuration registers that check, and only the probe's success closes the
  hold; an entry for an unknown key refuses the start
  ([setup](../packages/hub/README.md#configuring-the-sources)).
