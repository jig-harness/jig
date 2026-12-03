---
release: minor
---

### Added

- The steward can propose releasing a clean pickup claim after an immediate startup or transient tool failure with the existing `settle` remit. Add `retry-followup` to the host's `steward.remit` to allow a bounded extra follow-up after a transient failure. The dispatcher checks current evidence before applying either proposal and frames a need at attended autonomy.
