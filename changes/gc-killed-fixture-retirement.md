---
release: patch
---

### Fixed

- `jig gc` finishes retiring a fixture registration whose removal was
  interrupted by a killed collector. Removal writes a marker before it
  removes node records first, other entries, scope files and finally the
  folder, so the next run retires the marked registration instead of
  keeping it unverified forever. A registration without that marker whose
  membership cannot be read is still kept and reported.
