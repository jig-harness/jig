---
release:
  plugin: patch
  harness: patch
---

### Security

- A drive and its passes take the settings that judge a pull request from its
  base branch: the reviewer, the scanners, the required checks, the CI hold
  label, the drive's limits and the local validation commands. For a stacked
  pull request they take them, and the size budget, from the integration
  branch, so an unreviewed lower layer cannot drop a required check. The drive
  names the settings that the pull request proposes to change, and stops with a
  reason if it cannot read the configuration or does not find the file that
  should hold it.
