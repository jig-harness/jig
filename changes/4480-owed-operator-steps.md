---
release: minor
---

### Changed

- **`plan_epic.ops_check_command` now also decides whether a merged issue
  closes.** The hosted Hub's follow-up and the skills' post-merge move ask it,
  and the issue closes only on a complete answer with evidence. The Hub's host
  runs the command in an isolated checkout of the managed base branch, without
  a network or a token, so a command that needs either leaves the issue
  waiting. Update the Hub first, then its hosts.

### Fixed

- **An issue whose operator steps are still owed no longer closes after its
  merge.** The Hub's follow-up closed every issue whose criteria its agent
  found met. An issue with the `manual-ops` label or an unticked operator
  checklist now moves to `ops_pending`, with a comment that lists the owed
  steps. `do-item tracker transition <KEY> done --post-merge`, which `do-item`,
  `followup` and `work-batch` close through, refuses such an issue and names
  the state to move it to.
