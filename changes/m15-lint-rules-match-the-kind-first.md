### Changed

- Two of the [M15](../modules/M15-contracts-errors/README.md) reference lint
  rules, `no-message-branch` and `no-bare-throw-error`, take less processor time.
  They match the kind of node before its text, and report the same findings.
