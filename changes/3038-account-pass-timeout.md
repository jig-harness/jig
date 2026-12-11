---
release: minor
---

A dispatch host can now give each account its own pass deadline.

### Added

- `accounts[].pass_timeout` in `dispatch.yaml`, or `accounts.<name>.pass_timeout` in `dispatch.local.yaml` (whose accounts are a mapping keyed by account name, not a list), sets the pass deadline of one account's drive and follow-up passes, as a duration such as `3h` or `10800s`. A host that mixes fast subscription seats with slower `kind: provider` accounts no longer has to pick one deadline for all of them: an account without it keeps the global `DRIVE_PR_PASS_TIMEOUT`, and `pass_timeout: null` in the local file clears a base value. Re-arms, takeovers and follow-ups record the account's deadline, a Codex account with a `pass_timeout` stays admitted for them even when the global deadline is `0`, and pickup and steward passes keep their own deadlines. See [CONFIGURATION.md](../plugin/CONFIGURATION.md).

### Changed

- The load factor's accounts gauge (`load.enforce`) counts an account's slots toward the drive or follow-up pass it keeps them free for only when the account serves that stage, so a pickup no longer takes the last slot a drive could use while the gauge believed an account narrowed to other stages held one. The validation forecast judges a drive pass by the deadline it runs under, its account's `pass_timeout` where it sets one, not the global pass deadline.
