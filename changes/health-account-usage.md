---
release:
  harness: patch
  hub: patch
---

### Changed

- Health lists accounts first and shows remaining usage, reset times and reserves there. Machines group models using the same sign-in under one account. Set `account.name` and `account.provider` in the machine configuration to choose the displayed name.
- Health shows Antigravity's separate usage windows by model group. Each model uses its own group's limits.
- A Claude usage reading can age while work continues. Health keeps the last reading and explains when Claude Code can renew access and when a person needs to sign in.

### Fixed

- Health reads the selected model from the launch when a run did not report token usage. A single count covers older runs without a recorded model.
