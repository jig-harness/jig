---
release:
  hub: minor
---

### Added

- The installed Hub can use a GitHub App's delivery log to recover refused
  webhooks. It resumes after restarts, reconciles the repository's open issues
  and pulls when the log leaves a gap, and logs webhook refusals without their
  contents.
  Without an App key it logs that this repair is off. The hourly scan now reads
  every open pull request, so one whose webhook was lost still becomes known.
