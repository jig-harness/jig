---
release: patch
---

### Fixed

- When `jig worker` writes a `pass_usage` row, it uses the canonical harness name (`claude`, `codex` or `opencode`) and installed plugin release; historical Claude worker rows are read under the canonical harness name too, keeping dispatcher usage and capacity aggregations aligned across stages.
- `jig worker` now stops a started redirect-guard forwarder and preserves resolved secrets for redaction when a parent signal arrives during launch preparation, and reports an uncleaned partial worktree when `git worktree add` fails in `patch` mode so `tree_clean` fails closed.
- `jig worker` avoids doubling a leading one- or two-digit numeric prefix when deriving brief IDs (for example `01-smoke.md` becomes `01-smoke` instead of `01-01-smoke`).
- Dispatcher and worker duration settings (including `workers.ttl` and `jig worker run --timeout`) now accept day units (`d`, up to `24d`) in addition to `s`, `m` and `h`.
- The audit configuration check now accepts all zero-valued `dispatch.overlap.patience` forms the dispatcher accepts, including numeric and unitless zero.
