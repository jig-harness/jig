### Added

- An administrator's agent can set up teams: `jig hub teams list`, `history`,
  `create`, `replace` and `remove`, or the calls `teams.*` that the Hub describes.
  Every write names the revision it changes, can be tried first with `dryRun`,
  and stays in the history with the person and the token
  ([steps](../docs/runbooks/teams-with-an-agent.md)). It needs the new right
  `teams.configure`, which `allow` gives to one person who sees every machine, and
  a token that names it.

  **Consumer action:** advised at machine. Before you give anybody
  `teams.configure`, update their dashboard and their `jig hub`: earlier ones
  refuse the answer of a hub that names it. Before you go back to an earlier hub,
  `allow` them without it and revoke live tokens with it; if a token ever held
  it, even revoked or expired, they cannot see or revoke tokens in the dashboard
  there until the next update.

### Changed

- `team <configuration> set` takes at most 20 groups for a team, and the hub keeps
  at most 200 teams.
