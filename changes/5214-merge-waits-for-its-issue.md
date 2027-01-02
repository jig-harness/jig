---
release:
  hub: patch
---

### Fixed

- The Hub no longer follows up the merge of a listed author
  (`takeOverAuthors`) under the wrong issue when its title or branch names a
  Linear issue that the Hub has not read yet. It asks Linear for the issue and
  follows the merge up for it, so a hold on the issue counts. Until then the
  merge waits, and Work says for which issue. Text such as `UTF-8` stops
  nothing once Linear has told the Hub the keys of the repository's teams.
