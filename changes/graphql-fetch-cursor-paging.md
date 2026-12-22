---
release: minor
---

### Added

- Jig's GitHub fetch transport can read every page of a GraphQL connection.
  Each page uses the shared budget and records its cost. If the read runs out
  of time or reaches the page cap with more results to fetch, it returns a
  failure. **Consumer action:** none.
