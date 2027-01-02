---
release:
  harness: patch
---

### Added

- `jig models` shows Claude Opus 5.6 and Claude Sonnet 5.6, with their prices,
  limits and efforts from Anthropic's pages. A route or runner may name
  `claude-opus-5-6` or `claude-sonnet-5-6`; each counts in the tier of its family
  (Opus strategic, Sonnet execution) and is no longer refused as an unknown
  model. Jig's own defaults stay on the 5.5 models, but Claude Code 2.1.354 and
  later resolves the `opus` and `sonnet` aliases to 5.6 by itself: name
  `claude-opus-5-5` or `claude-sonnet-5-5` where a route must stay on 5.5.
