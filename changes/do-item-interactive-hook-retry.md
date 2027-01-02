---
release:
  plugin: patch
---

### Fixed

- An interactive `/jig:do-item` session with no dispatch deadline was told
  to stop without pushing again after an unrelated failure, a repair that
  changed nothing committed, or a second final-hook failure, even when the
  user could resolve it. The pre-push hook failure protocol now applies
  that stop rule only to the final push of a dispatched pass. An interactive
  session reports the blocker and may push again once the failure clears or
  the user asks.
