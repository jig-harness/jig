### Changed

- The [M1](../modules/M1-gates-enforcement-ladder/README.md) reference ratchet
  counts the merge base once, not twice, when the base already has the head's
  configuration and support files, every counter succeeded and the commands
  left the base's checkout unchanged. A counting command that keeps state
  outside the checkout must count the same on each run.
