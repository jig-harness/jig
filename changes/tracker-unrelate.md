---
release: minor
---

### Added

- The tracker interface removes a `blocks` relation: `unrelate(key, "blocks", target)`
  on GitHub Issues (its issue dependency), Linear (its relation) and Jira (each
  link of a type `issue_tracker.jira.link_types.blocks` lists), and
  `tracker.ts unrelate <issue-key> blocks <target-key>`, which prints
  `removed: false` and writes nothing when the tracker holds no such relation.
  Each removal goes through the adapter's transport and is counted in the cost
  ledger. Nothing calls it yet; the epic planner will.
