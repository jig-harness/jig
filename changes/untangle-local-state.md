---
release:
  harness: patch
---

The local skills no longer import the dispatcher library for the helpers and
records they share with it.

### Changed

- `do-item` reads the `dispatch` section's tracker, state-label, adoption and
  pickup-state settings through one narrow reader, which `audit` and
  `drive-pr` also use: `audit` for its section check, and `drive-pr` for the
  pull request state labels its drive and follow-up writers and its zero-run
  park read from the default branch. The reader leaves the dispatcher's own
  keys (waits, overlap, pool, redrive and the rest) to the dispatcher, so
  `audit` and `do-item`'s start rules no longer refuse a mistyped
  dispatcher-only key, and a drive writes its labels from valid label
  settings even where the dispatcher would refuse the whole section. The
  dispatcher still refuses it, and `audit` reports that it leaves those
  settings unchecked.
- The shared helpers (owed-step and follow-up arm parsing, pickup-refusal
  reasons, durations, failure text, the default-branch label and config
  reads) moved into `plugin/shared/` and the skills' own `scripts/lib/`; their
  behaviour is unchanged.
