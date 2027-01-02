---
release:
  harness: minor
  hub: minor
---

### Added

- Use Antigravity (`kind: "antigravity"`) as a runner of the hosted Hub's
  dispatcher with `gemini-*` models and a per-runner `JIG_ANTIGRAVITY_HOME`
  sign-in directory. Work shows Antigravity beside its model, and service
  restarts settle interrupted Antigravity launches without a reboot.
  **Consumer action:** none.
- Use OpenCode (`kind: "opencode"`) as a runner of the hosted Hub's dispatcher
  with `<provider>/<model>` names, an HTTPS `baseUrl`, and a private `signIn`
  key file passed to that runner's harness alone (`JIG_OPENCODE_BASE_URL` and
  `JIG_OPENCODE_KEY_FILE`). Work shows OpenCode beside its model, and service
  restarts settle interrupted OpenCode launches without a reboot.
  **Consumer action:** none.
- Allow a `claude` runner to name an HTTPS `baseUrl`, a required `signIn` key
  file, and the provider's own model name. The dispatcher passes only
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, and an empty `ANTHROPIC_API_KEY`
  to that runner's harness, and the harness starts `claude-code` against that
  base host alone. **Consumer action:** none.
- A runner whose agent waits for its account until the attempt's deadline is
  passed over from then on: the harness names the account's limit or refused
  sign-in as the reason, and not the deadline. **Consumer action:** none.
- Antigravity may also reach `daily-cloudcode-pa.googleapis.com`, which `agy`
  1.6.0 and later ask first and cannot start without. **Consumer action:** none.
