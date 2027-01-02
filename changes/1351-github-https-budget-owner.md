---
release:
  harness: patch
---

### Fixed

- GitHub GraphQL requests governed through `httpsGovernance`, and the GitHub
  reads of a local run, now share the established quota owner's budget record
  rather than reading only the bare token key, so a rate-limit hold recorded by
  a `gh` process stops HTTPS requests in other processes until the reset
  passes. A hold already recorded under the token's own key is carried into the
  owner's record before the first request. **Consumer action:** none.
