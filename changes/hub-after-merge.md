---
release:
  harness: minor
  hub: minor
---

### Added

- The hosted Hub settles an issue once its pull request is merged or closed, also
  when that happened while the Hub was down, and Relay says which it was. A
  merged issue is not offered again. One closed without a merge waits for a
  person's retry.
- With exactly one enrolled host, each merge gets one follow-up. An agent reads
  what was merged and proposes a comment, issues for what was deferred, and
  whether to close the issue. The publisher writes them, after `approve <id>`
  unless the owner turned the approval off. The issue stays open when the merge
  was reverted. The token in `publisher.json` now also needs write access to
  issues.
