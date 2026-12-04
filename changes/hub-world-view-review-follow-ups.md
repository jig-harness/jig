---
release: patch
---

### Fixed

- The hub's hourly trimming now visits every partition that holds a row one
  of its retention rules trims. A repository known only from its world view
  (closed pull requests, the change log, windowed counts) and a host that
  held only `changes` calls were never visited, so their rows outlived
  their retention.
- A webhook delivery that says a pull request's open state, its `drive`
  label or a tracker issue's team at the version the hub already holds, but
  with another value, now schedules an authoritative read instead of being
  dropped; an authoritative read older than the held state that says
  otherwise no longer marks the target as freshly confirmed.
- A tracker issue that an authoritative read brought back to a served team
  is held again at once: a later delivery saying it left clears its content,
  where it was dropped until the earlier departure had been applied.
- A delivery applied more than seven days after it arrived keeps its id as
  long as the hub keeps its body, so the body is never held without the
  delivery it came with.
