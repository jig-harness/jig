---
unreleased: "repository documentation and internal tooling (modules, tools)"
---

### Changed

- The [M1](../modules/M1-gates-enforcement-ladder/README.md) reference ratchet
  can count the merge base once, not twice, when a change leaves the
  configuration and support files alone. It does so only when each command in
  the wiring has `repeatable` with the files that pin its tools' versions, such
  as `["bun.lock"]`. That states that the command counts the same on every run
  over the same files. It takes effect once it is on the base branch, and a
  change to one of those files still has the base counted twice. Without it
  nothing changes.
