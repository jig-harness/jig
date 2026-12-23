### Fixed

- A hosted agent and its workspace setup now find the tools that a repository
  pins in `mise.toml` or `.mise.toml` when the host has the same exact versions
  installed under mise. The installations are mounted read-only on the sandbox's
  `PATH` at the pinned versions. A pinned tool that the host cannot provide is
  named and refuses the attempt before its agent starts, instead of the agent
  failing later because the program was missing. **Consumer action:** none.
