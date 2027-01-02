---
release:
  plugin: patch
  harness: patch
---

### Fixed

- In Common Changelog, the `changelog` check refuses a note without `authors:`
  on a bot's pull request when the repository allows squash merging, even if a
  person committed the note. The squash makes the bot the note's only author,
  so the check used to pass and the release step then refused the note. The
  author comes from the `pull_request` event, or from the action's new
  `pr-author` input (`--pr-author` on the command line).
