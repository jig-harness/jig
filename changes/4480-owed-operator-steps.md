---
release:
  plugin: minor
  harness: minor
  hub: minor
---

### Changed

- **`plan_epic.ops_check_command` now also checks proposed post-merge
  closes.** The hosted Hub's follow-up and the skills' post-merge move ask
  it for a complete answer with evidence. The Hub's host runs it in an
  isolated checkout of the managed base branch and reports the status
  without quoting its output. The publisher checks eligibility again
  before handing over a close. Update the Hub first, then its hosts.

### Fixed

- **An issue whose operator steps are still owed no longer closes after its
  merge.** The Hub's follow-up closed every issue whose criteria its agent
  found met. An issue with the `manual-ops` label or an unticked operator
  checklist now stays open and moves to `ops_pending` where the tracker
  supports it. A comment explains what is owed. `do-item tracker transition <KEY> done --post-merge`, which `do-item`,
  `followup` and `work-batch` close through, refuses such an issue and names
  the state to move it to. The hosted publisher and standalone `do-item`
  pull-request planner use a GitHub issue reference when an automatic close
  would skip an owed step or a configured post-merge check. The standalone
  planner also uses a reference when it has no issue facts or when the
  issue's description is missing from them. A merge from the dashboard into
  the default branch waits while it would close an issue that may still owe a
  step, also for a pull request opened earlier, and the Merge page says what to
  change. An issue of another repository follows that repository's own
  `.config/jig.yaml`. The host reads those issues with its publisher token, so
  give that token read access to issues, and to the contents of other
  repositories whose issues your merges close, before you update a host that
  sends merges: without it, these merges wait.
