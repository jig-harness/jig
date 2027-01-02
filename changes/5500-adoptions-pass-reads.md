---
release:
  hub: patch
---

### Fixed

- The Hub looks once, no longer two or three times, at each recent merge of an
  author in `takeOverAuthors`, and reads only once which pull requests it opened
  itself. This look ran about once a second while decisions kept coming, and
  could hold up everything else in the Hub for a tenth of a second or more.
  Which merges it follows up, and which ones wait for an issue, stays the same.
