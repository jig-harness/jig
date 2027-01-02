---
release:
  hub: minor
breaks_older_readers: true
---

### Added

- The Hub starts issues by the declared priorities: the objectives, shares and lanes in each repository's `.config/priorities.yaml`, and on top of them your own record, which you hand over with the new `priorities` command. The holds of each repository in your weights file count, and a `dispatch` still starts a held issue. A repository with ready work waits for at most 4 starts of others. The command also shows what is in force, what started this week, the holds and what does not count, a missing record included. A missing or broken record stops nothing. See [Start work by declared priorities](https://github.com/jig-harness/jig/blob/hub-1.0/packages/hub/README.md#start-work-by-declared-priorities).
