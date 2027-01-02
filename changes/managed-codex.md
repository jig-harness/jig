---
release:
  harness: minor
---

### Added

- **Managed Codex.** The standalone harness runs a hosted Hub's work with
  Codex as well as with Claude Code, in the same checked isolation on Linux. It
  uses a Codex sign-in of the Hub's own, which the agent never sees. `jig limits
  codex` says whether that account could take work now.

### Changed

- A usage limit that Claude Code or Codex reaches ends a managed order with a
  refusal that names when the limit resets, and not as a failed attempt.
