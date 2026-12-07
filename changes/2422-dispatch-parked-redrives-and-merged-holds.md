---
release: patch
---

### Fixed

- `jig dispatch` no longer re-drives a drive parked on its round ceiling or
  its divergence park (`round-ceiling`, `divergence-stop`) when its pull
  request conflicts with its base. Each move of the base cost a launch, an
  account slot and a `jig:parked`/`jig:driving` label flip for a drive that
  waits on a person's call whether to drive on at all; at the ceiling it
  parked again before any pass. It now stays parked until a person answers
  the park or re-arms the drive, and a base that moves no longer sends a
  new notice for a parked pull request. A drive parked on an ordinary
  question whose pull request conflicts is re-driven once per head of the
  pull request, so a base that keeps moving no longer re-launches it.
- A hold label left on a pull request when it merges no longer stands its
  follow-up down without a word. The line and the dashboard's "What is
  coming" list it in a group of its own, "Follow-up held (merged)", with a
  reason that names the merge, apart from the open pull requests a hold keeps
  off. `jig ask followup@…` says the follow-up waits on a person releasing the
  hold (`jig send followup@<owner>/<name> <PR> release`).
