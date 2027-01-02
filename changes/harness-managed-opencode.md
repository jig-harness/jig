---
release:
  harness: minor
---

### Added

- Added managed OpenCode execution to the
  [standalone harness](../packages/README.md#the-standalone-harness) in the same
  verified bubblewrap isolation as Claude Code, Codex and Antigravity. Work
  orders name OpenCode via `<provider>/<model>[#<variant>]` in
  `execution.model`, the harness reads the runner's `0600` API key file
  (`JIG_OPENCODE_KEY_FILE`) outside the isolation and injects the key only on
  requests forwarded to `JIG_OPENCODE_BASE_URL` (admitting only that base
  address plus optional `JIG_OPENCODE_HOSTS` on `CONNECT` and keeping the key
  file unreachable from inside). `jig limits opencode` answers in
  `jig-runner-limits/v1` (reading OpenCode Go usage windows when applicable and
  `unknown` otherwise), refusals map onto the agreed codes, and `step_finish`
  token counts report under the model's provider prefix. **Consumer action:**
  none.
