---
release:
  plugin: minor
  harness: minor
---

### Fixed

- **Breaking:** Copied M5 and M7 checks can now turn red. M5's
  `adr-rules-check` exits 2 on unreadable input, an empty catalog, unknown
  keys or severities, missing or invalid patterns and missing files unless
  Git confirms deletion. A pass reports rule and file counts. YAML reads
  `[0-9]` as a list, so put it in quotes (`'[0-9]'`). Write each
  pattern and exclusion on one line in single quotes. A parsed line break
  in `pattern` or an exclusion gives exit 2. The authoring validator now
  rejects unknown catalog and pattern-rule fields too. Both readers accept
  `tier`, `interpreter: yaml`, `semantic_rules` and `adr_summaries`.
  M5's skeleton gate requires a change to the matching entry or an approved
  record. Comments, reordering and unrelated edits no longer count. A destination
  entry records a move for the source only when the destination gains coverage.
  M7 now flags `issue_comment` and `workflow_run` workflows that pair a
  pull ref or triggering run head with a run step or local action, even across jobs.
  **Consumer action:** required at instructions. Update copied checks and
  their runbooks together. Copy `plugin/shared/adr-rule-fields.ts` with the shared
  helpers and vendored YAML reader as shown in M5's copy instructions.
  Name the affected contract in inventory edits and keep privileged
  checkouts on the base.
