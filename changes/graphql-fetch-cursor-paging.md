---
release:
  harness: minor
---

### Added

- Jig's GitHub fetch transport can read every page of a GraphQL connection.
  Each page records its cost, and is admitted against the shared budget when
  the transport is given one (`governor`); without one, pages are sent
  unbudgeted. If the read runs out of time or reaches the page cap with more
  results to fetch, it returns a failure. **Consumer action:** none.
