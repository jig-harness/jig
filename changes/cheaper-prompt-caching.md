---
release:
  plugin: patch
  harness: patch
---

### Changed

- A Hub order that runs on Claude Code starts with about a third less context: it is offered only the tools it may use, and none of the skills that Claude Code brings along. Its prompt cache is written for five minutes instead of an hour, which costs less for work that takes minutes.
- `drive-pr` has Claude Code keep a pass's prompt cache for an hour on every kind of account. An account on an API key or usage credits got five minutes and paid for the whole context again after each longer wait. Set `CLAUDE_CODE_PROMPT_CACHE_TTL` to choose for yourself. **Consumer action:** none.
- `do-item` tells an implementer that runs as a Claude Code subagent to run a long check in slices of four minutes, so that its prompt cache does not run out during the wait.

### Fixed

- When the machine had no count of its own for an order that ran on Codex, the tokens read from the prompt cache were reported a second time as input. Token totals in Health, and spend held against a limit, then came out too high. Runs already recorded keep their old counts.
