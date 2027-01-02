---
unreleased: "test-only deadline hook in spec resolver, no user-facing behavior changed"
---

### Changed

- The spec resolver accepts an optional `expire` hook that ends a call at its
  deadline. By default it is still a timer of `deadlineMs`.
