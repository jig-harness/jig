---
release:
  plugin: patch
  harness: patch
---

### Fixed

- The Codex rollout quota reader counts a rollout created by another account
  as foreign even when only one side names a user, instead of treating it as
  unattributed. A newer rollout of another account no longer leaves this
  account's usage unknown.
