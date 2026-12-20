### Added

- The hosted Hub settles an issue once its pull request is merged or closed, also
  when that happened while the Hub was down, and Relay says which it was. A
  merged issue is not offered again. One closed without a merge waits for a
  person's retry.
- Each merge gets one follow-up on the enrolled host. An agent reads what was
  merged, and after `approve <id>` the publisher files issues for what was
  deferred, comments on the issue and closes it. A reverted merge closes
  nothing. The token in `publisher.json` now also needs write access to issues.
