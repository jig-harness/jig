### Fixed

- A Hub repair round can publish after its pull request's base branch advances.
  The publisher checks the current protected paths before pushing. If the base
  newly protects a changed file, the owner can approve the same work with
  `approve` on the dispatcher.
