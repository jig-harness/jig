---
release: patch
---

### Fixed

- Hub reads return the held copy with a failure entry when a target is
  already being refreshed or its refresh runs out of time. A contended
  database can return a retryable unavailable response. A dispatch tick
  with three repositories and at most 50 open pull requests each sends
  at most six hub reads under a shared four-second deadline, with a
  separate timeout for each call. Each call costs one hub HTTP request
  and zero host GraphQL points. A timeout is logged with the read and
  its elapsed time, and other repositories can still read through the hub.
