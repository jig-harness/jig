---
release:
  harness: minor
---

### Changed

- **Breaking:** In the JSON of the audit's `record compare --json`,
  `levels[].current` is the level a module attains now over the prior audit's
  criteria, no longer over today's full catalog. The level over the full
  catalog is in the new field `levels[].currentCatalog`.
  **Consumer action:** required at instructions. Where a script or runbook
  reads `levels[].current` as the level under today's full catalog, read
  `levels[].currentCatalog` instead.
  **Detect:** `text:record compare`, `text:record.ts compare`.

### Fixed

- Audit comparisons (`record compare` and the "Since the last audit" section of
  the audit report) measure both the prior and current records over the prior
  audit's criterion set, so a criterion Jig added after the prior plugin
  version (`since:`) no longer reports a module's attained level as having
  moved down. When added criteria change any module's standing, the table of
  `record compare` shows the level under today's full catalog in its own
  column. The report lists only the modules whose level changed over the prior
  audit's criteria, and adds that column when one of them stands differently
  today; its trend across older records has no such column.
- Audit comparisons report a criterion Jig added after the prior plugin version
  as added by Jig also when either record leaves it `not-examined`. Before, it
  was reported as examined since or no longer examined, or left out of the
  report's tables.
- `record compare` names the criteria that are no longer examined when the
  current record declares no profile, instead of counting them as beyond a new
  target.
