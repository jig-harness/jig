---
release:
  harness: minor
---

### Added

- `jig models` shows what Jig knows about each language model: its limits, the effort levels it takes with advice, its price and plan at each supplier, its speed and public scores, and what it is good and bad at. Every fact has a source and the day it was read, and one older than 30 days is marked. An installation replaces single values, adds models and records its own measurements in `~/.jig/models.yaml`. A profile informs a person and changes no route ([Model profiles](../packages/README.md#model-profiles)).
