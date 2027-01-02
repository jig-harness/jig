---
release:
  harness: minor
---

### Security

- **Breaking:** Jig holds built-in Codex OpenAI provider accounts with an explicit
  `base_url` and default-route Claude Code Anthropic provider accounts with
  `env.ANTHROPIC_BASE_URL` in `settings.json`. The admission reason identifies
  the unguarded route without exposing the configured URL.
  **Consumer action:** required at machine. For the vendor's default endpoint,
  remove the Codex account's `base_url` or the Claude Code account's
  `settings.json` endpoint override. For a custom endpoint, use a provider route
  with a redirect guard.
