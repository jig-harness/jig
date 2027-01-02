---
release:
  harness: minor
  hub: minor
---

### Added

- A pull request that the installed dispatcher opened gets bounded repair
  rounds. Once its required checks and its reviewer have finished, the Hub
  offers one round for the unresolved threads and the failed checks of that
  head. The host runs the isolated agent on the existing branch, pushes its
  commit if it changed anything and replies to the threads. Where approval is
  on, both wait for `approve <id>`. The push is refused when the branch moved. After five rounds, or two in a row that changed
  nothing, a person takes over. Work shows the round's number and why the next
  one waits. Only somebody of the repository or an app it installed can start a
  round, and a hold or stop of the issue reaches it too. A round resolves threads only in the repositories that
  `resolveThreads` in `publisher.json` names. The existing plugin remains the
  production dispatcher.
