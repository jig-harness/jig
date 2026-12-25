### Changed

- The [M1](../modules/M1-gates-enforcement-ladder/README.md) reference ratchet
  can count the merge base once, not twice, when a change leaves the
  configuration and support files alone. It does so only when each command in
  the wiring is marked `repeatable: true`, which states that it counts the same
  on every run over the same files. The mark takes effect once it is on the
  base branch. Without it nothing changes.
