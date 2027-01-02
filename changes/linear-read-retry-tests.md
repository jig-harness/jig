---
unreleased: "tests-only, no shipping product files changed"
---

### Fixed

- The Linear transport regression tests cover a read that still meets 503
  after its one retry, and an abort during the wait before that retry, so a
  change that retries again or sends another request after cancellation fails
  the suite. **Consumer action:** none.
