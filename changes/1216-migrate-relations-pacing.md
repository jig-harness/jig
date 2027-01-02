---
release:
  harness: patch
---

### Changed

- GitHub related-issue migration (`do-item tracker migrate-relations`) paces
  its content-creating writes at least nine seconds apart, leaving room
  under GitHub's per-minute and per-hour limits for other processes on
  the credential. A rate-limit refusal stops the run cleanly, reports where it
  stopped and in `stopped.retryAt` when to run again, and a later run resumes
  without writing a link twice, even on issues with more than 100 native
  links. The migration posts a separate comment to supersede confirmed
  link markers, preserving edits to the originals. `--dry-run` reports `writes` and
  `expectedDurationMs` for a real run. **Consumer action:** none.
