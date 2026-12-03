---
release: minor
---

### Added

- On native Windows, Jig can now tell which of the user's processes work in a
  worktree: a small helper Windows PowerShell compiles reads each process's
  current directory, compares paths as Windows does (without regard to case,
  either separator), and answers "cannot tell" when a process it knows to
  be the same user's cannot be read, or works in a directory it cannot
  resolve to a drive letter (a network share among them). The helper opens
  no directory by name. A protected system process that keeps its memory
  from its own user, Windows' own text input process (`ctfmon.exe`) as a
  system service starts it, and a process Windows denies it and names no
  owner for, are skipped. The probe runs on
  x64 Windows only.
- A native Windows host can set `runtime: process` in its machine file; the
  default there stays `orca`. The dispatcher then starts each run as a Task
  Scheduler task of its own (in the `\Jig\` folder, as the user the tick
  runs as, in that user's logged-on session) and removes the task when the
  run is retired. Windows has no installed tick job, so the tick runs from a
  person's own command
  ([design/dispatched-sessions.md](../design/dispatched-sessions.md#the-process-runtime)).
