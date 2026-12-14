---
release: minor
---

### Added

- Enrolled dispatchers wake repositories from the hub’s change feed (`probe:hub`),
  bounding each held scope request inside the shortest enabled probe interval and
  sharing same-cycle answers across sibling service probes. When the hub does not
  answer, each due service probe immediately activates the hub’s shared-budget
  host counts and falls back within its divided request budget, and a probe that
  cannot keep its record says on stderr what it saw was not kept. The feed carries
  forge and Linear changes only, so a Jira probe keeps its own job and reads with
  the host's divided share of the budget the hosts share, and a Linear queue wakes
  the checkout its `serve_defaults` namespace names it for. A configured checkout
  whose repository cannot be read, or that is no longer a repository, is reported
  unread and the cursor holds for the next run.
