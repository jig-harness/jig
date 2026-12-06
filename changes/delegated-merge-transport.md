---
release: minor
---

### Added

- The dispatcher can merge eligible pull requests through the configured
  GitHub App. It pins the certified head, reads admission facts within
  60 seconds of sending the merge, and pauses delegated merges on the host
  if it cannot verify the outcome. Any repository's tick applies that pause
  and raises its host-level notice, so a repository the machine no longer
  visits never leaves every merge waiting with no stop and no notice.
