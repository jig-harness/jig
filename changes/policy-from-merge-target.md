---
release: minor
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
  only where the forge takes changes into it by pull request only (a branch
  ruleset's pull request rule); a base open to direct pushes, such as a
  stacked layer's branch, keeps the default branch's policy. A known base
  that cannot be read or checked refuses, whatever the working tree says.
  **Consumer action:** advised at configuration. Where
  `pull_requests.base_rules` or `repository.base_branch` names a branch
  other than the default branch, give that branch the policy it should
  enforce and a branch ruleset that requires a pull request.
  **Detect:** `config:pull_requests.base_rules`, `config:repository.base_branch`.
