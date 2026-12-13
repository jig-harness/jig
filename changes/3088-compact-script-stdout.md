---
release: minor
---

Compact and bound agent-facing script stdout payloads across the plugin's skills and dispatch commands to reduce per-turn context spend.

### Added

- `steward`: added `steward.ts inspect <launch-id> <token> <target-or-record-id>` (plus `--full` and `--pretty` on `read`) so a steward pass can pull full transcript excerpts, output tails or history entries on demand after reading the bounded summary index. **Consumer action:** none.
- `resolve-review-comments`: added `--resolved-summary` and `--raw-bodies` to `list-unresolved-threads.ts` so callers that only need resolved-thread index context (`followup`, `resolve-review-comments` reversal checks, `drive-pr` human-thread checks) avoid loading full multi-round comment history. **Consumer action:** none.
- `audit`: added `record.ts slice <draft> --surveys <dir>` and `--modules <M0,...>` so parallel survey subagents read only their assigned modules' criteria instead of the entire draft record. **Consumer action:** none.

### Changed

- Agent-facing JSON scripts across `plugin/skills/` and `plugin/dispatch/` now emit compact single-line JSON by default, preserving 2-space indentation behind `--pretty` or `JIG_PRETTY_JSON=1`. **Consumer action:** none.
- `steward.ts read` now prints a bounded summary index (at most 30,000 bytes by default) with `inspect` pointers for bulky transcript excerpts, output tails, history rows and historical targets while keeping the authoritative full digest in the host database. **Consumer action:** none.
- `list-unresolved-threads.ts` now strips collapsible bot walkthrough and duplicated AI-agent prompt blocks from bot-authored comments by default while preserving human comments, committable suggestions and hidden markers. **Consumer action:** none.
- Deduplicated sibling JSON structures in `summary-findings.ts` (`unaddressed` lists fingerprints and `ignoredBacklog` omits comment prose), `get_issue.ts` (`sub_issue_analysis` references child issue keys instead of repeating child objects), and `change-areas` `emit.ts` (`flags` omits unaffected `false` entries). **Consumer action:** none.
- `review`'s `effective-diff.ts` now excludes lockfiles, minified/vendored bundles and base-catalog generated outputs from raw patch bodies and applies a deterministic 200 KiB file-boundary byte cap with a `# ` stat summary footer for omitted files. **Consumer action:** none.
