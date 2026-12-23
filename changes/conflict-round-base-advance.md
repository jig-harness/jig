### Fixed

- A conflict-resolution repair round publishes its merge after its pull
  request's base branch advances while still containing the merged base
  commit. The publisher rechecks the pull request's head and the current
  policy before pushing, and another conflict round starts only when the forge
  still reports a conflict.
