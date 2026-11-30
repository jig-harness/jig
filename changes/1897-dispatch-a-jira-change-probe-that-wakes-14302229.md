---
release: minor
---

### Added

- Jig's dispatcher checks served Jira projects for updates on a separate timer and wakes each repository in a project scope when an issue changes. The probe defaults to five minutes and uses Jira's hourly quota headers when available to calculate its minimum interval.
  **Consumer action:** advised at machine. Run `jig dispatch install --yes` on hosts that serve Jira to install the probe's timer.
