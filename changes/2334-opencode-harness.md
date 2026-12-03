---
release: minor
---

### Added

- OpenCode is a third agent harness, an opt-in trial behind the agent-harness interface: a provider account may name `harness: opencode` with the `melious`, `opencode-go` or `openrouter` provider, flat-rate or pay-per-token, and the dispatcher runs its passes as `opencode run --pure --dir <dir> --format json`. Its launch enables the account's provider alone, keeps OpenCode's state beneath the account's `config_dir` so its caches stay warm across passes, keeps the host's `~/.claude/CLAUDE.md` out of its prompt, and reads the session id and a provider's refusals (429, 402, 401, an entitlement or allowance refused) from the events OpenCode prints. A drive armed from an OpenCode session runs OpenCode passes. See [CONFIGURATION.md § Provider accounts](../plugin/CONFIGURATION.md#provider-accounts). **Consumer action:** none.

### Security

- No launch inherits `MELIOUS_API_KEY`, `OPENCODE_API_KEY` or any `OPENCODE_…` configuration variable from the host unless it is that account's own key. **Consumer action:** none.
