---
release:
  hub: patch
---

### Fixed

- The Hub installer prepares the signed harness for Claude Code or Codex and reports the agents' scheduled jobs. It prints the full commands to register the clone for scheduled collection and allow dependency folders when workspace setup needs them. These folder names apply to every repository on the agents' installation. The installer reports the names it removes on a later run.
