---
release: minor
---

### Added

- A repository can run its delegated merge policy in shadow mode before it
  lets the dispatcher merge: set `pull_requests.merge.mode: shadow` on the
  default branch. Each eligible apply tick then runs the merge stage's
  admission checks against live pull requests and, where it would merge, records
  `would merge PR #<n> at <head> under class <class>` instead; a refused
  candidate records the reason a merging policy gives, and a failed read stays
  a failed read. A shadow skips the last checks a merge makes just before its
  write, so `would merge` means the admission passed. Shadow mode needs no
  merge App; with `identity` set it also checks the App and branch protection
  and records their answer. It sends no merge and writes no label, merge
  journal entry or stop file; what earlier real merges still owe (recovering
  an unverified merge, finishing audits) runs in either mode. The dispatch dashboard shows these records with
  a `shadow merge` tag on the repository's line, and `jig ask` prints a pull
  request's as its `shadow` field. Evidence that does not
  read, in either mode, is now recorded as a failed read rather than as a
  refusal. See
  [Shadow mode](../plugin/CONFIGURATION.md#shadow-mode).
