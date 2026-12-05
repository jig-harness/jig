---
release: minor
---

### Added

- Set account slot caps, priorities enforcement, load enforcement and the
  load threshold in the host's untracked `$JIG_HOME/dispatch.local.yaml`.
  The dispatcher reads it on every tick and reports where each override
  came from. A slot cap of zero holds an account out of new launches.
