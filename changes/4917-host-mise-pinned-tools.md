---
release:
  harness: patch
---

### Fixed

- A hosted agent and its workspace setup now find the tools that a repository
  pins in `mise.toml` or `.mise.toml` when the host has those versions installed
  under mise: the same version, with or without a leading `v`, or for a partial
  pin such as `22` the newest installed release it covers. The installations are
  mounted read-only on the sandbox's `PATH`. A pinned tool that the host cannot provide is
  named and refuses the attempt before its agent starts, instead of the agent
  failing later because the program was missing. **Consumer action:** none.
