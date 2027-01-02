---
release:
  harness: minor
  hub: minor
---

### Added

- The hosted Hub now answers an enrolled host that reserves, spends and reports
  a launch, a push or the opening of a pull request. It checks the lease and
  the grant again when the host spends the reservation, and a proven outcome
  frees the target for the next step of the same attempt. After a crash the
  host reports an effect it cannot account for as uncertain and never repeats
  it. Finding the commit or the pull request later still settles the effect.
  A launch whose end nobody saw is settled by the next run of the dispatcher's
  systemd service when its agent was isolated and nothing else is left in the
  service, and otherwise after its machine has restarted.
  `resolve-effect` on the server shows a push or a pull request that nothing
  settles and records what its owner decided. It reads GitHub itself before it
  records one as made, and after "not applied" the host may make only the
  identical write.
