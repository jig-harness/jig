### Added

- [M12](../modules/M12-parallel-agent-ergonomics/README.md#limiting-starts-at-the-slowest-stage-a-worked-example)
  has a worked example of limiting starts at the slowest stage: when the
  queue waiting for a person is deep and old, hold new pickups only, keep
  drives, conflict repair, merges and follow-ups going, resume at a lower
  depth, let a person override the limit, and replay it over the record
  before enforcing it, claiming no time saved. Jig enforces no such limit;
  an experimental, read-only study of a dispatcher's outcome log replays a
  candidate ([tools/review-capacity/](../tools/review-capacity/README.md)).
- [M11](../modules/M11-process-observability/README.md#counting-waits-without-dropping-open-work)
  says how to count waits without dropping open work: keep the waits open
  at either edge of a window, report the oldest outstanding wait beside the
  medians, read a stretch the record cannot speak for as unknown rather than
  empty, and bound what the record did not see. The glossary defines a
  start limit, a censored wait and lost readiness.
