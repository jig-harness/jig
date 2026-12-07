---
release: minor
---

### Added

- A repository can run its delegated merge policy in shadow mode before it
  lets the dispatcher merge: set `pull_requests.merge.mode: shadow` on the
  default branch. Each apply tick then runs the merge stage's every check
  against live pull requests and, where it would merge, records
  `would merge PR #<n> at <head> under class <class>` instead; a refused
  candidate records the reason a merging policy gives, and a failed read stays
  a failed read. A shadow skips the last checks a merge makes just before its
  write, so `would merge` means the admission passed. Shadow mode needs no
  merge App; with `identity` set it also checks the App and branch protection
  and records their answer. It sends no merge and writes no label, merge
  journal entry or stop file. The dispatch dashboard shows these records with
  a `shadow merge` tag on the repository's line, and `jig ask` prints a pull
  request's as its `shadow` field. See
  [Shadow mode](../plugin/CONFIGURATION.md#shadow-mode).
