---
release: patch
---

### Fixed

- Enrolled dispatcher ticks no longer act on a stale or pending-refresh hub listing of open pull requests (`openPulls`). The hub never serves a repository copy as current while a background re-read is pending or an applied open pull request delivery is missing from `openPulls`, ticks hold `openPulls` to a 15-minute freshness bound (`OPEN_PULLS_FRESHNESS_BOUND_MS`) instead of the 75-minute `background` bound, and ticks woken by `jig send` for a pull request read that pull request at the `active` bound (or on the forge) even when the listing does not name it yet; a pull request a wake names that cannot be read at all makes that listing unreadable for the tick, so nothing acts on a listing that silently lost it. **Consumer action:** none.
