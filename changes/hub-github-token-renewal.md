---
release:
  harness: minor
  hub: minor
---

### Added

- The Hub and the host's publisher can work with a GitHub App, whose tokens end
  after an hour. `renew-tokens`, started by a timer of the host, replaces their
  token files well before that, and neither program has the App's private key
  or needs a restart. When no renewal succeeds, pushes and pull requests wait
  for the next token and say why. Personal tokens work as before
  ([setup](../packages/hub/README.md#renewing-the-github-tokens)).
