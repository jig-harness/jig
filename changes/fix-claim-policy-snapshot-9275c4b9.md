---
release: minor
---

### Security

- Claims use Git metadata to select the policy remote, at the address Git
  fetches from. They refuse when the working tree's tracker settings for the
  issue's repository or site, states or labels differ from the claim policy
  snapshot.
  **Breaking:** Claims refuse when no default branch can be read, and claims
  in clones with several remotes require an explicit policy remote.
  **Consumer action:** required at machine. In each clone without a default
  branch, add the trusted remote, fetch it and run
  `git remote set-head <remote> --auto`. In each clone with several remotes,
  run `git config --local jig.policyRemote <remote>` using the trusted
  remote's name.
