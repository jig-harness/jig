---
release:
  harness: patch
---

### Fixed

- A guarded drive pass's base merge now refuses when the forge names no live
  base branch head, instead of falling back to the pull request's recorded
  base commit. The recorded commit is a snapshot the forge refreshes lazily,
  so it can lag the live head after other pull requests merge into the base,
  and a deleted or retargeted base branch is where it is most likely out of
  date; the merge now requires the live head the forge names and the fetched
  remote-tracking ref to carry it.
