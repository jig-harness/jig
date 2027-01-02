---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The hosted Hub’s SQLite storage checks the instance identity before accepting work. Competing claims for the same branch or tracker assignment can have only one winner.
- Trusted reads can confirm connector hints even when the two sources use different revision sequences. A connector hint or webhook keeps work ineligible until the source integration records a trusted read bound to the current watermark. A destination confirms a grant change against the exact state it applied.
