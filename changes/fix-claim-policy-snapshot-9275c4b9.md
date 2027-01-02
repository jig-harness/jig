---
release:
  plugin: minor
  harness: minor
---

### Security

- Claims use Git metadata to select the policy remote, at the address Git
  fetches from. They refuse when the working tree's tracker settings for the
  issue's repository or site, states, labels or relations differ from the
  claim policy snapshot, and when a GitHub key names another repository's
  issue.
  **Breaking:** Claims refuse when no default branch can be read. Claims
  and `tracker start` require an explicit policy remote in clones with
  several remotes.
  **Consumer action:** required at machine. In each clone without a default
  branch, add the trusted remote, fetch it and run
  `git remote set-head <remote> --auto`. In each clone with several remotes,
  run `git config --local jig.policyRemote <remote>` using the trusted
  remote's name.
