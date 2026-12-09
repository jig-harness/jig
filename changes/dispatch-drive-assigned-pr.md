---
release: minor
---

### Added

- `jig dispatch` now reads pull request assignees (from the forge and the hub) and arms any open same-repository pull request with no drive ledger assigned to a served person's forge login (`serve[].forge` in `~/.jig/dispatch.yaml`), even when the pull request was opened outside `/jig:do-item`, by another author or bot, or outside `dispatch.adopt.within`, while still respecting `jig:hold` (read only with the dispatch labels on), `dispatch.labels.only_labeled`, and once-per-head arming ([CONFIGURATION.md](../plugin/CONFIGURATION.md#the-machines-dispatch-file)).
