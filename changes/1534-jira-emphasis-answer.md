---
release: patch
---

### Fixed

- An answer choosing an option whose name has underscore emphasis, such as
  `Use _strict_ mode`, now chooses it on a Jira item. Jira's document format
  hands the line back as `Use *strict* mode`, so the dispatcher read the
  answer with the right digest and no option, and did not act on it.
  Matching an answer to an option's name now reads the emphasis mark `*` as
  `_`, a new last step of the normalization listed in the Protocol's needs
  and structured answers chapter.
