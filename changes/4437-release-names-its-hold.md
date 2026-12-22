---
release: minor
---

### Changed

- **A release lifts one hold.** Releasing work used to lift every hold and stop
  on it, also one that somebody else had placed for another reason. A release
  now names the hold it lifts and leaves the others. `jig hub work show` lists
  them, and `jig hub work release` takes `--hold <holdId>`. Without a name the
  only hold is lifted, and with several the Hub asks which one. A decision to
  publish and a request to merge can also name the Inbox item they answer, so
  the Hub refuses them once a newer result or commit has taken its place.
  Update the Hub first, then its front, then the app.
