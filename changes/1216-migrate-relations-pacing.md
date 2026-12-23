---
release: patch
---

### Changed

- GitHub related-issue migration (`do-item tracker migrate-relations`) paces
  its content-creating writes at least one second apart, staying under
  GitHub's secondary rate limit with headroom for other processes on the
  credential. A rate-limit refusal stops the run cleanly, reports where it
  stopped and in `stopped.retryAt` when to run again, and a later run resumes
  without writing a link twice, even on issues with more than 100 native
  links. The migration rereads comments after pacing and supersedes only
  the confirmed link markers still present. `--dry-run` reports `writes` and
  `expectedDurationMs` for a real run. **Consumer action:** none.
