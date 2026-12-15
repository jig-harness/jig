---
release: minor
---

### Changed

- The dispatch dashboard's Capacity view leads with a chip an account (its
  slots held, then the lowest quota its current windows leave, or the state
  that keeps the quota unknown), a fleet overview (the slots held, the worker
  briefs, the frontier share of the tokens, the hourly concurrency and each
  stage's split) and a callout for queued work no eligible account can
  start. At 1024px and wider the accounts line up as one comparison matrix
  with aligned Account, Slots, Quota, Spend and Routing columns; on a phone
  they stay tight single-column cards.
- Each account's routing state is a set of word pills: the stages it serves
  and the ones it leaves out, its tiers, its worker roles and its effective
  weight, plus the state that keeps it out of admission. The harness, the
  provider, the outside consumers and the weight's detail sit behind the
  account's one disclosure. The dispatcher and worker slot legend now
  stands once in the Accounts header, and each card shows its occupancy
  beside the slot counts.
- A flat-rate plan with no usage windows says so in words (`∞ Flat rate`)
  rather than reading as an unmetered one; one whose recorded windows have
  all reset or expired reads as `quota stale`, not unlimited, and one whose
  read failed says its windows are unreadable. A pay-per-token account's
  spend cap stands without a quota block beside it. `GET /capacity` also
  carries an hourly concurrency series, at most one bucket an hour, which
  says whether every launch record was read; the shared
  `capacity-snapshot/v1` report is unchanged.
