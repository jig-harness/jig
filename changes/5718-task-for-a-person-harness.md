---
release:
  harness: minor
---

### Added

- The leading session of a topic can hand a person a task with `jig task add`
  (naming a title, steps, place, minutes, whether a phone is enough, how to see
  that it worked and what stands still until then), reopen one with a reason
  (`jig task reopen`), revise an open task (`jig task revise`), and withdraw
  one (`jig task withdraw`).
- `jig topic wait` ends for a finished task as it does for an answer, and takes
  the numbers of tasks, such as `T2`. `jig topic write create --first-task`
  begins the numbers above those that an older list gave out. **Consumer
  action:** none.
