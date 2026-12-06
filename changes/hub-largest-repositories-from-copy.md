---
release: patch
---

### Fixed

- An enrolled host now reads a busy repository's merges and follow-up
  markers from the hub's copy. The hub lists up to 1,000 closed pull
  requests updated within its 7-day retention, where it stopped at 300
  and then held no merge listing at all. Past 1,000 it keeps a partial
  listing (`mergesCapped`) that covers the merges from just after the last
  one it read, and a follow-up window that starts earlier lists the merges
  on the forge, saying why.
- A host's `read` of a pull request, GitHub issue or repository whose
  refresh cannot finish inside the call, or whose host has spent its
  read-through allowance for the minute, now marks it to be read in the
  background, so the next tick finds it confirmed. The answer's `failures`
  entry carries a `cause` (`refresh-late`, `refresh-in-flight` or
  `read-through-budget`), and the hub logs a `hub.world.read-through-late`
  event.
- An open pull request the hub's copy holds outside its bound no longer
  sends the whole repository to the forge: up to 5 such pull requests are
  each read on their own on the forge and the rest come from the copy.
- A repository's tick receipt names each part of the forge's read the hub
  did not serve under `hubNotServed`: the whole forge part, the merges, or
  each open pull request read on its own, with the failure's code and why,
  the hub's cause included, also when the hub holds the repository itself
  outside its bound. The log says so at information level instead of debug.
