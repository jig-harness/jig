---
release:
  harness: minor
---

### Added

- A hosted dispatcher keeps the input of a failed check or a failed agent run
  beside its recorded cause: the log extract, the change and the names of the
  failed tests. That lets you check later whether a failure was a flake or a
  real bug. The files stay on the host, with credentials masked, at most 64 KiB
  for each cause. An input is deleted after 90 days, or after the days that
  `failureInputDays` in the host's configuration names, and its cause stays. The
  dispatcher's `failures --config <file>` prints them. Remove
  `failureInputDays` before rolling back to an older dispatcher, which rejects
  it. **Consumer action:** none.
