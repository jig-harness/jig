---
release: minor
---

### Added

- A dispatching host can put the hub's claims in front of its own:
  `records.shared: hub` in the machine file (with its `hub` enrollment)
  makes each tick ask the hub before it writes a drive's launch claim or a
  follow-up's marker, and stop at once when the hub says another host holds
  the launch, without writing to the forge. The forge's claim stays the
  fence: when the forge awards the launch to another host, the host ends its
  grant. The tick's `hello` declares the host's free slots
  (`opens_per_tick` plus `followup_opens_per_tick`, capped at 1,000), the
  tick and each change-probe cycle renew every grant the host holds in one
  batched `renew` per 500 grants (none when it holds none),
  the tick ends the grants of launches that have ended, and the first
  `hello` after the hub was unreachable replays the grants of launches still
  running, 100 per `hello`, and the rest in later cycles. Each claim call has a 2-second deadline within the tick's
  10-second budget for hub calls; the first that fails, times out or meets
  the hub's start-up quarantine sends the rest of the tick to the forge and
  the tracker alone, so a hub outage never holds a launch. Only the
  dispatcher and the change probe use the host credential. See
  [CONFIGURATION.md](../plugin/CONFIGURATION.md) (`records.shared`).
  `records.shared` stays `forge` unless a host opts in.
  **Consumer action:** none.
- `records.pickup_claims` lists the repositories, dispatched by more than
  one host, whose pickups claim their item through the hub before opening a
  workspace; another host's grant makes the pickup wait for a later tick.
  The tracker claim `do-item` makes stays the fence, a repository not listed
  makes no extra call, and a nonempty list needs `records.shared: hub`.
  **Consumer action:** none.
