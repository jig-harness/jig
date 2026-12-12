---
release: patch
---

### Changed

- Removed literal `$ARGUMENTS` placeholders from mid-file prose in `do-item`, `resolve-review-comments`, `resolve-conflicts`, `fix-ci`, and `file-issue` so agent harnesses append invocation arguments at the end instead of invalidating the prompt-cache prefix for the rest of each skill document. **Consumer action:** none.
- Reordered `/jig:review` lens briefs and `/jig:red-team` persona briefs so shared context and reporting rules precede per-lens and per-persona instructions, allowing parallel reviewers to share a prompt-cache prefix. **Consumer action:** none.
- Marked the dispatcher-only `steward` skill with `disable-model-invocation: true` to reclaim always-loaded discovery budget, and scoped `github-actions` with `paths:` for workflow and composite action directories. **Consumer action:** none.
- Removed `turn-budget-guard`'s eager imports of `config-layers` (`js-yaml`) and `drive-pass-guard` (loading the shell parser only when `JIG_DRIVE_PASS_GUARD=1`), and updated `codex-shim` to invoke compatible guards in-process instead of spawning a second Bun runtime on every Codex tool call; a guard whose source cannot be read, or that fails to load in-process, is reported with its cause and the `jig upgrade --codex` fix and still runs as a command. **Consumer action:** none.
