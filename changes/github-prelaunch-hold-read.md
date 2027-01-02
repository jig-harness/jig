---
release:
  harness: patch
  hub: patch
---

### Fixed

- Before an agent starts on a GitHub issue, the host now refuses the issue when it carries `jig:hold`, the repository's configured dispatch hold label, or its CI hold label (`ci.hold_label` in `.config/jig.yaml`, `ci:hold` by default). It uses the labels that this read already returns, with no extra GitHub request. An assignee does not stop a start.
- An issue refused this way goes back to the offers with its attempt unspent, so it can start once the hold ends.
