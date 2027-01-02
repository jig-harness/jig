---
release:
  plugin: minor
  harness: minor
---

### Fixed

- Repository policy is read from the branch the work merges into, not from
  the default branch, where the two differ. A claim's `do_item.claim_from`,
  `do_item.claim_marker`, `do_item.override_label` and
  `do_item.preflight_command` come from the base `DRIVE_PR_BASE_BRANCH`
  names, else the base the default branch chooses (a
  `pull_requests.base_rules` entry matching the item's labels, then
  `repository.base_branch`), else the default branch. fix-ci's
  `ci.log_command` and the files it runs, a drive's and a follow-up's pull
  request state labels (`dispatch.labels`) and a follow-up's settings come
  from the pull request's base. A base other than the default branch counts
  only where an active branch rule requires a pull request there; a base
  open to direct pushes, such as a stacked layer's branch, keeps the
  default branch's policy. A bypass list does not disqualify a base; one
  that visibly names an actor the default branch's rules do not is named in
  a warning.
  **Consumer action:** advised at configuration. Where
  `pull_requests.base_rules` or `repository.base_branch` names a branch
  other than the default branch, give that branch the policy it should
  enforce and a branch ruleset that requires a pull request.
  **Detect:** `config:pull_requests.base_rules`, `config:repository.base_branch`.
- A known base is fetched before its policy is read, and one that cannot be
  fetched, read or checked refuses, whatever an older copy or the working
  tree says. A pull request retargeted, or an item relabelled to another
  base, during the read refuses too: run the command again.
- A follow-up stops, changing nothing, when the branch its settings come
  from cannot be read. It no longer falls back to the working tree's
  settings or to a file `JIG_OVERLAY` names.
