---
release: minor
---

### Added

- The progress review, as a trial behind the host's opt-in: with
  `progress_review.enabled` in the machine file, the owner host's tick
  reviews each owned repository after its priorities ranking, from what the
  tick already read, and keeps its findings in the dispatcher's state
  database. Every report lists all known Urgent issues and says the reading
  was incomplete, since the tick reads the pickup queue and its ancestors; Urgent work and epics with no movement past the host's
  no-movement threshold are findings only when the readings behind them
  are complete; and the epics-in-flight measure recommends fewer epics in
  progress when they exceed twice those closed in the trailing 28 days,
  never below 3. An unchanged input reuses the last review's output. The
  review proposes only: it never picks, starts, answers, re-ranks, files,
  changes a priority or changes configuration. A review that is due and
  within the hour's cap reads the epics in progress and those closed in the
  trailing 28 days through the tracker; a failed read is partial and makes
  no epics-in-flight finding
  ([CONFIGURATION.md](../plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- `priorities.ts review` runs the same review on demand, says when it reused
  an unchanged input's output, reviews again with `--fresh` within the same
  hourly cap, and takes a pass's judgment findings and file drafts with
  `--submit`, each checked against the closed finding kinds and the review
  it was made from.
- The records registry names the review's tables: `progress_review_run`,
  `progress_review_finding` and `file_draft`.
