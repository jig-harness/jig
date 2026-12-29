---
release: patch
---

### Security

- A drive and its passes use the pull request's base branch to select the
  reviewer, required checks, CI hold label, drive limits and local validation
  commands. For a stacked pull request they use the integration branch, so an
  unreviewed lower layer cannot drop a required check. The drive reports
  proposed changes to those settings and stops with a reason if it cannot read
  the configuration.
