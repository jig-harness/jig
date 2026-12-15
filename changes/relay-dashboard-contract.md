---
release: minor
---

Extend the dispatch dashboard snapshot, ledger, and hub feed contracts for the Relay dashboard with server-side viewer-grant filtering, per-round evidence and missing-evidence gaps, Merge ranking inputs, durable Inbox metadata, and Health aggregation.

### Added

- Extended `LineSnapshot`, `LineSession`, `LineReady`, `LineDecision`, `LineHost`, and the drive ledger contract with optional backward-compatible Relay fields for per-round new-comment and first-observed unresolved-thread evidence, independent build-failure and merge-conflict states, explicit missing-evidence gaps, change-area risk metadata, structured activity intervals, Merge ranking evidence with confirmed downstream dependency holds and deduplicated high-risk changed line counts, durable Inbox question IDs, option versions, receiver/actor metadata, separate send-submission vs station-receipt tracking, and server-side Health aggregation (stale-host capacity exclusion with partial-coverage flags, `(repo, pr)` merge deduplication, and pooled raw cycle-time medians). **Consumer action:** none.
- Enforced server-side viewer-grant filtering across `StateAnswer`, `RowsAnswer`, `/capacity`, `/receipt`, hub-sourced snapshots and incremental changes so ungranted repositories and out-of-scope machine or fleet details are omitted from both individual records and derived aggregate counts before serialization. The local dashboard reads each viewer's grants from `dashboard.grants` (`all`, a repository list, or `{repositories, fleet}`), applies them through the installed and scheduled reader too, records them in the reader's settings fingerprint, and refuses rows, scoreboards or receipts it cannot scope safely. Act confirmation binds the question ID and option version to the answered decision key and station; dependency-hold references carry the target's repository and copy its metadata only when shared visibility is proven. **Consumer action:** none.
