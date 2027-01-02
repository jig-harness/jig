---
release:
  plugin: patch
---

### Fixed

- The prompt that has an agent set Jig up
  ([plugin README](../plugin/README.md#set-up-from-an-agent-session)) now tells
  you to type `/jig:audit` in Claude Code, where the audit starts only when a
  person asks for it. Before, it told the agent to run the audit itself, which
  Claude Code refuses. In Codex the agent still runs the skill. For a tool
  without plugin support, the prompt now copies the skills from the `stable`
  branch, the version the install commands give, instead of from `main`.
