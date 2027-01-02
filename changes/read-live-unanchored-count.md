---
release:
  harness: patch
  hub: patch
---

### Fixed

- `drive-pr` and the Hub now read how many findings Jig's reviewer says it could place on no changed line. The reviewer writes that count in emphasis and Jig accepted only a quoted line, so a finding missing from the summary's list went unnoticed. A drive now asks for an answer to it, and the Hub does not call the pull request ready. **Consumer action:** none.
