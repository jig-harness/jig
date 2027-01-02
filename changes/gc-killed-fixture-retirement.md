---
release:
  harness: patch
---

### Fixed

- `jig gc` finishes retiring a fixture registration whose removal was
  interrupted by a killed collector. Removal first moves the registration
  out of the store into a `.retired` folder beside it, so the interrupted
  remainder no longer counts against the store's limit, and the next run
  deletes it. A registration in the store whose membership cannot be read
  is still kept and reported.
