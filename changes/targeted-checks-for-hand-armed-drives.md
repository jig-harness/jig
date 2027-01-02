---
release:
  plugin: minor
  harness: minor
---

A drive armed by hand can opt in to a repository's targeted local checks.

### Added

- [`/jig:drive-pr`](../plugin/skills/drive-pr/README.md): `arm-drive.ts` and
  `drive.ts` take `--targeted-checks`, which opts a drive nobody dispatched in
  to the fast checks and targeted tests a dispatched drive already ran, and
  `--no-targeted-checks`, which withdraws a recorded opt-in. The driver records
  the choice with the drive, in its state and ledger, so a re-arm, a restart
  and a takeover from another clone keep it. Without either flag a drive keeps
  what it recorded, else off. `drives.ts` lists the choice, the driver log
  names it and its source, and the arm's report says what was asked for and,
  for an arm in a tab, the choice once the drive's own claim shows it: the
  live drive's when the pull request already had one.
- `JIG_TARGETED_CHECKS`: the driver sets it to `1` in every pass of an opted-in
  drive and removes it from every other drive's passes. It is the drive's own
  choice and never a launch record: `JIG_LAUNCH` and `JIG_DISPATCHED_FROM`
  keep their meaning. Jig's gate command reads it beside a launch id, so
  `gates.dispatch_fast: true` gives an opted-in drive's passes the targeted
  form, which says in its output that the drive opted in and how many test
  files it left to CI. The setting must still be true, and CI keeps its
  existing required checks and selection policy. The
  [configuration reference](../plugin/CONFIGURATION.md) and the
  repository-commands contract describe the condition, so another repository's
  gate command can honour it the same way.
