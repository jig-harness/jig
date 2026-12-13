---
release: minor
---

### Added

- Provider accounts in `dispatch.yaml` (and host-local overrides in `dispatch.local.yaml`) now accept `accounts[].context_window` on harnesses that declare a context-window override (`claude-code`) to pass a gateway or custom model's real token window to dispatched passes via `CLAUDE_CODE_MAX_CONTEXT_TOKENS` (plus `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` when `accounts[].model` carries a `[1m]` suffix with a declared window under 1,000,000), while stripping ambient host values from launches ([configuration reference](../plugin/CONFIGURATION.md#provider-accounts)). **Consumer action:** advised at machine. Set `context_window` on Claude Code provider accounts whose gateway model ID is unrecognized by Claude Code so auto-compaction matches the model's real window.

### Fixed

- Dispatched `claude-code` provider launches now provision workspace trust (`projects["<path>"].hasTrustDialogAccepted: true`) in a fresh claimed profile's `.claude.json` for both the primary repository checkout and the launch workspace before starting a stage, so headless passes honour tracked `.claude/settings.json` permissions without an interactive trust prompt. Existing profiles are never replaced, because Claude Code can update them without participating in Jig's lock. **Consumer action:** advised at machine. Provision every required path before first use of a provider profile.
- Headless subscription launches again leave model selection to their harness. Jig measures and verifies the selected model only where a provider launch needs that enforcement, including accounts that declare `context_window`.
- A drive with a declared Claude Code context window now refuses a CI-repair routing override that would select a different model.
