### Fixed

- The host's pre-launch GitHub issue read now refuses issues carrying `jig:hold`, any repository-configured dispatch hold label, the repository's CI hold label (`ci.hold_label` in `.config/jig.yaml`, defaulting to `ci:hold`), or an assignee, using the labels and assignees already returned by that read with no extra GitHub request.
- A pre-launch refusal for an ineligible issue at the source releases the claim cleanly (`source-ineligible`) without spending the issue's attempt budget, so the issue can be offered again once the hold ends.
