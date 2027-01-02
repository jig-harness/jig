---
release:
  plugin: minor
  harness: minor
  hub: minor
---

### Changed

- `/jig:orchestrate` finds out how agreed work starts before it files anything, and says which way it found: through the repository's Hub when the Hub names the repository, by the configured dispatch identity when no Hub is set up, or, with neither or when the Hub's answer does not settle it, it files the work and asks you how to start it. Its new `start-way` script decides from the Hub's greeting, which now names the repositories a command-line token may see when asked, and `dispatch.identity`.
