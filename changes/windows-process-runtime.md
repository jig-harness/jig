---
release: minor
---

### Added

- On native Windows, Jig can now tell which of the user's processes work in a
  worktree: a small helper Windows PowerShell compiles reads each process's
  current directory, compares paths as Windows does (without regard to case,
  either separator), and answers "cannot tell" when a process of the same
  user cannot be read, so the idle-holder check never takes a tree a
  process may still be using. The dispatcher's process runtime can start a
  run as a Task Scheduler task of its own (in the `\Jig\` folder, as the
  user the tick runs as, in that user's logged-on session) and removes the
  task when the run is retired. `runtime: process` stays refused on Windows
  in the machine file until this has passed its native verification on a
  Windows runner ([design/dispatched-sessions.md](../design/dispatched-sessions.md#the-process-runtime)).
