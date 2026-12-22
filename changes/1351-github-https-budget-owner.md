---
release: patch
---

### Fixed

- GitHub GraphQL requests governed through `httpsGovernance` now share the
  established quota owner's budget record rather than reading only the bare
  token key, so a rate-limit hold recorded by a `gh` process stops HTTPS
  requests in other processes until the reset passes. **Consumer action:** none.
