---
release: patch
---

### Removed

- The orphaned priorities ranker modules under `plugin/shared/priorities/` (`ranker.ts`, `classify.ts`, `hash.ts`, `snapshot.ts`, and `week.ts`) and their tests leave `hub-1.0`: the `/jig:priorities` skill keeps `lanes.ts`, `record.ts`, `weights.ts`, and `local.ts` for record and weights validation.

### Changed

- Kept plugin documents, protocol chapters (`followup-claim`, `needs-and-answers`), and shared module comments qualify removed `jig dispatch` subcommands as belonging to `main`'s release, and hub design links to deleted files point to the frozen `v0.442.5` release.
