---
release: minor
---

### Added

- A dispatcher tells the Hub what every attempt used, also one that failed or
  was stopped: input, cache reads and writes, output, calls, turns and the
  model that answered, for Claude Code, Codex, OpenCode and Antigravity.
  Sub-agents of Claude Code and Codex are included. A count that the program
  does not state stays unknown. An older Hub gets the report without calls and
  turns, so hosts and Hub can be updated in any order
  ([what an attempt used](../packages/README.md)).
