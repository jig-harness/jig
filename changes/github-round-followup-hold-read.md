---
release:
  harness: patch
  hub: patch
---

### Fixed

- Before a repair round or a follow-up starts an agent, the host now checks the pull request (for repair rounds) or the issue (for follow-ups) against the hold labels configured in `.config/jig.yaml` via `@jig/protocol/hold-labels`, refusing held work with `source-ineligible` and spending no round, follow-up try, or pickup attempt. `review.respond` and follow-ups add no extra GitHub request; `ci.repair` and `conflict.resolve` add one.
- A follow-up still runs when only the merged pull request carries `jig:hold` and its issue is unheld, matching the Hub's existing behaviour for repositories that mark merged pull requests to keep an older dispatcher from repeating follow-ups.
- A pre-launch `source-ineligible` refusal no longer triggers rapid re-offers while the hold stands; the work resumes once the hold ends and the Hub reads the updated item (or after the 5-minute cooldown window for pickups and follow-ups, while open pull-request readiness refreshes on its existing 2-minute freshness window).
- The Hub now honours repository-configured hold labels (`ci.hold_label`, `ci:hold` by default, and `<prefix>hold` when `dispatch.labels.enabled` is true) across pickup offers, `dispatch`, `work.dispatch`, `work.retry`, and follow-ups, and Work explains which hold label holds an open issue.
