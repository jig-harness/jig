---
release: minor
---

`jig worker run` can hand a brief background from the parent session and keep a worker session across runs.

### Added

- `jig worker run --context-file <file>` adds up to 48 KiB of background text, masked for credentials and emails, to every brief's prompt as a section the worker treats as data and not as instructions.
- `jig worker run --session-key <key>` continues the same Claude Code worker session across sequential runs of one parent session (one `--brief`, `--mode ro` or `inplace`), and falls back to a fresh session with the reason in the manifest's `session.note`. Records expire with `workers.ttl`.
- The worker manifest and telemetry record whether context was attached and whether a session was reused.
