---
release: minor
---

### Fixed

- The post-merge follow-up (`/jig:followup`) no longer reopens an item its
  merge closed to park it in `ops_pending` beside the item it files for an
  unchecked out-of-tree step. Each step a person owes is now tracked in one
  open item: an item carrying the manual-operations label stays open in
  `ops_pending` as the steps' home, and nothing else is filed for them; any
  other item ends at the repository's post-merge state (`done` by default)
  while each step gets an item of its own.

### Added

- `followup.ts item <issue.json>...` plans where each item the merge closes
  ends: its state, whether it stays open, and whether the out-of-tree arm
  files the owed steps or the item holds them. `settle` refuses a merge
  whose items have no plan, and its report (`leftOpen` in `--json`) lists
  every merged item the follow-up leaves open, with its state, what it
  waits on and who closes it. A dispatched follow-up names those items in
  its closing report.
