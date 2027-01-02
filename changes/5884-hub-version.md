---
release:
  hub: minor
---

### Added

- A signed-in caller can ask the hub which version and source commit it runs.
  A caller that is not signed in gets no answer. The hub, the front and the
  integration runtime answer `--version` on the command line with the same two
  facts.
