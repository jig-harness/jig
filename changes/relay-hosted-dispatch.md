---
release:
  hub: patch
breaks_older_readers: true
---

### Fixed

- Browser operators can dispatch hosted GitHub issues from Relay. Set
  `sources.github.pickupLabel` to enable it. Relay adds that label with
  your GitHub credential, and the Hub evaluates the issue before offering
  it to a host.
