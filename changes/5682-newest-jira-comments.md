---
release:
  harness: patch
---

### Fixed

- An agent that works on a Jira issue gets its newest 50 comments that have a
  text. If Jira does not answer for a part of them, no agent starts on the rest:
  before, it could get old comments as if they were the newest.
