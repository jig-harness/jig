---
release:
  hub: patch
---

### Fixed

- The hub keeps a machine's status report whose account windows name a
  fractional percent, as a provider's usage read may. It stores whole
  percents (a used share rounded down, a reserve to the nearest), where it
  refused the whole report as an internal fault before, so Health kept that
  machine's last accepted accounts and slots.
