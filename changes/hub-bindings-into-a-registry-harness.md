---
release:
  harness: patch
---

### Added

- Each pull request the hosted publisher opens ends with a hidden comment that
  names the Hub that opened it, and a local `jig` run without a Hub is refused
  when one of the newest 100 open pull requests carries such a name
  ([limits](../packages/hub/README.md#binding-a-source)).
