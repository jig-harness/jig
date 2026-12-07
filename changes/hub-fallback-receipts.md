---
release: patch
---

### Fixed

- A tick receipt no longer says the hub reads a stale copy in the background
  when the hub could not schedule that read. The hub's read answer now marks
  such a target's `failures` entry with `marked: false`, and the dispatcher
  names the unscheduled read in the target's reason instead.
- A tick's receipt no longer mixes the hub's merge reads into the reasons it
  gives for open pull requests read on the forge. The two reads run together
  and can name the same pull request; each now keeps its own reasons,
  whichever finishes first.
