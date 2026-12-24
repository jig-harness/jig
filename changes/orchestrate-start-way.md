---
release: minor
---

### Changed

- `/jig:orchestrate` finds out how agreed work starts before it files anything, and says which way it found: through the repository's Hub when the Hub names the repository, by the configured dispatch identity otherwise, or, with neither or when the Hub's answer does not settle it, it files the work and asks you how to start it. Its new `start-way` script decides from `jig hub hello --json` and `dispatch.identity`.
