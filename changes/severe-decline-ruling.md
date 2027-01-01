---
release:
  harness: minor
  hub: patch
  plugin: minor
---

### Changed

- A drive declines a severe review finding only on a recorded ruling. In a
  driver pass, `reply-to-thread`, `resolve-thread`, `triage-thread` and
  `answer-summary-finding` refuse a `rejected` or `wont-fix` answer to a
  `high` or `blocker` finding with exit `7`, and post nothing, until
  `drive-state rule` holds a ruling with the same verdict that says who ruled
  (`ruledBy`) and when its context was gathered (`contextAt`). The severity is
  read from the finding's own words. A person's own outcome reply on the
  thread counts as well. A pass that cannot obtain a ruling leaves the
  finding open and can park it for a person. At the `wide` autonomy level a
  provisional `rejected` or `wont-fix` on such a finding is refused before
  anything is posted, and the finding can be parked under `human-decision`
  although its ruling is `escalate` with the class `escalated`. The small
  local loop posts nothing on a severe thread it would decline and resolve,
  still publishes the round's other replies, and stops for a person. The
  ready comment lists the severe findings the drive declined and marks those
  the calling session ruled on itself, and the loop-economy report counts the rulings and how many went against the pass.
  Answers to `medium` and `low` findings, deferrals and sessions outside a
  drive are unchanged. **Consumer action:** advised at instructions. The
  skills of this release tell the agent what to record. If your own agent
  instructions or scripts record rulings with `drive-state rule`, add
  `ruledBy` and `contextAt`.
