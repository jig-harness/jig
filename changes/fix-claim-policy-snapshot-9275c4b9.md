---
release: minor
---

### Security

- Claims use Git metadata to select the policy remote and refuse when the
  working tree's tracker state settings differ from the claim policy snapshot.
  **Breaking:** Claims in clones with several remotes require an explicit
  policy remote. **Consumer action:** required at machine. Run
  `git config --local jig.policyRemote <remote>` in each affected clone using
  the trusted remote's name.
