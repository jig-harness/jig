---
release: minor
---

A dispatch host can now give each account its own pass deadline.

### Added

- `accounts[].pass_timeout` in `dispatch.yaml` and `dispatch.local.yaml` sets the pass deadline of one account's drive and follow-up passes, as a duration such as `3h` or `10800s`. A host that mixes fast subscription seats with slower `kind: provider` accounts no longer has to pick one deadline for all of them: an account without it keeps the global `DRIVE_PR_PASS_TIMEOUT`, and `pass_timeout: null` in the local file clears a base value. Re-arms, takeovers and follow-ups record the account's deadline, a Codex account with a `pass_timeout` stays admitted for them even when the global deadline is `0`, and pickup and steward passes keep their own deadlines. See [CONFIGURATION.md](../plugin/CONFIGURATION.md).
