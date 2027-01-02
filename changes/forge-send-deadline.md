---
release:
  harness: patch
---

### Fixed

- A cancelled or expired drive read can no longer start a GitHub request
  after waiting for identity discovery, pacing, or budget admission.
- Cancelling a drive's GitHub read ends a request already under way. A drive
  that loses its lock while it checks for missing workflow runs stops reading
  the base branch's label settings at once. The drive changes the parked
  decision for missing or skipped required runs only when it can confirm
  ownership in the same transaction as the change.
