---
release: patch
---

### Security

- A drive and its passes use the pull request's base branch to select the
  reviewer, required checks, CI hold label, drive limits and local validation
  commands. The drive reports proposed changes to those settings and stops
  with a reason if it cannot read the base configuration.
