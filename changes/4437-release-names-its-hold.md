---
release:
  harness: minor
  hub: minor
---

### Changed

- **A request changes only what its person was shown.** Releasing work used to
  lift every hold and stop on it, also one that somebody else had placed. A
  release now names the one it lifts. A release that names none lifts nothing,
  also when there is only one, and says how many are in force. A retry and the
  stop of an attempt name the attempt in the same way. `jig hub work show`
  lists the names, `jig hub work release` takes `--hold`, `work retry` and
  `work stop` take `--attempt`, and `/jig release` in chat lists the holds with
  a short name and takes it. Older clients that send no name are refused. A
  decision to publish now belongs to one exact preview, and a request to merge
  to one state of the pull request, so the Hub refuses both once a revised
  result or newer evidence has taken their place. Update the Hub first, then
  its front, then the app and the command line.
