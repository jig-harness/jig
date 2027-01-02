---
release:
  harness: minor
---

### Added

- Review agents can now mark an incorrect review comment as `rejected` (`rejected: true` in the local reply draft with non-blank reply text and never together with a fix commit for that thread, or `disposition: "rejected"` with a reply in managed hand-ins), without changing existing forge thread resolution rules.
- Review-round proposal results sent to the Hub (`work.result`) now include an optional `reviewAnswers` list (at most 200 unique `{ threadId, answer }` entries, one per thread, using `fixed`, `answered`, `deferred`, `person`, or `rejected`, with no comment text, path, or login), falling back cleanly for older Hubs and older dispatchers/harnesses.
