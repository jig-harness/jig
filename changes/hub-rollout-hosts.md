---
release:
  harness: minor
  hub: minor
---

### Added

- A host can take part in a [rolling upgrade](../packages/hub/README.md#move-a-host):
  with `installation` in its configuration the dispatcher tells the Hub which
  packages it runs, and `switch` takes the host out of work until its packages
  are replaced. Without that field nothing changes.
