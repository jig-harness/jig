---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The hosted Hub can offer GitHub issues to its enrolled host without a command.
  Set `pickupLabel` in the Hub's GitHub source, and every open issue with that
  label is offered once nothing holds it: no `jig:hold` label, no hold or stop,
  and no open issue that blocks it. Each issue is started once. The existing
  plugin remains the production dispatcher.
