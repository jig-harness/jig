---
release: minor
---

### Added

- Configure Anthropic Messages endpoints for Claude Code and OpenAI Responses endpoints for Codex in the machine file, including OpenScale. Each profile pins its endpoint hosts and requires its own entry in the repository's provider allow list. Compatible-profile accounts remain configured, not admitted until their harness request path can refuse cross-host redirects.
