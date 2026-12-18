---
release: patch
---

The local skills no longer import the dispatcher library for the helpers and
records they share with it.

### Changed

- `do-item`, `drive-pr`, `followup` and `audit` read the `dispatch` section's
  tracker, state-label, adoption and pickup-state settings through one narrow
  reader in `do-item`. It leaves the dispatcher's own keys (waits, overlap,
  pool, redrive and the rest) to the dispatcher, so `audit` and `do-item`'s
  start rules no longer refuse a mistyped dispatcher-only key; the dispatcher
  still does.
- The shared helpers (owed-step and follow-up arm parsing, pickup-refusal
  reasons, durations, failure text, the default-branch label and config
  reads) moved into `plugin/shared/` and the skills' own `scripts/lib/`; their
  behaviour is unchanged.
