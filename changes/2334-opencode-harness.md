---
release: minor
---

### Added

- OpenCode 2.x (`>= 2.4.4`) is a third agent harness, an opt-in trial behind the agent-harness interface: a provider account may name `harness: opencode` with the `melious`, `opencode-go` or `openrouter` provider, flat-rate or pay-per-token, and the dispatcher runs its passes as `opencode run --standalone --archived --format json --title <title>`. Before a stage starts, its launch writes global `policies` into `$XDG_CONFIG_HOME/opencode/opencode.json` to allow the account's provider alone and block plugins (outranking any repository `opencode.json`), sets native V2 settings in `OPENCODE_CONFIG_CONTENT` for the provider's base URL, keeps OpenCode's state beneath the account's `config_dir` so its caches stay warm across passes, skips `CLAUDE.md` files via `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` so host `~/.claude/CLAUDE.md` never leaks, and reads the session id, usage (treating `cost === 0` with positive tokens as unpriced) and a provider's refusals (`provider.auth`, `provider.quota`, `provider.rate-limit`) from OpenCode's V2 JSON events. A drive armed from an OpenCode session runs OpenCode passes. See [CONFIGURATION.md § Provider accounts](../plugin/CONFIGURATION.md#provider-accounts). **Consumer action:** none.

### Security

- No launch inherits `MELIOUS_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY` or any `OPENCODE_…` configuration variable from the host unless it is that account's own key. **Consumer action:** none.
