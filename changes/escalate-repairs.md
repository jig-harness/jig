---
release: minor
---

### Added

- `accounts[].escalate_repairs` in `dispatch.yaml` and `dispatch.local.yaml`
  keeps conflict and CI-repair re-drives off slower or bounded accounts. It
  defaults to `true` for a `kind: provider` account and `false` for a
  subscription account, and `null` in `dispatch.local.yaml` goes back to that
  default. While an account with `escalate_repairs: false` could take a repair
  re-drive for the repository, accounts that escalate are passed over and the
  re-drive waits for a free seat on the other; with no such account it runs
  on an escalating one, so no pull request strands. A drive running on an
  escalating account in that situation skips its own conflict-resolution pass
  and stops `PR_CONFLICTING` (`9`) so the next tick re-drives the conflict on
  a non-escalating account. See [CONFIGURATION.md](../plugin/CONFIGURATION.md#the-machines-dispatch-file).
