---
release: patch
---

### Fixed

- A dispatched run the process runtime (dispatch without Orca) could not start or retire now records which step failed (request preparation, socket binding, service submission, wrapper startup or job retirement) and the scheduler's or the system's own diagnostic: a refused submission carries `systemd-run`'s or `launchctl`'s message beside its exit number. The diagnostic is one line of at most 400 characters, with the run's environment values, its token and its account directory left out and credentials masked. A completed launchd job launchd no longer holds counts as retired by `launchctl print`'s exit status, so a reworded diagnostic no longer reads as a failure.
