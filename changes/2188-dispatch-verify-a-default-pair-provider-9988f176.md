---
release: patch
---

### Security

- Check the Claude Code and Codex account settings before admitting a provider account that relies on its harness's default endpoint. Hold the account when its configured route cannot be verified against the provider's approved hosts. **Consumer action:** required at machine. When a provider account no longer starts, correct or remove the unapproved endpoint in its settings, or add the intended host to `provider_hosts`.
