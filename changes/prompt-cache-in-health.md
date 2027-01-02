---
release:
  harness: minor
  hub: minor
---

### Added

- Health shows how much of the input the models read back from their prompt cache over the last seven days, by the model a run used most: the share, the new input per model call, and how often a run lost its cache because it waited longer than the provider keeps it or its prompt changed. The card is for people who see the whole fleet and every repository the Hub serves or the figures cover.
- A dispatcher reports how often an attempt lost its prompt cache, for Claude Code, Codex and OpenCode. Hosts and Hub can be updated in any order: an older Hub gets the report without this count, and until a host is updated the card shows a dash for it.
