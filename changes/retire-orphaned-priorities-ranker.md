---
release:
  plugin: patch
  harness: patch
---

### Removed

- The unused priorities ranker modules under `plugin/shared/priorities/` (`ranker.ts`, `classify.ts`, `hash.ts`, `snapshot.ts`, and `week.ts`) leave the plugin; `/jig:priorities` keeps `lanes.ts`, `record.ts`, `weights.ts`, and `local.ts` for record and weights validation.

### Changed

- Plugin documentation, skill instructions, and protocol chapters (`followup-claim`, `needs-and-answers`) qualify removed `jig dispatch` subcommands as belonging to `main`'s release.
