---
release: patch
---

### Fixed

- A drive pass whose account's sign-in is refused as it starts (an expired
  or revoked Claude Code login) no longer reads as a failure of the pull
  request. A
  conflict-resolution, CI-repair, CI-diagnosis or backlog-verification pass
  refused this way is not charged to its repair budget and no longer stops
  the drive as a manual conflict repair or CI stop; like a review pass that
  meets it, the drive stops with `QUOTA_PARKED`, its park naming the refused
  sign-in. Another account may re-arm it at once, and the same account once
  it is signed in again, without `--window-reopened`; this holds as well for
  a park on a provider account's refused credential. `drives.ts --doctor`
  reports the park as a refused sign-in, and the dispatcher, reading that
  park, raises its one sign-in need for the account beside the wall.
- The reading that decides whether a refusal came at the pass's startup
  counts only the turns of this invocation: a deliberately resumed
  session's earlier turns no longer read as the pass's work (which charged a
  repair and lost the park), a transcript whose beginning the reader's tail
  cap omits no longer reads as "no work before the refusal" (which released
  a repair pass uncharged while it may have left work or an open merge
  behind), and a refusal the pass retried past no longer stands once its
  own turns follow it in the transcript (which released a repair uncharged
  and parked the drive as a refused sign-in although the pass may have
  changed the tree).
- On a provider account, a credential refused after the pass's first model
  turn is an ordinary failed pass, as a subscription account's later refused
  sign-in already was, instead of parking the drive as a sign-in refusal.
- A `QUOTA_PARKED` stop on a refused sign-in or credential says so in its
  stop line and closing report — cause `needs-person`, a sign-in step owned
  by a person — instead of a usage-limit cause instructing the line to wait
  for a reset that never comes.
- The dispatcher, recording a drive's refused sign-in on the account's
  wall, also drops the cached sign-in probe, so the next launch probes the
  account again instead of riding a ten-minute-old success over the wall.
