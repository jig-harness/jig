---
release:
  harness: patch
---

### Fixed

- The OpenCode harness's usage reading now keeps the cost that readable steps
  reported when another step has incomplete token or cost data, or when an
  event line is unreadable or overlong, instead of discarding the whole pass's
  usage. The pass's total cost stays unknown and is not estimated from token
  prices, and the provider-pass cost and settlement functions count the
  reported spend beside the pass's reservation. This prepares the provider cap
  for OpenCode passes: nothing in this release launches a pass through this
  reading or writes provider-pass records, which the dispatcher of a later
  release does.
  **Consumer action:** none.
