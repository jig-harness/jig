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
