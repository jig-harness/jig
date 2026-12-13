---
release: minor
---

Compact and bound agent-facing script stdout payloads across the plugin's skills and dispatch commands to reduce per-turn context spend.

### Added

- `steward`: added `steward.ts inspect <launch-id> <token> <target-or-record-id-or-collection>` (plus `--full` and `--pretty` on `read`) so a steward pass can pull full transcript excerpts, output tails, history entries or one trimmed collection on demand after reading the bounded summary index. **Consumer action:** none.
- `resolve-review-comments`: added `--resolved-summary` and `--raw-bodies` to `list-unresolved-threads.ts` so callers that only need resolved-thread index context (`followup`, `resolve-review-comments` reversal checks, `drive-pr` human-thread checks) avoid loading full multi-round comment history. **Consumer action:** none.
- `audit`: added `record.ts slice <draft> --surveys <dir>` and `--modules <M0,...>` so parallel survey subagents read only their assigned modules' criteria instead of the entire draft record. **Consumer action:** none.

### Changed

- Agent-facing JSON scripts under `plugin/skills/` now emit compact single-line JSON by default, preserving 2-space indentation behind `--pretty` or `JIG_PRETTY_JSON=1`; `jig dispatch` commands take the environment variable only. **Consumer action:** none.
- `steward.ts read` now prints a bounded summary index (at most 30,000 bytes of stdout, its newline included) with `inspect` pointers for bulky transcript excerpts, output tails, history rows and historical targets while keeping the authoritative full digest in the host database. **Consumer action:** none.
- `list-unresolved-threads.ts` now strips collapsible bot walkthrough and duplicated AI-agent prompt blocks from bot-authored comments by default while preserving human comments, committable suggestions, hidden markers and a block that is the comment's only content, and carries the outcome reply's own markers and preview. **Consumer action:** none.
- `list-unresolved-threads.ts --resolved-summary` reads an outcome with the same grammar `reply-to-thread.ts` validates a posted reply with, carries the outcome reply's leading lines within 200 characters rather than its first line alone — so the issue key a deferral filed is visible when it sits below the outcome token — adds `outcomeUnverified` when any later reply whose author permission could not be read may have superseded the trusted outcome, and marks a record its previews cannot stand for with `fullReadRequired` and the `fullReadReasons` that send the reader to the full thread. **Consumer action:** none.
- **Breaking:** Deduplicated sibling JSON structures in `summary-findings.ts` (`unaddressed` lists fingerprints, `ignoredBacklog` omits comment prose), `get_issue.ts` (`sub_issue_analysis` references child issue keys instead of repeating child objects), and `change-areas` `emit.ts` (`flags` omits unset entries). **Consumer action:** required at instructions. Read an absent `flags` area as not set rather than unknown, and resolve a child key through `get_issue.ts` before reading the child's title or state; the shipped do-item and change-areas instructions say so. **Detect:** `text:every area: affected or not`, `text:key, title and state`.
- `review`'s `effective-diff.ts` now excludes lockfiles, minified/vendored bundles and base-catalog generated outputs from raw patch bodies and applies a deterministic 200,000-byte (200 KiB is 204,800) file-boundary cap on raw patch text, with a bounded `# ` stat footer for omitted files whose complete list stays in the session's own artifact; a `--files` read is never capped. The session's complete diff holds every touched path's patch, and each lens brief names it for the files the bounded diff leaves out. A lens brief run on a `jig worker` gets a copy that appends the complete diff and the omitted-path list under their paths, since a worker may be refused a read outside its reviewed tree. **Consumer action:** none.
